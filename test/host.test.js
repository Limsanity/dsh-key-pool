import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply, normalizePools } from '../lib/index.js';
import { hashKey } from '../lib/pool.js';

const PROVIDER = 'kimi-coding';
const TARGET = 'KIMI_CODING_API_KEY';
const ORIGINAL = 'KIMI_CODING_API_KEY_ORIGINAL';

function makeCtx(values) {
  const listeners = new Map();
  const effects = [];
  return {
    values,
    listeners,
    credentials: {
      resolve: async (ref) =>
        values.has(ref) ? { value: values.get(ref), source: 'file' } : undefined,
      set: async (ref, value) => {
        if (!value) throw new Error('empty value');
        values.set(ref, value);
      },
      unset: async (ref) => values.delete(ref),
    },
    on: (event, fn) => {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
    effect: (fn) => {
      effects.push(fn());
      return () => {};
    },
    emit: () => {},
    logger: { warn: () => {}, info: () => {}, error: () => {}, log: () => {} },
    get: () => undefined,
  };
}

async function boot(t, { values, pools, statePath }) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});

  const dir = await mkdtemp(join(tmpdir(), 'key-pool-'));
  const ctx = makeCtx(new Map(Object.entries(values)));
  const instance = apply(ctx, {
    statePath: statePath ?? join(dir, 'state.json'),
    pools,
  });
  await instance.ready;
  const handler = ctx.listeners.get('agent/request-error');
  assert.equal(typeof handler, 'function', 'listener should be registered');
  return { ctx, dir, instance, handler, statePath: statePath ?? join(dir, 'state.json') };
}

function poolConfig(extra = {}) {
  return {
    [PROVIDER]: {
      targetRef: TARGET,
      poolRefs: ['KIMI_CODING_API_KEY_2', 'KIMI_CODING_API_KEY_3'],
      ...extra,
    },
  };
}

function surface(handler, code = 'QUOTA', { turn = 1, step = 1, provider = PROVIDER } = {}) {
  let nextCalls = 0;
  const next = () => {
    nextCalls += 1;
    return undefined;
  };
  const payload = {
    turn,
    step,
    provider,
    failure: { code, message: `boom ${code}` },
  };
  return {
    run: () => handler(payload, next),
    nextCalls: () => nextCalls,
  };
}

test('轮换：第一次失败换到池里下一把并返回 retry，主 key 被收编', async (t) => {
  const { ctx, handler } = await boot(t, {
    values: { [TARGET]: 'sk-a', KIMI_CODING_API_KEY_2: 'sk-b', KIMI_CODING_API_KEY_3: 'sk-c' },
    pools: poolConfig(),
  });

  assert.equal(ctx.values.get(ORIGINAL), 'sk-a', '启动时收编原 key');

  const call = surface(handler);
  assert.deepEqual(await call.run(), { kind: 'retry' });
  assert.equal(ctx.values.get(TARGET), 'sk-b');
  assert.equal(call.nextCalls(), 0);
});

test('连续失败：按顺序走完池子，全部冷却后交还下游', async (t) => {
  const { ctx, handler } = await boot(t, {
    values: { [TARGET]: 'sk-a', KIMI_CODING_API_KEY_2: 'sk-b', KIMI_CODING_API_KEY_3: 'sk-c' },
    pools: poolConfig(),
  });

  assert.deepEqual(await surface(handler).run(), { kind: 'retry' });
  assert.equal(ctx.values.get(TARGET), 'sk-b');
  assert.deepEqual(await surface(handler).run(), { kind: 'retry' });
  assert.equal(ctx.values.get(TARGET), 'sk-c');

  const third = surface(handler);
  assert.equal(await third.run(), undefined);
  assert.equal(third.nextCalls(), 1);
  assert.equal(ctx.values.get(TARGET), 'sk-c');
});

test('同一 turn/step 的轮换次数有上限', async (t) => {
  const { ctx, handler } = await boot(t, {
    values: { [TARGET]: 'sk-a', KIMI_CODING_API_KEY_2: 'sk-b' },
    pools: poolConfig({ poolRefs: ['KIMI_CODING_API_KEY_2'], quotaCooldownMs: 0 }),
  });

  assert.deepEqual(await surface(handler).run(), { kind: 'retry' });
  assert.deepEqual(await surface(handler).run(), { kind: 'retry' });

  const third = surface(handler);
  assert.equal(await third.run(), undefined);
  assert.equal(third.nextCalls(), 1);
});

