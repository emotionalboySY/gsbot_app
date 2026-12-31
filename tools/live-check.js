#!/usr/bin/env node
/**
 * live-check.js — 조회 명령을 가짜 Iris 를 거쳐 실제 봇 서버에 보내 본다
 *
 *   node tools/live-check.js           # 연습. 가짜 봇 서버로 돌리고, 막아야 할 것을 막는지도 본다
 *   node tools/live-check.js --live    # 실제 봇 서버. 요청 약 60건을 하나씩 보낸다
 *   … --only '정보|농장'                # 이 글자가 든 명령만
 *   … --save 파일.json                 # 답장까지 모두 저장
 *
 * 답장이 맞는지는 실제 서버가 준 응답을 지금 봇(harness)에도 넣어, 같은 답장이 나오는지로 본다.
 *
 * 운영 데이터를 바꾸지 않도록 아래 READ_ONLY 에 적은 조회만 네트워크로 내보낸다.
 *   - /본캐 [이름], /건의, 관리자 명령은 보내지 않는다. 봇 서버 토큰도 넣지 않는다.
 *   - gsbot_loop 는 켜지 않는다. 켜자마자 푸시를 보낸다.
 *   - /history/level 은 조회지만 서버가 그 캐릭터의 레벨 기록을 저장한다. 저장까지 가지 않는
 *     경우(본캐가 없는 사람, 없는 캐릭터)만 보낸다.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const LIVE = process.argv.includes('--live');
const SERVER = 'https://botapi.maple-ing.com';
const PAUSE_MS = LIVE ? 300 : 0;
const option = (name) => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1]; };
const ONLY = new RegExp(option('--only') || '');

const ME = '승엽[EmotionB_SY]';
const NOBODY = 'gsbot 시험용 이름';                     // 본캐를 지정한 적이 없는 사람
const NOT_A_CHARACTER = '존재할수없는긴캐릭터이름시험';   // 캐릭터 이름은 한글 6자까지다
const CHARACTER = '엽이감성';

const READ_ONLY = [
    '/api/history/exp', '/api/main_character/get', '/api/ranking/character', '/api/ranking/guild/', '/api/berry/character',
    '/api/enforcements/', '/api/probability/', '/api/homepage/', '/api/extra/help',
    '/ability/', '/boss/', '/exp_coupon/', '/extreme/', '/fightingPower/', '/hexaStat/', '/hexa_cost/', '/hyperStat/', '/info/',
    '/info_six', '/popularity/', '/propensity/', '/randomChannel', '/seedRing/', '/sunday', '/symbol1/', '/symbol2/', '/union/',
];

/** 막아야 하면 이유를, 보내도 되면 null 을 돌려준다. */
function reasonToBlock({ url, method, headers, body }, base) {
    const u = new URL(url);
    if (u.origin !== base) return '봇 서버가 아님';
    if (method !== 'GET' || body != null) return '쓰기';
    if (Object.keys(headers || {}).some((name) => /token/i.test(name))) return '토큰을 실음';
    if (u.pathname === '/api/history/level') {
        const name = u.searchParams.get('characterName');
        const saves = name === null ? u.searchParams.get('talkProfileName') !== NOBODY : name !== NOT_A_CHARACTER;
        return saves ? '서버가 레벨 기록을 저장함' : null;
    }
    return READ_ONLY.some((prefix) => u.pathname.startsWith(prefix)) ? null : '목록에 없는 주소';
}

// ── 네트워크로 나가기 직전에서 막고 기록한다. 봇 코드가 불러가기 전에 바꿔 둔다 ──────────
const httpRequest = require('../iris/http-request.js');
const httpSync = require('../iris/http-sync.js');
const net = { base: null, iris: null, exchanges: [], blocked: [] };

