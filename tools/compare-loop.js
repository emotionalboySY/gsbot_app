#!/usr/bin/env node
/**
 * compare-loop.js — 정기 알림(gsbot_loop)이 실행기에서도 같은 때 같은 내용을 보내는지
 *
 * 기준은 harness.js 로 돌린 지금 봇이다. 둘을 같은 가상 시계에 물려 9일치를 돌리고,
 * 한 번 움직일 때마다 보낸 것·서버 요청·기록이 같은지 본다. 도중에 서버 고장, 전송 실패,
 * 긴 멈춤, 시계 어긋남, 본문 변경 예약을 끼워 넣는다. 그다음 문제가 없는 9일치를 스크립트와
 * 따로 계산한 달력(Intl)과 맞춰 본다 — 같은 스크립트끼리 비교해서는 둘 다 틀린 것을 모른다.
 *
 *   node tools/compare-loop.js                    # 다른 것이 있으면 종료 코드 1
 *   node tools/compare-loop.js --iris             # main.js 로 통째로 켜고 가짜 Iris 로 나온 것을 비교
 *   node tools/compare-loop.js --clock            # 진짜 타이머로 약 65초 돌려 제때 나가는지 본다
 *   node tools/compare-loop.js --source 다른.js   # 실행기 쪽만 바꿔 비교가 차이를 잡는지 본다
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createRuntime, Event } = require('../iris/runtime.js');
const { start } = require('../iris/main.js');
const { loadBot, defaultResponse, PRELUDE } = require('./harness.js');
const { startMockApi } = require('./mock-api.js');
const { startMockIris } = require('./mock-iris.js');

const BOT_SERVER = 'https://botapi.maple-ing.com';
const LOOP_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'Bots', 'gsbot_loop', 'gsbot_loop.js'), 'utf8');
const ADMIN = '승엽[EmotionB_SY]';
const TARGETS = ['06-21', '집사 네 마리', '아케인 편안길드', '무친자들의 모임', '앙메톡', '그녀석의 재획교실'];
const ROOMS = [ADMIN, ...TARGETS].map((name, i) => ({ id: String(i + 1), name, direct: i === 0 }));
const TOKEN = 'TEST-TOKEN';
const LIST = '/api/intervalMessage/all';
const PUSH = '/api/fcm/send-all';

const kst = (year, month, day, hour, minute, second) => Date.UTC(year, month - 1, day, hour - 9, minute || 0, second || 0);
const stamp = (ms) => new Date(ms + 9 * 3600000).toISOString().replace('T', ' ').slice(0, 23);

// ── 시험용 알림. 모양은 서버(routes/interval_message.js 의 /all)와 같다 ──────

const CHANGE_AT = kst(2026, 12, 30, 15);
function notifications(changed) {
    let id = 0;
    const make = (when, message, title) => Object.assign({ _id: 'n' + ++id }, when, { title: title || '', message });
    const daily = (hour, minute, message, title) => make({ hour, minute }, message, title);
    const weekly = (dayOfWeek, hour, minute, message, title) => make({ dayOfWeek, hour, minute }, message, title);
    const exact = (year, month, day, hour, minute, message, title) => make({ year, month, day, hour, minute }, message, title);
    return [
        exact(2026, 12, 1, 10, 0, '지난 알림'),
        exact(2026, 12, 31, 23, 59, '올해 마지막 1분', '연말'),
        exact(2027, 1, 1, 0, 0, '새해 "복" 많이 받으세요 🎉\n\\둘째 줄\n\n\u2028넷째 줄', '새해'),
        exact(2027, 1, 5, 10, 0, '긴 글 ' + '가나다 '.repeat(800) + '끝'),
        exact(2028, 2, 29, 9, 0, '윤일'),
        weekly('월', 10, 0, '월요일'), weekly('화', 10, 0, '화요일'), weekly('수', 9, 30, '수요일, 매일 것과 같은 분'),
        weekly('목', 0, 0, '주간 초기화', '초기화'), weekly('금', 10, 5, '금요일'), weekly('토', 22, 30, '토요일'), weekly('일', 22, 30, '일요일'),
        daily(0, 0, '하루 시작'), daily(0, 10, '알림을 다시 받는 분'), daily(9, 30, '[아침]\n둘째 줄'),
        Object.assign(daily(21, 0, changed ? '바뀐 본문' : '바뀌기 전 본문', '밤 알림'), changed ? {} : { changeAt: new Date(CHANGE_AT).toISOString() }),
        daily(21, 0, '같은 분의 두 번째'), daily(23, 59, '하루 끝'),
    ];
}
const listRule = (list) => ({ path: LIST, text: JSON.stringify(list) });
const OLD = listRule(notifications(false));
const NEW = listRule(notifications(true));

// ── 가상 시계 ───────────────────────────────────────────────────────────────

/** 타이머는 컴퓨터가 켜진 뒤 흐른 시간(mono)으로, 스크립트의 Date 는 벽시계(wall)로 돈다. */
function createClock(startAt) {
    let mono = 0;
    let shift = 0;
    const timers = new Set();
    const add = (fn, ms, every) => { const timer = { fn, due: mono + ms, every }; timers.add(timer); return timer; };
    return {
        wall: () => startAt + mono + shift,
        setTimeout: (fn, ms) => add(fn, ms, 0),
        setInterval: (fn, ms) => add(fn, ms, ms),
        clearTimeout: (timer) => timers.delete(timer),
        count: () => timers.size,
        /** 타이머를 돌리지 않고 시간만 보낸다 (프로세스가 멈춰 있던 것) */
        skipTo(wall) { mono = wall - startAt - shift; },
        shiftBy(ms) { shift += ms; },
        /** 다음 타이머를 꺼내며 시간을 그때로 옮긴다. 진짜 타이머처럼 0~40ms 늦는다. */
        next(untilWall) {
            const until = untilWall - startAt - shift;
            let timer = null;
            for (const t of timers) if (timer === null || t.due < timer.due) timer = t;
            if (timer === null || timer.due > until) { mono = Math.max(mono, until); return null; }
            mono = Math.max(mono, timer.due + (Math.floor(timer.due) * 7919) % 41);
            if (timer.every) timer.due = mono + timer.every;
            else timers.delete(timer);
            return timer.fn;
        },
    };
}

