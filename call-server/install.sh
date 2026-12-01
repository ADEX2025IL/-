#!/bin/bash
# התקנת תמלול שיחות נהגים בשרת (חד-פעמי). מריצים כ-root:
#   bash install.sh '<כתובת הסקריפט בדרייב>'
# הסקריפט מתקין הכל בתיקייה /opt/bedarko-calls ולא נוגע בשום דבר אחר בשרת.
set -e
D=/opt/bedarko-calls
SRC=https://raw.githubusercontent.com/adex2025il/-/claude/project-thread-s7jb35/call-server
export DEBIAN_FRONTEND=noninteractive
mkdir -p $D/models $D/work $D/prompts
cd $D

echo '== חבילות מערכת'
apt-get update -qq
apt-get install -y -qq ffmpeg build-essential cmake git curl ca-certificates >/dev/null
if ! node -v 2>/dev/null | grep -qE '^v(2[2-9]|[3-9][0-9])'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi

echo '== קבצי התוכנה'
curl -fsSL "$SRC/worker.js" -o worker.js
[ -f prompts/call-summary.txt ] || curl -fsSL "$SRC/prompts/call-summary.txt" -o prompts/call-summary.txt

echo '== מנוע התמלול (whisper.cpp), בנייה של כמה דקות'
[ -d whisper.cpp ] || git clone -q --depth 1 https://github.com/ggml-org/whisper.cpp
if [ ! -x whisper.cpp/build/bin/whisper-cli ]; then
  cmake -S whisper.cpp -B whisper.cpp/build -DCMAKE_BUILD_TYPE=Release -DWHISPER_BUILD_TESTS=OFF >/dev/null
  cmake --build whisper.cpp/build -j2 --target whisper-cli >/dev/null
fi

echo '== מודל העברית של ivrit.ai (1.6GB)'
M=models/ivrit-large-v3-turbo.bin
if [ ! -s $M ] || [ $(stat -c%s $M) -lt 1500000000 ]; then
  curl -fL --retry 5 -C - -o $M https://huggingface.co/ivrit-ai/whisper-large-v3-turbo-ggml/resolve/main/ggml-model.bin
fi

echo '== מודל הסיכום (Ollama + gemma3:4b)'
command -v ollama >/dev/null || curl -fsSL https://ollama.com/install.sh | sh
systemctl enable --now ollama >/dev/null 2>&1 || true
sleep 3
ollama list 2>/dev/null | grep -q '^gemma3:4b' || ollama pull gemma3:4b

echo '== הגדרות'
if [ ! -f .env ]; then
  URL="$1"
  [ -n "$URL" ] || read -rp 'כתובת הסקריפט בדרייב: ' URL
  read -rsp 'הסיסמה של הסקריפט (DRIVE_TOKEN), לא תוצג על המסך: ' TOK; echo
  cat > .env <<ENV
DRIVE_SCRIPT_URL=$URL
DRIVE_TOKEN=$TOK
CALLS_POLL_SECONDS=60
WHISPER_THREADS=2
SUMMARY_MODEL=gemma3:4b
ENV
  chmod 600 .env
fi

echo '== שירות קבוע'
cat > /etc/systemd/system/bedarko-calls.service <<UNIT
[Unit]
Description=Bedarko call transcription
After=network-online.target ollama.service
[Service]
WorkingDirectory=$D
ExecStart=/usr/bin/node $D/worker.js
Restart=always
RestartSec=30
Nice=10
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now bedarko-calls
sleep 5
systemctl --no-pager --lines=5 status bedarko-calls | tail -6
echo
echo 'סיום. לצפייה ביומן: journalctl -u bedarko-calls -f'
