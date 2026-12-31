#!/usr/bin/env bash
# 봇 서버 토큰을 넣고 관리자 등록용 토큰을 만든다. 서버에서 사람이 직접 실행한다.
#
#   sudo bash /opt/gsbot/iris/set-token.sh
#
# 입력한 값은 화면에 보이지 않는다. 봇 서버가 받아 주는 토큰일 때만 저장한다.
set -euo pipefail
umask 077
data=/var/lib/gsbot/data
put() { cat > "$data/$1/Database/$2"; chown gsbot:gsbot "$data/$1/Database/$2"; }

read -rsp '봇 서버 토큰을 붙여 넣고 Enter (화면에 보이지 않습니다): ' token; echo
token=$(printf '%s' "$token" | tr -d '[:space:]')
[ -n "$token" ] || { echo '비어 있어 아무것도 바꾸지 않았습니다.'; exit 1; }

code=$(printf 'X-Bot-Token: %s\n' "$token" | curl -s -m 15 -o /dev/null -w '%{http_code}' -H @- \
    'https://botapi.maple-ing.com/api/administrator/suggestion?limit=1') || true
[ "$code" = 200 ] || { echo "봇 서버가 받아 주지 않아 저장하지 않았습니다 (HTTP $code)."; exit 1; }

printf '%s' "$token" | put gsbot bot_api_token.txt
printf '%s' "$token" | put gsbot_loop bot_api_token.txt
echo '봇 서버 토큰을 저장했습니다.'

if [ ! -s "$data/gsbot/Database/admin.json" ]; then
    enroll=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
    printf '%s' "$enroll" | put gsbot admin_token.txt
    echo '봇과의 1:1 방에 아래 한 줄을 그대로 보내면 관리자로 등록됩니다.'
    echo "@@관리자등록 $enroll"
fi
