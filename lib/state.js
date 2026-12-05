/**
 * 状态落盘层（v2：一个文件管多个 provider 池）。
 *
 * v1（kimi 专用版）是顶层 `members`，这里会自动迁移成 `pools[<provider>]`。
 * 只存 hash 与冷却状态，**不存明文 key**；明文永远只在 DSH 凭据库里。
 */

import { mkdir, readFile, rename, writeFile, chmod } from 'node:fs/promises';
import { dirname } from 'node:path';

const VERSION = 2;

export function emptyState() {
  return { version: VERSION, pools: {}, updatedAt: 0 };
}

function migrateV1(parsed) {
  const provider = typeof parsed.provider === 'string' && parsed.provider ? parsed.provider : 'unknown';
  return {
    version: VERSION,
    updatedAt: parsed.updatedAt ?? 0,
    pools: {
      [provider]: {
        targetRef: parsed.targetRef ?? '',
        activeHash: parsed.activeHash ?? null,
        updatedAt: parsed.updatedAt ?? 0,
        lastRotation: parsed.lastRotation ?? null,
        members: parsed.members ?? {},
        migratedFromV1: true,
      },
    },
  };
}

/** 读状态；文件不存在 → 空；损坏 → 留档后重来；v1 → 自动迁移。 */
export async function loadState(path, logger = console) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyState();
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    logger.warn?.(`[key-pool] state file is corrupt, ignoring: ${path}`);
    await rename(path, `${path}.corrupt-${Date.now()}`).catch(() => {});
    return emptyState();
  }
  if (parsed?.version === VERSION && typeof parsed.pools === 'object' && parsed.pools !== null) {
    return { ...emptyState(), ...parsed, pools: parsed.pools };
  }
  if (parsed?.version === 1 && parsed.members !== undefined) {
    logger.log?.(`[key-pool] migrating v1 state (${path}) to v2`);
    return migrateV1(parsed);
  }
  return emptyState();
}

/** 原子写：temp + rename，目录 0700、文件 0600。 */
export async function saveState(path, state) {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
  await chmod(path, 0o600).catch(() => {});
}