// ── 두 봇 ───────────────────────────────────────────────────────────────────

/** 기준: 지금 봇. 자바 HTTP 는 실행기의 것(java-http.js)과 따로 만든 흉내를 쓴다. */
function createReference(startAt, rules, viaIris) {
    const clock = createClock(startAt);
    const calls = [];
    let blocked = [];

    function respond(call) {
        calls.push(call);
        const rule = rules.find((r) => call.endpoint.startsWith(r.path)) || {};
        if (rule.hang) throw { toString: () => 'java.net.SocketTimeoutException: Read timed out' };
        return { status: rule.status || 200, text: rule.text !== undefined ? rule.text : JSON.stringify(defaultResponse(call)) };
    }
    const classes = {
        'java.net.URL': function (url) {
            this.openConnection = () => {
                const call = { method: 'GET', endpoint: String(url).slice(BOT_SERVER.length), headers: {}, body: null };
                let response;
                return {
                    setRequestMethod(m) { call.method = m; },
                    setDoOutput() {}, setConnectTimeout() {}, setReadTimeout() {},
                    setRequestProperty(k, v) { call.headers[k.toLowerCase()] = v; },
                    getOutputStream: () => call,
                    getResponseCode() { response = respond(call); return response.status; },
                    getInputStream: () => response.text,
                };
            };
        },
        'java.io.OutputStreamWriter': function (call) { this.write = (s) => { call.body = s; }; this.flush = () => {}; this.close = () => {}; },
        'java.io.InputStreamReader': function (text) { this.text = text; },
        'java.io.BufferedReader': function (reader) { let rest = reader.text || null; this.readLine = () => { const line = rest; rest = null; return line; }; this.close = () => {}; },
        'java.lang.StringBuilder': function () { let s = ''; this.append = (x) => { s += x; }; this.toString = () => s; },
    };

    const bot = loadBot({ source: LOOP_SOURCE, now: startAt, database: { 'bot_api_token.txt': TOKEN + '\n' }, java: { type: (name) => classes[name] } });
    const inner = bot.sandbox.BotManager.getCurrentBot();
    const deliver = inner.send;
    inner.send = (room, text) => (blocked.includes(room) ? false : deliver(room, text));
    // 폰은 알림이 없으면 보낼 수 없다고 답한다. Iris 는 표에 있는 방이면 보낼 수 있다고 답한다.
    if (!viaIris) inner.canReply = (room) => !blocked.includes(room);

    // harness 의 타이머는 저절로 돌지 않는다. 새로 생긴 것을 가상 시계로 옮긴다.
    const moved = new Map();
    function adopt() {
        for (const [id, t] of Object.entries(bot.state.timers)) {
            if (moved.has(id)) continue;
            moved.set(id, t.kind === 'interval' ? clock.setInterval(t.fn, t.ms)
                : clock.setTimeout(() => { delete bot.state.timers[id]; t.fn(); }, t.ms));
        }
        for (const [id, timer] of moved) if (!(id in bot.state.timers)) clock.clearTimeout(timer);
    }
    adopt();

    let shown = startAt;
    return {
        clock, adopt,
        sync() { bot.advanceTime(clock.wall() - shown); shown = clock.wall(); },
        rules(list) { rules = list; },
        block(rooms) { blocked = rooms; },
        say(content, name) { bot.send({ content, room: ADMIN, author: { name } }, content.startsWith('@') ? Event.COMMAND : Event.MESSAGE); },
        compile() { bot.emit(Event.START_COMPILE); },
        collect: () => ({
            replies: bot.state.replies.splice(0).map((r) => r.text), sent: bot.state.sent.splice(0),
            calls: calls.splice(0), logs: bot.state.logs.splice(0),
        }),
        stop() {},
    };
}

