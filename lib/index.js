/**
 * @lim324/dsh-key-pool — 多 provider 的 API key 池：额度/限流耗尽时自动换 key 重试。
 *
 * 通用化后的形态：
 *   config.pools = { <provider 路由 id>: { targetRef, poolRefs, rotateOn, ...冷却 } }
 * 一个实例管多个 provider；`pools` 是 volatile 字段，Settings 页改完立即生效。
 *
 * 明文 key 只在 DSH 凭据库（~/.dsh/.credentials.yaml）；状态文件只有 hash。
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import {
  cooldownFor,
  hashKey,
  isHealthy,
  markFailed,
  pickNext,
  pruneExpired,
  syncMembers,
} from './pool.js';
import { emptyState, loadState, saveState } from './state.js';

export const name = 'key-pool';
export const inject = ['credentials'];

const ROTATE_CODES = Object.freeze([
  'QUOTA',
  'QUOTA_EXCEEDED',
  'ACCOUNT_QUOTA',
  'RATE_LIMIT',
  'AUTH',
  'INVALID_CREDENTIAL',
]);

const DEFAULTS = Object.freeze({
  quotaCooldownMs: 5 * 60 * 60 * 1000,
  rateLimitCooldownMs: 5 * 60 * 1000,
  authCooldownMs: 24 * 60 * 60 * 1000,
});

/** volatile 的 `pools` 字段就是 Settings 页能编辑的那部分。 */
export const Config = z.object({
  enabled: z.boolean().default(true),
  statePath: z.string().default(''),
  pools: z
    .dict(
      z.object({
        targetRef: z.string(),
        poolRefs: z.array(z.string()).default([]),
        rotateOn: z.array(z.string()).default([...ROTATE_CODES]),
        quotaCooldownMs: z.number().default(DEFAULTS.quotaCooldownMs),
        rateLimitCooldownMs: z.number().default(DEFAULTS.rateLimitCooldownMs),
        authCooldownMs: z.number().default(DEFAULTS.authCooldownMs),
        disableOnAuth: z.boolean().default(false),
        preserveOriginal: z.boolean().default(true),
      }),
    )
    .default({})
    .volatile(),
});

const positive = (value, fallback) =>
  Number.isFinite(value) && value >= 0 ? value : fallback;

/**
 * 把配置里的原始 pools 规范成 Map<provider, 规范化配置>。
 * 缺 targetRef 的池直接跳过（Settings 里新建行还没填时就是这种状态）。
 */
export function normalizePools(rawPools) {
  const pools = new Map();
  for (const [provider, raw] of Object.entries(rawPools ?? {})) {
    const targetRef = typeof raw?.targetRef === 'string' ? raw.targetRef.trim() : '';
    if (targetRef.length === 0) continue;
    const poolRefs = [
      ...new Set(
        (Array.isArray(raw.poolRefs) ? raw.poolRefs : []).filter(
          (ref) => typeof ref === 'string' && ref.length > 0 && ref !== targetRef,
        ),
      ),
    ];
    pools.set(provider, {
      provider,
      targetRef,
      originalRef: `${targetRef}_ORIGINAL`,
      poolRefs,
      rotateOn:
        Array.isArray(raw.rotateOn) && raw.rotateOn.length > 0 ? [...raw.rotateOn] : [...ROTATE_CODES],
      quotaCooldownMs: positive(raw.quotaCooldownMs, DEFAULTS.quotaCooldownMs),
      rateLimitCooldownMs: positive(raw.rateLimitCooldownMs, DEFAULTS.rateLimitCooldownMs),
      authCooldownMs: positive(raw.authCooldownMs, DEFAULTS.authCooldownMs),
      disableOnAuth: raw.disableOnAuth === true,
      preserveOriginal: raw.preserveOriginal !== false,
    });
  }
  return pools;
}

const pad = (text, width) => String(text).padEnd(width);

/**
 * 安装插件。返回 `{ ready, dispose, config }` 供测试使用；cordis 忽略返回值。
 */