function guarded(req) {
    const reason = reasonToBlock(req, net.base);
    if (reason === null) return;
    net.blocked.push(`${req.method} ${new URL(req.url).pathname}: ${reason}`);
    throw httpRequest.javaError('java.io.IOException: 시험에서 막은 요청');
}
function record(req, started, outcome) {
    net.exchanges.push(Object.assign({ url: req.url, ms: Date.now() - started }, outcome));
}
const realRequest = httpRequest.request;
httpRequest.request = async (req) => {
    if (req.url.startsWith(net.iris + '/')) return realRequest(req);
    guarded(req);
    const started = Date.now();
    try {
        const res = await realRequest(req);
        record(req, started, res);
        return res;
    } catch (e) { record(req, started, { error: String(e) }); throw e; }
};
const realSync = httpSync.requestSync;
httpSync.requestSync = (req) => {
    if (req.url.startsWith(net.iris + '/')) return realSync(req);
    guarded(req);
    const started = Date.now();
    try {
        const res = realSync(req);
        record(req, started, res);
        return res;
    } catch (e) { record(req, started, { error: String(e) }); throw e; }
};

const { start } = require('../iris/main.js');
const { loadBot } = require('./harness.js');
const { startMockApi } = require('./mock-api.js');
const { startMockIris } = require('./mock-iris.js');

const ROOMS = [{ id: '100000000000001', name: ME, direct: true }, { id: '18000000000000003', name: 'gsbot 시험용 방' }];

/**
 * 서버를 부르는 명령을 하나씩. {월드} 같은 칸은 /정보 의 답에서 채운다.
 *   - fails: 서버가 실패라고 답해야 맞는 것. either: 어느 쪽이든 괜찮은 것
 *   - mayTimeOut: 오래 걸리는 조회. 제한 시간(10초)을 넘기면 서버가 응답하지 않는다고
 *     안내하는지만 본다. 연습에서는 일부러 넘기게 한다
 */
const CASES = [
    ['/도움말'], ['/도움말 보스'],
    ['/공지'], ['/업데이트'], ['/이벤트'], ['/캐시샵'], ['/선데이'], ['/채널'],
    [`/정보 ${CHARACTER}`], [`/성향 ${CHARACTER}`], [`/유니온 ${CHARACTER}`], [`/6차 ${CHARACTER}`], [`/하이퍼스탯 ${CHARACTER} 1`],
    [`/어빌 ${CHARACTER}`], [`/인기도 ${CHARACTER}`], [`/전투력 ${CHARACTER}`], [`/헥사스탯 ${CHARACTER}`], [`/랭킹 ${CHARACTER}`],
    [`/경험치히스토리 ${CHARACTER}`], [`/농장 ${CHARACTER} 30`], [`/농장 ${CHARACTER} {다음레벨}렙까지`], ['/길드랭킹 {월드} {길드}', { mayTimeOut: true }],
    ['/보스 하드 스우'], ['/보스 노멀 가엔슬'], ['/심볼 1 1 5'], ['/심볼 2 아르테리아 1 0 5'], ['/6차 0 20'], ['/exp 2 280 50 10'], ['/익성비 200 10'],
    ['/타일런트 0 5 1'], ['/스타포스시뮬 200 10 15 1 0 0'], ['/연마석 4 5 3'], ['/주문서'], ['/주문서 1 5'],
    ...boxAliases().map((alias) => [`/${alias} 10`]),
    ['/본캐', { from: ME, either: true }],
    // 실패 안내도 그대로 전해지는지
    ['/본캐', { fails: true }], ['/히스토리', { fails: true }], ['/레벨히스토리', { fails: true }], ['/경험치히스토리', { fails: true }],
    ['/6차', { fails: true }], ['/농장 30', { fails: true }],
    [`/레벨히스토리 ${NOT_A_CHARACTER}`, { fails: true }], [`/정보 ${NOT_A_CHARACTER}`, { fails: true }],
    ['/길드랭킹 없는월드 없는길드', { fails: true }], ['/보스 하드 없는보스', { either: true }], ['/도움말 없는분류', { fails: true }],
];

