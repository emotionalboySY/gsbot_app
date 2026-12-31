#!/usr/bin/env node
/**
 * test-runtime.js — 실행기(iris/runtime.js)의 실패 상황과 폰과 다른 점 검증
 *
 * 정상 동작은 compare-runtime.js 가 전수로 본다. 여기서는 그 비교에 없는 것을 본다 —
 * 무응답·연결 실패·오류 응답, 토큰, 시간대, 파일, 다른 방이 밀리지 않는지.
 *
 *   node tools/test-runtime.js
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createRuntime, javaUrlEncode, Event } = require('../iris/runtime.js');
const { PRELUDE, BOT_SOURCE } = require('./harness.js');
const { startMockApi } = require('./mock-api.js');

const SOURCE = fs.readFileSync(BOT_SOURCE, 'utf8');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gsbot-runtime-'));
const LIMIT_MS = 400;
const NO_ANSWER = /서버가 응답하지 않습니다/;
const CODE_ERROR = /명령어 실행에 오류가 발생했습니다/;

let failed = 0;
let seq = 0;
function check(name, ok, detail) {
    if (!ok) failed++;
    console.log(`${ok ? '  OK ' : '  실패'} ${name}${ok || detail === undefined ? '' : '  → ' + JSON.stringify(detail)}`);
}

function newBot(base, options) {
    const o = options || {};
    const dataDir = o.dataDir || path.join(ROOT, 'bot' + ++seq);
    for (const [file, text] of Object.entries(o.database || {})) {
        fs.mkdirSync(path.join(dataDir, 'Database'), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'Database', file), text);
    }
    const replies = [];
    const sent = [];
    const logs = [];
    const runtime = createRuntime({
        name: 'gsbot', source: o.source || SOURCE, dataDir, maxTimeoutMs: LIMIT_MS,
        transport: { send(room, text) { sent.push({ room, text }); return true; }, canReply: () => true },
        baseOverride: { 'https://botapi.maple-ing.com': base },
        log: (level, text) => logs.push(level + ' ' + text),
        prepare: o.now ? (context) => vm.runInContext(PRELUDE, context)(1, o.now) : undefined,
    });
    const say = (content, extra) => runtime.emit((extra || {}).event || Event.MESSAGE, {
        content, room: (extra || {}).room || '테스트방', isGroupChat: true, isDebugRoom: false,
        author: { name: '테스터', hash: (extra || {}).hash || null },
        reply(text) { replies.push({ room: (extra || {}).room || '테스트방', text: String(text) }); return true; },
    });
    return { runtime, say, replies, sent, logs, dataDir, text: () => (replies[0] || {}).text || '' };
}

async function main() {
    const api = await startMockApi();
    const reset = async (rules) => { await api.rules(rules || []); await api.drain(); };

    console.log('\n▸ 서버가 답하지 않는다');
    for (const hang of ['reply', 'body']) {
        await reset([{ path: '/', hang }]);
        const bot = newBot(api.base);
        const started = Date.now();
        bot.say('/6차 0 20');
        await bot.runtime.idle();
        const calls = await api.drain();
        check(`${hang === 'reply' ? '응답 자체가 없음' : '본문이 오다가 멈춤'}: 무응답 안내`, NO_ANSWER.test(bot.text()), bot.text());
        check('  다른 방을 막는 재시도를 하지 않는다', calls.length === 1, calls.length);
        check('  제한 시간에 끝난다', Date.now() - started < LIMIT_MS + 300, Date.now() - started);
        check('  관리자에게 [서버 연결 실패]', /\[서버 연결 실패\]/.test((bot.sent[0] || {}).text), bot.sent);
    }

    console.log('\n▸ 연결이 안 되거나 끊긴다');
    {
        const probe = net.createServer().listen(0, '127.0.0.1');
        await new Promise((resolve) => probe.once('listening', resolve));
        const closed = `http://127.0.0.1:${probe.address().port}`;
        await new Promise((resolve) => probe.close(resolve));
        const refused = newBot(closed);
        refused.say('/6차 0 20');
        await refused.runtime.idle();
        check('연결 거부: 무응답 안내', NO_ANSWER.test(refused.text()), refused.text());

        await reset([{ path: '/', reset: true }]);
        const dropped = newBot(api.base);
        dropped.say('/6차 0 20');
        await dropped.runtime.idle();
        check('도중에 끊김: 무응답 안내', NO_ANSWER.test(dropped.text()), dropped.text());
    }

    console.log('\n▸ 서버가 이상한 답을 준다');
    for (const [name, rule] of [['500 HTML', { status: 500, text: '<html>오류</html>' }], ['빈 본문', { text: '' }], ['JSON 이 아님', { text: 'not json' }]]) {
        await reset([Object.assign({ path: '/' }, rule)]);
        const bot = newBot(api.base);
        bot.say('/6차 0 20');
        await bot.runtime.idle();
        check(`${name}: 코드 오류 안내`, CODE_ERROR.test(bot.text()), bot.text());
    }

    console.log('\n▸ POST (본캐 설정, 건의)');
    {
        await reset([{ path: '/api/main_character/set', hang: 'reply', times: 1 }]);
        const bot = newBot(api.base, { database: { 'bot_api_token.txt': 'TEST-TOKEN\n' } });
        bot.say('/본캐 엽이감성');
        await bot.runtime.idle();
        const posts = (await api.drain()).filter((c) => c.method === 'POST');
        check('첫 요청이 무응답이면 한 번 더 보내 성공', posts.length === 2 && /MOCK POST/.test(bot.text()), [posts.length, bot.text()]);
        check('토큰을 싣는다', posts.every((c) => c.headers['x-bot-token'] === 'TEST-TOKEN'));
        check('JSON 으로 보낸다', /application\/json/.test(posts[0].headers['content-type']) && JSON.parse(posts[0].body).talkProfileName === '테스터', posts[0].body);

        await reset([{ path: '/api/administrator/suggestion', status: 401, text: '{}' }]);
        const noToken = newBot(api.base);
        noToken.say('/건의 첫 줄\n둘째  줄');
        await noToken.runtime.idle();
        const [call] = await api.drain();
        check('토큰 파일이 없으면 헤더도 없다', !('x-bot-token' in call.headers));
        check('여러 줄 건의가 그대로 간다', JSON.parse(call.body).content === '첫 줄\n둘째  줄', call.body);
        check('저장이 거절돼도 관리자에게 닿았으면 접수로 안내', /건의가 접수되었습니다/.test(noToken.text()), noToken.text());
    }
    {
        await reset();
        const bot = newBot(api.base, { database: { 'bot_api_token.txt': 'TEST-TOKEN' } });
        bot.say('/6차 0 20');
        await bot.runtime.idle();
        const [call] = await api.drain();
        check('일반 조회에는 토큰을 싣지 않는다 (지금 봇과 같음)', !('x-bot-token' in call.headers));
    }

    console.log('\n▸ 한 방이 느려도 다른 방은 먼저 답한다');
    {
        await reset([{ path: '/info_six', delayMs: 250 }]);
        const bot = newBot(api.base);
        bot.say('/6차 엽이감성', { room: '느린 방' });
        bot.say('/선데이', { room: '빠른 방' });
        await bot.runtime.idle();
        check('답장 순서', bot.replies.map((r) => r.room).join() === '빠른 방,느린 방', bot.replies.map((r) => r.room));
    }

    console.log('\n▸ 시간대는 컴퓨터 설정과 무관하게 KST');
    {
        await reset();
        const midnight = newBot(api.base, { now: Date.UTC(2026, 11, 28, 15, 30) });   // KST 00:30
        midnight.say('/6차 엽이감성');
        await midnight.runtime.idle();
        check('KST 0시 30분: 넥슨 점검 안내가 붙는다', /0시 ~ 2시/.test(midnight.text()), midnight.text());
        const noon = newBot(api.base, { now: Date.UTC(2026, 11, 28, 3, 0) });
        noon.say('/6차 엽이감성');
        await noon.runtime.idle();
        check('KST 정오: 붙지 않는다', noon.replies.length === 1 && !/0시 ~ 2시/.test(noon.text()), noon.text());
    }

    console.log('\n▸ 명령이 아닌 것');
    {
        const bot = newBot(api.base);
        bot.say('짜장 vs 짬뽕');
        check('vs 고르기', ['짜장', '짬뽕'].includes(bot.text()), bot.text());
        bot.say('안녕하세요'); bot.say('/없는명령'); bot.say('/constructor');
        check('일반 대화와 없는 명령에는 답하지 않는다', bot.replies.length === 1, bot.replies);
    }

    console.log('\n▸ 파일과 권한');
    {
        await reset();
        const first = newBot(api.base, { database: { 'admin_token.txt': 'ENROLL' } });
        first.say('@@관리자등록 ENROLL', { event: Event.COMMAND, hash: 'user-1' });
        first.runtime.stop();
        const again = newBot(api.base, { dataDir: first.dataDir });
        again.say('@@관리자확인', { event: Event.COMMAND, hash: 'user-1' });
        check('관리자 등록이 재시작 뒤에도 남는다', /등록 계정: 테스터/.test(again.text()), again.text());

        again.say('@@스크립트갱신 gsbot', { event: Event.COMMAND, hash: 'user-1' });
        check('폰 전용 @@스크립트갱신 은 거절된다', /허용하지 않은 주소/.test(again.replies[1].text), again.replies[1]);
        check('  아무 파일도 쓰지 않는다', !fs.existsSync(path.join(first.dataDir, 'sdcard')));

        const escape = newBot(api.base, { source: 'try { Database.writeString("../../밖.txt", "x"); Log.i("씀"); } catch (e) { Log.i("막힘"); }' });
        check('데이터 폴더 밖에는 쓸 수 없다', escape.logs.join() === 'i 막힘', escape.logs);
    }

    console.log('\n▸ 멈춘 뒤 늦게 온 응답은 버린다');
    {
        await reset([{ path: '/', delayMs: 100 }]);
        const bot = newBot(api.base);
        bot.say('/6차 0 20');
        bot.runtime.stop();
        await bot.runtime.idle();
        check('답장하지 않는다', bot.replies.length === 0, bot.replies);
    }

    console.log('\n▸ gsbot_loop 가 쓰는 자바 HTTP (정상 동작은 compare-loop.js 가 본다)');
    {
        const run = (body) => newBot(api.base, {
            source: `const open = (url) => new (Java.type("java.net.URL"))(url).openConnection(); try { ${body} } catch (e) { Log.i(e); }`,
        }).logs.join('|');
        const url = '"https://botapi.maple-ing.com/x"';
        await reset([{ path: '/x', text: '가\r\n나\n\n다\n' }]);
        const lines = run(`const r = new (Java.type("java.io.BufferedReader"))(new (Java.type("java.io.InputStreamReader"))(open(${url}).getInputStream(), "UTF-8")); const out = []; for (let l; (l = r.readLine()) !== null;) out.push(l); Log.i(JSON.stringify(out));`);
        check('여러 줄 응답을 한 줄씩 읽는다', lines === 'i ["가","나","","다"]', lines);
        await reset([{ path: '/x', status: 500 }]);
        const error = run(`const c = open(${url}); Log.i(c.getResponseCode()); c.getInputStream();`);
        check('오류 응답은 번호를 주고, 본문을 읽으려 하면 예외', /^i 500\|i java\.io\.IOException/.test(error), error);
        check('  서버에는 한 번만 묻는다', (await api.drain()).length === 1);
        const outside = run('open("https://example.com/").getResponseCode();');
        check('봇 서버가 아닌 주소는 막는다', /허용하지 않은 주소/.test(outside), outside);
        const other = run('Java.type("java.lang.Runtime");');
        check('다른 자바 클래스는 없다', /java\.lang\.Runtime is not allowed/.test(other), other);
    }

    console.log('\n▸ 주소 인코딩은 자바와 같다');
    check('URLEncoder.encode', javaUrlEncode("a b*~!'()_-.한글&=/") === 'a+b*%7E%21%27%28%29_-.%ED%95%9C%EA%B8%80%26%3D%2F', javaUrlEncode("a b*~!'()_-.한글&=/"));

    await api.stop();
    fs.rmSync(ROOT, { recursive: true, force: true });
    console.log(`\n${failed === 0 ? '전부 통과' : failed + '건 실패'}\n`);
    process.exitCode = failed === 0 ? 0 : 1;
}

main();