test('冷却到期后可以回到之前用过的 key', async (t) => {
  const { ctx, handler, statePath } = await boot(t, {
    values: { [TARGET]: 'sk-a', KIMI_CODING_API_KEY_2: 'sk-b', KIMI_CODING_API_KEY_3: 'sk-c' },
    pools: poolConfig(),
  });

  await surface(handler).run();
  assert.equal(ctx.values.get(TARGET), 'sk-b');

  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const member of Object.values(state.pools[PROVIDER].members)) member.deadUntil = 0;
  await writeFile(statePath, JSON.stringify(state));

  await surface(handler, 'QUOTA', { step: 2 }).run();
  assert.equal(ctx.values.get(TARGET), 'sk-c');
  await surface(handler, 'QUOTA', { step: 3 }).run();
  assert.equal(ctx.values.get(TARGET), 'sk-a');
});

test('重启后不从头再来：当前 key 健康则保持不变', async (t) => {
  const values = { [TARGET]: 'sk-a', KIMI_CODING_API_KEY_2: 'sk-b', KIMI_CODING_API_KEY_3: 'sk-c' };
  const pools = poolConfig();

  const first = await boot(t, { values, pools });
  await surface(first.handler).run();
  assert.equal(first.ctx.values.get(TARGET), 'sk-b');

  const second = makeCtx(first.ctx.values);
  const restarted = apply(second, { statePath: first.statePath, pools });
  await restarted.ready;
  assert.equal(second.values.get(TARGET), 'sk-b');
});

test('启动自愈：重启时当前 key 已冷却，直接换成健康 key', async (t) => {
  const values = { [TARGET]: 'sk-a', KIMI_CODING_API_KEY_2: 'sk-b', KIMI_CODING_API_KEY_3: 'sk-c' };
  const pools = poolConfig();

  const first = await boot(t, { values, pools });
  await surface(first.handler).run();
  assert.equal(first.ctx.values.get(TARGET), 'sk-b');

  const state = JSON.parse(await readFile(first.statePath, 'utf8'));
  const member = state.pools[PROVIDER].members.KIMI_CODING_API_KEY_2;
  member.deadUntil = Date.now() + 60_000;
  member.lastCode = 'QUOTA';
  await writeFile(first.statePath, JSON.stringify(state));

  const second = makeCtx(first.ctx.values);
  const restarted = apply(second, { statePath: first.statePath, pools });
  await restarted.ready;
  assert.equal(second.values.get(TARGET), 'sk-c');
});

test('非本插件 provider / 错误码 / 已中断的请求都不接管', async (t) => {
  const { handler } = await boot(t, {
    values: { [TARGET]: 'sk-a', KIMI_CODING_API_KEY_2: 'sk-b' },
    pools: poolConfig({ poolRefs: ['KIMI_CODING_API_KEY_2'] }),
  });

  let nextCalls = 0;
  const next = () => {
    nextCalls += 1;
    return undefined;
  };
  await handler({ turn: 1, step: 1, provider: 'other-provider', failure: { code: 'QUOTA' } }, next);
  await handler({ turn: 1, step: 1, provider: PROVIDER, failure: { code: 'NETWORK' } }, next);
  await handler(
    { turn: 1, step: 1, provider: PROVIDER, failure: { code: 'QUOTA' }, signal: { aborted: true } },
    next,
  );
  assert.equal(nextCalls, 3);
});

test('AUTH + disableOnAuth：被吊销的 key 不会在冷却后复活', async (t) => {
  const { ctx, handler, statePath } = await boot(t, {
    values: { [TARGET]: 'sk-a', KIMI_CODING_API_KEY_2: 'sk-b' },
    pools: poolConfig({
      poolRefs: ['KIMI_CODING_API_KEY_2'],
      disableOnAuth: true,
      authCooldownMs: 0,
    }),
  });

  await surface(handler, 'AUTH').run();
  assert.equal(ctx.values.get(TARGET), 'sk-b');

  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(state.pools[PROVIDER].members[ORIGINAL].disabled, true);

  const again = surface(handler, 'AUTH', { step: 2 });
  assert.equal(await again.run(), undefined);
  assert.equal(again.nextCalls(), 1);
});

