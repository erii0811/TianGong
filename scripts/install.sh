#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${1:-$HOME/.gemini/config/plugins/dragon-rider}"
SKIP_BUILD="${SKIP_BUILD:-0}"

if [[ "$SKIP_BUILD" != "1" && -f "$REPO_ROOT/package.json" ]]; then
  echo "[龙骑士] 正在执行构建..."
  (cd "$REPO_ROOT" && npm run build)
fi

FILES=(
  "README.md"
  "CHANGELOG.md"
  "LICENSE"
  "NOTICE-FORK.md"
  "assets/logo.svg"
  "skills/ride-dragon/SKILL.md"
  "dist/hook-dispatch.mjs"
  "dist/sidecar.mjs"
  "dist/catdragon-cli.mjs"
  "sidecars/dragon-bridge/main.mjs"
  "sidecars/dragon-bridge/sidecar.json"
  "hooks.json"
  "plugin.json"
)

for rel in "${FILES[@]}"; do
  if [[ ! -f "$REPO_ROOT/$rel" ]]; then
    echo "缺少部署文件: $REPO_ROOT/$rel" >&2
    exit 1
  fi
done

echo "[龙骑士] 正在部署至 $TARGET_DIR（与原版天工目录完全隔离）..."
mkdir -p "$TARGET_DIR/assets" "$TARGET_DIR/dist" "$TARGET_DIR/skills/ride-dragon" "$TARGET_DIR/sidecars/dragon-bridge"
old_rule="$TARGET_DIR/rules/AGENTS.md"
if [[ -f "$old_rule" && ! -L "$TARGET_DIR/rules" && ! -L "$old_rule" ]]; then
  if node -e 'process.exit(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex")==="5485ff099a217044cffd3e9a7e937eec257b37c1dc9ac6bb5f8cf126733dfebc"?0:1)' "$old_rule"; then
    rm -- "$old_rule"
  else
    echo "检测到自定义常驻规则，已保留。待命时宿主仍可能加载该文件。" >&2
  fi
fi
for rel in "${FILES[@]}"; do
  cp -f "$REPO_ROOT/$rel" "$TARGET_DIR/$rel"
done

echo "[龙骑士] 部署完成。"
