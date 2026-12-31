/**
 * http-sync.js — 응답이 올 때까지 멈춰 기다리는 HTTP 요청
 *
 * 봇 스크립트의 JSOUP.connect().get()/post() 는 결과를 바로 돌려받는 동기 호출이다
 * (/본캐 설정, /건의, 관리자 명령). Node 에는 동기 HTTP 가 없어서 요청은 작업
 * 스레드가 하고 부른 쪽은 Atomics.wait 로 기다린다. 그동안 이 봇의 다른 메시지는
 * 밀리므로 어쩌다 쓰는 경로에만 쓴다. 폰에서도 같은 방식으로 돌고 있다.
 */
const { Worker, isMainThread, parentPort, MessageChannel, receiveMessageOnPort } = require('worker_threads');
const { request, javaError } = require('./http-request.js');

const GRACE_MS = 2000;   // 작업 스레드가 제한 시간 오류를 돌려줄 여유

if (!isMainThread && parentPort) {
    parentPort.on('message', ({ req, port, signal }) => {
        const done = (message) => {
            port.postMessage(message);
            const flag = new Int32Array(signal);
            Atomics.store(flag, 0, 1);
            Atomics.notify(flag, 0);
            port.close();
        };
        request(req).then((response) => done({ response }), (e) => done({ error: String(e) }));
    });
}

let worker = null;

/** request() 와 같은 인자를 받아 { status, text } 를 바로 돌려준다. 실패하면 던진다. */
function requestSync(req) {
    if (worker === null) {
        worker = new Worker(__filename);
        worker.unref();   // 이 스레드 때문에 프로세스가 안 끝나는 일이 없게
        worker.on('error', () => { worker = null; });
    }

    const signal = new SharedArrayBuffer(4);
    const { port1, port2 } = new MessageChannel();
    worker.postMessage({ req, port: port2, signal }, [port2]);

    const waited = Atomics.wait(new Int32Array(signal), 0, 0, req.timeoutMs + GRACE_MS);
    const received = receiveMessageOnPort(port1);
    port1.close();

    if (waited === 'timed-out' || !received) {
        // 작업 스레드가 응답하지 않는다. 버리고 다음 요청 때 새로 만든다.
        worker.terminate();
        worker = null;
        throw javaError('java.net.SocketTimeoutException: Read timed out');
    }
    if (received.message.error) throw javaError(received.message.error);
    return received.message.response;
}

module.exports = { requestSync };
