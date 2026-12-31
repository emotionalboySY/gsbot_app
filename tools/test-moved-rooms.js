#!/usr/bin/env node
/**
 * test-moved-rooms.js — 방을 새 봇(iris/)에 하나씩 넘기는 동안의 두 봇 검증
 *
 * 앞부분은 폰 봇만 본다. 뒷부분은 폰 봇(harness)과 새 봇(iris/main.js + 가짜 Iris)을 함께
 * 켜고 방을 하나씩 넘기면서, 단계마다 모든 방에서 답장·공지·정기 알림이 딱 한 번씩
 * 나가는지 센다. 두 번이면 도배이고, 0번이면 그 방의 봇이 사라진 것이다.
 *
 *   node tools/test-moved-rooms.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createJava } = require('../iris/java-http.js');
const { start, loadConfig } = require('../iris/main.js');
const { loadBot, PRELUDE } = require('./harness.js');
const { startMockApi } = require('./mock-api.js');
const { startMockIris } = require('./mock-iris.js');

const LOOP_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'Bots', 'gsbot_loop', 'gsbot_loop.js'), 'utf8');
const MOVED = '/sdcard/msgbot/Bots/gsbot/moved_rooms.json';
const ADMIN = '승엽[EmotionB_SY]';
const TARGETS = ['그녀석의 재획교실', '무친자들의 모임', '아케인 편안길드', '앙메톡', '06-21', '집사 네 마리'];   // 넘길 순서
const admin = { name: ADMIN, hash: 'phone-admin' };
const NOW = Date.UTC(2026, 11, 31, 12, 59, 40);   // 21:59:40 KST
const ALARMS = JSON.stringify([{ hour: 22, minute: 0, message: '알림 하나' }]);
const LIST = '/api/intervalMessage/all';
const PUSH = '/api/fcm/send-all';

let failed = 0;
function check(name, ok, detail) {
    if (!ok) failed++;
    console.log(`${ok ? '  OK ' : '  실패'} ${name}${ok || detail === undefined ? '' : '  → ' + JSON.stringify(detail).slice(0, 500)}`);
}

/** 폰의 gsbot. files 를 gsbot_loop 와 나눠 가진다. */
function phoneGsbot(files) {
    const bot = loadBot({ files, adminHash: admin.hash, adminToken: 'phone-token' });
    const say = (content, room, author) => bot.send({ content, room, author: author || admin }, content.startsWith('@@') ? 'command' : 'message');
    return { bot, say, texts: (...args) => say(...args).replies.map((r) => r.text) };
}

/** 폰의 gsbot_loop. 켜지면서 알림을 받아 오고, 부른 주소를 calls 에 남긴다. */
function phoneLoop(files, status) {
    const calls = [];
    const java = createJava((req) => {
        calls.push(new URL(req.url).pathname);
        return { status: status || 200, text: req.url.endsWith(LIST) ? ALARMS : '{"success":true}' };
    });
    const bot = loadBot({ source: LOOP_SOURCE, files, java, now: NOW });
    return {
        bot, calls,
        texts: (content, room) => bot.send({ content, room, author: admin }).replies.map((r) => r.text),
        /** 22:00 이 되어 첫 틱이 돈다. 알림이 나간 방 이름을 돌려준다. */
        tick() {
            const before = bot.state.sent.length;
            bot.advanceTime(20000);
            bot.fireTimers('timeout');
            return bot.state.sent.slice(before).filter((s) => s.text === '알림 하나').map((s) => s.room);
        },
    };
}

