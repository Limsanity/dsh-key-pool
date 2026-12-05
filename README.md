# @lim324/dsh-key-pool

DeepSeek Harness（dsh）插件：**多 provider 的 API key 池**。某个 provider 的当前 key 额度耗尽 / 被限流 / 鉴权失败时，自动把池里下一把健康 key 写进适配器读取的凭据引用，并重试同一个请求。

- 一个实例管多个 provider（`pools` 字典，键是 pi-ai 路由 id）；
- 配置在 **设置 → 插件 → 多 Key 池** 里改，保存后**立即生效**（volatile 字段，无需重启）；
- key 值在同一个卡片里粘贴，写进 DSH 凭据库，**不回读、不回显**；
- host 半只依赖核心同款的 `@deepseek-ai/schemastery`（Config schema）；client 半是手写 bundle，不跑构建。

在 dsh `0.2.1-rc.2` 上实测（host 启动、设置页渲染、保存、二次启动都验证过）。

![设置页里的 Key pools](docs/settings-tab.png)

## 安装

```sh
git clone https://github.com/Limsanity/dsh-key-pool.git
cd dsh-key-pool
./install.sh
```

`install.sh` 做三件事：把包 link 进 profile、加进 `dsh.profile.bundles`、确保 `@deepseek-ai/schemastery` 可解析。然后重启 `dsh web`。

手动等价步骤：

```sh
dsh plugin --profile web add "link:$PWD"
# 把 '@lim324/dsh-key-pool' 加进 profile package.json 的 dsh.profile.bundles
```

> 开发时用 `link:` 安装，pnpm 不会安装插件自己的依赖，所以 host 半需要的 `@deepseek-ai/schemastery` 由 `install.sh` 从 profile 里 symlink 过来；也可以直接在本目录 `pnpm install`。

插件以 **bundle** 形态挂载：它自带的 `cordis.patch.yml` 插入一条 `id: key-pool` 的空配置，设置页的写入会作为同 id 的覆盖行合并进去。

## 在哪里配置（带图）

![点击路径](docs/where-to-find.gif)

1. 左下角 **Settings**（⌘,）
2. 左侧 **Built-in plugins**
3. 顶部 tab **Key pools**
4. 在面板里配置（见下）

对应静态图：[1](docs/walkthrough-1-settings.png) · [2](docs/walkthrough-2-builtin-plugins.png) · [3](docs/walkthrough-3-key-pools-tab.png) · [4](docs/walkthrough-4-configure.png)

## 界面用法

设置 → 插件 → **多 Key 池**：

| 字段 | 说明 |
|---|---|
| provider 路由 id | 必须和 pi-ai 里那个 provider 的键一致，如 `kimi-coding`、`deepseek-official` |
| targetRef | 适配器真正读取的凭据引用，如 `KIMI_CODING_API_KEY` |
| 备用 key 引用 | 每个引用一行，如 `KIMI_CODING_API_KEY_2`；值在下面槽位里填 |
| 触发码 | 默认 `QUOTA, QUOTA_EXCEEDED, ACCOUNT_QUOTA, RATE_LIMIT, AUTH, INVALID_CREDENTIAL` |
| 冷却 | 额度 5h / 限流 5min / 鉴权 24h（毫秒） |
| 鉴权失败时永久停用 | 打开后该 key 需要手动清状态才恢复 |
| 启动时收编主 key | 把 targetRef 当前值复制到 `<targetRef>_ORIGINAL`，让它留在轮换里 |

**Key 槽位**：每行是「引用名 + 已配置/未配置 + 输入框」。粘贴新值保存即写入凭据库；留空表示不改。`<targetRef>_ORIGINAL` 是插件自动维护的，不提供输入框。

保存做的事：先 `credentials.set()` 写入新 key 值，再 `settings.update()` 把整个 `pools` 写进 profile 的 `cordis.patch.yml`（同 id 覆盖行，原地更新）。

## 配置长什么样

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: key-pool
  config:
    pools:
      kimi-coding:
        targetRef: KIMI_CODING_API_KEY
        poolRefs: [KIMI_CODING_API_KEY_2, KIMI_CODING_API_KEY_3]
        rotateOn: [QUOTA, QUOTA_EXCEEDED, ACCOUNT_QUOTA, RATE_LIMIT, AUTH, INVALID_CREDENTIAL]
        quotaCooldownMs: 18000000
        rateLimitCooldownMs: 300000
        authCooldownMs: 86400000
        disableOnAuth: false
        preserveOriginal: true
      deepseek-official:
        targetRef: DEEPSEEK_API_KEY
        poolRefs: [DEEPSEEK_API_KEY_2]
