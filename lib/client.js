/**
 * Client half: “多 Key 池” settings tab.
 *
 * 手写 ModuleLoader bundle（不经过 tsdown），只 require react。
 * 数据全部走基座自带的 remote：settings.describe/update + credentials.describe/set。
 */
window.__ModuleLoader__.load({
  id: '@lim324/dsh-key-pool',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    const React = require('react');
    const h = React.createElement;

    const DEFAULT_ROTATE_ON = ['QUOTA', 'QUOTA_EXCEEDED', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'AUTH', 'INVALID_CREDENTIAL'];
    const POOL_KEYS = [
      'quotaCooldownMs',
      'rateLimitCooldownMs',
      'authCooldownMs',
      'disableOnAuth',
      'preserveOriginal',
    ];

    const ZH = {
      tab: '多 Key 池',
      title: '多 Key 池',
      intro:
        '每个 provider 一个池：主 key 失败（额度/限流/鉴权）时自动换成池里下一把健康 key，并重试同一个请求。' +
        'key 明文只写进 DSH 凭据库，本页不回读。',
      provider: 'provider 路由 id',
      targetRef: 'targetRef（适配器读取的凭据引用）',
      poolRefs: '备用 key 引用（一行一个）',
      rotateOn: '触发轮换的错误码（逗号分隔）',
      cooldown: '冷却时间（毫秒）',
      quota: '额度',
      rateLimit: '限流',
      auth: '鉴权',
      disableOnAuth: '鉴权失败时永久停用该 key',
      preserveOriginal: '启动时收编主 key',
      behavior: '行为',
      keys: 'Key 槽位',
      original: '自动创建',
      configured: '已配置',
      missing: '未配置',
      newValue: '粘贴新 key（留空不改）',
      addPool: '添加 provider 池',
      remove: '删除',
      addRef: '添加备用槽位',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      dirty: '有未保存修改',
      reload: '刷新',
      empty: '还没有池。点“添加 provider 池”开始，例如 kimi-coding。',
      noRemote: '拿不到 remote 通道，设置页不可用。',
      nsMissing: '找不到本插件的设置条目（profile 里应有 id: key-pool）。',
      unwritable: '当前 profile 不允许写配置。',
      badProvider: 'provider 不能为空或重复。',
      saveFailed: '保存失败',
      loadFailed: '读取配置失败',
    };
    const EN = {
      tab: 'Key pools',
      title: 'Key pools',
      intro:
        'One pool per provider: when the active key hits a quota/rate-limit/auth failure the next healthy key is written and the request retried. Key values are write-only and land in the DSH credential store.',
      provider: 'Provider route id',
      targetRef: 'targetRef (credential ref the adapter reads)',
      poolRefs: 'Backup key refs (one per line)',
      rotateOn: 'Failure codes that rotate (comma separated)',
      cooldown: 'Cooldown (ms)',
      quota: 'Quota',
      rateLimit: 'Rate limit',
      auth: 'Auth',
      disableOnAuth: 'Disable the key permanently on auth failure',
      preserveOriginal: 'Adopt the active key at boot',
      behavior: 'Behavior',
      keys: 'Key slots',
      original: 'auto',
      configured: 'configured',
      missing: 'missing',
      newValue: 'Paste key…',
      addPool: 'Add provider pool',
      remove: 'Remove',
      addRef: 'Add backup slot',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      dirty: 'Unsaved changes',
      reload: 'Reload',
      empty: 'No pool yet. Add one, e.g. kimi-coding.',
      noRemote: 'Remote channel unavailable.',
      nsMissing: 'Settings entry not found (profile row should use id: key-pool).',
      unwritable: 'This profile does not accept config writes.',
      badProvider: 'Provider must be non-empty and unique.',
      saveFailed: 'Save failed',
      loadFailed: 'Failed to read config',
    };
    const copy = (typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')) ? ZH : EN;

    const CSS = `
      .kp-root { display: flex; flex-direction: column; gap: 14px; color: inherit; max-width: 860px; }
      .kp-root h3 { margin: 0; font-size: 16px; font-weight: 600; }
      .kp-intro { margin: 0; font-size: 12px; line-height: 18px; opacity: .72; }
      .kp-pool { border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.3)); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
      .kp-head { display: flex; align-items: center; gap: 8px; }
      .kp-head strong { font-size: 13px; }
      .kp-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
      .kp-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .kp-field > span { font-size: 11px; opacity: .7; }
      .kp-field.full { grid-column: 1 / -1; }
      .kp-input, .kp-textarea { box-sizing: border-box; min-width: 0; width: 100%; font: inherit; color: inherit; background: var(--dsw-alias-bg-layer-1, transparent); border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.3)); border-radius: 6px; padding: 6px 8px; font-size: 12px; }
      .kp-input::-webkit-outer-spin-button, .kp-input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
      .kp-textarea { min-height: 54px; resize: vertical; font-family: var(--ds-font-family-code, monospace); }
      .kp-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .kp-check-row { display: flex; flex-wrap: wrap; gap: 10px 22px; }
      .kp-check { display: flex; align-items: flex-start; gap: 7px; font-size: 11px; line-height: 16px; opacity: .8; cursor: pointer; }
      .kp-check input { margin: 1px 0 0; flex: none; }
      .kp-refs-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .kp-icon { width: 26px; height: 26px; display: inline-flex; align-items: center; justify-content: center; padding: 0; font-size: 12px; line-height: 1; }
      .kp-icon:disabled { opacity: .3; }
      .kp-cooldowns { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; max-width: 460px; }
      .kp-cc { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
      .kp-cc > span { font-size: 10px; opacity: .6; }
      .kp-cc > input { width: 100%; min-width: 0; }
      .kp-refs { display: flex; flex-direction: column; gap: 6px; }
      .kp-ref { display: grid; grid-template-columns: minmax(0, 1.5fr) 96px minmax(0, 1fr) 30px; gap: 8px; align-items: center; font-size: 12px; }
      .kp-tag { font-size: 11px; opacity: .75; white-space: nowrap; }
      .kp-ref code { font-family: var(--ds-font-family-code, monospace); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .kp-btn { font: inherit; font-size: 12px; cursor: pointer; color: inherit; background: transparent; border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.35)); border-radius: 6px; padding: 5px 10px; }
      .kp-btn.primary { background: var(--dsw-alias-state-business-primary, #4b6fff); border-color: transparent; color: #fff; }
      .kp-btn:disabled { opacity: .45; cursor: default; }
      .kp-note { font-size: 11px; opacity: .6; }
      .kp-error { color: var(--dsw-alias-state-error-primary, #d33); font-size: 12px; margin: 0; }
      .kp-bar { display: flex; align-items: center; gap: 10px; }
    `;

    function injectCss() {
      if (typeof document === 'undefined') return () => {};
      const tagId = 'lim324-key-pool-css';
      if (document.querySelector(`style[data-plugin-css="${tagId}"]`) !== null) return () => {};
      const tag = document.createElement('style');
      tag.dataset.pluginCss = tagId;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => tag.remove();
    }

    const clone = (value) => JSON.parse(JSON.stringify(value));
    const refsOf = (pool) => {
      const list = [];
      const target = String(pool.targetRef || '').trim();
      if (target) list.push(target);
      for (const ref of pool.poolRefs || []) if (ref && !list.includes(ref)) list.push(ref);
      if (target) list.push(`${target}_ORIGINAL`);
      return list;
    };

    class KeyPoolController {
      constructor(remote) {
        this.remote = remote;
        this.ns = null;
        this.revision = 0;
        this.writable = false;
        this.pools = [];
        this.saved = [];
        this.presence = {};
        this.drafts = {};
        this.saving = false;
        this.error = null;
        this.savedNotice = false;
        this.listeners = new Set();
        this.state = { loading: true };
        this.refresh();
      }

      subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      }

      publish() {
        this.state = {
          loading: false,
          pools: this.pools,
          saved: this.saved,
          presence: this.presence,
          drafts: this.drafts,
          saving: this.saving,
          writable: this.writable,
          error: this.error,
          savedNotice: this.savedNotice,
          dirty: JSON.stringify(this.pools) !== JSON.stringify(this.saved),
        };
        for (const listener of this.listeners) listener();
      }

      findNamespace(described) {
        if (!described) return undefined;
        const namespaces = described.namespaces ?? [];
        return (
          namespaces.find((entry) => entry.ns === 'key-pool') ??
          namespaces.find((entry) => entry.value && typeof entry.value.pools === 'object')
        );
      }

      fromWire(pools, previous) {
        const list = [];
        for (const [provider, raw] of Object.entries(pools ?? {})) {
          list.push({
            provider,
            targetRef: String(raw.targetRef ?? ''),
            poolRefs: Array.isArray(raw.poolRefs) ? [...raw.poolRefs] : [],
            rotateOn: Array.isArray(raw.rotateOn) ? [...raw.rotateOn] : [...DEFAULT_ROTATE_ON],
            quotaCooldownMs: raw.quotaCooldownMs ?? 18000000,
            rateLimitCooldownMs: raw.rateLimitCooldownMs ?? 300000,
            authCooldownMs: raw.authCooldownMs ?? 86400000,
            disableOnAuth: raw.disableOnAuth === true,
            preserveOriginal: raw.preserveOriginal !== false,
            _key: previous?.length ? `${provider}:${Math.random()}` : `${provider}:${Math.random()}`,
          });
        }
        return list;
      }

      toWire() {
        const pools = {};
        for (const pool of this.pools) {
          const provider = String(pool.provider || '').trim();
          if (!provider) continue;
          pools[provider] = {
            targetRef: String(pool.targetRef || '').trim(),
            poolRefs: (pool.poolRefs || []).map((ref) => String(ref).trim()).filter(Boolean),
            rotateOn: (pool.rotateOn || []).map(String).filter(Boolean),
            quotaCooldownMs: Number(pool.quotaCooldownMs) || 0,
            rateLimitCooldownMs: Number(pool.rateLimitCooldownMs) || 0,
            authCooldownMs: Number(pool.authCooldownMs) || 0,
            disableOnAuth: pool.disableOnAuth === true,
            preserveOriginal: pool.preserveOriginal !== false,
          };
        }
        return pools;
      }

      async refresh() {
        this.error = null;
        try {
          const described = await this.remote.settings.describe();
          if (!described.ok) throw new Error(described.error?.message ?? copy.loadFailed);
          const namespace = this.findNamespace(described.value);
          if (!namespace) throw new Error(copy.nsMissing);
          this.ns = namespace.ns;
          this.revision = namespace.revision;
          this.writable = described.value.writable !== false && namespace.applies === 'live';
          const next = this.fromWire(namespace.value?.pools ?? {});
          // 保留未保存的草稿（避免刷新吞掉用户输入）
          this.pools = next;
          this.saved = clone(next);
          await this.loadPresence();
          this.publish();
        } catch (error) {
          this.error = error?.message ?? String(error);
          this.publish();
        }
      }

      async loadPresence() {
        const refs = new Set();
        for (const pool of this.pools) for (const ref of refsOf(pool)) refs.add(ref);
        if (refs.size === 0) {
          this.presence = {};
          return;
        }
        try {
          const response = await this.remote.credentials.describe([...refs]);
          this.presence = response.ok ? response.value ?? {} : {};
        } catch {
          this.presence = {};
        }
      }

      touch() {
        this.savedNotice = false;
        this.publish();
      }

      updatePool(index, field, value) {
        this.pools[index][field] = value;
        if (field === 'targetRef') {
          this.pools[index].poolRefs = (this.pools[index].poolRefs || []).filter(
            (ref) => String(ref).trim() !== String(value).trim(),
          );
          this.loadPresence();
        }
        this.touch();
      }

      addPool() {
        this.pools.push({
          provider: '',
          targetRef: '',
          poolRefs: [],
          rotateOn: [...DEFAULT_ROTATE_ON],
          quotaCooldownMs: 18000000,
          rateLimitCooldownMs: 300000,
          authCooldownMs: 86400000,
          disableOnAuth: false,
          preserveOriginal: true,
          _key: `new:${Math.random()}`,
        });
        this.touch();
      }

      removePool(index) {
        this.pools.splice(index, 1);
        this.touch();
      }

      addRef(index) {
        const pool = this.pools[index];
        const base = String(pool.targetRef || '').trim() || 'KEY';
        let n = 2;
        while ((pool.poolRefs || []).includes(`${base}_${n}`) || `${base}_${n}` === base) n += 1;
        pool.poolRefs = [...(pool.poolRefs || []), `${base}_${n}`];
        this.loadPresence();
        this.touch();
      }

      removeRef(index, refIndex) {
        this.pools[index].poolRefs.splice(refIndex, 1);
        this.loadPresence();
        this.touch();
      }

      setDraft(ref, value) {
        this.drafts[ref] = value;
        this.touch();
      }

      async save() {
        if (this.saving) return;
        const providers = new Set();
        for (const pool of this.pools) {
          const provider = String(pool.provider || '').trim();
          if (!provider) {
            this.error = copy.badProvider;
            this.publish();
            return;
          }
          if (providers.has(provider)) {
            this.error = copy.badProvider;
            this.publish();
            return;
          }
          providers.add(provider);
        }
        this.saving = true;
        this.error = null;
        this.publish();
        try {
          for (const [ref, value] of Object.entries(this.drafts)) {
            const trimmed = String(value ?? '').trim();
            if (!trimmed) continue;
            const written = await this.remote.credentials.set(ref, trimmed);
            if (!written.ok) throw new Error(`${ref}: ${written.error?.message ?? copy.saveFailed}`);
            this.drafts[ref] = '';
          }
          const updated = await this.remote.settings.update(this.ns, { pools: this.toWire() }, this.revision);
          if (!updated.ok) throw new Error(updated.error?.message ?? copy.saveFailed);
          this.revision = updated.value?.revision ?? this.revision;
          this.saved = clone(this.pools);
          this.savedNotice = true;
          await this.loadPresence();
        } catch (error) {
          this.error = error?.message ?? String(error);
        } finally {
          this.saving = false;
          this.publish();
        }
      }
    }

    function Field(props) {
      return h(
        'label',
        { className: `kp-field${props.full ? ' full' : ''}` },
        h('span', null, props.label),
        props.children,
      );
    }

    function KeyPoolTab() {
      const [controller] = React.useState(() => new KeyPoolController(remote));
      const [, force] = React.useReducer((n) => n + 1, 0);
      React.useEffect(() => controller.subscribe(force), [controller]);
      React.useEffect(() => controller.refresh(), [controller]);
      const state = controller.state;

      if (state.loading) return h('div', { className: 'kp-root' }, h('p', { className: 'kp-note' }, '…'));
      if (state.error && state.pools.length === 0 && !state.writable) {
        return h('div', { className: 'kp-root' }, h('p', { className: 'kp-error' }, state.error));
      }

      const pools = state.pools ?? [];
      const head = h(
        'div',
        null,
        h('h3', null, copy.title),
        h('p', { className: 'kp-intro' }, copy.intro),
      );

      const rows = pools.map((pool, index) => {
        const refs = refsOf(pool);
        return h(
          'section',
          { className: 'kp-pool', key: pool._key ?? `${pool.provider}:${index}` },
          h(
            'div',
            { className: 'kp-head' },
            h('strong', null, pool.provider || `#${index + 1}`),
            h('span', { className: 'kp-note' }, refs.length ? `${refs.length} keys` : ''),
            h('span', { style: { flex: 1 } }),
            h(
              'button',
              { type: 'button', className: 'kp-btn', onClick: () => controller.removePool(index) },
              copy.remove,
            ),
          ),
          h(
            'div',
            { className: 'kp-grid' },
            h(
              Field,
              { label: copy.provider },
              h('input', {
                className: 'kp-input',
                value: pool.provider,
                onChange: (event) => controller.updatePool(index, 'provider', event.target.value),
                placeholder: 'kimi-coding',
              }),
            ),
            h(
              Field,
              { label: copy.targetRef },
              h('input', {
                className: 'kp-input',
                value: pool.targetRef,
                onChange: (event) => controller.updatePool(index, 'targetRef', event.target.value),
                placeholder: 'KIMI_CODING_API_KEY',
              }),
            ),
            h(
              Field,
              { label: copy.rotateOn, full: true },
              h('input', {
                className: 'kp-input',
                value: (pool.rotateOn || []).join(', '),
                onChange: (event) =>
                  controller.updatePool(
                    index,
                    'rotateOn',
                    event.target.value.split(',').map((code) => code.trim()).filter(Boolean),
                  ),
              }),
            ),
            h(
              Field,
              { label: copy.cooldown, full: true },
              h(
                'div',
                { className: 'kp-cooldowns' },
                ...['quotaCooldownMs', 'rateLimitCooldownMs', 'authCooldownMs'].map((field, position) =>
                  h(
                    'label',
                    { className: 'kp-cc', key: field },
                    h('span', null, [copy.quota, copy.rateLimit, copy.auth][position]),
                    h('input', {
                      className: 'kp-input',
                      type: 'number',
                      min: '0',
                      value: pool[field],
                      onChange: (event) => controller.updatePool(index, field, Number(event.target.value)),
                    }),
                  ),
                ),
              ),
            ),
            h(
              Field,
              { label: copy.behavior, full: true },
              h(
                'div',
                { className: 'kp-check-row' },
                h(
                  'label',
                  { className: 'kp-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: pool.disableOnAuth === true,
                    onChange: (event) => controller.updatePool(index, 'disableOnAuth', event.target.checked),
                  }),
                  h('span', null, copy.disableOnAuth),
                ),
                h(
                  'label',
                  { className: 'kp-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: pool.preserveOriginal !== false,
                    onChange: (event) => controller.updatePool(index, 'preserveOriginal', event.target.checked),
                  }),
                  h('span', null, copy.preserveOriginal),
                ),
              ),
            ),
          ),
          h(
            'div',
            { className: 'kp-refs' },
            h(
              'div',
              { className: 'kp-refs-head' },
              h('span', { className: 'kp-note' }, copy.keys),
              h(
                'button',
                { type: 'button', className: 'kp-btn', onClick: () => controller.addRef(index) },
                copy.addRef,
              ),
            ),
            refs.map((ref) => {
              const presence = state.presence?.[ref];
              const original = pool.targetRef && ref === `${pool.targetRef}_ORIGINAL`;
              return h(
                'div',
                { className: 'kp-ref', key: ref },
                h('code', { className: 'kp-note', title: ref }, ref),
                h(
                  'span',
                  { className: 'kp-tag' },
                  `${presence?.configured ? copy.configured : copy.missing}${original ? ` · ${copy.original}` : ''}`,
                ),
                original
                  ? h('span', { className: 'kp-note' }, '—')
                  : h('input', {
                      className: 'kp-input',
                      type: 'password',
                      autoComplete: 'off',
                      placeholder: copy.newValue,
                      value: state.drafts?.[ref] ?? '',
                      onChange: (event) => controller.setDraft(ref, event.target.value),
                    }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'kp-icon kp-btn',
                    title: original ? 'auto-managed' : 'remove',
                    'aria-label': original ? 'auto-managed' : 'remove',
                    disabled: original || !(pool.poolRefs || []).includes(ref),
                    onClick: () => controller.removeRef(index, (pool.poolRefs || []).indexOf(ref)),
                  },
                  '✕',
                ),
              );
            }),
          ),
        );
      });

      return h(
        'div',
        { className: 'kp-root' },
        head,
        pools.length === 0 ? h('p', { className: 'kp-note' }, copy.empty) : null,
        ...rows,
        h(
          'div',
          { className: 'kp-bar' },
          h('button', { type: 'button', className: 'kp-btn', onClick: () => controller.addPool() }, copy.addPool),
          h(
            'button',
            {
              type: 'button',
              className: 'kp-btn primary',
              disabled: state.saving || !state.dirty || !state.writable,
              onClick: () => controller.save(),
            },
            state.saving ? copy.saving : copy.save,
          ),
          h(
            'button',
            { type: 'button', className: 'kp-btn', onClick: () => controller.refresh() },
            copy.reload,
          ),
          state.savedNotice ? h('span', { className: 'kp-note' }, copy.saved) : null,
          state.dirty ? h('span', { className: 'kp-note' }, copy.dirty) : null,
          !state.writable ? h('span', { className: 'kp-note' }, copy.unwritable) : null,
        ),
        state.error ? h('p', { className: 'kp-error' }, `${copy.saveFailed}: ${state.error}`) : null,
      );
    }

    let remote;
    const inject = ['slots', 'remote', 'remote.settings', 'remote.credentials'];

    function apply(ctx) {
      remote = ctx.get('remote');
      if (!remote) return;
      ctx.effect(() => injectCss(), 'key-pool css');
      ctx.slots.inject('settings.plugins.tab', () =>
        ctx.slots.register(
          { name: 'settings.plugins.tab', id: 'key-pool', order: 30, label: 'Key pools' },
          KeyPoolTab,
        ),
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
