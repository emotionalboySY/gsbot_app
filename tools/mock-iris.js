/**
 * mock-iris.js — Iris 를 흉내 내는 서버 (작업 스레드에서 돈다)
 *
 * v0.36 소스(ObserverHelper.kt, KakaoDB.kt, IrisServer.kt)와 실제로 받은 웹훅에 맞췄다.
 *   - 웹훅은 한 번만 보낸다. 실패하면 사라진다. 동시에 8건까지, 연결은 다시 쓴다.
 *   - json 의 값은 모두 문자열이고 v 는 JSON 문자열이다.
 *   - 일반 방의 room 은 방 이름이 아니라 보낸 사람 이름이다.
 *   - 봇이 보낸 답장도 isMine=true 인 웹훅으로 돌아온다. 카카오톡이 로그아웃돼 있으면(mute)
 *     접수했다고 답하고도 방에 나가지 않고 돌아오지도 않는다.
 *
 *   const iris = await startMockIris();
 *   await iris.receive([{ chatId, msg, sender, … }])   // 톡방에 메시지가 옴. 웹훅 결과를 돌려준다
 *   await iris.sent()                                  // 지금까지 방에 나간 답장을 돌려주고 비운다
 *   await iris.set({ reply: 'hang' | 'reject' | 'error' | 'mute' | null, rejectRooms: ['방 번호'], endpoint, observing, down: true })
 */
const http = require('http');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const OPEN_ROOM = /^18\d{15}$/;   // 시험에서 오픈채팅으로 볼 방 번호

if (!isMainThread && parentPort) {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
    let endpoint = '';
    let replyMode = null;
    let rejectRooms = [];
    let observing = true;
    let startedAt = Date.now();
    let sent = [];
    let sequence = 4000000000000000001n;
    let row = 3600;
    let echoes = Promise.resolve();
    let port = 0;

    /** ObserverHelper.buildFrame 과 같은 모양 */
    function frame(m) {
        const open = OPEN_ROOM.test(m.chatId);
        const sender = m.sender === undefined ? '홍길동' : m.sender;
        return Object.assign({
            msg: m.msg,
            room: open ? '오픈채팅 제목' : sender,
            sender,
            json: Object.assign({
                _id: String(++row), id: String(++sequence), type: '1', chat_id: m.chatId, user_id: '11112222',
                message: m.msg, attachment: '{"src_isThread":false}',
                created_at: String(Math.floor(Date.now() / 1000) - (m.ageSec || 0)),
                deleted_at: '0', client_message_id: '1', prev_id: '1', referer: '0', supplement: null, thread_id: null, scope: '1',
                v: JSON.stringify({ notDecoded: false, origin: m.origin || 'MSG', c: '12-29 10:00:00', isMine: Boolean(m.isMine), enc: 31 }),
            }, m.json),
        }, m.top);
    }

    function deliver(body, giveUpMs) {
        if (!endpoint) return Promise.resolve('주소 없음');
        const started = Date.now();
        return new Promise((resolve) => {
            const req = http.request(endpoint, { method: 'POST', agent, headers: { 'Content-Type': 'application/json' } }, (res) => {
                res.resume();
                res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - started, connection: res.headers.connection }));
            });
            req.on('error', (e) => resolve(e.code));
            req.end(body);
            if (giveUpMs) setTimeout(() => req.destroy(), giveUpMs);   // OkHttp 는 10초 기다리고 끊는다
        });
    }

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
            const answer = (status, value) => {
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(value));
            };
            if (req.url === '/process-status') {
                return answer(200, { server_running: true, db_observing: observing, bot_id_resolved: true, web_server_endpoint: endpoint, uptime_ms: Date.now() - startedAt, last_logs: [{ message: '비밀 대화' }] });
            }
            if (req.url === '/config/endpoint') { endpoint = body.endpoint; return answer(200, { success: true }); }
            if (req.url !== '/reply') return answer(404, {});
            if (replyMode === 'hang') return undefined;
            if (replyMode === 'error') return answer(500, { message: '오류' });
            if (replyMode === 'reject' || rejectRooms.includes(body.room)) return answer(200, { success: false, message: 'Unknown reply type' });
            if (replyMode === 'mute') return answer(200, { success: true, message: 'Enqueued' });
            sent.push({ room: body.room, text: body.data, type: body.type, contentType: req.headers['content-type'] });
            const echo = JSON.stringify(frame({ chatId: body.room, msg: body.data, sender: 'Iris', isMine: true, json: { user_id: '33334444' } }));
            echoes = echoes.then(() => deliver(echo));
            return answer(200, { success: true, message: 'Enqueued' });
        });
    });
    const listen = () => new Promise((resolve) => server.listen(port, '127.0.0.1', () => { port = server.address().port; resolve(); }));
    listen().then(() => parentPort.postMessage({ ready: port }));

    const commands = {
        receive: (messages) => Promise.all(messages.map(async (m) => {
            if (m.afterMs) await new Promise((resolve) => setTimeout(resolve, m.afterMs));
            return deliver(m.raw !== undefined ? m.raw : JSON.stringify(frame(m)), m.giveUpMs);
        })),
        async sent() {
            await echoes;             // 되돌아간 자기 메시지까지 전달된 뒤의 결과를 준다
            const list = sent;
            sent = [];
            return list;
        },
        async set(options) {
            if ('reply' in options) replyMode = options.reply;
            if ('rejectRooms' in options) rejectRooms = options.rejectRooms;
            if ('endpoint' in options) endpoint = options.endpoint;
            if ('observing' in options) observing = options.observing;
            if (options.down === true) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
            if (options.down === false) { startedAt = Date.now(); await listen(); }
            return endpoint;
        },
    };
    parentPort.on('message', async (m) => parentPort.postMessage({ id: m.id, result: await commands[m.name](m.value) }));
}

async function startMockIris() {
    const worker = new Worker(__filename);
    const port = await new Promise((resolve, reject) => {
        worker.once('message', (m) => resolve(m.ready));
        worker.once('error', reject);
    });
    let seq = 0;
    const waiting = new Map();
    worker.on('message', (m) => { waiting.get(m.id)(m.result); waiting.delete(m.id); });
    const call = (name) => (value) => new Promise((resolve) => {
        waiting.set(++seq, resolve);
        worker.postMessage({ id: seq, name, value });
    });
    return {
        url: `http://127.0.0.1:${port}`,
        receive: call('receive'), sent: call('sent'), set: call('set'),
        stop: () => worker.terminate(),
    };
}

module.exports = { startMockIris };