/** 실행기. viaIris 면 두 봇을 main.js 로 켜고 메시지는 웹훅으로, 답장은 /reply 로 오간다. */
async function createActual(startAt, rules, { api, iris, dataDir, source }) {
    const clock = createClock(startAt);
    const contexts = [];
    const logs = [];
    let replies = [];
    let sent = [];
    let blocked = [];
    let requests = 0;
    const log = (level, text) => logs.push({ level, text });
    const options = {
        timers: clock, maxTimeoutMs: 250,
        baseOverride: { [BOT_SERVER]: api.base },
        onRequest: () => { requests++; },
        prepare(context) { vm.runInContext(PRELUDE, context)(1, startAt); contexts.push(context); },
    };
    await api.rules(rules);

    let app = null;
    let runtime = null;
    if (iris) {
        app = await start({ irisUrl: iris.url, webhook: { host: '127.0.0.1', port: 0 }, dataDir, rooms: ROOMS }, {
            runtime: options,
            log(level, text) { const own = /^\[gsbot_loop\] ([^]*)/.exec(text); if (own) log(level, own[1]); },
        });
    } else {
        runtime = createRuntime(Object.assign({
            name: 'gsbot_loop', source, dataDir: path.join(dataDir, 'gsbot_loop'), log,
            transport: {
                send(room, text) { if (blocked.includes(room)) return false; sent.push({ room, text }); return true; },
                canReply: (room) => !blocked.includes(room),
            },
        }, options));
    }

    let shown = startAt;
    return {
        clock,
        adopt() {},
        sync() { const ms = clock.wall() - shown; contexts.forEach((c) => c.__advanceClock(ms)); shown = clock.wall(); },
        rules: (list) => api.rules(list),
        async block(rooms) {
            blocked = rooms;
            if (iris) await iris.set({ rejectRooms: ROOMS.filter((r) => rooms.includes(r.name)).map((r) => r.id) });
        },
        async say(content, name) {
            if (iris) { await iris.receive([{ chatId: '1', msg: content, sender: name }]); await app.bridge.idle(); return; }
            const msg = { content, room: ADMIN, author: { name }, reply(text) { replies.push(String(text)); return true; } };
            runtime.emit(content.startsWith('@') ? Event.COMMAND : Event.MESSAGE, msg);
        },
        compile() { if (runtime) runtime.emit(Event.START_COMPILE); },
        async collect() {
            if (iris) sent = (await iris.sent()).map((s) => ({ room: ROOMS.find((r) => r.id === s.room).name, text: s.text }));
            const calls = requests > 0 ? (await api.drain()).map(({ method, endpoint, headers, body }) => ({ method, endpoint, headers, body })) : [];
            const result = { replies, sent, calls, logs: logs.splice(0) };
            replies = []; sent = []; requests = 0;
            return result;
        },
        stop: () => (app ? app.stop() : runtime.stop()),
    };
}

// ── 9일치 ───────────────────────────────────────────────────────────────────

