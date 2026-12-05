#!/usr/bin/env bash
# 把 @lim324/dsh-key-pool 装进某个 dsh profile（默认 web）。
#
#   ./install.sh
#   DSH_HOME=~/.dsh-demo ./install.sh
#
# 幂等：重复跑只会确保依赖和 bundle 条目存在。
set -euo pipefail

PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROFILE="${PROFILE:-web}"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
DSH_BIN="${DSH_BIN:-$(command -v dsh || true)}"
PKG_DIR="$DSH_HOME/profiles/$PROFILE"

if [[ -z "$DSH_BIN" ]]; then
  echo "找不到 dsh 命令；请把 dsh 放进 PATH，或用 DSH_BIN=/path/to/bin.js 指定" >&2
  exit 1
fi
if [[ ! -f "$PKG_DIR/package.json" ]]; then
  echo "profile 不存在：$PKG_DIR" >&2
  echo "先初始化一次，例如 'dsh --profile $PROFILE --dump-config'。" >&2
  exit 1
fi

echo "==> link 插件到 profile：$PROFILE"
"$DSH_BIN" plugin --profile "$PROFILE" add "link:$PLUGIN_DIR"

echo "==> 确保 @deepseek-ai/schemastery 可解析（host 半的 Config schema 依赖）"
mkdir -p "$PLUGIN_DIR/node_modules/@deepseek-ai"
if [ -e "$PLUGIN_DIR/node_modules/@deepseek-ai/schemastery" ]; then
  echo "    already present"
else
  SCHEMA_PATH="$(node -e 'try { console.log(require.resolve("@deepseek-ai/schemastery", { paths: [process.argv[1]] })) } catch {}' "$PKG_DIR" 2>/dev/null || true)"
  if [[ -n "$SCHEMA_PATH" ]]; then
    ln -sfn "$SCHEMA_PATH" "$PLUGIN_DIR/node_modules/@deepseek-ai/schemastery"
    echo "    linked $(basename "$(dirname "$SCHEMA_PATH")") (from profile)"
  else
    echo "!!  找不到 @deepseek-ai/schemastery；请在插件目录跑一次 'pnpm install' 再重试" >&2
  fi
fi

echo "==> 把 @lim324/dsh-key-pool 加进 dsh.profile.bundles"
python3 - "$PKG_DIR/package.json" <<'PY'
import json, sys, pathlib
path = pathlib.Path(sys.argv[1])
data = json.loads(path.read_text())
profile = data.setdefault('dsh', {}).setdefault('profile', {})
bundles = profile.setdefault('bundles', [])
name = '@lim324/dsh-key-pool'
if name not in bundles:
    bundles.append(name)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    print('    added')
else:
    print('    already present')
PY

PATCH="$PKG_DIR/cordis.patch.yml"
if [ -f "$PATCH" ] && grep -q "id: kimi-key-pool" "$PATCH"; then
  cat <<'WARN'
!!  警告：profile patch 里还有旧版（kimi 专用）的 insert 行 `id: kimi-key-pool`。
    它会在重启时和新的 `key-pool` 条目并存/冲突。请删掉那整段
    （以 `- insert:` 开头、包含 `id: kimi-key-pool` 的块），配置改到
    Settings → Plugins → 多 Key 池里填。
WARN
fi

cat <<'NEXT'

下一步：
  1) 重启 dsh web（bundle 变更需要重启）
  2) 打开 设置 → 插件 → 多 Key 池：
       - 添加 provider 池（如 kimi-coding）
       - 填 targetRef（如 KIMI_CODING_API_KEY）
       - 在 Key 槽位里粘贴 key 值（写入凭据库，不回显）
       - 保存
  3) 想用命令行确认：node status.mjs
NEXT
