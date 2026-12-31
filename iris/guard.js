#!/usr/bin/env node
/**
 * guard.js — 봇이 멈추면 관리자에게 푸시를 보낸다
 *
 *   node iris/guard.js [설정 파일]     # 한 번 확인하고 끝난다. systemd 타이머가 1분마다 부른다
 *
 * 봇이 죽거나 카카오톡이 끊기면 카카오톡으로는 알릴 수 없어 푸시(FCM)를 쓴다. 받는 곳은 봇
 * 서버에 등록된 기기 전부, 곧 메이플링 백오피스에서 알림을 켠 브라우저다. 봇이 죽어도
 * 알려야 하므로 봇과 따로 돌고, 메모리가 작은 기계라 상주하지 않는다. 무엇을 언제 알렸는지는
 * data/guard.json 에 적어 둔다.
 *
 * 알리지 못하는 것: 기계가 통째로 꺼짐, 봇 서버가 꺼짐(푸시가 봇 서버를 거친다).
 * gsbot_loop 가 매일 00:10 에 보내는 "알림 데이터 업데이트" 푸시가 안 오면 그 둘을 의심한다.
 */
const fs = require('fs');
const path = require('path');
const { request } = require('./http-request.js');

process.env.TZ = 'Asia/Seoul';

const PUSH_URL = 'https://botapi.maple-ing.com/api/fcm/send-all';
const TIMEOUT_MS = 10000;

const MINUTE = 60 * 1000;
const PATIENCE_MS = 3 * MINUTE;          // 감시(iris-watch, systemd)가 되살리는 데 1분이 안 걸린다. 그보다 오래가면 알린다
const REPEAT_MS = 120 * MINUTE;          // 계속 고장이면 다시 알리는 간격. gsbot_noti 와 같다
const COOLDOWN_MS = 30 * MINUTE;         // 나았다 고장 나기를 되풀이해도 이 간격보다 자주 알리지 않는다
const RESTART_WINDOW_MS = 30 * MINUTE;
const RESTART_LIMIT = 3;                 // 이 시간 안에 이만큼 다시 켜졌으면 알린다
const GAP_MS = 5 * MINUTE;               // 확인이 이만큼 비었으면 그사이는 모르는 것으로 한다

const PROBLEMS = {
    bot: {
        name: '봇이 멈춤', patience: PATIENCE_MS,
        text: (min) => `봇이 ${min}분째 응답하지 않습니다. 명령과 정기 알림이 모두 멈춰 있습니다.`,
    },
    config: {
        name: '설정 파일 오류', patience: PATIENCE_MS,
        text: () => '설정 파일을 읽을 수 없습니다. 봇이 꺼지면 다시 켜지지 않습니다. 서버의 기록을 확인해 주세요.',
    },
    restart: {
        name: '봇이 자꾸 꺼짐', patience: 0,
        text: () => `봇이 ${RESTART_WINDOW_MS / MINUTE}분 안에 ${RESTART_LIMIT}번 이상 다시 켜졌습니다.`,
    },
    iris: {
        name: 'Iris 연결 끊김', patience: PATIENCE_MS,
        text: (min) => `Iris 에 ${min}분째 연결되지 않습니다. 저절로 다시 켜지지 않고 있습니다. 메시지를 받지도 보내지도 못합니다.`,
    },
    kakao: {
        name: '카카오톡 끊김', patience: 0,
        text: (min) => `${min}분 전에 보낸 메시지가 톡방에 뜨지 않았고, 그 뒤로 들어온 메시지도 없습니다. 카카오톡이 로그아웃됐는지 확인해 주세요.`,
    },
};

const emptyMemory = () => ({ checkedAt: 0, silentSince: null, configSince: null, startedAt: null, restarts: [], open: {}, pushedAt: {}, lostReported: 0 });

const clock = (ms) => new Date(ms).toLocaleTimeString('sv-SE').slice(0, 5);

function lostText(lost) {
    const byRoom = {};
    for (const entry of lost) byRoom[entry.room] = (byRoom[entry.room] || 0) + 1;
    const rooms = Object.entries(byRoom).map(([room, n]) => `${room} ${n}건`).join(', ');
    const times = [...new Set([Math.min(...lost.map((e) => e.at)), Math.max(...lost.map((e) => e.at))].map(clock))].join(' ~ ');
    return `보낸 메시지 ${lost.length}건이 톡방에 뜨지 않았습니다 (${times}).\n${rooms}`;
}

/**
 * 봇의 상태와 지난 기억을 보고 보낼 푸시를 정한다. memory 를 그 자리에서 고친다.
 * 푸시마다 있는 done() 은 정말 보냈을 때만 부른다. 못 보냈으면 다음 번에 다시 시도한다.
 *
 * @param {object|null|undefined} status 봇의 GET /status. 응답이 없으면 null, 설정이 깨져 물을 수 없으면 undefined
 */
