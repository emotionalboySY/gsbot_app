#!/usr/bin/env node
/**
 * main.js — Iris 용 봇을 켠다
 *
 *   node iris/main.js [설정 파일]     # 기본: iris/config.json
 *
 * 설정은 config.example.json 을 복사해 만든다. 저장소가 공개라 설정 파일(방 번호)과
 * data/ (토큰·관리자 정보)는 커밋하지 않는다. 봇 서버 토큰은 폰과 같은 이름으로
 * data/<봇>/Database/bot_api_token.txt 에 둔다. 봇마다 따로 넣는다.
 *
 * 봇이 멈췄을 때 알리는 일은 따로 도는 guard.js 가 한다.
 */
const fs = require('fs');
const path = require('path');
const { createRuntime } = require('./runtime.js');
const { createBridge } = require('./bridge.js');

const BOTS = ['gsbot', 'gsbot_loop'];
const BOTS_DIR = path.join(__dirname, '..', 'Bots');
const ADMIN_NAME = '승엽[EmotionB_SY]';   // 스크립트들이 관리자 1:1 방 이름으로 쓰는 값
// 폰에서만 되는 관리자 명령. 1:1 방에서는 폰 봇도 같은 메시지를 들으므로 여기서는 답하지 않는다
const PHONE_COMMANDS = /^@@\s*(스크립트갱신|방넘기기|방되찾기|넘긴방)(\s|$)/;
const WEBHOOK_CHECK_MS = 30000;
const STOP_WAIT_MS = 3000;      // 끌 때 진행 중인 명령을 기다려 주는 시간

/** 설정을 읽고 확인한다. 잘못된 설정으로 켜지지 않게 바로 던진다. */
function loadConfig(file) {
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    const fail = (text) => { throw new Error(`${path.basename(file)}: ${text}`); };

    if (!/^https?:\/\/[^/]+$/.test(config.irisUrl || '')) fail('irisUrl 은 http://주소:포트 모양이어야 합니다');
    const { host, port } = config.webhook || {};
    if (!host || !Number.isInteger(port)) fail('webhook 에 host 와 port 가 필요합니다');
    // 이 포트에 닿는 사람은 누구의 메시지든 지어낼 수 있다
    if (host === '0.0.0.0' || host === '::') fail('webhook.host 를 모든 주소로 열 수 없습니다');

    if (!Array.isArray(config.rooms) || config.rooms.length === 0) fail('rooms 가 비어 있습니다');
    for (const room of config.rooms) {
        // 숫자로 적으면 뒷자리가 반올림되어 다른 방이 된다
        if (typeof room.id !== 'string' || !/^\d+$/.test(room.id)) fail('방 번호는 따옴표로 감싼 숫자여야 합니다');
        if (typeof room.name !== 'string' || room.name === '') fail('방 이름이 비어 있습니다');
    }
    for (const key of ['id', 'name']) {
        if (new Set(config.rooms.map((room) => room[key])).size !== config.rooms.length) fail(`rooms 의 ${key} 가 겹칩니다`);
    }

    // 없으면 스크립트가 관리자에게 보내는 오류와 경고가 모두 사라진다
    if (!config.rooms.some((room) => room.name === ADMIN_NAME)) fail(`관리자 1:1 방(${ADMIN_NAME})이 rooms 에 없습니다`);
    if (config.probeRoom !== undefined && !/^\d+$/.test(typeof config.probeRoom === 'string' ? config.probeRoom : '')) fail('probeRoom 은 따옴표로 감싼 방 번호여야 합니다');

    const phoneRooms = config.phoneRooms || [];
    if (!Array.isArray(phoneRooms) || phoneRooms.some((name) => typeof name !== 'string')) fail('phoneRooms 는 방 이름 목록이어야 합니다');
    // 겹치면 넘긴 방인지 아닌지 알 수 없다. 두 봇이 함께 보내거나 아무도 안 보내게 된다
    const both = config.rooms.find((room) => phoneRooms.includes(room.name));
    if (both) fail(`${both.name} 이(가) rooms 와 phoneRooms 에 모두 있습니다`);

    // gsbot_loop 는 정기 알림과 푸시를 보낸다. 폰 봇이 아직 맡고 있으면 푸시가 두 번 가므로 뺄 수 있게 한다
    if (config.bots === undefined) config.bots = BOTS;
    if (!Array.isArray(config.bots) || config.bots.length === 0 || new Set(config.bots).size !== config.bots.length
        || config.bots.some((name) => !BOTS.includes(name))) fail(`bots 에는 ${BOTS.join(', ')} 만 한 번씩 적을 수 있습니다`);

    config.dataDir = path.resolve(path.dirname(file), config.dataDir || 'data');
    return config;
}

