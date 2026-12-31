/**
 * bridge.js — Iris 와 봇 실행기(runtime.js)를 잇는다
 *
 * 받기: Iris 가 새 메시지를 웹훅으로 보내면 봇 스크립트가 아는 msg 로 바꿔 넘긴다.
 * 보내기: 스크립트가 방 이름으로 보내면 방 번호로 바꿔 Iris 의 /reply 를 부른다.
 *
 * 방은 번호(chat_id)로만 가린다. 웹훅의 room 값은 일반 그룹방에서 방 이름이 아니라
 * 보낸 사람 이름으로 오기 때문이다. 표(config 의 rooms)에 없는 방은 받지도 보내지도
 * 않는다. 표의 이름은 폰 봇이 쓰던 방 이름과 같아야 한다 — 서버의 본캐·건의 기록이
 * 방 이름과 보낸 사람 이름으로 남는다.
 */
const http = require('http');
const { request } = require('./http-request.js');
const { requestSync } = require('./http-sync.js');
const { Event } = require('./runtime.js');
const { createHealth } = require('./health.js');

const TEXT_TYPES = [1, 26];             // 글, 다른 메시지에 답장으로 쓴 글
const OPEN_CHAT_BIT = 16384;            // 오픈채팅이면 종류 번호에 더해질 수 있다
const MAX_AGE_SEC = 60;                 // 이보다 늦게 온 메시지에는 답하지 않는다
const SEEN_LIMIT = 500;
const MAX_WEBHOOK_BYTES = 1024 * 1024;
const IRIS_TIMEOUT_MS = 5000;
const QUIET_MS = 30 * 60 * 1000;        // 이만큼 아무 메시지도 없으면 확인용 메시지를 보내 본다
const PROBE_TEXT = '[자동 확인] 봇이 카카오톡을 쓸 수 있는지 확인합니다.';

/**
 * @param {object} opts
 *   - irisUrl: Iris 주소
 *   - rooms: [{ id: 'chat_id', name: '방 이름', direct: 1:1 이면 true }]
 *   - phoneRooms: 아직 폰 봇이 맡은 방 이름 목록
 *   - probeRoom: 확인용 메시지를 보낼 방 번호. 없으면 보내지 않는다
 *   - log(level, text). 대화 내용은 남기지 않는다
 *   - irisTimeoutMs, now: 시험에서만 쓴다
 */