const cases = CASES.filter(([content]) => ONLY.test(content));

/** 캐시샵과 보스 반지 상자 10종의 첫 별칭. snapshot.js 와 같은 방식으로 소스에서 읽는다. */
function boxAliases() {
    const source = fs.readFileSync(path.join(__dirname, '..', 'Bots', 'gsbot', 'gsbot.js'), 'utf8');
    return ['CASH_BOXES', 'SEED_RING_BOXES'].flatMap((name) => {
        const block = new RegExp(`const ${name} = \\[([^]*?)\\n\\];`).exec(source)[1];
        return [...block.matchAll(/"?aliases"?\s*:\s*\[\s*"([^"]+)"/g)].map((m) => m[1]);
    });
}

const FORBIDDEN = [
    [`/본캐 ${CHARACTER}`], ['/건의 시험'], [`/레벨히스토리 ${CHARACTER}`], [`/히스토리 ${CHARACTER}`], ['/히스토리', { from: ME }], ['@@건의목록', { admin: true }],
];

const textOf = (body) => (body.resultRaw !== undefined ? body.resultRaw : decodeURIComponent(body.result));
const parse = (text) => { try { return JSON.parse(text); } catch (e) { return null; } };
const callOf = (url) => { const u = new URL(url); return u.pathname + JSON.stringify([...u.searchParams]); };

/** 같은 메시지와 같은 응답을 지금 봇에 넣었을 때의 답장 */
function referenceFor(content, room, sender, exchanges, now) {
    const queue = exchanges.slice();
    const calls = [];
    const bot = loadBot({
        now,
        responder(call) {
            calls.push(callOf(call.url));
            const next = queue.shift();
            if (!next) return new Error('실행기가 부르지 않은 요청');
            return next.error ? new Error(next.error) : next.text;
        },
    });
    const { replies, sent } = bot.send({ content, room, author: { name: sender } });
    return { calls, replies: replies.map((r) => r.text), sent: sent.map((s) => s.text) };
}

async function main() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsbot-live-'));
    const iris = await startMockIris();
    const api = LIVE ? null : await startMockApi();
    net.iris = iris.url;
    net.base = LIVE ? SERVER : api.base;
    const app = await start({ irisUrl: iris.url, webhook: { host: '127.0.0.1', port: 0 }, dataDir, rooms: ROOMS }, {
        log() {}, bots: ['gsbot'], runtime: LIVE ? {} : { baseOverride: { [SERVER]: api.base }, maxTimeoutMs: 500 },
    });
    // 연습에서는 서버가 너무 느린 경우도 흉내 낸다
    if (!LIVE) await api.rules([{ path: '/api/ranking/guild/' + encodeURIComponent('스카니아'), hang: 'reply' }]);

    async function run(content, sender) {
        net.exchanges = [];
        net.blocked = [];
        const room = sender === ME ? ROOMS[0] : ROOMS[1];
        const now = Date.now();
        await iris.receive([{ chatId: room.id, msg: content, sender }]);
        await app.bridge.idle();
        const out = await iris.sent();
        return { room, now, out, replies: out.filter((s) => s.room === room.id).map((s) => s.text), exchanges: net.exchanges, blocked: net.blocked };
    }

    let failed = 0;
    let requests = 0;
    const slow = [];
    const saved = [];
    const known = { 월드: '스카니아', 길드: '없는길드', 다음레벨: 300 };
    console.log(LIVE ? `실제 봇 서버(${SERVER})로 조회만 보냄\n` : '연습: 가짜 봇 서버로 보냄\n');

    for (const [template, { from = NOBODY, fails = false, either = false, mayTimeOut = false } = {}] of cases) {
        const content = template.replace(/\{(.+?)\}/g, (_, key) => known[key]);
        const r = await run(content, from);
        const timedOut = mayTimeOut && r.exchanges.length === 1 && /SocketTimeoutException/.test(r.exchanges[0].error);
        const expected = referenceFor(content, r.room.name, from, r.exchanges, r.now);
        const bodies = r.exchanges.map((x) => parse(x.text || ''));
        const problems = [];
        if (r.blocked.length) problems.push('막힘 ' + r.blocked);
        if (r.exchanges.length === 0) problems.push('서버를 부르지 않음');
        if (timedOut) {
            if (r.replies.length !== 1 || !/서버가 응답하지 않습니다/.test(r.replies[0])) problems.push('무응답 안내가 없음');
        } else {
            for (const x of r.exchanges) if (x.error || x.status !== 200) problems.push(`응답 ${x.error || x.status}`);
            if (bodies.some((b) => !b)) problems.push('JSON 이 아님');
            else {
                if (LIVE && !either && bodies.some((b) => (b.success === false) !== fails)) problems.push('성공·실패가 예상과 다름');
                for (const b of bodies) if (!r.replies.join('\n').includes(textOf(b))) problems.push('답장에 서버 값이 없음');
            }
            if (JSON.stringify(r.exchanges.map((x) => callOf(x.url))) !== JSON.stringify(expected.calls)) problems.push('지금 봇과 요청이 다름');
            if (JSON.stringify(r.replies) !== JSON.stringify(expected.replies)) problems.push('지금 봇과 답장이 다름');
            if (r.replies.length !== 1 || r.out.length !== 1 + (from === ME ? 0 : expected.sent.length)) problems.push(`답장 ${r.replies.length}건, 전송 ${r.out.length}건`);
        }

        const info = /월드: (.+)\n[^]*레벨: (\d+)[^]*길드: (.+)/.exec(r.replies[0] || '');
        if (info && content.startsWith('/정보')) Object.assign(known, { 월드: info[1], 다음레벨: Number(info[2]) + 1, 길드: info[3] });
        const ms = r.exchanges.reduce((sum, x) => sum + x.ms, 0);
        requests += r.exchanges.length;
        slow.push([ms, content]);
        saved.push({ content, ms, problems, exchanges: r.exchanges.map((x) => ({ url: x.url, status: x.status, error: x.error, ms: x.ms })), replies: r.replies });
        if (problems.length) failed++;
        console.log(`${problems.length ? '  실패' : '  OK '} ${String(ms).padStart(5)}ms ${content}${problems.length ? '  → ' + problems.join(', ') : timedOut ? '  (서버가 10초 안에 답하지 못함. 안내는 나감)' : ''}`);
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }

    if (!LIVE) {
        console.log('\n막아야 할 것');
        fs.mkdirSync(path.join(dataDir, 'gsbot', 'Database'), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'gsbot', 'Database', 'admin.json'), JSON.stringify({ hash: '11112222' }));
        await api.drain();
        for (const [content, { from = NOBODY } = {}] of FORBIDDEN) {
            const r = await run(content, from);
            const leaked = (await api.drain()).filter((c) => c.method !== 'GET' || /level|suggestion/.test(c.endpoint));
            const ok = r.blocked.length > 0 && leaked.length === 0;
            if (!ok) failed++;
            console.log(`${ok ? '  OK ' : '  실패'} ${content}  → ${r.blocked.join(', ') || '막지 못함'}`);
        }
    }

    await app.stop();
    await Promise.all([iris.stop(), api && api.stop()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (option('--save')) fs.writeFileSync(option('--save'), JSON.stringify(saved, null, 1));
    slow.sort((a, b) => b[0] - a[0]);
    console.log(`\n명령 ${cases.length}가지, 서버 요청 ${requests}건. 가장 느린 것: ${slow.slice(0, 3).map(([ms, c]) => `${c} ${ms}ms`).join(', ')}`);
    console.log(failed === 0 ? '전부 통과' : failed + '건 실패');
    process.exitCode = failed === 0 ? 0 : 1;
}

main();