const START = kst(2026, 12, 28, 23, 58, 40) + 250;   // 월요일
const say = (...list) => list.map((s) => ({ say: s, by: ADMIN }));
const SCENARIO = [
    { until: kst(2026, 12, 29, 0, 30) },
    ...say('!알림확인', '!알림확인 3', '!알림확인  17', '!알림확인 0', '!알림확인 99', '!알림도움', '안녕하세요', '@아무거나'),
    { say: '!알림확인', by: '다른 사람' }, { say: '!알림로드', by: '다른 사람' },
    // 변경 예약 시각이 지났는데 서버 시계가 늦어 80초 동안 옛 본문을 준다
    { until: kst(2026, 12, 30, 15, 1, 20) }, { rules: [NEW] }, { until: kst(2026, 12, 31, 0, 5) },
    // 하루 한 번 받는 시각에 서버가 갖가지로 고장 난다. 10분마다 다시 받는다
    { rules: [{ path: LIST, status: 500, text: '오류' }] }, { until: kst(2026, 12, 31, 0, 15) },
    { rules: [{ path: LIST, text: '' }] }, { until: kst(2026, 12, 31, 0, 25) },
    { rules: [{ path: LIST, text: '{"success":true}' }] }, { until: kst(2026, 12, 31, 0, 35) },
    { rules: [{ path: LIST, text: '[{"hour":' }] }, { until: kst(2026, 12, 31, 0, 45) },
    { rules: [{ path: LIST, hang: 'reply' }, { path: PUSH, hang: 'reply' }] }, { until: kst(2026, 12, 31, 0, 55) },
    ...say('!알림확인', '!알림로드'),
    { rules: [NEW, { path: PUSH, status: 500, text: '{}' }] }, { until: kst(2026, 12, 31, 12) },
    { rules: [NEW] }, { until: kst(2027, 1, 1, 9) },
    // 방 하나, 이어서 관리자까지 모두 보내지지 않는다
    { block: ['앙메톡'] }, ...say('!알림확인'), { until: kst(2027, 1, 1, 22) },
    { block: [ADMIN, ...TARGETS] }, { until: kst(2027, 1, 2, 0, 5) }, { block: [] },
    { until: kst(2027, 1, 2, 12) }, ...say('!알림로드'),
    // 멈춤: 28분(따라잡음), 3시간 10분(건너뛰고 보고), 27시간(하루까지만 센다)
    { until: kst(2027, 1, 2, 22, 20) }, { stopUntil: kst(2027, 1, 2, 22, 48) },
    { until: kst(2027, 1, 3, 20) }, { stopUntil: kst(2027, 1, 3, 23, 10) },
    { until: kst(2027, 1, 4, 8) }, { stopUntil: kst(2027, 1, 5, 11) }, ...say('!알림확인'),
    // 컴퓨터 시계가 7분 뒤로 갔다가 다시 맞는다
    { until: kst(2027, 1, 5, 21, 2) }, { shift: -7 * 60000 }, { until: kst(2027, 1, 5, 21, 30) }, { shift: 7 * 60000 },
    { until: kst(2027, 1, 7, 0, 30) },
    { compile: true }, { until: kst(2027, 1, 7, 12) },
];

/** 시나리오를 돌리고, 무언가 한 순간마다 그 내용을 적는다. */
async function play(bot, scenario) {
    const record = [];
    const actions = { total: 0, ticks: 0 };
    async function note(what) {
        bot.adopt();
        actions.total++;
        const done = await bot.collect();
        if (Object.values(done).some((list) => list.length > 0)) record.push(Object.assign({ at: stamp(bot.clock.wall()), what }, done));
    }
    await note('시작');
    for (const step of scenario) {
        if (step.until) {
            for (let fn = bot.clock.next(step.until); fn; fn = bot.clock.next(step.until)) {
                bot.sync();
                fn();
                actions.ticks++;
                await note('타이머');
            }
        }
        if (step.stopUntil) bot.clock.skipTo(step.stopUntil);
        if (step.shift) bot.clock.shiftBy(step.shift);
        bot.sync();
        if (step.rules) await bot.rules(step.rules);
        if (step.block) await bot.block(step.block);
        if (step.compile) { await bot.compile(); await note('컴파일 시작'); }
        if (step.say) { await bot.say(step.say, step.by); await note(`${step.by}: ${step.say}`); }
    }
    return { record, ticks: actions.ticks, timersLeft: bot.clock.count() };
}

