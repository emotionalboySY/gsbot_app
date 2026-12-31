#!/usr/bin/env bash
# 봇 코드를 Iris 가 도는 서버에 올린다. PC 에서 실행한다.
#
#   bash iris/deploy.sh <ssh 이름>
#
# 코드(/opt/gsbot)와 systemd 유닛만 바꾼다. 설정과 토큰(/var/lib/gsbot)은 건드리지 않는다.
# 이미 돌고 있으면 새 코드로 다시 켠다. 처음이면 켜지 않는다. 바로 전 코드는 /opt/gsbot.old 에 남는다.
set -euo pipefail
host=${1:?ssh 이름을 적어 주세요}
cd "$(dirname "$0")/.."

tar -cz Bots/gsbot/gsbot.js Bots/gsbot_loop/gsbot_loop.js iris/*.js iris/set-token.sh iris/systemd | ssh "$host" 'sudo bash -c "
set -euo pipefail
id gsbot >/dev/null 2>&1 || useradd --system --home-dir /var/lib/gsbot --shell /usr/sbin/nologin gsbot
install -d -o gsbot -g gsbot -m 700 /var/lib/gsbot
rm -rf /opt/gsbot.new
mkdir -m 755 /opt/gsbot.new
tar -xz --no-same-owner --no-same-permissions -C /opt/gsbot.new
find /opt/gsbot.new -name \"*.js\" -print0 | xargs -0 -n1 node --check
sed -i \"s/\r\$//\" /opt/gsbot.new/iris/systemd/*
rm -rf /opt/gsbot.old
if [ -d /opt/gsbot ]; then mv /opt/gsbot /opt/gsbot.old; fi
mv /opt/gsbot.new /opt/gsbot
install -m 644 /opt/gsbot/iris/systemd/* /etc/systemd/system/
systemctl daemon-reload
systemctl try-restart gsbot.service
systemctl is-active gsbot.service || true
"'
echo "올림: $(git rev-parse --short HEAD)$([ -z "$(git status --porcelain -- Bots iris)" ] || echo '+커밋 안 한 수정')"
