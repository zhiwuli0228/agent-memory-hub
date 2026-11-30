#!/bin/sh
set -u
V=0.1.90
sudo cp "/tmp/agent-memory-hub-$V.tgz" /srv/memhub/dist/
sudo chmod 644 "/srv/memhub/dist/agent-memory-hub-$V.tgz"
sudo npm install -g "/tmp/agent-memory-hub-$V.tgz" >/tmp/global-install.log 2>&1
npm install --prefix /home/ubuntu/memhub-e2e/prefix "/tmp/agent-memory-hub-$V.tgz" >/tmp/memhub-install.log 2>&1
node -e "console.log('prefix version:', require('/home/ubuntu/memhub-e2e/prefix/node_modules/agent-memory-hub/package.json').version)"
sh /tmp/accept-tencent-unified.sh 2>/dev/null | grep -E '^(==|  (PASS|FAIL)|====)'