const HEADERS = ['x-bot-token', 'content-type', 'accept'];
function normalize(entry, viaIris) {
    const calls = entry.calls.map((c) => [c.method, c.endpoint, c.body, ...HEADERS.map((h) => c.headers[h] || null)]);
    // 가짜 Iris 에서는 답장도 관리자 방으로 보낸 것이다
    const sent = viaIris ? entry.replies.map((text) => ({ room: ADMIN, text })).concat(entry.sent) : entry.sent;
    return { at: entry.at, what: entry.what, replies: viaIris ? [] : entry.replies, sent: sent.map((s) => [s.room, s.text]), calls, logs: entry.logs.map((l) => [l.level, l.text]) };
}

async function compareScenario(env) {
    const viaIris = Boolean(env.iris);
    // --iris 에서는 컴파일 이벤트를 흘려보낼 길이 없다(봇을 껐다 켜는 것으로 대신한다)
    const scenario = viaIris ? SCENARIO.slice(0, SCENARIO.findIndex((s) => s.compile)) : SCENARIO;
    const expected = await play(createReference(START, [OLD], viaIris), scenario);
    const actualBot = await createActual(START, [OLD], env);
    const actual = await play(actualBot, scenario);
    await actualBot.stop();

    let different = 0;
    const count = Math.max(expected.record.length, actual.record.length);
    for (let i = 0; i < count; i++) {
        const [a, b] = [expected.record[i], actual.record[i]].map((e) => (e ? normalize(e, viaIris) : null));
        if (JSON.stringify(a) === JSON.stringify(b)) continue;
        different++;
        if (different > 3) continue;
        console.log(`~ 다름: ${(a || b).at} ${(a || b).what}`);
        for (const key of ['at', 'what', 'replies', 'sent', 'calls', 'logs']) {
            const [x, y] = [a, b].map((e) => JSON.stringify(e && e[key]));
            if (x !== y) console.log(`   ${key}\n     지금 봇: ${String(x).slice(0, 400)}\n     실행기 : ${String(y).slice(0, 400)}`);
        }
    }
    const sum = (key, filter) => actual.record.reduce((n, e) => n + e[key].filter(filter || (() => true)).length, 0);
    const last = scenario.filter((s) => s.until).pop().until;
    console.log(`${viaIris ? '실행기 + Iris 연결부' : '실행기'}: ${stamp(START).slice(0, 16)} ~ ${stamp(last).slice(0, 16)}, 타이머 ${actual.ticks}번`);
    console.log(`  톡방 알림 ${sum('sent', (s) => s.room !== ADMIN)}건, 관리자에게 ${sum('sent', (s) => s.room === ADMIN) + sum('replies')}건, 서버 요청 ${sum('calls')}건(앱 푸시 ${sum('calls', (c) => c.endpoint === PUSH)}건)`);
    console.log(`  같은 순간 ${count - different} / 다른 순간 ${different}`);
    if (!viaIris && (actual.timersLeft !== 0 || expected.timersLeft !== 0)) { console.log('  다름: 컴파일이 시작됐는데 타이머가 남았다'); different++; }
    return different === 0;
}

/** 문제가 없는 9일을 돌려, 스크립트와 상관없이 계산한 달력과 맞춘다. */
async function compareCalendar(env) {
    const list = notifications(true);
    const bot = await createActual(START, [listRule(list)], env);
    const end = kst(2027, 1, 7, 0, 30);
    const { record } = await play(bot, [{ until: end }]);
    await bot.stop();

    const format = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
    const expected = [];
    for (let ms = Math.floor(START / 60000) * 60000 + 60000; ms <= end; ms += 60000) {
        const t = Object.fromEntries(format.formatToParts(ms).map((p) => [p.type, p.value]));
        for (const n of list) {
            if (n.hour !== Number(t.hour) || n.minute !== Number(t.minute)) continue;
            if (n.dayOfWeek && n.dayOfWeek !== t.weekday) continue;
            if (n.year && (n.year !== Number(t.year) || n.month !== Number(t.month) || n.day !== Number(t.day))) continue;
            for (const room of TARGETS) expected.push(stamp(ms).slice(0, 16) + ' ' + room + ' ' + n.message);
        }
    }
    const actual = [];
    let latest = 0;
    for (const e of record) {
        for (const s of e.sent) {
            if (s.room === ADMIN) continue;
            actual.push(e.at.slice(0, 16) + ' ' + s.room + ' ' + s.text);
            latest = Math.max(latest, Number(e.at.slice(17)));
        }
    }
    const missing = expected.filter((x) => !actual.includes(x));
    const extra = actual.filter((x) => !expected.includes(x));
    const same = missing.length === 0 && extra.length === 0 && actual.length === expected.length;
    console.log(`달력으로 따로 계산한 것과: 나가야 할 ${expected.length}건, 나간 ${actual.length}건, 빠짐 ${missing.length}, 더 나감 ${extra.length}. 가장 늦은 것은 ${latest.toFixed(1)}초`);
    if (!same) console.log('  ' + missing.concat(extra).slice(0, 5).join('\n  '));
    return same;
}

