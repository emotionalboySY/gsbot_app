/**
 * http-request.js — 봇 스크립트가 쓰는 HTTP 요청 한 번
 *
 * 메신저봇R 의 Http·JSoup 은 자바 예외로 실패를 알리고, gsbot.js 는 그 이름을
 * 문자열로 찾아 "서버 무응답" 과 "코드 오류" 를 가른다(isServerUnreachable).
 * 그래서 Node 의 오류를 같은 자바 예외 이름으로 바꿔 던진다.
 *
 * 커넥션은 매번 새로 연다. 폰에서 겪은 요청 유실은 서버가 이미 닫은 커넥션을
 * 재사용해서 난 것이라(gsbot.js 의 API_URL 주석) 재사용하지 않으면 생기지 않는다.
 */
const http = require('http');
const https = require('https');

const MAX_BODY_BYTES = 5 * 1024 * 1024;

const JAVA_ERRORS = {
    ECONNREFUSED: 'java.net.ConnectException: Failed to connect',
    ENOTFOUND: 'java.net.UnknownHostException: Unable to resolve host',
    EAI_AGAIN: 'java.net.UnknownHostException: Unable to resolve host',
    EHOSTUNREACH: 'java.net.NoRouteToHostException: No route to host',
    ENETUNREACH: 'java.net.NoRouteToHostException: Network is unreachable',
    ECONNRESET: 'java.net.SocketException: Connection reset',
    EPIPE: 'java.net.SocketException: Broken pipe',
    ETIMEDOUT: 'java.net.SocketTimeoutException: connect timed out',
};

/** String(err) 이 자바 예외처럼 "java.net.…: 설명" 으로 나오는 오류 */
function javaError(text) {
    const error = new Error(text);
    error.name = '';
    return error;
}

/**
 * @param {{ url: string, method: string, headers?: object, body?: string|null, timeoutMs: number }} req
 * @returns {Promise<{ status: number, text: string }>} 4xx·5xx 도 응답으로 돌려준다
 */
function request(req) {
    return new Promise((resolve, reject) => {
        const client = req.url.startsWith('https:') ? https : http;
        const headers = Object.assign({ Accept: 'application/json', 'User-Agent': 'gsbot-iris' }, req.headers);
        if (req.body != null) headers['Content-Length'] = Buffer.byteLength(req.body);

        const out = client.request(req.url, { method: req.method, headers, agent: false }, (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (chunk) => {
                size += chunk.length;
                if (size > MAX_BODY_BYTES) abort('java.io.IOException: 응답이 너무 큽니다');
                else chunks.push(chunk);
            });
            res.on('end', () => finish(resolve, { status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
            res.on('error', fail);
        });

        // 연결부터 본문을 다 받을 때까지의 전체 제한 시간
        const timer = setTimeout(() => abort('java.net.SocketTimeoutException: Read timed out'), req.timeoutMs);

        // 우리가 끊으면 Node 는 "연결이 끊겼다" 는 오류를 준다. 끊은 이유를 먼저 적어 둔다.
        let cause = null;
        function abort(text) { cause = javaError(text); out.destroy(cause); }

        function finish(settle, value) { clearTimeout(timer); settle(value); }
        function fail(e) {
            finish(reject, cause || javaError(JAVA_ERRORS[e.code] || 'java.io.IOException: ' + e.message));
        }

        out.on('error', fail);
        out.end(req.body == null ? undefined : req.body);
    });
}

module.exports = { request, javaError };
