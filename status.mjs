#!/usr/bin/env node
/**
 * dsh-key-pool 诊断脚本。
 *
 *   node status.mjs                    # 读 $DSH_HOME（默认 ~/.dsh）
 *   DSH_HOME=~/.dsh node status.mjs
 *
 * 只打印引用名、hash 前缀和健康状态，不打印任何 key 明文。
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh');
const STATE_PATH = join(DSH_HOME, 'key-pool.state.json');
const CREDS_PATH = join(DSH_HOME, '.credentials.yaml');

const hash = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return undefined;
  }
}

/** 只解析顶层 `refs:` 这一段；文件由 credentials-local 写入，格式稳定。 */
function parseRefs(text) {
  const refs = new Map();
  let inRefs = false;
  for (const line of text.split('\n')) {
    if (/^refs:\s*$/.test(line)) {
      inRefs = true;
      continue;
    }
    if (inRefs && /^[A-Za-z]/.test(line)) inRefs = false;
    if (!inRefs) continue;
    const match = /^ {2}([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (match === null) continue;
    let value = match[2].trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    if (value.length > 0) refs.set(match[1], value);
  }
  return refs;
}

const pad = (text, width) => String(text) + ' '.repeat(Math.max(0, width - String(text).length));
const shortHash = (value) => (value === undefined ? '—' : hash(value));

function formatRemaining(deadUntil, now) {
  if (!deadUntil || deadUntil <= now) return '健康';
  const seconds = Math.ceil((deadUntil - now) / 1000);
  if (seconds >= 3600) return `冷却中 ${Math.floor(seconds / 3600)}h${Math.floor((seconds % 3600) / 60)}m 后恢复`;
  if (seconds >= 60) return `冷却中 ${Math.floor(seconds / 60)}m${seconds % 60}s 后恢复`;
  return `冷却中 ${seconds}s 后恢复`;
}

const state = readState();
let refs;
try {
  refs = parseRefs(readFileSync(CREDS_PATH, 'utf8'));
} catch {
  console.error(`读不到凭据文件：${CREDS_PATH}`);
  process.exit(1);
}

console.log(`DSH_HOME   ${DSH_HOME}`);

if (!state || state.version !== 2 || Object.keys(state.pools ?? {}).length === 0) {
  if (state && state.version === 1) {
    console.log('状态文件是 v1（旧版插件）；重启一次新插件会自动迁移。');
  } else {
    console.log('还没有池的运行时状态。先在 Settings → Plugins → 多 Key 池里配置，或启动一次让插件写入。');
  }
  process.exit(0);
}

const now = Date.now();
for (const [provider, pool] of Object.entries(state.pools)) {
  const cfg = pool.config ?? { targetRef: pool.targetRef ?? '', poolRefs: [], originalRef: `${pool.targetRef ?? ''}_ORIGINAL` };
  const memberRefs = [cfg.targetRef, ...(cfg.poolRefs ?? []), cfg.originalRef].filter(Boolean);
  const targetValue = refs.get(cfg.targetRef);

  console.log('');
  console.log(`== ${provider} == target=${cfg.targetRef}`);

  for (const ref of memberRefs) {
    const value = refs.get(ref);
    const isTarget = ref === cfg.targetRef;
    const mark = value === undefined ? '✗ 无值' : `✓ ${shortHash(value)}`;
    const same = !isTarget && value !== undefined && targetValue !== undefined && value === targetValue;
    console.log(`  ${pad(ref, 34)} ${mark}${same ? '  ← 与当前主 key 相同' : ''}`);
  }

  console.log('  池成员状态');
  for (const ref of [...(cfg.poolRefs ?? []), cfg.originalRef].filter(Boolean)) {
    const member = pool.members?.[ref];
    if (member === undefined) {
      console.log(`    ${pad(ref, 32)} 尚无失败记录`);
      continue;
    }
    const code = member.lastCode ? `, ${member.lastCode}` : '';
    const extra =
      member.disabled === true ? '已停用（需手动清状态）' : formatRemaining(member.deadUntil, now);
    console.log(`    ${pad(ref, 32)} ${extra}  [failures=${member.failures ?? 0}${code}]`);
  }

  if (pool.lastRotation) {
    const at = new Date(pool.lastRotation.at).toLocaleString('zh-CN', { hour12: false });
    console.log(
      `  最近一次轮换  ${at}  ${pool.lastRotation.code}  ` +
        `${pool.lastRotation.fromRef ?? '?'} → ${pool.lastRotation.toRef}`,
    );
  } else {
    console.log('  最近一次轮换  （无记录：还没轮换过，或状态来自旧版本）');
  }

  const matches = memberRefs.filter(
    (ref) => refs.has(ref) && targetValue !== undefined && refs.get(ref) === targetValue,
  );
  if (targetValue === undefined) {
    console.log('  结论：✗ 主 key 未配置');
  } else if (matches.length === 0) {
    console.log('  结论：! 当前主 key 不属于池里任何槽位（可能是手动设置的）');
  } else {
    const rotated = matches.some((ref) => ref !== cfg.originalRef);
    console.log(`  结论：✓ 当前生效的 key 来自 ${matches.join(' / ')}`);
    console.log(rotated ? '        轮换已生效过。' : '        当前用的是最初收编的那把 key。');
    if (pool.activeHash && hash(targetValue) !== pool.activeHash) {
      console.log('        注意：activeHash 与当前值不一致，主 key 可能被手动改过。');
    }
  }
}