```

不想用界面时，直接手写这段也一样（重启一次生效；界面保存过就可以热生效）。

## 工作方式

```
agent/request-error（provider + failure.code）
  ├─ 其他 provider / 不在 rotateOn → next()，完全不管
  └─ 命中 → 给当前 key 上冷却 → 从该池里选下一把健康 key
       → credentials.set(targetRef, 下一把的值) → 返回 { kind: 'retry' }
            → loop 重开请求；适配器每次 stream() 重新解析 apiKeyEnv，于是用上新 key
```

- **每池独立状态**：`$DSH_HOME/key-pool.state.json`（v2：`pools[<provider>]`），一份进程共享；只存 hash 与冷却，不存明文。旧版 v1 状态会自动迁移。
- **volatile 配置**：每次失败都重新读 `config.pools.get()`，所以在设置页改完不需要重启。
- **启动自愈**：某池当前 key 在状态里已死，启动阶段直接换成健康 key。
- **安全阀**：同一 `(provider, turn, step)` 最多轮换「池大小」次，用尽后把错误交还给 dsh。
- **`QUOTA`/`AUTH` 立即轮换**：它们不在 `dsh-llm-retry` 默认重试码里；`RATE_LIMIT` 会先被内置重试吃掉几轮退避，耗尽后才轮到轮换。
- **日志**：`[key-pool] [kimi-coding] rotated KIMI_CODING_API_KEY_ORIGINAL → KIMI_CODING_API_KEY_2 (QUOTA, cooldown 18000s)`，只打引用名。

## 已知边界

1. 只有「还没吐第一个 token」的失败能真无感；流到中途失败，最多换 key 后把错误抛给上层。
2. 轮换不产生额度：全池耗尽就正常报错。
3. 429 会先被 `dsh-llm-retry` 吃默认 5 次退避；嫌慢就调小该 provider 的 `retryPolicy.maxRetries`，或从 `retryableCodes` 去掉 `RATE_LIMIT`。
4. 引用名必须和凭据库一致；不一致时启动日志会点名 `missing credential refs`。
5. 同一个 `DSH_HOME` 不要跑两个 dsh 实例（状态文件会互相覆盖）。
6. 客户端 bundle 对核心版本敏感：本包在 `0.2.1-rc.2` 的 slot/remote 契约上验证；升级 dsh 大版本后如果设置页空掉，先看「设置 → 插件」里的加载错误，再跑一次 `dsh --profile web --dump-config`。

## 命令行诊断

```sh
node status.mjs
# 输出每个池：引用解析、当前生效的 key 来自哪个槽、冷却/停用状态、最近一次轮换
```

## 测试

```sh
node --test
```

14 个 host 用例：轮换顺序、冷却到期、重启保持、启动自愈、多 provider 隔离、AUTH 停用、并发串行化、v1 状态迁移、状态不含明文、配置规范化等。

## 卸载

```sh
dsh plugin --profile web remove @lim324/dsh-key-pool
# 从 profile package.json 的 dsh.profile.bundles 删掉它
# 可选：删掉 cordis.patch.yml 里的 `- id: key-pool` 覆盖行
# 可选：rm ~/.dsh/key-pool.state.json
```

卸载不会动凭据库里的 key（包括 `*_ORIGINAL`）。

## 和 `@m1khal3v/dsh-llm-key-rotation` 的区别

| | m1khal3v | 本插件 |
|---|---|---|
| dsh 版本 | `>=0.2.1-rc.5` | `0.2.1-rc.2` 起 |
| provider | 每个实例一个 | 一个实例多池 |
| 配置入口 | 自带卡片 | 自带卡片（同一个设置页 tab） |
| 主 key | 第一次轮换即丢弃 | 收编进 `_ORIGINAL` 继续参与轮换 |
| 健康度 | 线性走 + 300s 窗口 | 每 key 独立冷却/停用，落盘 |
| 重启 | 游标归零 | 游标/冷却恢复，启动自愈 |
