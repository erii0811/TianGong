#!/usr/bin/env bash
set -euo pipefail

TARGET_DIR="${1:-$HOME/.gemini/config/plugins/dragon-rider}"
DATA_DIR="${2:-$HOME/.gemini/antigravity/plugin_data/dragon-rider}"
PURGE_DATA="${PURGE_DATA:-0}"

if [[ "$(basename "$TARGET_DIR")" != "dragon-rider" ]]; then
  echo "安全拦截：卸载目标末段目录名必须为 dragon-rider" >&2
  exit 1
fi

if [[ -L "$TARGET_DIR" ]]; then
  echo "安全拦截：拒绝删除符号链接目录：$TARGET_DIR" >&2
  exit 1
fi

if [[ -d "$TARGET_DIR" ]]; then
  if [[ ! -f "$TARGET_DIR/plugin.json" ]]; then
    echo "安全拦截：目标目录缺少 plugin.json：$TARGET_DIR" >&2
    exit 1
  fi
  if command -v node >/dev/null 2>&1; then
    node -e 'const fs=require("fs");const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8").replace(/^\uFEFF/,""));if(m.name!=="dragon-rider")process.exit(2);' "$TARGET_DIR/plugin.json"
  elif ! grep -Eq '"name"[[:space:]]*:[[:space:]]*"dragon-rider"' "$TARGET_DIR/plugin.json"; then
    echo "安全拦截：目标目录 plugin.json 不是 dragon-rider：$TARGET_DIR" >&2
    exit 1
  fi
  rm -rf "$TARGET_DIR"
  echo "[龙骑士] 已移除插件目录：$TARGET_DIR"
fi

if [[ "$PURGE_DATA" == "1" && "$(basename "$DATA_DIR")" == "dragon-rider" && -d "$DATA_DIR" && ! -L "$DATA_DIR" ]]; then
  rm -rf "$DATA_DIR"
  echo "[龙骑士] 已清理独立数据目录：$DATA_DIR"
fi

echo "[龙骑士] 卸载完成（未触碰原版天工目录与数据）。"
