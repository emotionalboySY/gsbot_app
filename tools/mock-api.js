/**
 * mock-api.js — 봇 서버를 흉내 내는 진짜 HTTP 서버 (작업 스레드에서 돈다)
 *
 * 실행기의 동기 요청은 부른 스레드를 멈추므로 서버가 같은 스레드에 있으면 서로
 * 기다리다 멈춘다. 그래서 따로 띄운다. 응답 내용은 harness.js 의 기본 응답과 같다.
 *
 *   const api = await startMockApi();
 *   api.base                      // http://127.0.0.1:포트
 *   await api.rules([{ path: '/api/x', status: 500, text: '…', delayMs: 100, hang: 'body', times: 1 }])
 *   await api.drain()             // 지금까지 받은 요청을 돌려주고 비운다
 *   await api.stop()
 */
const http = require('http');
const { Worker, isMainThread, parentPort } = require('worker_threads');

if (!isMainThread && parentPort) {
    const { defaultResponse } = require('./harness.js');
    let calls = [];
    let rules = [];

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const url = new URL(req.url, 'http://mock');
            const call = {
                method: req.method,
                endpoint: url.pathname,
                params: Object.fromEntries(url.searchParams.entries()),
                body: chunks.length ? Buffer.concat(chunks).toString('utf8') : null,
                headers: req.headers,
            };
            calls.push(call);

            const rule = rules.find((r) => call.endpoint.startsWith(r.path) && (r.times === undefined || r.times > 0)) || {};
            if (rule.times !== undefined) rule.times--;
            if (rule.hang === 'reply') return;
            setTimeout(() => {
                if (rule.reset) { req.socket.destroy(); return; }
                res.writeHead(rule.status || 200, { 'Content-Type': 'application/json; charset=utf-8' });
                if (rule.hang === 'body') { res.write('{"resultRaw":'); return; }
                res.end(rule.text !== undefined ? rule.text : JSON.stringify(defaultResponse(call)));
            }, rule.delayMs || 0);
        });
    });
    server.listen(0, '127.0.0.1', () => parentPort.postMessage({ ready: server.address().port }));

    parentPort.on('message', (m) => {
        if (m.rules) rules = m.rules;
        const reply = { id: m.id, calls };
        if (m.drain) calls = [];
        parentPort.postMessage(reply);
    });
}

async function startMockApi() {
    const worker = new Worker(__filename);
    const port = await new Promise((resolve, reject) => {
        worker.once('message', (m) => resolve(m.ready));
        worker.once('error', reject);
    });
    let seq = 0;
    const ask = (message) => new Promise((resolve) => {
        const id = ++seq;
        const onMessage = (m) => { if (m.id === id) { worker.off('message', onMessage); resolve(m.calls); } };
        worker.on('message', onMessage);
        worker.postMessage(Object.assign({ id }, message));
    });
    return {
        base: `http://127.0.0.1:${port}`,
        rules: (list) => ask({ rules: list }),
        drain: () => ask({ drain: true }),
        stop: () => worker.terminate(),
    };
}

module.exports = { startMockApi };
