/**
 * runtime.js — 메신저봇R 대신 봇 스크립트를 실행한다 (Node.js)
 *
 * Bots/ 의 스크립트를 고치지 않고 그대로 돌린다. 스크립트가 기대는 전역
 * (BotManager·Http·JSoup·Database…)을 실제로 동작하는 것으로 채워 vm 컨텍스트에서
 * 실행한다. tools/harness.js 는 같은 전역을 가짜로 채운 시험용이고, 이쪽은 진짜다.
 *
 * 메시지를 어디서 받아 어디로 보내는지는 모른다. 받은 메시지는 emit() 으로 넣고,
 * 보내는 일은 transport 에 맡긴다.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { request, javaError } = require('./http-request.js');
const { requestSync } = require('./http-sync.js');
const { createJava } = require('./java-http.js');

// 스크립트는 기기의 현지 시각을 KST 로 여긴다(0~2시 넥슨 점검 안내 등).
// 서버의 시간대는 UTC 라 여기서 맞춘다.
process.env.TZ = 'Asia/Seoul';

// 폰의 Http.request 는 약 1.5초에 끊기고, gsbot.js 는 SocketTimeoutException 이면
// 동기로 한 번 더 부른다. 여기서 그 재시도를 타면 다른 방까지 멈추므로 처음부터
// 10초를 기다리고, 그래도 안 오면 재시도하지 않는 "무응답" 오류로 알린다.
const ASYNC_TIMEOUT_MS = 10000;
const NO_ANSWER = 'ConnectTimeoutException: 제한 시간 안에 응답이 오지 않았습니다';

const DEFAULT_HOSTS = ['botapi.maple-ing.com'];

const Event = {
    MESSAGE: 'message',
    COMMAND: 'command',
    START_COMPILE: 'startCompile',
    TICK: 'tick',
    NOTIFICATION_POSTED: 'notificationPosted',
    NOTIFICATION_REMOVED: 'notificationRemoved',
    Activity: {
        CREATE: 'a.create', START: 'a.start', RESUME: 'a.resume', PAUSE: 'a.pause',
        STOP: 'a.stop', RESTART: 'a.restart', DESTROY: 'a.destroy', BACK_PRESSED: 'a.back',
    },
};

/** java.net.URLEncoder.encode 와 같은 결과. 공백은 + 이고 !'()~ 도 바꾼다. */
function javaUrlEncode(value) {
    return encodeURIComponent(String(value))
        .replace(/[!'()~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
        .replace(/%20/g, '+');
}

/**
 * @param {object} opts
 *   - name: 봇 이름 (로그와 Database 폴더에 쓴다)
 *   - source: 스크립트 원문
 *   - dataDir: 이 봇의 파일을 둘 폴더. Database/ 와 sdcard/ 가 그 아래에 생긴다
 *   - transport: { send(room, text) → boolean, canReply(room) → boolean }
 *   - log(level, text)
 *   - allowedHosts: 스크립트가 부를 수 있는 호스트 (기본: 봇 서버만)
 *   - baseOverride: { 원래 주소: 바꿀 주소 }. 시험용 서버로 돌릴 때만 쓴다
 *   - maxTimeoutMs: 제한 시간 상한. 시험을 빨리 끝낼 때만 쓴다
 *   - timers: { setTimeout, setInterval, clearTimeout }. 시험에서 시계를 돌릴 때만 쓴다
 *   - onRequest({ via, method, url, timeout }): 요청 기록용
 *   - prepare(context): 스크립트보다 먼저 컨텍스트에 손댈 것 (시험용)
 */
function createRuntime(opts) {
    const log = opts.log || (() => {});
    const allowedHosts = opts.allowedHosts || DEFAULT_HOSTS;
    const overrides = Object.entries(opts.baseOverride || {});
    const listeners = {};
    const { setTimeout: startTimeout, setInterval: startInterval, clearTimeout: cancelTimer } = opts.timers || globalThis;
    const timers = new Map();
    let timerSeq = 0;
    let pending = 0;          // 응답을 기다리는 비동기 요청 수
    let idleWaiters = [];
    let commandPrefix = null;
    let stopped = false;

    // ── 네트워크 ────────────────────────────────────────────────────────────

    /** 허용한 호스트인지 보고 실제로 부를 주소를 돌려준다. */
    function resolveUrl(url) {
        const host = new URL(url).hostname;
        if (!allowedHosts.includes(host)) throw javaError('java.lang.SecurityException: 허용하지 않은 주소입니다 (' + host + ')');
        for (const [from, to] of overrides) if (url.startsWith(from)) return to + url.slice(from.length);
        return url;
    }

    function buildRequest(via, method, url, timeout, headers, body) {
        if (opts.onRequest) opts.onRequest({ via, method, url, timeout });
        const wanted = timeout || ASYNC_TIMEOUT_MS;
        return {
            url: resolveUrl(url), method, headers, body,
            timeoutMs: opts.maxTimeoutMs ? Math.min(wanted, opts.maxTimeoutMs) : wanted,
        };
    }

    const documentOf = (text) => ({ body: () => ({ text: () => text }) });

    /** 콜백은 (error, response, document). 연결 실패는 던지지 않고 error 로 준다. */
    function httpRequest(url, callback) {
        pending++;
        const deliver = (...args) => {
            try {
                if (!stopped) callback(...args);
            } catch (e) {
                log('e', 'Http 콜백 오류: ' + e);
            } finally {
                pending--;
                if (pending === 0) { idleWaiters.forEach((resolve) => resolve()); idleWaiters = []; }
            }
        };
        new Promise((resolve) => resolve(request(buildRequest('Http', 'GET', String(url), null, {}, null)))).then(
            (res) => deliver(null, { statusCode: () => res.status }, documentOf(res.text)),
            (e) => deliver(String(e).includes('SocketTimeoutException') ? javaError(NO_ANSWER) : e, null, null),
        );
        return null;
    }

    function jsoupConnect(url) {
        const target = String(url);
        const headers = {};
        let timeout = 30000;   // JSoup 기본값
        let body = null;

        function run(method) {
            const res = requestSync(buildRequest('JSoup', method, target, timeout, headers, body));
            // JSoup 은 2xx 가 아니면 예외를 던진다
            if (res.status < 200 || res.status > 299) {
                throw javaError(`org.jsoup.HttpStatusException: HTTP error fetching URL. Status=${res.status}, URL=[${target}]`);
            }
            return res.text;
        }

        const connection = {
            ignoreContentType: () => connection,
            maxBodySize: () => connection,
            timeout(ms) { timeout = ms; return connection; },
            header(key, value) { headers[key] = String(value); return connection; },
            requestBody(text) { body = String(text); return connection; },
            get: () => documentOf(run('GET')),
            post: () => documentOf(run('POST')),
            execute() { const text = run('GET'); return { body: () => text }; },
        };
        return connection;
    }

    // ── 파일 ────────────────────────────────────────────────────────────────

    const databaseDir = path.join(opts.dataDir, 'Database');
    const sdcardDir = path.join(opts.dataDir, 'sdcard');

    /** root 아래의 경로만 허락한다. 스크립트가 ../ 로 밖을 건드리지 못하게. */
    function inside(root, file) {
        const full = path.resolve(root, String(file));
        if (full !== root && !full.startsWith(root + path.sep)) throw new Error('허용하지 않은 경로입니다: ' + file);
        return full;
    }

    function readOrNull(file) {
        try {
            return fs.readFileSync(file, 'utf8');
        } catch (e) {
            if (e.code === 'ENOENT') return null;
            throw e;
        }
    }

    /** 쓰다가 꺼져도 반쯤 쓰인 파일이 남지 않게 임시 파일에 쓰고 바꾼다. */
    function writeAtomic(file, text) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file + '.tmp', String(text), { mode: 0o600 });
        fs.renameSync(file + '.tmp', file);
        return true;
    }

    // ── 전역 ────────────────────────────────────────────────────────────────

    const bot = {
        addListener(event, fn) { (listeners[event] = listeners[event] || []).push(fn); },
        setCommandPrefix(prefix) { commandPrefix = String(prefix); },
        send: (room, text) => opts.transport.send(String(room), String(text)),
        canReply: (room) => opts.transport.canReply(String(room)),
    };

    function addTimer(start, clearAfterRun) {
        return (fn, ms) => {
            const id = ++timerSeq;
            timers.set(id, start(() => {
                if (clearAfterRun) timers.delete(id);
                try { fn(); } catch (e) { log('e', '타이머 오류: ' + e); }
            }, ms));
            return id;
        };
    }
    function clearTimer(id) {
        cancelTimer(timers.get(id));   // Node 는 setInterval 도 clearTimeout 으로 지운다
        timers.delete(id);
    }

    function Intent(action) { this.action = action; this.addCategory = () => {}; this.setFlags = () => {}; }

    const sandbox = {
        console, URL, URLSearchParams, Event,
        BotManager: {
            getCurrentBot: () => bot,
            compile(name) { throw new Error('이 실행기에서는 재컴파일할 수 없습니다: ' + name); },
        },
        Log: {
            e: (x) => log('e', String(x)), w: (x) => log('w', String(x)),
            i: (x) => log('i', String(x)), d: (x) => log('d', String(x)),
        },
        Database: {
            exists: (f) => fs.existsSync(inside(databaseDir, f)),
            readString: (f) => readOrNull(inside(databaseDir, f)),
            writeString: (f, v) => writeAtomic(inside(databaseDir, f), v),
        },
        FileStream: {
            getSdcardPath: () => sdcardDir,
            exists: (f) => fs.existsSync(inside(sdcardDir, f)),
            read: (f) => readOrNull(inside(sdcardDir, f)),
            write: (f, v) => writeAtomic(inside(sdcardDir, f), v),
        },
        Http: { request: httpRequest },
        App: { getContext: () => ({ startActivity() {} }) },   // 홈 화면으로 돌아가기. 여기서는 할 일이 없다
        setTimeout: addTimer(startTimeout, true),
        setInterval: addTimer(startInterval, false),
        clearTimeout: clearTimer,
        clearInterval: clearTimer,
        Java: createJava((r) => requestSync(buildRequest('Java', r.method, r.url, r.timeout, r.headers, r.body))),
        Packages: {
            org: { jsoup: { Jsoup: { connect: jsoupConnect } } },
            java: {
                net: {
                    URLEncoder: { encode: javaUrlEncode },
                    URLDecoder: { decode: (s) => decodeURIComponent(String(s).replace(/\+/g, ' ')) },
                },
            },
            android: { content: { Intent } },
        },
    };

    const context = vm.createContext(sandbox);
    if (opts.prepare) opts.prepare(context);
    vm.runInContext(opts.source, context, { filename: opts.name + '.js' });

    return {
        Event,
        get commandPrefix() { return commandPrefix; },

        /** 이벤트를 발생시킨다. 핸들러가 던진 오류는 기록하고 배열로 돌려준다. */
        emit(event, ...args) {
            const errors = [];
            for (const fn of listeners[event] || []) {
                try {
                    fn(...args);
                } catch (e) {
                    errors.push(e);
                    log('e', `${event} 처리 오류: ${e}`);
                }
            }
            return errors;
        },

        /** 진행 중인 비동기 요청이 모두 끝나면 풀리는 약속 */
        idle: () => (pending === 0 ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve))),

        /** 타이머를 모두 지우고, 늦게 온 응답은 버린다. */
        stop() {
            stopped = true;
            for (const id of [...timers.keys()]) clearTimer(id);
        },
    };
}

module.exports = { createRuntime, javaUrlEncode, Event };
