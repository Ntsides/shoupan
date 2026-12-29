#!/bin/zsh
# 双击启动守盘：已在运行就直接打开页面
cd "$(dirname "$0")"
for d in ~/.nvm/versions/node/*/bin(N) /opt/homebrew/bin /usr/local/bin; do PATH="$d:$PATH"; done
if ! command -v node >/dev/null; then echo "找不到 node，请先安装 Node.js 18 或更新版本。"; read; exit 1; fi
if ! lsof -nP -iTCP:4190 -sTCP:LISTEN >/dev/null 2>&1; then
  mkdir -p ~/.config/shoupan
  nohup node server.js >> ~/.config/shoupan/server.log 2>&1 &
  sleep 1
fi
open "http://127.0.0.1:4190/"
