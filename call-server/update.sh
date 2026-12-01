#!/bin/bash
set -e
cd /opt/bedarko-calls
curl -fsSL https://raw.githubusercontent.com/adex2025il/-/claude/project-thread-s7jb35/call-server/worker.js -o worker.js
python3 -c "import json;p='state.json';s=json.load(open(p));[c.update(status='new') for c in s['calls'].values() if c.get('phone')];json.dump(s,open(p,'w'))"
systemctl restart bedarko-calls
echo "עודכן. מחכה דקה ללוג..."
sleep 60
journalctl -u bedarko-calls -n 8 --no-pager -o cat
