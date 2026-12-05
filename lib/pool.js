/**
 * 纯逻辑层：key 成员、健康度、冷却、轮换选择。
 *
 * 这一层不碰 ctx、不碰文件、不做 IO，所以可以在 node:test 里直接测。
 * 所有"当前哪把 key 是活的"这种状态都放在调用方传入的 state 对象里，
 * state 会以 JSON 落盘（只存 hash，不存明文）。
 */

import { createHash } from 'node:crypto';

/** key 值的指纹（落盘用）。取 16 位十六进制，足够区分同一池里的 key。 */
export function hashKey(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

/**
 * 为某个失败码决定这把 key 冷却多久。
 *
 * - QUOTA：套餐额度耗尽，按 Kimi coding 的 5 小时滚动窗口给默认值；
 * - RATE_LIMIT：多半是瞬时限流，短冷却，避免把好 key 长时间拉黑；
 * - AUTH：吊销/无效，长冷却（或被 disableOnAuth 永久停用）。
 */
export function cooldownFor(code, cfg) {
  switch (code) {
    case 'QUOTA':
    case 'QUOTA_EXCEEDED':
      return cfg.quotaCooldownMs;
    case 'RATE_LIMIT':
      return cfg.rateLimitCooldownMs;
    case 'AUTH':
    case 'INVALID_CREDENTIAL':
      return cfg.authCooldownMs;
    default:
      return cfg.quotaCooldownMs;
  }
}

/** 成员当前是否可用于下一次请求。 */
export function isHealthy(member, now) {
  if (member === undefined) return true; // 没见过的 key 视为健康（首次使用）
  if (member.disabled === true) return false;
  return (member.deadUntil ?? 0) <= now;
}

/**
 * 让 state.members 与"这次实际解析出来的引用"对齐。
 *
 * - 配置里删掉的 ref 从 state 里删掉；
 * - ref 存在但值变了（用户换了 key）→ 视为新成员，健康度归零。
 *
 * @param {object} state - { members: Record<ref, {hash, deadUntil, disabled, failures, lastCode}> }
 * @param {{ref: string, value: string}[]} entries - 本次解析出的成员（已去空）
 */
export function syncMembers(state, entries) {
  const seen = new Set(entries.map((entry) => entry.ref));
  for (const ref of Object.keys(state.members)) {
    if (!seen.has(ref)) delete state.members[ref];
  }
  for (const entry of entries) {
    const hash = hashKey(entry.value);
    const existing = state.members[entry.ref];
    if (existing === undefined || existing.hash !== hash) {
      state.members[entry.ref] = {
        hash,
        deadUntil: 0,
        disabled: false,
        failures: 0,
        lastCode: null,
      };
    }
  }
}

/**
 * 记录一次失败：谁的 hash 等于当前正在用的 key，就给谁上冷却。
 *
 * 用 hash 而不是 ref 定位，是因为"当前在用的 key"可能同时存在于多个 ref
 * （例如原 key 既在 KIMI_CODING_API_KEY 又在 KIMI_CODING_API_KEY_ORIGINAL）。
 *
 * @returns {string|undefined} 被标记的 ref（便于日志）
 */
export function markFailed(state, currentHash, code, now, cfg) {
  if (currentHash === undefined) return undefined;
  let firstRef;
  for (const [ref, member] of Object.entries(state.members)) {
    if (member.hash !== currentHash) continue;
    member.failures = (member.failures ?? 0) + 1;
    member.lastCode = code;
    member.deadUntil = now + cooldownFor(code, cfg);
    if (code === 'AUTH' || code === 'INVALID_CREDENTIAL') {
      if (cfg.disableOnAuth === true) member.disabled = true;
    }
    if (firstRef === undefined) firstRef = ref;
  }
  return firstRef;
}

/**
 * 选下一把 key。
 *
 * 规则：
 *   1. 从"当前正在用的那把"之后开始，按配置顺序绕一圈（round-robin）；
 *   2. 跳过不健康的（冷却中 / 被停用）；
 *   3. 跳过与当前值相同的成员（避免把同一把 key 再写一遍）；
 *   4. 全都不可用 → 返回 undefined，由调用方把错误交给下游。
 *
 * @param {{ref: string, value: string}[]} entries
 * @param {object} state
 * @param {number} now
 * @param {string|undefined} currentHash
 * @returns {{ref: string, value: string, hash: string}|undefined}
 */
export function pickNext(entries, state, now, currentHash) {
  const length = entries.length;
  if (length === 0) return undefined;

  let start = 0;
  if (currentHash !== undefined) {
    const index = entries.findIndex((entry) => hashKey(entry.value) === currentHash);
    if (index >= 0) start = index + 1;
  }

  for (let offset = 0; offset < length; offset += 1) {
    const entry = entries[(start + offset) % length];
    const hash = hashKey(entry.value);
    if (hash === currentHash) continue;
    if (!isHealthy(state.members[entry.ref], now)) continue;
    return { ref: entry.ref, value: entry.value, hash };
  }
  return undefined;
}

/** 把 state 里比 now 早的临时冷却清掉（只做清理，方便日志/落盘更干净）。 */
export function pruneExpired(state, now) {
  for (const member of Object.values(state.members)) {
    if (member.deadUntil !== 0 && member.deadUntil <= now) {
      member.deadUntil = 0;
      member.lastCode = null;
    }
  }
}