function decide(status, memory, now) {
    if (now - memory.checkedAt > GAP_MS) memory.silentSince = memory.configSince = null;
    memory.checkedAt = now;

    if (status !== undefined) memory.configSince = null;
    else if (memory.configSince === null) memory.configSince = now;

    if (status === null) {
        if (memory.silentSince === null) memory.silentSince = now;
    } else if (status) {
        memory.silentSince = null;
        if (memory.startedAt !== null && memory.startedAt !== status.startedAt) memory.restarts.push(now);
        memory.startedAt = status.startedAt;
    }
    memory.restarts = memory.restarts.filter((at) => now - at < RESTART_WINDOW_MS);

    // 종류마다 언제부터 고장인지. 괜찮으면 null, 알 수 없으면 undefined
    const since = {
        bot: status === undefined ? undefined : memory.silentSince,
        config: memory.configSince,
        restart: memory.restarts.length >= RESTART_LIMIT ? memory.restarts[0] : null,
        iris: status ? (status.iris.ok === false ? status.iris.since : null) : undefined,
        // 봇이 막 켜져 아직 아무것도 받지 못했으면 나았는지 알 수 없다
        kakao: status && (status.deafSince !== null || status.heardAt !== null) ? status.deafSince : undefined,
    };

    const pushes = [];
    for (const [kind, problem] of Object.entries(PROBLEMS)) {
        if (since[kind] === undefined) continue;
        const open = memory.open[kind];

        if (since[kind] === null) {
            if (!open) continue;
            const minutes = Math.max(1, Math.round((now - open.since) / MINUTE));
            const done = () => { delete memory.open[kind]; };
            if (open.pushed) pushes.push({ kind: 'recovered', title: `[봇 복구] ${problem.name}`, body: `다시 정상입니다 (약 ${minutes}분간).`, done });
            else done();
            continue;
        }

        const current = open || (memory.open[kind] = { since: since[kind], pushed: false });
        const wait = current.pushed ? REPEAT_MS : COOLDOWN_MS;
        if (now - since[kind] < problem.patience || now - (memory.pushedAt[kind] || 0) < wait) continue;
        pushes.push({
            kind, title: `[봇 고장] ${problem.name}`, body: problem.text(Math.round((now - current.since) / MINUTE)),
            done() { current.pushed = true; memory.pushedAt[kind] = now; },
        });
    }

    // 나가지 않은 메시지. 고장이 이어지는 동안에는 미뤘다가 나은 뒤에 모아서 알린다
    const broken = !status || since.iris !== null || Boolean(memory.open.kakao);
    if (!broken && now - (memory.pushedAt.lost || 0) >= COOLDOWN_MS) {
        const lost = status.lost.filter((entry) => entry.lostAt > memory.lostReported);
        if (lost.length > 0) {
            pushes.push({
                kind: 'lost', title: '[봇 고장] 메시지가 나가지 않음', body: lostText(lost),
                done() { memory.lostReported = Math.max(...lost.map((e) => e.lostAt)); memory.pushedAt.lost = now; },
            });
        }
    }
    return pushes;
}

async function readStatus(url, timeoutMs) {
    try {
        const res = await request({ url, method: 'GET', timeoutMs });
        const status = JSON.parse(res.text);
        return res.status === 200 && Number.isFinite(status.startedAt) ? status : null;
    } catch (e) {
        return null;
    }
}

async function sendPush(url, token, { kind, title, body }, timeoutMs) {
    const res = await request({
        url, method: 'POST', timeoutMs,
        headers: Object.assign({ 'Content-Type': 'application/json; charset=UTF-8' }, token ? { 'X-Bot-Token': token } : {}),
        body: JSON.stringify({ title, body, data: { type: 'gsbot_iris', kind } }),
    });
    if (res.status !== 200) throw new Error('HTTP ' + res.status);
    // 받을 기기가 하나도 없어도, 모두 실패해도 200 이 온다
    const result = JSON.parse(res.text);
    if (result.success !== true) throw new Error(result.message || result.error || '서버가 실패로 답함');
    if (result.response && result.response.successCount === 0) throw new Error('푸시를 받은 기기가 없음');
}

function readOr(file, fallback) {
    try { return fs.readFileSync(file, 'utf8'); } catch (e) { return fallback; }
}

/**
 * 한 번 확인한다. 보내야 할 푸시를 모두 보냈으면 true.
 *
 * @param {object} config main.js 의 loadConfig 결과. 읽지 못했으면 { dataDir } 만
 * @param {object} [overrides] 시험용: { log, now, pushUrl, timeoutMs }
 */
async function check(config, overrides) {
    const { log = console.log, now = Date.now, pushUrl = PUSH_URL, timeoutMs = TIMEOUT_MS } = overrides || {};
    const file = path.join(config.dataDir, 'guard.json');
    const memory = emptyMemory();
    try { Object.assign(memory, JSON.parse(readOr(file, '{}'))); } catch (e) { log('기억 파일이 깨져 새로 시작함'); }
    const save = () => {
        fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(file + '.tmp', JSON.stringify(memory), { mode: 0o600 });
        fs.renameSync(file + '.tmp', file);
    };

    const { webhook } = config;
    const status = webhook ? await readStatus(`http://${webhook.host}:${webhook.port}/status`, timeoutMs) : undefined;
    const pushes = decide(status, memory, now());
    save();   // 적어 둘 수 없으면 1분마다 같은 푸시를 보내게 된다. 보내기 전에 여기서 멈춘다

    const token = readOr(path.join(config.dataDir, 'gsbot_loop', 'Database', 'bot_api_token.txt'), '').trim();
    let ok = true;
    for (const push of pushes) {
        try {
            await sendPush(pushUrl, token, push, timeoutMs);
            push.done();
            save();
            log(`푸시 보냄: ${push.title}`);
        } catch (e) {
            ok = false;
            log(`푸시 실패, 다음에 다시 보냄: ${push.title} (${e.message || e})`);
        }
    }
    save();
    return ok;
}

if (require.main === module) {
    const { loadConfig } = require('./main.js');
    const file = path.resolve(process.argv[2] || path.join(__dirname, 'config.json'));
    let config;
    try {
        config = loadConfig(file);
    } catch (e) {
        console.error('설정을 읽지 못함: ' + e.message);
        config = { dataDir: path.join(path.dirname(file), 'data') };   // 토큰과 기억이 있는 기본 자리
    }
    check(config).then((ok) => { process.exitCode = ok ? 0 : 1; }, (e) => {
        console.error('확인하지 못함: ' + e.message);
        process.exitCode = 1;
    });
}

module.exports = { check, decide, emptyMemory };
