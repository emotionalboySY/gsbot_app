#!/usr/bin/env node
/**
 * test-guard.js — 고장 알림(iris/guard.js, iris/health.js) 검증
 *
 * 앞부분은 상태를 지어내 언제 무엇을 알리는지 본다. 뒷부분은 봇을 다른 프로세스로 켜고 가짜
 * Iris 와 봇을 정말로 끄고 멈춰서, 가짜 봇 서버에 푸시 요청이 오는지 본다. 봇과 감시의 시계를
 * 함께 앞으로 돌려 기다리는 시간을 줄인다. 진짜 봇 서버에는 아무것도 보내지 않는다.
 *
 *   node tools/test-guard.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork, spawnSync } = require('child_process');

const PUSH = '/api/fcm/send-all';
const MINUTE = 60 * 1000;
const FAST_CHECK_MS = 25;                // main.js 가 30초마다 하는 Iris 확인을 시험에서는 이 간격으로
const ADMIN = '100000000000001';
const OPEN = '18000000000000003';
const GROUP = '100000000000002';
const PROBE = '18000000000000007';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 봇 프로세스 ─────────────────────────────────────────────────────────────

function runBot(config, apiBase) {
    const { start } = require('../iris/main.js');
    let offset = 0;
    const starting = start(config, {
        log() {},
        bridge: { irisTimeoutMs: 400, now: () => Date.now() + offset },
        runtime: { maxTimeoutMs: 400, baseOverride: { 'https://botapi.maple-ing.com': apiBase } },
    });
    // 두 봇의 스크립트는 위에서 이미 켜졌다. 이제부터 거는 것 가운데 Iris 확인만 빠르게 돌린다
    const original = global.setInterval;
    const onChecked = [];
    global.setInterval = (fn, ms) => (!String(fn).includes('ensureWebhook') ? original(fn, ms) : original(async () => {
        const waiting = onChecked.splice(0);
        await fn();
        waiting.forEach((done) => done());
    }, FAST_CHECK_MS));
    process.on('message', (m) => {
        if (m.freeze) process.send({ ack: true }, () => { for (;;); });   // 살아 있지만 아무 일도 못 하는 상태
        // 시계를 돌린 뒤에 시작한 Iris 확인이 두 번 끝나면 답한다
        offset = m.offset;
        onChecked.push(() => onChecked.push(() => process.send({ ack: true })));
    });
    starting.then(() => process.send({ ready: true }));
    process.on('disconnect', () => process.exit());   // 시험이 중간에 죽어도 봇이 남지 않게
}

// ── 시험 ────────────────────────────────────────────────────────────────────

let failed = 0;
function check(name, ok, detail) {
    if (!ok) failed++;
    console.log(`${ok ? '  OK ' : '  실패'} ${name}${ok || detail === undefined ? '' : '  → ' + JSON.stringify(detail).slice(0, 600)}`);
}

/** 지어낸 상태로 1분마다 확인시키고, 보낸 푸시를 "분:종류" 로 모은다. */
function simulate(minutes, statusAt, { deliver = () => true, step = 1, from = 0 } = {}) {
    const { decide, emptyMemory } = require('../iris/guard.js');
    const T0 = Date.parse('2026-12-29T03:00:00+09:00');
    const memory = emptyMemory();
    const pushes = [];
    for (let min = from; min < minutes; min += step) {
        const at = (m) => T0 + m * MINUTE;
        const partial = statusAt(min, at);
        const status = partial && Object.assign({ startedAt: T0, iris: { ok: true, since: T0 }, heardAt: at(min), deafSince: null, lost: [] }, partial);
        for (const push of decide(status, memory, at(min))) {
            if (!deliver(min, push)) continue;
            push.done();
            pushes.push({ min, kind: push.kind, title: push.title, body: push.body });
        }
    }
    return Object.assign(pushes, { brief: pushes.map((p) => `${p.min}:${p.kind}`).join(' ') });
}