function createBridge(opts) {
    const log = opts.log;
    const timeoutMs = opts.irisTimeoutMs || IRIS_TIMEOUT_MS;
    const roomById = new Map(opts.rooms.map((room) => [room.id, room]));
    const idByName = new Map(opts.rooms.map((room) => [room.name, room.id]));
    const phoneRooms = new Set(opts.phoneRooms);
    const runtimes = [];
    const now = opts.now || Date.now;
    const health = createHealth(now);
    let probedAt = null;
    const seen = new Set();             // 최근에 처리한 메시지 번호
    let handling = 0;                   // 받았지만 아직 스크립트에 넘기지 않은 웹훅 수
    let irisOk = null;

    // ── 보내기 ──────────────────────────────────────────────────────────────

    /**
     * 응답까지 기다렸다가 접수됐는지를 돌려준다. 스크립트가 이 값으로 전송 실패를
     * 알아채고(/건의, 정기 알림), 차례로 보내야 답장 순서도 지켜진다. Iris 는 같은
     * 기계에 있어 금방 답한다. true 는 접수됐다는 뜻이고, 방에 떴는지는 health 가 본다.
     */
    function sendToRoom(id, text, probe) {
        const name = probe ? '확인용 방' : roomById.get(id).name;
        try {
            const res = requestSync({
                url: opts.irisUrl + '/reply', method: 'POST', timeoutMs,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ type: 'text', room: id, data: String(text) }),
            });
            if (res.status === 200 && JSON.parse(res.text).success === true) {
                health.accepted(id, name, probe);
                return true;
            }
            log('e', `전송 거절 (${name}): HTTP ${res.status}`);
        } catch (e) {
            log('e', `전송 실패 (${name}): ${e}`);
        }
        health.refused(name, probe);
        return false;
    }

    const transport = {
        send(name, text) {
            const id = idByName.get(name);
            if (id !== undefined) return sendToRoom(id, text);
            // 정기 알림은 방 목록이 스크립트에 박혀 있어 폰이 맡은 방에도 보내려 한다.
            // 실패로 돌려주면 알림마다 관리자에게 "보내지 못한 방" 이 가므로 된 것으로 친다.
            if (phoneRooms.has(name)) {
                log('i', `폰 봇이 맡은 방이라 보내지 않음: ${name}`);
                return true;
            }
            log('w', `허용하지 않은 방이라 보내지 않음: ${name}`);
            return false;
        },
        canReply: (name) => idByName.has(name),
    };

    // ── 받기 ────────────────────────────────────────────────────────────────

    /** 웹훅 본문을 msg 로 바꾼다. 봇이 답할 메시지가 아니면 null. */
    function toMessage(payload) {
        const row = payload.json;
        const chatId = String(row.chat_id);
        const v = typeof row.v === 'string' ? JSON.parse(row.v) : row.v;
        health.heard(chatId, v.isMine === true);

        const room = roomById.get(chatId);
        if (!room) return null;

        // 봇이 보낸 메시지도 웹훅으로 돌아온다. 여기서 놓치면 자기 답장에 다시 답한다.
        // 오픈채팅에서는 봇의 user_id 가 방마다 달라 isMine 으로 본다. 남의 메시지가
        // 확실한 것만 받는다. 폰의 봇이 보낸 것도 같은 계정이라 함께 걸러진다.
        if (v.isMine !== false || v.origin !== 'MSG') return null;

        if (!TEXT_TYPES.includes(Number(row.type) & ~OPEN_CHAT_BIT)) return null;

        // 멈춰 있던 동안 밀린 명령에 한꺼번에 답하면 톡방이 도배된다
        const age = Date.now() / 1000 - Number(row.created_at);
        if (!(age <= MAX_AGE_SEC)) {
            log('w', `늦게 온 메시지라 넘어감 (${room.name}, ${Math.round(age)}초)`);
            return null;
        }

        const id = String(row.id);
        if (seen.has(id)) return null;
        seen.add(id);
        if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value);

        // Iris 가 이름을 못 찾으면 비어 온다. 빈 이름끼리 본캐 기록이 섞이지 않게 한다.
        const userId = String(row.user_id);
        let name = payload.sender;
        if (!name) {
            name = `이름 모름(${userId.slice(-6)})`;
            log('w', `보낸 사람 이름이 비어 있음 (${room.name})`);
        }

        const reply = (text) => sendToRoom(room.id, text);
        return {
            content: String(payload.msg),
            room: room.name,
            author: { name, hash: userId },
            isGroupChat: !room.direct,
            isDebugRoom: false,
            isMention: false,
            packageName: 'com.kakao.talk',
            logId: BigInt(id),
            channelId: BigInt(room.id),
            reply,
            replyWithMarkdown: reply,   // Iris 에는 마크다운 전송이 없다
        };
    }

    /** 봇마다 정한 접두사로 시작하면 COMMAND, 아니면 MESSAGE 로 넘긴다. */
    function dispatch(msg) {
        for (const { runtime, accepts } of runtimes) {
            if (accepts && !accepts(msg)) continue;
            const prefix = runtime.commandPrefix;
            if (prefix && msg.content.startsWith(prefix)) {
                const [command, ...args] = msg.content.slice(prefix.length).split(' ');
                runtime.emit(Event.COMMAND, Object.assign({ command, args }, msg));
            } else {
                runtime.emit(Event.MESSAGE, msg);
            }
        }
    }

    const server = http.createServer((req, res) => {
        // Iris(OkHttp)는 연결을 다시 쓰는데, 그사이 이쪽이 먼저 닫은 연결로 보낸 웹훅은
        // 사라진다. 매번 닫는다고 알려 새로 열게 한다.
        res.setHeader('Connection', 'close');
        if (req.method === 'GET' && req.url === '/status') {   // guard.js 가 묻는다
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(health.status()));
            return;
        }
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size <= MAX_WEBHOOK_BYTES) chunks.push(chunk);
        });
        req.on('end', () => {
            if (req.method !== 'POST' || size > MAX_WEBHOOK_BYTES) { res.writeHead(400).end(); return; }
            // 먼저 응답하고 나서 처리한다. 명령이 오래 걸려도 Iris 를 붙잡지 않는다.
            res.writeHead(200).end();
            handling++;
            setImmediate(() => {
                try {
                    const msg = toMessage(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                    if (msg) dispatch(msg);
                } catch (e) {
                    log('e', `웹훅을 읽지 못함: ${e.name}`);   // 오류 문구에 대화 내용이 섞일 수 있다
                } finally {
                    handling--;
                }
            });
        });
    });

    async function irisApi(method, path, body) {
        const res = await request({
            url: opts.irisUrl + path, method, timeoutMs,
            headers: { 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : null,
        });
        if (res.status !== 200) throw new Error('HTTP ' + res.status);
        return JSON.parse(res.text);
    }

    return {
        transport,

        /** 받은 메시지를 넘길 봇을 더한다. accepts(msg) 가 있으면 참인 것만 넘긴다. */
        attach(runtime, accepts) { runtimes.push({ runtime, accepts }); },

        /** 웹훅을 받기 시작하고 실제 포트를 돌려준다. */
        listen: (host, port) => new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, host, () => resolve(server.address().port));
        }),

        /** Iris 가 이 주소로 웹훅을 보내는지 보고, 아니면 맞춘다. 되면 true. */
        async ensureWebhook(url) {
            let ok = false;
            let reason = '';
            let startedAt = null;
            try {
                // 응답에는 최근 대화도 들어 있다. 상태 값만 보고 어디에도 남기지 않는다
                const status = await irisApi('GET', '/process-status');
                if (status.web_server_endpoint !== url) {
                    await irisApi('POST', '/config/endpoint', { endpoint: url });
                    log('i', 'Iris 웹훅 주소를 맞춤');
                }
                if (status.db_observing !== true) throw new Error('카카오톡 DB 를 읽지 못하고 있음');
                startedAt = Date.now() - status.uptime_ms;
                ok = true;
            } catch (e) {
                reason = String(e);
            }
            health.irisChecked(startedAt);
            if (ok !== irisOk) log(ok ? 'i' : 'e', ok ? 'Iris 연결됨' : `Iris 에 연결되지 않음: ${reason}`);
            irisOk = ok;
            return ok;
        },

        /**
         * 오래 조용하면 메시지를 하나 보내 본다. 새벽이라 조용한 것인지 카카오톡이 끊긴
         * 것인지는 기다려서는 알 수 없다. 돌아왔는지는 health 가 본다.
         */
        probeIfQuiet() {
            if (!opts.probeRoom || !health.irisOk() || health.quietMs() < QUIET_MS) return;
            if (probedAt !== null && now() - probedAt < QUIET_MS) return;
            probedAt = now();
            sendToRoom(opts.probeRoom, PROBE_TEXT, true);
        },

        /** 받은 메시지의 처리가 모두 끝나면 풀린다. */
        async idle() {
            while (handling > 0) await new Promise((resolve) => setImmediate(resolve));
            await Promise.all(runtimes.map(({ runtime }) => runtime.idle()));
        },

        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

module.exports = { createBridge };