function writeLog(level, text) {
    const time = new Date().toLocaleString('sv-SE');   // 2026-12-29 10:20:30 (KST)
    (level === 'e' ? console.error : console.log)(`${time} ${level.toUpperCase()} ${text}`);
}

/**
 * @param {object} config loadConfig 의 결과
 * @param {object} [overrides] 시험용: { log, bots, bridge, runtime } 을 덮어쓴다
 */
async function start(config, overrides) {
    const { log = writeLog, bots = config.bots || BOTS, bridge: bridgeOptions, runtime: runtimeOptions } = overrides || {};
    const bridge = createBridge(Object.assign({
        irisUrl: config.irisUrl, rooms: config.rooms, phoneRooms: config.phoneRooms, probeRoom: config.probeRoom, log,
    }, bridgeOptions));
    const runtimes = bots.map((name) => createRuntime(Object.assign({
        name,
        source: fs.readFileSync(path.join(BOTS_DIR, name, name + '.js'), 'utf8'),
        dataDir: path.join(config.dataDir, name),
        transport: bridge.transport,
        log: (level, text) => log(level, `[${name}] ${text}`),
    }, runtimeOptions)));

    // gsbot_loop 는 관리자를 이름만으로 가린다. 오픈채팅에서는 누구나 그 이름을 쓸 수 있으므로
    // gsbot 에 "@@관리자등록" 으로 등록한 계정의 메시지만 넘긴다. 다른 사람에게는 원래 답하지 않는다.
    const adminFile = path.join(config.dataDir, 'gsbot', 'Database', 'admin.json');
    function isRegisteredAdmin(msg) {
        try {
            return JSON.parse(fs.readFileSync(adminFile, 'utf8')).hash === msg.author.hash;
        } catch (e) {
            return false;   // 등록 전이거나 해제됨
        }
    }
    runtimes.forEach((runtime, i) => bridge.attach(runtime, bots[i] === 'gsbot_loop'
        ? isRegisteredAdmin : (msg) => !PHONE_COMMANDS.test(msg.content)));

    const port = await bridge.listen(config.webhook.host, config.webhook.port);
    const url = `http://${config.webhook.host}:${port}/`;
    log('i', `시작: ${bots.join(', ')}, 방 ${config.rooms.length}개`);

    // Iris 가 다시 켜지거나 설정이 풀려도 저절로 이어지게 계속 확인한다
    await bridge.ensureWebhook(url);
    const checker = setInterval(() => bridge.ensureWebhook(url).then(bridge.probeIfQuiet), WEBHOOK_CHECK_MS);

    return {
        bridge,
        async stop() {
            clearInterval(checker);
            const closed = bridge.close();
            await Promise.race([bridge.idle(), new Promise((resolve) => setTimeout(resolve, STOP_WAIT_MS).unref())]);
            runtimes.forEach((runtime) => runtime.stop());
            await closed;
        },
    };
}

if (require.main === module) {
    const file = path.resolve(process.argv[2] || path.join(__dirname, 'config.json'));
    Promise.resolve().then(() => start(loadConfig(file))).then((app) => {
        const quit = () => app.stop().then(() => process.exit(0));
        process.once('SIGTERM', quit);
        process.once('SIGINT', quit);
    }).catch((e) => {
        writeLog('e', `켜지 못함: ${e.message}`);
        process.exit(1);
    });
}

module.exports = { start, loadConfig };