function decisions() {
    const during = (from, to, broken) => (min, at) => (min >= from && min < to ? broken(min, at) : {});
    const is = (name, pushes, want) => check(name, pushes.brief === want, pushes.brief);
    const irisDown = (from) => (min, at) => ({ iris: { ok: false, since: at(from) } });

    console.log('\n▸ 언제 알리나');
    is('이틀 동안 멀쩡하면 아무것도 보내지 않는다', simulate(2880, () => ({})), '');
    is('봇이 2분 멈췄다 돌아오면 알리지 않는다', simulate(60, during(10, 12, () => null)), '');
    is('3분이면 알리고, 돌아오면 복구를 알린다', simulate(60, during(10, 20, () => null)), '13:bot 20:recovered');
    is('계속 멈춰 있으면 2시간마다 다시 알린다', simulate(400, during(10, 999, () => null)), '13:bot 133:bot 253:bot 373:bot');
    is('Iris 가 2분 끊기면 알리지 않는다', simulate(60, during(10, 12, irisDown(10))), '');
    is('Iris 가 3분 끊기면 알린다', simulate(60, during(10, 20, irisDown(10))), '13:iris 20:recovered');
    is('카카오톡이 끊긴 것은 바로 알린다', simulate(60, during(12, 30, (min, at) => ({ heardAt: at(5), deafSince: at(10) }))), '12:kakao 30:recovered');
    is('나았다 고장 나기를 되풀이해도 30분에 한 번만', simulate(100, (min) => (min % 10 < 5 ? null : {})), '3:bot 5:recovered 33:bot 35:recovered 63:bot 65:recovered 93:bot 95:recovered');
    is('30분 안에 세 번 다시 켜지면 알린다', simulate(80, (min, at) => ({ startedAt: at(min < 10 ? 0 : min < 15 ? 10 : min < 20 ? 15 : 20) })), '20:restart 40:recovered');
    is('두 번이면 알리지 않는다', simulate(80, (min, at) => ({ startedAt: at(min < 10 ? 0 : min < 15 ? 10 : 15) })), '');
    is('설정 파일이 깨지면 알린다', simulate(60, during(10, 20, () => undefined)), '13:config 20:recovered');
    is('감시가 오래 쉬었으면 그사이 멈춘 것으로 치지 않는다', simulate(100, (min) => (min === 0 || min === 60 ? null : min > 60 ? {} : null), { step: 60 }), '');

    console.log('\n▸ 봇이 다시 켜져도 헷갈리지 않는다');
    is('카카오톡이 끊긴 채 봇만 다시 켜지면 나았다고 하지 않는다',
        simulate(60, (min, at) => (min < 10 ? {} : min < 20 ? { deafSince: at(8), heardAt: at(5) } : { startedAt: at(20), heardAt: min < 40 ? null : at(min) })), '10:kakao 40:recovered');

    console.log('\n▸ 나가지 않은 메시지');
    const lost = (at, ...mins) => mins.map((m, i) => ({ room: i % 2 ? '일반 그룹' : '앙메톡', at: at(m), lostAt: at(m + 2) }));
    const once = simulate(200, (min, at) => ({ lost: min >= 12 ? lost(at, 10) : [] }));
    is('한 번만 알린다', once, '12:lost');
    check('  몇 시에 어느 방인지 적는다', /1건이 톡방에 뜨지 않았습니다 \(03:10\)\.\n앙메톡 1건/.test(once[0].body), once[0].body);
    const more = simulate(200, (min, at) => ({ lost: lost(at, 10, 11, 12, 20).filter((e) => e.lostAt <= at(min)) }));
    is('이어서 생긴 것은 30분 뒤에 모아서', more, '12:lost 42:lost');
    check('  이미 알린 것은 빼고 센다', /3건.*\(03:11 ~ 03:20\)/.test(more[1].body), more[1].body);
    const broken = simulate(100, (min, at) => ({ deafSince: min >= 12 && min < 30 ? at(10) : null, heardAt: at(min < 30 ? 5 : min), lost: min >= 12 ? lost(at, 10) : [] }));
    is('카카오톡이 끊긴 동안에는 미뤘다가 나은 뒤에', broken, '12:kakao 30:recovered 31:lost');

    console.log('\n▸ 보낸 것이 나갔는지 판단한다');
    {
        const { createHealth } = require('../iris/health.js');
        const run = (steps) => {
            let now = 0;
            const health = createHealth(() => now);
            health.irisChecked(0);
            steps(health, (minutes) => { now += minutes * MINUTE; });
            const status = health.status();
            return `${status.lost.length}${status.deafSince === null ? '' : ' 끊김'}`;
        };
        const twice = (h) => { h.accepted('1', '방'); h.accepted('1', '방'); };
        check('모두 돌아오면 괜찮다', run((h, wait) => { twice(h); h.heard('1', true); h.heard('1', true); wait(3); }) === '0');
        check('하나만 돌아오면 하나를 센다', run((h, wait) => { twice(h); wait(1); h.heard('1', true); wait(3); }) === '1');
        check('남의 메시지는 돌아온 것으로 치지 않는다', run((h, wait) => { h.accepted('1', '방'); wait(1); h.heard('1', false); wait(3); }) === '1');
        check('다른 방에 돌아온 것도', run((h, wait) => { h.accepted('1', '방'); wait(1); h.heard('2', true); wait(3); }) === '1');
        check('아무것도 오지 않으면 끊긴 것으로 본다', run((h, wait) => { h.accepted('1', '방'); wait(3); }) === '1 끊김');
        check('2분이 안 됐으면 기다린다', run((h, wait) => { h.accepted('1', '방'); wait(1); }) === '0');
        // 그사이의 웹훅은 사라지므로 나갔는지 알 수 없다. 나갔는데 못 나갔다고 하지 않는다
        check('보낸 직후 Iris 가 다시 켜졌으면 단정하지 않는다', run((h, wait) => { h.accepted('1', '방'); wait(1); h.irisChecked(30000); wait(3); }) === '0');
        check('Iris 가 끊겼을 때도', run((h, wait) => { h.accepted('1', '방'); wait(1); h.irisChecked(null); wait(3); }) === '0');
    }

    console.log('\n▸ 푸시가 나가지 않을 때');
    is('나갈 때까지 매분 다시 시도하고 한 번만 보낸다', simulate(60, during(10, 999, () => null), { deliver: (min) => min >= 25 }), '25:bot');
    is('못 보낸 채 나으면 복구도 보내지 않는다', simulate(60, during(10, 20, () => null), { deliver: (min) => min >= 25 }), '');
}

