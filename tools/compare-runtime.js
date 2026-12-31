#!/usr/bin/env node
/**
 * compare-runtime.js — Iris 용 실행기가 지금 봇과 똑같이 동작하는지 전수 비교
 *
 * 기준은 snapshot.js(harness 로 돌린 결과)다. 같은 입력을 iris/runtime.js 에 넣고
 * "어떤 API 를 어떤 파라미터로 부르고 무엇을 답장하는가" 를 맞춰 본다. 실행기 쪽은
 * 시험용 서버까지 실제 HTTP 로 다녀오므로 인코딩·본문·한글도 함께 검증된다.
 *
 *   node tools/compare-runtime.js            # 다른 것이 있으면 종료 코드 1
 *   node tools/compare-runtime.js --iris     # 가짜 Iris 의 웹훅으로 넣고 /reply 로 나온 것을 비교
 *   node tools/compare-runtime.js --source 다른.js   # 실행기 쪽 소스만 바꿔 비교가 차이를 잡는지 본다
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createRuntime, Event } = require('../iris/runtime.js');
const { PRELUDE, BOT_SOURCE } = require('./harness.js');
const { run: runReference } = require('./snapshot.js');
const { startMockApi } = require('./mock-api.js');
const { startMockIris } = require('./mock-iris.js');
const { start } = require('../iris/main.js');

const SEED = 20260813;                           // harness.js 의 기본값과 같다
const NOW = Date.UTC(2026, 7, 13, 3, 0, 0);

const runtimeOptions = (api, source, timeouts) => ({
    source,
    baseOverride: { 'https://botapi.maple-ing.com': api.base },
    onRequest: (r) => timeouts.push(r.timeout),
    prepare: (context) => vm.runInContext(PRELUDE, context)(SEED, NOW),
});

const callsOf = async (api, timeouts) => (await api.drain()).map((c, i) => ({
    method: c.method, endpoint: c.endpoint, params: c.params, body: c.body, timeout: timeouts[i],
}));

/** 실행기에 msg 를 바로 넣는다. */
async function runDirect({ api, source, dataDir }, content) {
    const replies = [];
    const sent = [];
    const timeouts = [];
    const runtime = createRuntime(Object.assign({
        name: 'gsbot', dataDir,
        transport: { send(room, text) { sent.push({ room, text }); return true; }, canReply: () => true },
    }, runtimeOptions(api, source, timeouts)));
    const errors = runtime.emit(Event.MESSAGE, {
        content, room: '테스트방', isGroupChat: true, isDebugRoom: false, packageName: 'com.kakao.talk',
        author: { name: '테스터', hash: null },
        reply(text) { replies.push({ type: 'plain', text: String(text) }); return true; },
        replyWithMarkdown(text) { replies.push({ type: 'markdown', text: String(text) }); return true; },
    });
    await runtime.idle();
    runtime.stop();
    return { input: content, error: errors.length ? String(errors[0]).split('\n')[0] : null, calls: await callsOf(api, timeouts), replies, sent };
}

/**
 * 봇을 통째로 켜고 가짜 Iris 를 거친다. 한 번에 연결을 5천 개쯤 새로 연다 — 여러 개를
 * 동시에 돌리면 PC 의 임시 포트가 바닥나 전달이 실패한다. 그건 봇의 차이가 아니므로 멈춘다.
 */
async function runViaIris({ api, iris, source, dataDir }, content) {
    const timeouts = [];
    const errors = [];
    let trouble = null;
    const app = await start({
        irisUrl: iris.url, webhook: { host: '127.0.0.1', port: 0 }, dataDir,
        rooms: [{ id: '1', name: '테스트방' }, { id: '2', name: '승엽[EmotionB_SY]', direct: true }],
    }, {
        log(level, text) {
            if (/처리 오류/.test(text)) errors.push(text);
            if (/전송 실패|연결되지 않음/.test(text)) trouble = text;
        },
        bots: ['gsbot'],
        runtime: runtimeOptions(api, source, timeouts),
    });
    const [hook] = await iris.receive([{ chatId: '1', msg: content, sender: '테스터' }]);
    if (hook.status !== 200) trouble = '웹훅 전달 실패 ' + JSON.stringify(hook);
    await app.bridge.idle();
    const out = await iris.sent();
    await app.stop();
    if (trouble) { console.error(`시험 환경 문제로 멈춤 (${content}): ${trouble}`); process.exit(2); }
    return {
        input: content, error: errors[0] || null, calls: await callsOf(api, timeouts),
        replies: out.filter((s) => s.room === '1').map((s) => ({ type: 'plain', text: s.text })),
        sent: out.filter((s) => s.room === '2').map((s) => ({ room: '승엽[EmotionB_SY]', text: s.text })),
    };
}

async function main() {
    const i = process.argv.indexOf('--source');
    const source = fs.readFileSync(i >= 0 ? process.argv[i + 1] : BOT_SOURCE, 'utf8');
    const reference = runReference();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsbot-compare-'));
    const viaIris = process.argv.includes('--iris');
    const api = await startMockApi();
    const iris = viaIris ? await startMockIris() : null;
    const runCase = viaIris ? runViaIris : runDirect;

    const total = { calls: 0, replies: 0, sent: 0, post: 0, silent: 0 };
    let different = 0;
    for (const expected of reference.cases) {
        const actual = await runCase({ api, iris, source, dataDir }, expected.input);
        total.calls += actual.calls.length;
        total.post += actual.calls.filter((c) => c.method === 'POST').length;
        total.replies += actual.replies.length;
        total.sent += actual.sent.length;
        if (!actual.replies.length) total.silent++;
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            different++;
            if (different <= 5) {
                console.log(`~ 다름: ${expected.input}\n   지금 봇: ${JSON.stringify(expected).slice(0, 400)}\n   실행기 : ${JSON.stringify(actual).slice(0, 400)}`);
            }
        }
    }
    await api.stop();
    if (iris) await iris.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });

    console.log(`명령 묶음 ${reference.commandGroups}개, 별칭 ${reference.aliases}개, 입력 ${reference.cases.length}가지`);
    console.log(`실행기${viaIris ? ' + Iris 연결부' : ''}: 서버 요청 ${total.calls}건(POST ${total.post}), 답장 ${total.replies}건, 관리자 전송 ${total.sent}건, 답장 없음 ${total.silent}가지`);
    console.log(`같음 ${reference.cases.length - different} / 다름 ${different}`);
    process.exitCode = different === 0 ? 0 : 1;
}

main();
