#!/usr/bin/env node
/**
 * test-bridge.js — Iris 연결부(iris/bridge.js, iris/main.js) 검증
 *
 * 가짜 Iris 와 가짜 봇 서버 사이에 진짜 봇을 세워, 웹훅이 들어와서 답장이 나갈 때까지를
 * 본다. 답장도 웹훅으로 되돌아오므로 스스로 답장을 되풀이하면 여기서 드러난다.
 *
 *   node tools/test-bridge.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { start, loadConfig } = require('../iris/main.js');
const { startMockApi } = require('./mock-api.js');
const { startMockIris } = require('./mock-iris.js');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gsbot-bridge-'));
const ADMIN = '100000000000001';
const GROUP = '100000000000002';
const OPEN = '18000000000000003';
const OTHER = '18000000000000009';     // 표에 없는 방
const ON_PHONE = '그녀석의 재획교실';     // 아직 폰 봇이 맡은 방
const ROOMS = [
    { id: ADMIN, name: '승엽[EmotionB_SY]', direct: true },
    { id: GROUP, name: '일반 그룹' },
    { id: OPEN, name: '앙메톡' },
];

let failed = 0;
function check(name, ok, detail) {
    if (!ok) failed++;
    console.log(`${ok ? '  OK ' : '  실패'} ${name}${ok || detail === undefined ? '' : '  → ' + JSON.stringify(detail).slice(0, 500)}`);
}

async function main() {
    const api = await startMockApi();
    const iris = await startMockIris();
    const logs = [];
    const dataDir = path.join(ROOT, 'data');
    const config = { irisUrl: iris.url, webhook: { host: '127.0.0.1', port: 0 }, dataDir, rooms: ROOMS, phoneRooms: [ON_PHONE] };
    const LIST = '/api/intervalMessage/all';
    const alarms = JSON.stringify([{ hour: 21, minute: 0, message: '알림 하나' }]);
    await api.rules([{ path: LIST, text: alarms }]);
    const app = await start(config, {
        log: (level, text) => logs.push(level + ' ' + text),
        bridge: { irisTimeoutMs: 400 },
        runtime: { maxTimeoutMs: 400, baseOverride: { 'https://botapi.maple-ing.com': api.base } },
    });

    /** 메시지를 흘려보내고 봇이 다 처리할 때까지 기다렸다가 결과를 모은다. */
    async function run(messages, rules) {
        await api.rules(rules || []);
        const hooks = await iris.receive([].concat(messages));
        await app.bridge.idle();
        const sent = await iris.sent();
        await app.bridge.idle();                      // 되돌아온 자기 메시지의 처리까지
        const again = await iris.sent();
        return { hooks, sent: sent.concat(again), calls: await api.drain() };
    }

    console.log('\n▸ 켜지면 정기 알림 봇이 알림을 받아 온다');
    {
        const calls = await api.drain();
        const sent = await iris.sent();
        check('알림 목록을 받고 앱에 푸시한다', calls.map((c) => c.method + c.endpoint).join() === `GET${LIST},POST/api/fcm/send-all`, calls);
        check('관리자 1:1 에 목록을 보낸다', sent.length === 1 && sent[0].room === ADMIN && /1개의 알림 데이터[^]*매일 21시 0분 - 알림 하나/.test(sent[0].text), sent);
    }

    console.log('\n▸ 명령이 들어와 답장이 그 방으로 나간다');
    for (const [name, chatId, room] of [['일반 그룹', GROUP, '일반 그룹'], ['오픈채팅', OPEN, '앙메톡'], ['1:1', ADMIN, '승엽[EmotionB_SY]']]) {
        const r = await run({ chatId, msg: '/히스토리', sender: '엽이감성' });
        check(`${name}: 답장 1건이 그 방 번호로`, r.sent.length === 1 && r.sent[0].room === chatId && r.sent[0].type === 'text', r.sent);
        const p = (r.calls[0] || {}).params || {};
        check('  서버에는 표의 방 이름과 보낸 사람 이름을 보낸다', p.chatRoomName === room && p.talkProfileName === '엽이감성', p);
    }
    {
        const text = '줄1\n  들여쓰기 "따옴표" \\ 😀 한글';
        const r = await run({ chatId: OPEN, msg: '/선데이' }, [{ path: '/sunday', text: JSON.stringify({ resultRaw: text }) }]);
        check('줄바꿈·이모지·따옴표가 그대로 나간다', r.sent.length === 1 && r.sent[0].text === text, r.sent);
        const long = '가'.repeat(5000) + '끝';
        const l = await run({ chatId: OPEN, msg: '/선데이' }, [{ path: '/sunday', text: JSON.stringify({ resultRaw: long }) }]);
        check('5,000자도 그대로 나간다', l.sent.length === 1 && l.sent[0].text === long, l.sent.length);
    }

    console.log('\n▸ 자기 메시지에 답하지 않는다');
    {
        // 답장이 되돌아왔을 때 다시 반응할 만한 내용으로 시험한다
        for (const text of ['/선데이', '짜장 vs 짬뽕']) {
            const r = await run({ chatId: OPEN, msg: '/선데이' }, [{ path: '/sunday', text: JSON.stringify({ resultRaw: text }) }]);
            check(`답장이 "${text}" 여도 한 번으로 끝난다`, r.sent.length === 1 && r.calls.length === 1, r.sent.map((s) => s.text));
        }
        const mine = await run([
            { chatId: OPEN, msg: '/선데이', isMine: true },
            { chatId: OPEN, msg: '/선데이', origin: 'WRITE' },
            { chatId: OPEN, msg: '/선데이', json: { v: '{"origin":"MSG"}' } },
            { chatId: OPEN, msg: '/선데이', json: { v: '깨진 값' } },
        ]);
        check('내 것이거나 누구 것인지 모르면 답하지 않는다', mine.sent.length === 0 && mine.calls.length === 0, mine);
    }

    console.log('\n▸ 허용하지 않은 방');
    {
        const r = await run([{ chatId: OTHER, msg: '/선데이' }, { chatId: OTHER, msg: 'A vs B' }, { chatId: OTHER, msg: '@@관리자등록 x' }]);
        check('서버도 부르지 않고 답하지도 않는다', r.sent.length === 0 && r.calls.length === 0, r);
        check('방 이름을 속여도 소용없다', (await run({ chatId: OTHER, msg: '/선데이', top: { room: '앙메톡' } })).sent.length === 0);
        check('이름으로 보내기도 막는다', app.bridge.transport.send('없는 방', 'x') === false && !app.bridge.transport.canReply('없는 방'));
        check('허용한 방은 보낼 수 있다고 답한다', app.bridge.transport.canReply('앙메톡') === true);
        check('  실제로 나간 것도 없다', (await iris.sent()).length === 0);
    }

    console.log('\n▸ 아직 폰 봇이 맡은 방');
    {
        logs.length = 0;
        check('정기 알림이 실패로 보고하지 않게 된 것으로 친다', app.bridge.transport.send(ON_PHONE, '비밀 내용') === true);
        check('  실제로는 보내지 않는다', (await iris.sent()).length === 0);
        check('  안 보냈다고 기록하고 내용은 남기지 않는다', logs.length === 1 && /보내지 않음/.test(logs[0]) && !logs[0].includes('비밀'), logs);
    }

    console.log('\n▸ 관리자 등록');
    {
        const ask = async (m) => (await run(Object.assign({ chatId: ADMIN, sender: '승엽[EmotionB_SY]' }, m))).sent.map((s) => s.text);
        const denied = await run({ chatId: ADMIN, msg: '@@건의목록' });
        check('등록 전에는 @@ 명령을 실행하지 않는다', denied.calls.length === 0 && /등록되지 않았습니다/.test(denied.sent[0].text), denied.sent);
        check('등록 전에는 이름이 맞아도 ! 명령에 답하지 않는다', (await ask({ msg: '!알림확인' })).length === 0);

        const database = path.join(dataDir, 'gsbot', 'Database');
        fs.mkdirSync(database, { recursive: true });
        fs.writeFileSync(path.join(database, 'admin_token.txt'), 'test-admin-token');
        await ask({ msg: '@@관리자등록 틀린토큰' });
        check('토큰이 틀리면 등록되지 않는다', !fs.existsSync(path.join(database, 'admin.json')));
        await ask({ msg: '@@관리자등록 test-admin-token' });
        check('맞으면 보낸 사람의 user_id 로 등록된다', JSON.parse(fs.readFileSync(path.join(database, 'admin.json'), 'utf8')).hash === '11112222');
        const allowed = await run({ chatId: ADMIN, msg: '@@건의목록' });
        check('그 뒤에는 @@ 명령을 실행한다', allowed.calls.length === 1 && allowed.sent.length === 1, allowed.sent);

        // 오픈채팅에서는 누구나 관리자와 같은 이름을 쓸 수 있다
        const fake = { chatId: OPEN, json: { user_id: '777' } };
        const at = await run(Object.assign({ msg: '@@건의목록', sender: '승엽[EmotionB_SY]' }, fake));
        check('이름만 같은 사람의 @@ 명령은 막고 관리자에게 알린다', at.calls.length === 0 && at.sent.length === 1 && at.sent[0].room === ADMIN, at.sent);
        for (const msg of ['!알림확인', '!알림로드']) {
            const r = await run(Object.assign({ msg, sender: '승엽[EmotionB_SY]' }, fake));
            check(`이름만 같은 사람의 ${msg} 에 답하지 않는다`, r.sent.length === 0 && r.calls.length === 0, r);
        }
    }

    console.log('\n▸ 정기 알림 봇의 ! 명령');
    {
        const r = await run({ chatId: ADMIN, msg: '!알림확인', sender: '승엽[EmotionB_SY]' });
        check('관리자에게 한 번만 답한다', r.sent.length === 1 && r.sent[0].room === ADMIN && /^\[알림 목록\] 1개/.test(r.sent[0].text), r.sent);
        check('  보낼 수 없는 방에 폰이 맡은 방도 적는다', /답장 불가 방: .*그녀석의 재획교실/.test(r.sent[0].text) && !/답장 불가 방: .*앙메톡/.test(r.sent[0].text), r.sent);
        check('다른 사람에게는 답하지 않는다', (await run({ chatId: OPEN, msg: '!알림확인', sender: '엽이감성' })).sent.length === 0);

        // 알림을 받는 동안에는 두 봇이 함께 멈춘다. 그사이 온 명령이 사라지면 안 된다.
        const both = await run([
            { chatId: ADMIN, msg: '!알림로드', sender: '승엽[EmotionB_SY]' },
            { chatId: GROUP, msg: '/6차 1 30', afterMs: 60 },
        ], [{ path: LIST, hang: 'reply' }]);
        const texts = both.sent.map((s) => s.text);
        check('서버가 답하지 않으면 실패를 알린다', texts.some((t) => /데이터 로드 실패: java\.net\.SocketTimeoutException/.test(t)), texts);
        check('  기다리는 동안 온 명령에도 답한다', texts.some((t) => /hexa_cost\/1/.test(t)) && both.hooks[1].ms > 200, both);
        check('  받아 둔 알림은 남는다', /^\[알림 목록\] 1개/.test((await run({ chatId: ADMIN, msg: '!알림확인', sender: '승엽[EmotionB_SY]' })).sent[0].text));
    }

    console.log('\n▸ 메시지 종류');
    {
        const type = (t) => ({ chatId: OPEN, msg: '/선데이', json: { type: String(t) } });
        for (const t of [1, 26, 16385, 16410]) check(`글(${t})에는 답한다`, (await run(type(t))).sent.length === 1);
        const r = await run([2, 3, 12, 18, 20, 71, 0, 16386].map(type));
        check('사진·이모티콘·파일·공유·입퇴장에는 답하지 않는다', r.sent.length === 0, r.sent);
        const chat = await run([{ chatId: OPEN, msg: '안녕하세요' }, { chatId: OPEN, msg: '/없는명령' }, { chatId: OPEN, msg: '' }]);
        check('일반 대화에는 답하지 않는다', chat.sent.length === 0 && chat.calls.length === 0, chat);
        const vs = await run({ chatId: OPEN, msg: '짜장 vs 짬뽕' });
        check('vs 고르기', vs.sent.length === 1 && ['짜장', '짬뽕'].includes(vs.sent[0].text), vs.sent);
    }

    console.log('\n▸ 놓친 메시지는 따라잡지 않는다');
    {
        const late = await run([120, 600, 86400].map((ageSec) => ({ chatId: OPEN, msg: '/선데이', ageSec })));
        check('늦게 온 명령 3건에 답하지 않는다', late.sent.length === 0 && late.calls.length === 0, late.sent);
        check('10초 늦은 것은 답한다', (await run({ chatId: OPEN, msg: '/선데이', ageSec: 10 })).sent.length === 1);
        const unknown = await run([null, undefined, '이상한 값'].map((t) => ({ chatId: OPEN, msg: '/선데이', json: { created_at: t } })));
        check('시각을 모르면 답하지 않는다', unknown.sent.length === 0, unknown.sent);
        const same = { chatId: OPEN, msg: '/선데이', json: { id: '999' } };
        check('같은 메시지가 두 번 와도 한 번만', (await run([same, same])).sent.length === 1);
    }

    console.log('\n▸ 여러 건이 한꺼번에 온다');
    {
        const burst = Array.from({ length: 30 }, (_, i) => ({ chatId: i % 2 ? OPEN : GROUP, msg: `/6차 ${i} 30` }));
        const r = await run(burst);
        const want = burst.map((m) => m.chatId + `<MOCK GET /hexa_cost/${m.msg.split(' ')[1]}/30>`).sort();
        check('30건 모두 제 방으로 한 번씩', JSON.stringify(r.sent.map((s) => s.room + s.text).sort()) === JSON.stringify(want), r.sent.length);
        check('웹훅은 모두 받았고 연결을 닫는다고 알린다', r.hooks.every((h) => h.status === 200 && h.connection === 'close'), r.hooks[0]);
        const slow = await run({ chatId: OPEN, msg: '/6차 0 20' }, [{ path: '/', delayMs: 300 }]);
        check('명령이 느려도 웹훅에는 바로 답한다', slow.hooks[0].ms < 150 && slow.sent.length === 1, slow.hooks);

        // /본캐 설정은 봇 전체가 응답을 기다린다. 그동안 온 메시지가 사라지면 안 된다.
        const blocked = await run([
            { chatId: OPEN, msg: '/본캐 엽이감성' },
            { chatId: GROUP, msg: '/6차 1 30', afterMs: 60, giveUpMs: 100 },
            { chatId: GROUP, msg: '/6차 2 30', afterMs: 60 },
        ], [{ path: '/api/main_character/set', hang: 'reply', times: 1 }]);
        check('봇이 멈춰 기다리는 동안 온 명령에도 나중에 답한다', blocked.sent.some((s) => /hexa_cost\/2/.test(s.text)) && blocked.hooks[2].ms > 200, blocked);
        check('  그사이 Iris 가 기다리다 끊은 것도', blocked.sent.some((s) => /hexa_cost\/1/.test(s.text)) && blocked.hooks[1] === 'ECONNRESET', blocked);
    }

    console.log('\n▸ 이름이 비어 올 때');
    {
        const r = await run({ chatId: OPEN, msg: '/히스토리', sender: null, json: { user_id: '8500000000000413058' } });
        check('사람마다 다른 임시 이름을 쓴다', r.calls[0].params.talkProfileName === '이름 모름(413058)', r.calls[0].params);
    }

    console.log('\n▸ 관리자에게 가는 것');
    {
        const err = await run({ chatId: OPEN, msg: '/6차 0 20' }, [{ path: '/', text: 'not json' }]);
        check('오류가 나면 그 방에는 안내, 관리자 1:1 에는 알림', err.sent.length === 2 && err.sent[0].room === OPEN && err.sent[1].room === ADMIN, err.sent);
    }

    console.log('\n▸ Iris 가 답장을 못 받는다');
    for (const mode of ['error', 'reject', 'hang']) {
        await iris.set({ reply: mode });
        logs.length = 0;
        const started = Date.now();
        const ok = app.bridge.transport.send('앙메톡', '비밀 내용');
        check(`${mode}: 실패로 돌려준다`, ok === false && Date.now() - started < 1000, ok);
        check('  기록에 대화 내용이 없다', logs.length === 1 && !logs[0].includes('비밀'), logs);
        await iris.set({ reply: null });
    }
    check('그 뒤에는 다시 된다', (await run({ chatId: OPEN, msg: '/선데이' })).sent.length === 1);

    console.log('\n▸ Iris 가 꺼졌다 켜진다');
    {
        const url = await iris.set({});
        await iris.set({ down: true });
        logs.length = 0;
        check('꺼지면 전송 실패를 돌려준다', app.bridge.transport.send('앙메톡', 'x') === false);
        await app.bridge.ensureWebhook(url);
        await app.bridge.ensureWebhook(url);
        check('끊긴 것은 한 번만 기록한다', logs.filter((l) => /연결되지 않음/.test(l)).length === 1, logs);
        await iris.set({ down: false, endpoint: '' });
        await app.bridge.ensureWebhook(url);
        check('켜지면 웹훅 주소를 다시 맞춘다', (await iris.set({})) === url && logs.some((l) => /Iris 연결됨/.test(l)), logs);
        check('다시 답한다', (await run({ chatId: OPEN, msg: '/선데이' })).sent.length === 1);
    }

    console.log('\n▸ 이상한 요청');
    {
        logs.length = 0;
        const r = await run([{ raw: '비밀 깨진 JSON' }, { raw: '{}' }, { raw: '' }, { raw: 'x'.repeat(2 * 1024 * 1024) }]);
        check('큰 요청만 거절하고 나머지는 넘어간다', r.hooks.map((h) => h.status).join() === '200,200,200,400' && r.sent.length === 0, r.hooks);
        check('기록에 본문이 없다', !logs.join().includes('비밀'), logs);
        check('그 뒤에도 답한다', (await run({ chatId: OPEN, msg: '/선데이' })).sent.length === 1);
    }

    console.log('\n▸ 끄기');
    {
        await api.rules([{ path: '/', delayMs: 150 }]);
        await iris.receive([{ chatId: OPEN, msg: '/선데이' }]);
        await app.stop();
        check('진행 중이던 명령은 답하고 끈다', (await iris.sent()).length === 1);
        const [after] = await iris.receive([{ chatId: OPEN, msg: '/선데이' }]);
        check('끈 뒤에는 받지 않는다', after.status === undefined, after);
    }

    console.log('\n▸ 설정 파일');
    {
        const file = path.join(ROOT, 'config.json');
        const problem = (change) => {
            fs.writeFileSync(file, JSON.stringify(Object.assign({ irisUrl: 'http://127.0.0.1:3000', webhook: { host: '172.17.0.1', port: 5000 }, rooms: ROOMS }, change)));
            try { return loadConfig(file) && ''; } catch (e) { return e.message; }
        };
        check('올바른 설정', problem({}) === '');
        check('예시 파일도 올바르다', loadConfig(path.join(__dirname, '..', 'iris', 'config.example.json')).rooms.length === 2);
        check('방 번호를 숫자로 적으면 거절', /따옴표/.test(problem({ rooms: [{ id: 18000000000000003, name: 'x' }] })));
        check('겹치는 방 거절', /겹칩니다/.test(problem({ rooms: [ROOMS[0], ROOMS[0]] })));
        check('빈 방 목록 거절', /비어/.test(problem({ rooms: [] })));
        check('폰이 맡은 방을 적을 수 있다', problem({ phoneRooms: [ON_PHONE] }) === '');
        check('넘긴 방이 폰이 맡은 방에도 있으면 거절', /모두 있습니다/.test(problem({ phoneRooms: ['앙메톡'] })));
        check('관리자 1:1 방이 없으면 거절', /관리자 1:1/.test(problem({ rooms: ROOMS.slice(1) })));
        check('확인용 방 번호를 숫자로 적으면 거절', /probeRoom/.test(problem({ probeRoom: 18000000000000003 })) && problem({ probeRoom: OPEN }) === '');
        check('폰이 맡은 방이 목록이 아니면 거절', /목록/.test(problem({ phoneRooms: '앙메톡' })));
        check('켤 봇을 고를 수 있다', problem({ bots: ['gsbot'] }) === '' && loadConfig(file).bots.join() === 'gsbot');
        check('고르지 않으면 둘 다 켠다', problem({}) === '' && loadConfig(file).bots.join() === 'gsbot,gsbot_loop');
        check('모르는 봇, 겹치는 봇, 빈 목록은 거절', [['gsbot_noti'], ['gsbot', 'gsbot'], [], 'gsbot'].every((bots) => /bots 에는/.test(problem({ bots }))));
        check('웹훅을 모든 주소로 여는 것 거절', /모든 주소/.test(problem({ webhook: { host: '0.0.0.0', port: 5000 } })));
        const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'iris', 'main.js'), path.join(ROOT, '없음.json')], { encoding: 'utf8' });
        check('설정이 없으면 이유를 적고 종료 코드 1', cli.status === 1 && /켜지 못함/.test(cli.stderr), cli.stderr);
    }

    await Promise.all([api.stop(), iris.stop()]);
    fs.rmSync(ROOT, { recursive: true, force: true });
    console.log(`\n${failed === 0 ? '전부 통과' : failed + '건 실패'}\n`);
    process.exitCode = failed === 0 ? 0 : 1;
}

main();