function phoneOnly() {
    console.log('\n▸ 폰 봇: 넘긴 방에는 답하지 않는다');
    {
        const files = {};
        const { bot, say, texts } = phoneGsbot(files);
        check('넘기기 전에는 답한다', texts('/선데이', '앙메톡').length === 1 && texts('짜장 vs 짬뽕', '앙메톡').length === 1);
        const reply = texts('@@방넘기기 앙메톡', ADMIN);
        check('넘기면 두 봇이 맡은 방을 알려 준다', reply.length === 1 && /^\[방 넘김\] 앙메톡/.test(reply[0]) && /새 봇에 넘긴 방: 앙메톡$/.test(reply[0]) && !/폰 봇이 맡은 방: .*앙메톡/.test(reply[0]), reply);
        for (const content of ['/선데이', '짜장 vs 짬뽕', '/없는명령', '@@관리자확인']) {
            const r = say(content, '앙메톡');
            check(`  ${content}: 답도 요청도 없다`, r.replies.length === 0 && r.calls.length === 0 && r.sent.length === 0, r);
        }
        check('다른 방에는 그대로 답한다', ['06-21', '무친자들의 모임', '처음 보는 방', ADMIN].every((room) => texts('/선데이', room).length === 1 && texts('짜장 vs 짬뽕', room).length === 1));
        texts('@@방넘기기 집사 네 마리', ADMIN);
        texts('@@방넘기기   앙메톡  ', ADMIN);
        check('여러 번 넘겨도 한 번만 적힌다. 이름의 빈칸도 지킨다', files[MOVED] === '["집사 네 마리","앙메톡"]', files[MOVED]);
        check('되찾으면 다시 답한다', /^\[방 되찾음\] 앙메톡/.test(texts('@@방되찾기 앙메톡', ADMIN)[0]) && texts('/선데이', '앙메톡').length === 1);
        check('  나머지는 넘긴 채로 있다', texts('/선데이', '집사 네 마리').length === 0);
        check('오류 기록이 없다', bot.state.logs.length === 0, bot.state.logs);
    }

    console.log('\n▸ 폰 봇: 잘못 쓴 명령');
    {
        const files = {};
        const { bot, say, texts } = phoneGsbot(files);
        for (const name of ['', ' 앙메', ' 앙메톡 06-21', ' ../../x']) {
            check(`"@@방넘기기${name}" 은 방 이름을 알려 주고 끝난다`, /똑같이 적어/.test(texts('@@방넘기기' + name, ADMIN)[0]) && !(MOVED in files));
        }
        for (const author of [{ name: ADMIN, hash: null }, { name: ADMIN, hash: 'x' }, { name: '아무개', hash: 'x' }]) {
            const r = say('@@방넘기기 앙메톡', '앙메톡', author);
            check(`관리자가 아니면(${author.name}, ${author.hash}) 막고 알린다`, r.replies.length === 0 && r.sent.length === 1 && /^\[차단\]/.test(r.sent[0].text) && !(MOVED in files), r);
        }
        bot.sandbox.FileStream.write = () => false;
        check('저장되지 않으면 그렇게 말한다', /저장하지 못했습니다/.test(texts('@@방넘기기 앙메톡', ADMIN)[0]));
        check('  그 방에는 계속 답한다', texts('/선데이', '앙메톡').length === 1);
    }

    console.log('\n▸ 폰 봇: 봇과의 1:1 을 넘긴 뒤');
    {
        const files = {};
        const { say, texts } = phoneGsbot(files);
        texts('@@방넘기기 ' + ADMIN, ADMIN);
        for (const content of ['/선데이', '@@건의목록', '@@건의삭제 1', '@@관리자확인', '@@관리자해제', '@@관리자등록 틀린토큰']) {
            const r = say(content, ADMIN);
            check(`${content}: 새 봇에 맡긴다`, r.replies.length === 0 && r.calls.length === 0 && r.sent.length === 0, r);
        }
        check('@@넘긴방 은 폰 봇이 답한다', /새 봇에 넘긴 방: 승엽\[EmotionB_SY\]$/.test(texts('@@넘긴방', ADMIN)[0]));
        check('@@스크립트갱신 도 폰 봇이 한다', say('@@스크립트갱신', ADMIN).calls.length === 1);
        check('다른 방에서 난 오류는 1:1 로 계속 알린다', say('@@관리자등록 틀린토큰', '앙메톡').sent[0].room === ADMIN);
        check('@@방되찾기 로 되돌릴 수 있다', texts('@@방되찾기 ' + ADMIN, ADMIN).length === 1 && texts('/선데이', ADMIN).length === 1);
    }

    console.log('\n▸ 폰 봇: 목록 파일이 깨지면 모두 맡는다');
    for (const text of ['', '{', '{}', 'null', '"앙메톡"']) {
        const { texts } = phoneGsbot({ [MOVED]: text });
        const loop = phoneLoop({ [MOVED]: text });
        check(`${JSON.stringify(text)}: 답하고 알림도 보낸다`, texts('/선데이', '앙메톡').length === 1 && loop.tick().length === 6);
    }

    console.log('\n▸ 폰의 정기 알림');
    {
        const files = {};
        const { texts } = phoneGsbot(files);
        const loop = phoneLoop(files);
        check('넘기기 전에는 데이터 갱신을 푸시하고 보고한다', loop.calls.join() === `${LIST},${PUSH}` && loop.bot.state.sent.length === 1, loop.calls);
        texts('@@방넘기기 ' + ADMIN, ADMIN);
        check('1:1 만 넘겼을 때는 상태에 넘긴 방이 없다', !/넘긴 방/.test(loop.texts('!알림확인', ADMIN)[0]));
        loop.calls.length = 0;
        loop.texts('!알림로드', ADMIN);
        check('  푸시도 계속 폰이 보낸다', loop.calls.join() === `${LIST},${PUSH}`, loop.calls);

        texts('@@방넘기기 앙메톡', ADMIN);
        const rooms = loop.tick();
        check('다시 켜지 않아도 넘긴 방만 빠진다', rooms.length === 5 && !rooms.includes('앙메톡'), rooms);
        check('상태에 넘긴 방을 적는다', /답장 불가 방: 없음\n새 봇에 넘긴 방: 앙메톡$/.test(loop.texts('!알림확인', ADMIN)[0]));
        loop.calls.length = 0;
        check('1:1 의 !알림로드 는 넘긴 뒤에도 듣는다', loop.texts('!알림로드', ADMIN).length === 2);
        check('  데이터만 받고 푸시는 새 봇에 맡긴다', loop.calls.join() === LIST, loop.calls);
        check('넘긴 방의 ! 명령에는 답하지 않는다', loop.texts('!알림확인', '앙메톡').length === 0 && loop.texts('!알림확인', '06-21').length === 1);

        const quiet = phoneLoop(files);
        check('다시 켜져도 푸시와 보고를 보내지 않는다', quiet.calls.join() === LIST && quiet.bot.state.sent.length === 0, quiet.calls);
        const broken = phoneLoop({ [MOVED]: '["앙메톡"]' });
        broken.bot.sandbox.Java.type = () => { throw new Error('시험용 고장'); };
        check('데이터를 못 받으면 넘긴 뒤에도 알린다', /로드 실패/.test(broken.texts('!알림로드', ADMIN)[1]) && broken.bot.state.logs.some((l) => /알림 전송 오류/.test(l.text)), broken.bot.state.logs);
    }
}