async function main() {
    decisions();

    const { check: guard } = require('../iris/guard.js');
    const { startMockApi } = require('./mock-api.js');
    const { startMockIris } = require('./mock-iris.js');
    const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gsbot-guard-'));
    const dataDir = path.join(ROOT, 'data');
    const api = await startMockApi();
    const iris = await startMockIris();
    const freePort = await new Promise((resolve) => {
        const probe = require('net').createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
    });
    const config = {
        irisUrl: iris.url, webhook: { host: '127.0.0.1', port: freePort }, dataDir, probeRoom: PROBE, phoneRooms: [],
        rooms: [{ id: ADMIN, name: '승엽[EmotionB_SY]', direct: true }, { id: GROUP, name: '일반 그룹' }, { id: OPEN, name: '앙메톡' }],
    };
    fs.mkdirSync(path.join(dataDir, 'gsbot_loop', 'Database'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'gsbot_loop', 'Database', 'bot_api_token.txt'), 'secret-bot-token\n');

    let bot = null;
    let offset = 0;
    const logs = [];
    const ask = (message) => new Promise((resolve) => { bot.once('message', resolve); bot.send(message); });
    async function startBot() {
        bot = fork(__filename, ['--bot', JSON.stringify(config), api.base]);
        await new Promise((resolve, reject) => {
            bot.once('message', resolve);
            bot.once('exit', (code) => reject(new Error('봇이 켜지지 않음: ' + code)));
        });
        bot.removeAllListeners('exit');
        await ask({ offset });
    }
    const kill = () => new Promise((resolve) => { bot.once('exit', resolve); bot.kill('SIGKILL'); bot = null; });

    /** 시계를 분 단위로 앞으로 돌리며 그때마다 감시를 한 번씩 돌리고, 새로 온 푸시를 모은다. */
    async function pass(minutes, { step = 1, frozen = false } = {}) {
        const pushes = [];
        for (let i = 0; i < minutes; i += step) {
            offset += step * MINUTE;
            if (bot && !frozen) await ask({ offset });
            await guard(config, { log: (text) => logs.push(text), now: () => Date.now() + offset, pushUrl: api.base + PUSH, timeoutMs: 700 });
            for (const call of await api.drain()) {
                if (call.endpoint !== PUSH) continue;
                const push = JSON.parse(call.body);
                // gsbot_loop 는 켜질 때마다 "알림 데이터" 푸시를 스스로 보낸다. 그것은 세지 않는다
                if (push.data.type === 'gsbot_iris') pushes.push(Object.assign(push, { token: call.headers['x-bot-token'] }));
            }
        }
        return pushes;
    }
    const kinds = (pushes) => pushes.map((p) => p.data.kind).join();
    /** 명령을 보내고 방에 나간 답장을 돌려준다. 2초 안에 없으면 빈 목록 */
    async function command(chatId = OPEN, waitMs = 2000) {
        await iris.receive([{ chatId, msg: '/선데이' }]);
        for (const until = Date.now() + waitMs; Date.now() < until; await sleep(20)) {
            const sent = await iris.sent();
            if (sent.length > 0) return sent;
        }
        return [];
    }
    /** 앞 시험의 재발송 간격이 다음 시험에 남지 않게 한다 */
    async function settle() {
        await command();
        await pass(35, { step: 5 });
        await iris.sent();
    }

    await startBot();
    await api.drain();                          // 켜질 때 gsbot_loop 가 하는 "데이터 업데이트" 푸시
    await iris.sent();

    console.log('\n▸ [실제로] 멀쩡할 때');
    {
        const answered = (await command()).length;
        const busy = await pass(5);
        check('명령에 답하고 있으면 푸시가 없다', answered === 1 && busy.length === 0, busy);
        const quiet = await pass(120, { step: 5 });
        const sent = await iris.sent();
        check('2시간 동안 아무도 말하지 않아도 푸시가 없다', quiet.length === 0, quiet);
        check('  30분쯤마다 확인용 방에만 한 건씩 보내 본다', sent.length >= 3 && sent.length <= 4 && sent.every((s) => s.room === PROBE), sent);
    }

    console.log('\n▸ [실제로] 봇 프로세스를 강제로 죽인다');
    {
        await settle();
        await kill();
        check('2분까지는 알리지 않는다', (await pass(3)).length === 0);
        const pushes = await pass(1);
        check('3분이면 푸시가 나간다', kinds(pushes) === 'bot' && pushes[0].title === '[봇 고장] 봇이 멈춤', pushes);
        check('  봇 서버 토큰을 싣는다', pushes[0].token === 'secret-bot-token');
        check('  서버가 받는 모양이다 (data 는 문자열만)', pushes[0].body.length > 0 && Object.values(pushes[0].data).every((v) => typeof v === 'string'), pushes[0]);
        check('죽어 있는 동안 되풀이하지 않는다', (await pass(20, { step: 4 })).length === 0);
        await startBot();
        check('다시 켜지면 복구를 한 번 알린다', kinds(await pass(3)) === 'recovered');
    }
    {
        await settle();
        const pushes = [];
        for (let i = 0; i < 3; i++) { await kill(); await startBot(); pushes.push(kinds(await pass(2))); }
        check('금방 되살아나도 세 번 되풀이되면 알린다', pushes.join('|') === '||restart', pushes);
        check('  더는 꺼지지 않으면 복구를 알린다', kinds(await pass(40, { step: 4 })) === 'recovered');
    }

    console.log('\n▸ [실제로] 봇이 살아 있지만 멈춰 있다');
    {
        await settle();
        await ask({ freeze: true });
        const pushes = await pass(5, { frozen: true });
        check('푸시가 나간다', kinds(pushes) === 'bot', pushes);
        await kill();
        await startBot();
        check('다시 켜면 복구를 알린다', kinds(await pass(2)) === 'recovered');
    }

    console.log('\n▸ [실제로] Iris 를 끈다');
    {
        await settle();
        await iris.set({ down: true });
        check('1분 만에 돌아오면 알리지 않는다', (await pass(1)).length === 0);
        await iris.set({ down: false });
        check('  돌아온 뒤에도', (await pass(2)).length === 0);
        await iris.set({ down: true });
        const pushes = await pass(6);
        check('계속 꺼져 있으면 푸시가 나간다', kinds(pushes) === 'iris', pushes);
        await iris.set({ down: false, endpoint: '' });
        check('켜지면 복구를 알린다', kinds(await pass(2)) === 'recovered');
        check('  명령에도 다시 답한다', (await command()).length === 1);
    }
    {
        await settle();
        await iris.set({ observing: false });
        check('Iris 는 켜져 있지만 카카오톡 DB 를 못 읽을 때도 알린다', kinds(await pass(6)) === 'iris');
        await iris.set({ observing: true });
        check('  나으면 복구를 알린다', kinds(await pass(2)) === 'recovered');
    }

    console.log('\n▸ [실제로] 카카오톡이 로그아웃된다 (Iris 는 접수했다고 답한다)');
    {
        await settle();
        await iris.set({ reply: 'mute' });
        await command(GROUP, 400);
        const pushes = await pass(5);
        check('보낸 것이 돌아오지 않으면 푸시가 나간다', kinds(pushes) === 'kakao', pushes);
        await iris.set({ reply: null });
        await command();
        const after = await pass(3);
        check('나으면 복구와 못 나간 메시지를 알린다', kinds(after) === 'recovered,lost' && /1건.*\n일반 그룹 1건/.test(after[1].body), after);
    }
    {
        await settle();
        await iris.set({ reply: 'mute' });
        const pushes = await pass(40, { step: 2 });
        check('아무도 말하지 않는 새벽에도 40분 안에 알아챈다', kinds(pushes) === 'kakao', pushes);
        await iris.set({ reply: null });
        const after = await pass(40, { step: 2 });
        check('  나으면 저절로 알아채고, 확인용 메시지는 못 나간 것으로 세지 않는다', kinds(after) === 'recovered', after);
    }

    console.log('\n▸ [실제로] 한 방에만 보내지 못한다');
    {
        await settle();
        await iris.set({ rejectRooms: [GROUP] });
        await command(GROUP, 400);
        const pushes = await pass(5);
        check('어느 방인지 알린다', kinds(pushes) === 'lost' && /일반 그룹 1건/.test(pushes[0].body), pushes);
        await iris.set({ rejectRooms: [] });
    }

    console.log('\n▸ [실제로] 푸시도 나가지 않는다');
    {
        await settle();
        await kill();
        const FAILURES = {
            '서버 오류 500': { status: 500, text: '{}' },
            '토큰 거절 401': { status: 401, text: '{"success":false}' },
            '200 이지만 실패': { status: 200, text: '{"success":false,"message":"등록된 기기 없음"}' },
            '200 이지만 받은 기기 0대': { status: 200, text: '{"success":true,"response":{"successCount":0,"failureCount":2}}' },
            '응답 없음': { hang: 'reply' },
            '연결 끊김': { reset: true },
        };
        await pass(3);
        for (const [name, rule] of Object.entries(FAILURES)) {
            logs.length = 0;
            await api.rules([Object.assign({ path: PUSH }, rule)]);
            const tried = await pass(1);
            check(`${name}: 실패로 보고 이유를 적는다`, kinds(tried) === 'bot' && logs.length === 1 && /푸시 실패/.test(logs[0]), logs);
        }
        await api.rules([]);
        check('서버가 나으면 보낸다', kinds(await pass(1)) === 'bot');
        check('  그 뒤로는 되풀이하지 않는다', (await pass(3)).length === 0);
        await startBot();
        await pass(2);
    }

    console.log('\n▸ 남기는 것');
    {
        const left = fs.readFileSync(path.join(dataDir, 'guard.json'), 'utf8') + logs.join('\n');
        check('기억 파일과 기록에 토큰과 대화 내용이 없다', !/secret-bot-token|비밀|선데이/.test(left), left);
        const status = await (await fetch(`http://127.0.0.1:${freePort}/status`)).text();
        check('봇의 상태 응답에도 없다', !/secret-bot-token|비밀|선데이|MOCK/.test(status), status);
    }

    console.log('\n▸ systemd 가 부르는 방식대로 (진짜 주소로 가는 요청은 가짜 서버로 돌린다)');
    {
        const redirect = path.join(ROOT, 'redirect.js');
        fs.writeFileSync(redirect, `const http = require('http');
            require('https').request = (url, options, done) => http.request(${JSON.stringify(api.base)} + new URL(url).pathname, options, done);`);
        const file = path.join(ROOT, 'config.json');
        const run = () => spawnSync(process.execPath, ['-r', redirect, path.join(__dirname, '..', 'iris', 'guard.js'), file], { encoding: 'utf8' });
        const memoryFile = path.join(dataDir, 'guard.json');
        const remember = (change) => fs.writeFileSync(memoryFile, JSON.stringify(Object.assign({ checkedAt: Date.now() - MINUTE }, change)));
        const pushed = async () => (await api.drain()).filter((c) => c.endpoint === PUSH).map((c) => JSON.parse(c.body).data.kind).join();

        fs.writeFileSync(file, JSON.stringify(config));
        fs.rmSync(memoryFile);
        await api.drain();
        const fine = run();
        check('멀쩡하면 조용히 0 으로 끝난다', fine.status === 0 && fine.stdout + fine.stderr === '' && await pushed() === '', fine);
        await kill();
        remember({ silentSince: Date.now() - 4 * MINUTE });
        const dead = run();
        check('봇이 죽어 있으면 푸시를 보낸다', dead.status === 0 && /푸시 보냄/.test(dead.stdout) && await pushed() === 'bot', dead);
        fs.writeFileSync(file, '{ 깨진 설정');
        remember({ configSince: Date.now() - 4 * MINUTE });
        const bad = run();
        check('설정 파일이 깨져 있어도 푸시를 보낸다', /설정을 읽지 못함/.test(bad.stderr) && await pushed() === 'config', bad);
        fs.writeFileSync(memoryFile, '깨진 기억');
        check('기억 파일이 깨져 있어도 돈다', run().status === 0);
    }

    await Promise.all([api.stop(), iris.stop()]);
    fs.rmSync(ROOT, { recursive: true, force: true });
    console.log(`\n${failed === 0 ? '전부 통과' : failed + '건 실패'}\n`);
    process.exitCode = failed === 0 ? 0 : 1;
}

if (process.argv[2] === '--bot') runBot(JSON.parse(process.argv[3]), process.argv[4]);
else main();