test('并发失败被串行化，不会互相覆盖', async (t) => {
  const { ctx, handler } = await boot(t, {
    values: { [TARGET]: 'sk-a', KIMI_CODING_API_KEY_2: 'sk-b', KIMI_CODING_API_KEY_3: 'sk-c' },
    pools: poolConfig(),
  });

  const [one, two] = await Promise.all([
    surface(handler, 'QUOTA', { turn: 1, step: 1 }).run(),
    surface(handler, 'QUOTA', { turn: 1, step: 1 }).run(),
  ]);
  assert.deepEqual(one, { kind: 'retry' });
  assert.deepEqual(two, { kind: 'retry' });
  assert.equal(ctx.values.get(TARGET), 'sk-c');
});

test('多 provider 互相隔离：一个池失败不影响另一个池', async (t) => {
  const { ctx, handler } = await boot(t, {
    values: {
      [TARGET]: 'sk-a',
      KIMI_CODING_API_KEY_2: 'sk-b',
      DEEPSEEK_API_KEY: 'ds-a',
      DEEPSEEK_API_KEY_2: 'ds-b',
    },
    pools: {
      [PROVIDER]: { targetRef: TARGET, poolRefs: ['KIMI_CODING_API_KEY_2'] },
      'deepseek-official': { targetRef: 'DEEPSEEK_API_KEY', poolRefs: ['DEEPSEEK_API_KEY_2'] },
    },
  });

  assert.deepEqual(await surface(handler, 'QUOTA', { provider: PROVIDER }).run(), { kind: 'retry' });
  assert.equal(ctx.values.get(TARGET), 'sk-b');
  assert.equal(ctx.values.get('DEEPSEEK_API_KEY'), 'ds-a', '别的池不应被改动');

  assert.deepEqual(
    await surface(handler, 'QUOTA', { provider: 'deepseek-official' }).run(),
    { kind: 'retry' },
  );
  assert.equal(ctx.values.get('DEEPSEEK_API_KEY'), 'ds-b');
  assert.equal(ctx.values.get(TARGET), 'sk-b');
});

test('normalizePools：跳过没填 targetRef 的池，去重并排除 targetRef 自身', () => {
  const pools = normalizePools({
    a: { targetRef: 'A_KEY', poolRefs: ['A_KEY', 'A_KEY_2', 'A_KEY_2', ''] },
    b: { poolRefs: ['B_KEY_2'] },
  });
  assert.deepEqual([...pools.keys()], ['a']);
  assert.deepEqual(pools.get('a').poolRefs, ['A_KEY_2']);
  assert.equal(pools.get('a').originalRef, 'A_KEY_ORIGINAL');
});

test('状态文件：v2 结构、记录配置快照与最近轮换、不含明文', async (t) => {
  const { handler, statePath } = await boot(t, {
    values: { [TARGET]: 'sk-a', KIMI_CODING_API_KEY_2: 'sk-b' },
    pools: poolConfig({ poolRefs: ['KIMI_CODING_API_KEY_2'] }),
  });
  await surface(handler).run();

  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(state.version, 2);
  assert.equal(state.pools[PROVIDER].config.targetRef, TARGET);
  assert.equal(state.pools[PROVIDER].lastRotation.toRef, 'KIMI_CODING_API_KEY_2');
  assert.equal(JSON.stringify(state).includes('sk-a'), false);
  assert.equal(JSON.stringify(state).includes('sk-b'), false);
});

test('v1 状态文件自动迁移到 v2', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'key-pool-'));
  const statePath = join(dir, 'state.json');
  await writeFile(
    statePath,
    JSON.stringify({
      version: 1,
      provider: PROVIDER,
      targetRef: TARGET,
      activeHash: null,
      updatedAt: 1,
      members: { [ORIGINAL]: { hash: hashKey('sk-a'), deadUntil: 0, disabled: false, failures: 2 } },
    }),
  );

  const { handler, ctx } = await boot(t, {
    values: { [TARGET]: 'sk-a', KIMI_CODING_API_KEY_2: 'sk-b' },
    pools: poolConfig({ poolRefs: ['KIMI_CODING_API_KEY_2'] }),
    statePath,
  });

  const migrated = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(migrated.version, 2);
  assert.equal(migrated.pools[PROVIDER].members[ORIGINAL].failures, 2, '旧健康记录应保留');

  await surface(handler).run();
  assert.equal(ctx.values.get(TARGET), 'sk-b');
});

test('提前存在的 ORIGINAL 不会被新主 key 覆盖', async (t) => {
  const { ctx } = await boot(t, {
    values: { [TARGET]: 'sk-new', [ORIGINAL]: 'sk-old' },
    pools: poolConfig({ poolRefs: [] }),
  });
  assert.equal(ctx.values.get(ORIGINAL), 'sk-old');
});