/** moved 까지 넘긴 상태로 두 봇을 켜고, 방마다 무엇이 몇 번 나갔는지 센다. */
async function together(phone, files, moved, { api, iris, root }) {
    // 새 봇: 넘겨받은 방만 맡는다. 알림 방이 하나라도 있으면 gsbot_loop 도 켠다
    const dataDir = path.join(root, 'data' + moved.length);
    fs.mkdirSync(path.join(dataDir, 'gsbot', 'Database'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'gsbot', 'Database', 'admin.json'), JSON.stringify({ hash: '11112222', name: ADMIN, room: ADMIN, registeredAt: '-' }));
    const file = path.join(root, 'config.json');
    const idOf = (name) => (name === ADMIN ? '100000000000001' : '1800000000000000' + TARGETS.indexOf(name));
    fs.writeFileSync(file, JSON.stringify({
        irisUrl: iris.url, webhook: { host: '127.0.0.1', port: 0 }, dataDir,
        bots: moved.length > 1 ? ['gsbot', 'gsbot_loop'] : ['gsbot'],
        rooms: moved.map((name) => ({ id: idOf(name), name, direct: name === ADMIN })),
        phoneRooms: TARGETS.filter((name) => !moved.includes(name)),
    }));
    await api.rules([{ path: LIST, text: ALARMS }]);
    const contexts = [];
    const timeouts = [];
    const errors = [];
    const app = await start(loadConfig(file), {
        log: (level, text) => { if (level === 'e') errors.push(text); },
        runtime: {
            maxTimeoutMs: 1000, baseOverride: { 'https://botapi.maple-ing.com': api.base },
            timers: { setTimeout: (fn) => timeouts.push(fn), setInterval: () => 0, clearTimeout() {} },
            prepare(context) { vm.runInContext(PRELUDE, context)(1, NOW); contexts.push(context); },
        },
    });
    const loop = phoneLoop(files);

    const nameOf = new Map([ADMIN, ...TARGETS].map((name) => [idOf(name), name]));
    const newBotSent = async () => (await iris.sent()).map((s) => ({ room: nameOf.get(s.room), text: s.text }));
    /** 같은 메시지를 두 봇에 흘리고 { 폰, 새 봇 } 이 보낸 것을 모은다 */
    async function say(content, room) {
        const p = phone.say(content, room);
        await iris.receive([{ chatId: idOf(room), msg: content, sender: ADMIN }]);
        await app.bridge.idle();
        return { phone: p.replies.map((r) => ({ room, text: r.text })).concat(p.sent), fresh: await newBotSent() };
    }
    const once = (list, rooms) => rooms.every((room) => list.filter((s) => s.room === room).length === 1) && list.length === rooms.length;

    const label = `${moved.length}개 넘김(${moved[moved.length - 1]})`;
    const pushes = loop.calls.concat((await api.drain()).map((c) => c.endpoint)).filter((p) => p === PUSH).length;
    const reports = loop.bot.state.sent.concat(await newBotSent()).filter((s) => /알림 데이터를 성공적으로/.test(s.text));
    check(`${label}: 켜질 때 데이터 갱신 푸시와 보고가 한 번씩`, pushes === 1 && once(reports, [ADMIN]), { pushes, reports });

    for (const content of ['/선데이', '짜장 vs 짬뽕']) {
        const list = [];
        for (const room of [ADMIN, ...TARGETS]) { const r = await say(content, room); list.push(...r.phone, ...r.fresh); }
        check(`  ${content}: 7개 방에서 한 번씩 답한다`, once(list, [ADMIN, ...TARGETS]), list);
    }

    const notice = await say('@@공지전송 공지 내용', ADMIN);
    const all = notice.phone.concat(notice.fresh);
    check('  공지가 6개 방에 한 번씩', once(all.filter((s) => s.text === '공지 내용'), TARGETS), all);
    const sentLine = (list) => (/보낸 톡방: (.*)/.exec(list[list.length - 1].text) || [])[1].split(' / ').filter((name) => name !== '없음');
    const named = [sentLine(notice.phone), sentLine(notice.fresh)];
    check('  두 봇의 보고를 합치면 6개 방이 모두 있다', named.flat().sort().join() === TARGETS.slice().sort().join() && named[1].every((name) => moved.includes(name)), named);

    const only = await say('@@넘긴방', ADMIN);
    check('  @@넘긴방 은 폰 봇만 답한다', only.phone.length === 1 && only.fresh.length === 0, only);
    const who = await say('@@관리자확인', ADMIN);
    check('  @@관리자확인 은 새 봇만 답한다', who.phone.length === 0 && who.fresh.length === 1, who);

    contexts.forEach((context) => context.__advanceClock(20000));
    timeouts.forEach((fn) => fn());
    const alarms = loop.tick().map((room) => ({ room })).concat((await newBotSent()).filter((s) => s.text === '알림 하나'));
    check('  22:00 알림이 6개 방에 한 번씩', once(alarms, TARGETS), alarms);
    check('  새 봇에 오류 기록이 없다', errors.length === 0, errors);
    await app.stop();
}

async function main() {
    phoneOnly();

    console.log('\n▸ 두 봇을 함께 켜고 방을 하나씩 넘긴다');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsbot-moved-'));
    const [api, iris] = await Promise.all([startMockApi(), startMockIris()]);
    const files = {};
    const phone = phoneGsbot(files);
    const moved = [];
    for (const name of [ADMIN, ...TARGETS]) {
        phone.say('@@방넘기기 ' + name, ADMIN);
        moved.push(name);
        await together(phone, files, moved, { api, iris, root });
    }
    await Promise.all([api.stop(), iris.stop()]);
    fs.rmSync(root, { recursive: true, force: true });

    console.log(`\n${failed === 0 ? '전부 통과' : failed + '건 실패'}\n`);
    process.exitCode = failed === 0 ? 0 : 1;
}

main();