export function apply(ctx, config) {
  const tag = '[key-pool]';
  const log = (...args) => console.log(tag, ...args);
  const warn = (...args) => {
    console.error(tag, ...args);
    try {
      ctx.logger?.warn?.(`${tag} ${args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ')}`);
    } catch {
      /* logger 不可用不影响主流程 */
    }
  };

  const resolveStatePath = () => {
    const configured = typeof config.statePath === 'string' ? config.statePath.trim() : '';
    if (configured.length > 0) return configured.replace(/^~(?=\/)/, homedir());
    return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'key-pool.state.json');
  };
  const statePath = resolveStatePath();

  /** volatile 读取：每次失败都取最新值，Settings 改完无需重启。 */
  const currentPools = () => {
    const raw = typeof config.pools?.get === 'function' ? config.pools.get() : config.pools;
    return normalizePools(raw);
  };

  let disposed = false;
  /** 每个 provider 一条串行队列，避免并发失败各自写一遍。 */
  const chains = new Map();
  /** 每个 (provider, turn, step) 的轮换次数上限计数。 */
  const rotations = new Map();

  const resolveRef = async (ref) => {
    if (typeof ref !== 'string' || ref.length === 0) return undefined;
    const hit = await ctx.credentials.resolve(ref);
    return hit?.value;
  };

  const resolveMembers = async (pool) => {
    const refs = [...pool.poolRefs];
    if (pool.preserveOriginal) refs.push(pool.originalRef);
    const entries = [];
    const missing = [];
    for (const ref of refs) {
      const value = await resolveRef(ref);
      if (value !== undefined && value.length > 0) entries.push({ ref, value });
      else missing.push(ref);
    }
    return { entries, missing };
  };

  const poolStateOf = (state, pool) => {
    state.pools[pool.provider] ??= {
      targetRef: pool.targetRef,
      activeHash: null,
      updatedAt: 0,
      lastRotation: null,
      members: {},
    };
    const entry = state.pools[pool.provider];
    entry.targetRef = pool.targetRef;
    entry.config = {
      targetRef: pool.targetRef,
      poolRefs: [...pool.poolRefs],
      originalRef: pool.originalRef,
    };
    return entry;
  };

  /**
   * 启动阶段：每个池各自收编原 key、对齐状态、必要时修好当前 key。
   * 失败只记日志，不阻断 dsh 启动。
   */
  const bootstrap = async () => {
    const now = Date.now();
    const pools = currentPools();
    const state = await loadState(statePath, ctx.logger ?? console);

    if (pools.size === 0) {
      log('no pools configured — configure them in Settings → Plugins → 多 Key 池');
      await saveState(statePath, state);
      return;
    }

    for (const pool of pools.values()) {
      const ps = poolStateOf(state, pool);
      const { entries, missing } = await resolveMembers(pool);
      const targetValue = await resolveRef(pool.targetRef);

      if (
        pool.preserveOriginal &&
        targetValue !== undefined &&
        targetValue.length > 0 &&
        !entries.some((entry) => hashKey(entry.value) === hashKey(targetValue))
      ) {
        const originalResolved = entries.some((entry) => entry.ref === pool.originalRef);
        if (!originalResolved) {
          await ctx.credentials.set(pool.originalRef, targetValue);
          entries.push({ ref: pool.originalRef, value: targetValue });
          log(`[${pool.provider}] preserved ${pool.targetRef} as ${pool.originalRef} (stays in rotation)`);
        } else {
          log(
            `[${pool.provider}] ${pool.targetRef} holds a key outside the pool; leaving ${pool.originalRef} untouched`,
          );
        }
      }

      const missingNow = missing.filter((ref) => !entries.some((entry) => entry.ref === ref));
      if (missingNow.length > 0) {
        warn(
          `[${pool.provider}] missing credential refs: ${missingNow.join(', ')} — 这些名字在凭据库里没有值，轮换会跳过。`,
        );
      }
      if (entries.length === 1) {
        warn(
          `[${pool.provider}] only 1 key available (${entries[0].ref}); rotation has nowhere to go.`,
        );
      }

      syncMembers(ps, entries);
      pruneExpired(ps, now);

      if (pool.preserveOriginal === false) {
        ps.members = ps.members; // 保留历史健康记录
      }

      if (targetValue !== undefined) {
        const currentHash = hashKey(targetValue);
        const current = entries.find((entry) => hashKey(entry.value) === currentHash);
        if (current !== undefined && !isHealthy(ps.members[current.ref], now)) {
          const pick = pickNext(entries, ps, now, currentHash);
          if (pick !== undefined) {
            await ctx.credentials.set(pool.targetRef, pick.value);
            ps.activeHash = pick.hash;
            log(
              `[${pool.provider}] boot repair: ${current.ref} is dead ` +
                `(${ps.members[current.ref]?.lastCode ?? 'cooldown'}), switched to ${pick.ref}`,
            );
          } else {
            log(`[${pool.provider}] boot check: every key is unhealthy; leaving the active key alone`);
          }
        }
      }

      const names = entries.map((entry) => entry.ref).join(', ') || '(none)';
      log(
        `active ${pad(pool.provider, 18)} target=${pool.targetRef} keys=${entries.length} [${names}] ` +
          `rotateOn=${pool.rotateOn.join(',')}`,
      );
    }

    state.updatedAt = now;
    await saveState(statePath, state);
  };

  const rotate = async (payload) => {
    const { failure, signal, turn, step, provider } = payload ?? {};
    if (disposed || signal?.aborted === true) return undefined;
    const pool = currentPools().get(provider);
    if (pool === undefined || failure === undefined || !pool.rotateOn.includes(failure.code)) {
      return undefined;
    }

    const now = Date.now();
    const { entries, missing } = await resolveMembers(pool);
    if (entries.length === 0) {
      log(
        `[${provider}] rotate skipped: no keys resolved (missing: ${missing.join(', ') || 'none'}) — ` +
          'check poolRefs against .credentials.yaml',
      );
      return undefined;
    }

    const state = await loadState(statePath, ctx.logger ?? console);
    const ps = poolStateOf(state, pool);
    syncMembers(ps, entries);
    pruneExpired(ps, now);

    const targetValue = await resolveRef(pool.targetRef);
    const currentHash = targetValue === undefined ? undefined : hashKey(targetValue);
    const failedRef = markFailed(ps, currentHash, failure.code, now, pool);

    const guard = `${provider}\u0000${turn ?? '?'}\u0000${step ?? '?'}`;
    const used = rotations.get(guard) ?? 0;
    if (used >= entries.length) {
      await saveState(statePath, state);
      log(`[${provider}] rotate skipped: ${used} rotations already attempted for turn=${turn} step=${step}`);
      return undefined;
    }

    const pick = pickNext(entries, ps, now, currentHash);
    if (pick === undefined) {
      await saveState(statePath, state);
      log(
        `[${provider}] all ${entries.length} keys are cooling down or disabled (${failure.code}); delegating` +
          (failure.message
            ? ` — ${String(failure.message).replace(/\s+/g, ' ').slice(0, 160)}`
            : ''),
      );
      return undefined;
    }
    if (signal?.aborted === true) return undefined;

    await ctx.credentials.set(pool.targetRef, pick.value);

    ps.activeHash = pick.hash;
    ps.updatedAt = now;
    ps.lastRotation = {
      at: now,
      fromRef: failedRef ?? null,
      toRef: pick.ref,
      code: failure.code,
      targetRef: pool.targetRef,
    };
    state.updatedAt = now;
    rotations.set(guard, used + 1);
    if (rotations.size > 200) {
      for (const key of rotations.keys()) {
        if (rotations.size <= 100) break;
        rotations.delete(key);
      }
    }
    await saveState(statePath, state);

    const cooldown = cooldownFor(failure.code, pool);
    log(
      `[${provider}] rotated ${failedRef ?? 'current'} → ${pick.ref} (${failure.code}, ` +
        `cooldown ${Math.round(cooldown / 1000)}s` +
        (failure.message
          ? `, ${String(failure.message).replace(/\s+/g, ' ').slice(0, 120)}`
          : '') +
        ')',
    );
    ctx.emit?.('llm/key-pool-rotated', {
      provider,
      targetRef: pool.targetRef,
      fromRef: failedRef,
      toRef: pick.ref,
      code: failure.code,
      at: now,
    });
    return { kind: 'retry' };
  };

  const listener = ctx.on('agent/request-error', (payload, next) => {
    if (disposed) return Promise.resolve(undefined);
    const provider = payload?.provider;
    if (typeof provider !== 'string') return next();
    if (payload?.failure === undefined) return next();
    if (payload?.signal?.aborted === true) return next();
    const pool = currentPools().get(provider);
    if (pool === undefined || !pool.rotateOn.includes(payload.failure.code)) return next();

    const previous = chains.get(provider) ?? Promise.resolve();
    const result = previous
      .catch(() => {})
      .then(() => (disposed ? undefined : rotate(payload)))
      .then((action) => action ?? next())
      .catch((error) => {
        warn(`[${provider}] rotation failed, delegating:`, error);
        return next();
      });
    chains.set(
      provider,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  });

  const ready = bootstrap().catch((error) => {
    warn('bootstrap failed (plugin stays idle):', error);
  });

  ctx.effect(
    () => async () => {
      disposed = true;
      listener?.();
      await Promise.allSettled([...chains.values()]);
    },
    'key-pool: abort and drain active rotations',
  );

  return {
    ready,
    dispose: () => {
      disposed = true;
    },
    config,
    statePath,
  };
}

export { emptyState };