/** 진짜 타이머로 돌린다. 시작한 초를 조금씩 달리해 정각 맞추기가 어긋나지 않는지 본다. */
async function runRealClock(env) {
    const at = kst(2026, 12, 29, 21, 59, 57);
    const list = [22 * 60, 22 * 60 + 1].map((m) => ({ hour: Math.floor(m / 60), minute: m % 60, message: `${m % 60}분 알림` }));
    await env.api.rules([listRule(list)]);
    const bots = Array.from({ length: 20 }, (_, i) => {
        const offset = at + i * 97 - Date.now();
        const sent = [];
        const runtime = createRuntime({
            name: 'gsbot_loop', source: env.source, dataDir: path.join(env.dataDir, 'clock' + i),
            baseOverride: { [BOT_SERVER]: env.api.base },
            transport: { send(room, text) { if (room !== ADMIN) sent.push({ room, text, at: Date.now() + offset }); return true; }, canReply: () => true },
            prepare(context) {
                context.__shift = offset;
                vm.runInContext('Date = new Proxy(Date, { construct: (T, a) => (a.length ? new T(...a) : new T(Date.now())), get: (T, k) => (k === "now" ? () => T.now() + __shift : T[k]) });', context);
            },
        });
        return { runtime, sent };
    });
    await new Promise((resolve) => setTimeout(resolve, 65000));
    let bad = 0;
    const late = [];
    for (const { runtime, sent } of bots) {
        runtime.stop();
        const right = sent.length === 12 && sent.every((s, i) => s.room === TARGETS[i % 6] && s.text === `${i < 6 ? 0 : 1}분 알림` && stamp(s.at).slice(11, 16) === (i < 6 ? '22:00' : '22:01'));
        if (!right) { bad++; console.log('  다름: ' + JSON.stringify(sent.map((s) => [stamp(s.at).slice(11), s.room, s.text])).slice(0, 400)); }
        sent.forEach((s) => late.push(s.at % 60000));
    }
    console.log(`진짜 타이머: 봇 ${bots.length}개가 22:00 과 22:01 알림을 제 분에 한 번씩 ${bad === 0 ? '보냄' : '보내지 않음 ' + bad + '개'}. 늦은 정도 ${Math.min(...late)}~${Math.max(...late)}ms`);
    return bad === 0;
}

async function main() {
    const i = process.argv.indexOf('--source');
    const viaIris = process.argv.includes('--iris');
    const env = {
        api: await startMockApi(), iris: viaIris ? await startMockIris() : null,
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gsbot-loop-')),
        source: i >= 0 ? fs.readFileSync(process.argv[i + 1], 'utf8') : LOOP_SOURCE,
    };
    fs.mkdirSync(path.join(env.dataDir, 'gsbot_loop', 'Database'), { recursive: true });
    fs.writeFileSync(path.join(env.dataDir, 'gsbot_loop', 'Database', 'bot_api_token.txt'), TOKEN + '\n');
    // main.js 는 gsbot 에 등록된 관리자의 메시지만 gsbot_loop 에 넘긴다. 번호는 mock-iris.js 의 기본값
    fs.mkdirSync(path.join(env.dataDir, 'gsbot', 'Database'), { recursive: true });
    fs.writeFileSync(path.join(env.dataDir, 'gsbot', 'Database', 'admin.json'), JSON.stringify({ hash: '11112222' }));

    const results = process.argv.includes('--clock') ? [await runRealClock(env)] : [await compareScenario(env), await compareCalendar(env)];

    await Promise.all([env.api.stop(), env.iris && env.iris.stop()]);
    fs.rmSync(env.dataDir, { recursive: true, force: true });
    const ok = results.every(Boolean);
    console.log(ok ? '모두 같음' : '다른 것이 있음');
    process.exitCode = ok ? 0 : 1;
}

main();
