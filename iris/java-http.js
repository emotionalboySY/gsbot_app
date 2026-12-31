/**
 * java-http.js — gsbot_loop.js 가 Java.type 으로 쓰는 자바 HTTP 클래스
 *
 * gsbot.js 는 JSoup 을, gsbot_loop.js 는 HttpURLConnection 을 쓴다. 스크립트를 고치지
 * 않으려고 그 스크립트가 부르는 클래스와 메서드만 채운다. 실제 요청은 fetch 에 맡긴다.
 *
 * @param {(req: { method, url, timeout, headers, body }) => { status, text }} fetch
 *   응답이 올 때까지 기다리는 요청. 연결 실패는 자바 예외 이름을 단 오류로 던진다
 */
const { javaError } = require('./http-request.js');

function createJava(fetch) {
    function openConnection(url) {
        const headers = {};
        let method = 'GET';
        let timeout = 0;
        let body = null;
        let response = null;
        const respond = () => {
            if (response === null) response = fetch({ method, url, timeout, headers, body });
            return response;
        };
        // 자바는 연결과 읽기의 제한 시간을 따로 재지만, 기다리는 동안 다른 명령도 멈추므로
        // 둘 중 긴 쪽을 전체 제한 시간으로 쓴다.
        const limit = (ms) => { timeout = Math.max(timeout, ms); };

        return {
            setRequestMethod(name) { method = String(name); },
            setDoOutput() {},
            setConnectTimeout: limit,
            setReadTimeout: limit,
            setRequestProperty(key, value) { headers[key] = String(value); },
            getOutputStream: () => ({ write(text) { body = (body || '') + text; } }),
            getResponseCode: () => respond().status,
            getInputStream() {
                const { status, text } = respond();
                if (status >= 400) throw javaError(`java.io.IOException: Server returned HTTP response code: ${status} for URL: ${url}`);
                return { text };
            },
        };
    }

    const classes = {
        'java.net.URL': class { constructor(url) { this.openConnection = () => openConnection(String(url)); } },
        'java.io.InputStreamReader': class { constructor(stream) { this.text = stream.text; } },
        'java.io.BufferedReader': class {
            constructor(reader) {
                const lines = reader.text.split(/\r\n|\r|\n/);
                if (lines[lines.length - 1] === '') lines.pop();   // 끝의 줄바꿈 뒤는 줄이 아니다
                this.readLine = () => (lines.length > 0 ? lines.shift() : null);
            }
            close() {}
        },
        'java.io.OutputStreamWriter': class {
            constructor(stream) { this.write = (text) => stream.write(String(text)); }
            flush() {}
            close() {}
        },
        'java.lang.StringBuilder': class {
            constructor() { this.text = ''; }
            append(text) { this.text += text; return this; }
            toString() { return this.text; }
        },
    };

    return {
        type(name) {
            if (Object.hasOwn(classes, name)) return classes[name];
            throw new TypeError(`Access to host class ${name} is not allowed or does not exist.`);
        },
    };
}

module.exports = { createJava };
