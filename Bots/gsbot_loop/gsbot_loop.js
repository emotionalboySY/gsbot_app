const bot = BotManager.getCurrentBot();

if (typeof TimeAlarmManager === 'undefined') {
    var TimeAlarmManager = {
        intervalId: null,
        initialTimeoutId: null,
        lastCheckedMinute: null, // 마지막으로 판정한 분 (에폭 분 번호). 틱이 늦으면 그 다음 분부터 따라잡는다
        notifications: [], // 알림 데이터 저장
        lastLoadDay: null, // 마지막으로 로드에 성공한 KST 날짜 번호
        lastLoadTryAt: 0, // 마지막 로드 시도 시각(ms). 실패 재시도 간격에 쓴다
        nextChangeAt: null, // 서버에 걸린 변경 예약 중 가장 이른 시각(ms). 지나면 다시 로드한다
        dataLoadIntervalId: null // (구) 24시간 반복 타이머 ID. 남아 있으면 지운다
    };
}
// 재컴파일하면 예전 스크립트가 만든 객체가 남는다. 뒤에 생긴 칸은 채워 둔다
if (TimeAlarmManager.nextChangeAt === undefined) TimeAlarmManager.nextChangeAt = null;

const TARGET_ROOMS = ["06-21", "집사 네 마리", "아케인 편안길드", "무친자들의 모임", "앙메톡", "그녀석의 재획교실"]; // 알림을 보낼 방 목록

// 새 봇(iris/)에 넘긴 방. gsbot 의 "@@방넘기기" 가 이 파일에 적고, 넘긴 방에는 새 봇이
// 알림을 보낸다. 새 봇도 이 스크립트를 그대로 쓰므로 위의 목록에서 빼지 않는다.
// gsbot.js 의 같은 상수와 맞춘다.
const MOVED_ROOMS_PATH = `${FileStream.getSdcardPath()}/msgbot/Bots/gsbot/moved_rooms.json`;

// 읽지 못하면 빈 목록 — 두 번 보내는 편이 아무도 보내지 않는 것보다 낫다
function loadMovedRooms() {
    try {
        if (!FileStream.exists(MOVED_ROOMS_PATH)) return [];
        const rooms = JSON.parse(String(FileStream.read(MOVED_ROOMS_PATH)));
        return Array.isArray(rooms) ? rooms : [];
    } catch (e) {
        Log.e("넘긴 방 목록을 읽지 못했습니다: " + e);
        return [];
    }
}

// 이 봇이 알림을 보낼 방
function myRooms() {
    const moved = loadMovedRooms();
    return TARGET_ROOMS.filter(roomName => !moved.includes(roomName));
}

// 알림 방을 하나라도 넘겼으면 새 봇에서도 이 스크립트가 돌며 같은 데이터를 받아 온다.
// 데이터를 받았다는 푸시와 보고는 그쪽에 맡겨 두 번 가지 않게 한다. 실패는 각자 알린다.
function reportsLoad() {
    return myRooms().length === TARGET_ROOMS.length;
}

const EC2_API_URL = "https://botapi.maple-ing.com/api/intervalMessage/all"; // EC2 엔드포인트 URL
const FCM_API_URL = "https://botapi.maple-ing.com/api/fcm/send-all"; // fcm 알림 전송 URL
// 봇 서버 토큰. 저장소가 공개라 코드에 두지 않고 폰의 Database 에만 둔다.
// Database 는 봇별로 나뉘어 gsbot 과 따로 넣어야 한다. 파일이 없으면 헤더 없이 보낸다.
const BOT_API_TOKEN_FILE = "bot_api_token.txt";

function setBotToken(connection) {
    try {
        if(Database.exists(BOT_API_TOKEN_FILE)) {
            const token = String(Database.readString(BOT_API_TOKEN_FILE) || "").trim();
            if(token) connection.setRequestProperty("X-Bot-Token", token);
        }
    } catch (e) {
        Log.e("봇 서버 토큰을 읽지 못했습니다: " + e);
    }
}

// 관리자 설정 (명령어를 사용할 수 있는 사용자)
const ADMIN_USERS = ["승엽[EmotionB_SY]"]; // 관리자 이름 목록

// 관리자 갠톡으로 보낸다. bot.send 는 그 방의 답장 가능한 카톡 알림이 없으면
// false 를 돌려주는데, 예전에는 그 값을 버려서 안 나간 줄을 몰랐다 — 2026-09-10
// 폰 재부팅으로 갠톡 알림이 사라진 뒤 닷새 동안 재로드 메시지가 조용히 증발했다.
// 갠톡 알림은 관리자가 그 방에 새 메시지를 보내야 다시 생긴다.
function notifyAdmin(text) {
    if (bot.send(ADMIN_USERS[0], text)) return true;
    Log.e("관리자 갠톡 전송 실패(답장 가능한 알림 없음): " + String(text).split("\n")[0].slice(0, 40));
    return false;
}

bot.addListener(Event.START_COMPILE, () => {
    if (TimeAlarmManager.initialTimeoutId) {
        clearTimeout(TimeAlarmManager.initialTimeoutId);
        TimeAlarmManager.initialTimeoutId = null;
    }
    if (TimeAlarmManager.intervalId) {
        clearInterval(TimeAlarmManager.intervalId);
        TimeAlarmManager.intervalId = null;
    }
    if (TimeAlarmManager.dataLoadIntervalId) {
        clearInterval(TimeAlarmManager.dataLoadIntervalId);
        TimeAlarmManager.dataLoadIntervalId = null;
    }
    Log.d("컴파일 시작: 이전 알람 타이머를 모두 종료합니다.");
});

// Flutter 앱에 푸시 알림 전송 함수
function sendNotificationToFlutterApp(title, body, data) {
    try {
        Log.d("Flutter 앱에 알림 전송 시도...");

        const URL = Java.type("java.net.URL");
        const BufferedReader = Java.type("java.io.BufferedReader");
        const InputStreamReader = Java.type("java.io.InputStreamReader");
        const OutputStreamWriter = Java.type("java.io.OutputStreamWriter");
        const StringBuilder = Java.type("java.lang.StringBuilder");

        const url = new URL(FCM_API_URL);
        const connection = url.openConnection();
        connection.setRequestMethod("POST");
        connection.setDoOutput(true);
        connection.setConnectTimeout(10000); // 10초 타임아웃
        connection.setReadTimeout(10000);
        connection.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
        connection.setRequestProperty("Accept", "application/json");
        setBotToken(connection);

        // JSON 데이터 생성
        const jsonData = JSON.stringify({
            title: title,
            body: body,
            data: data || {}
        });

        // 요청 본문 전송
        const writer = new OutputStreamWriter(connection.getOutputStream(), "UTF-8");
        writer.write(jsonData);
        writer.flush();
        writer.close();

        // 응답 읽기
        const responseCode = connection.getResponseCode();
        if (responseCode === 200) {
            const reader = new BufferedReader(new InputStreamReader(connection.getInputStream(), "UTF-8"));
            const response = new StringBuilder();
            let line;

            while ((line = reader.readLine()) !== null) {
                response.append(line);
            }
            reader.close();

            Log.i("✅ Flutter 앱 알림 전송 성공: " + title);
            return true;
        } else {
            Log.e("❌ Flutter 앱 알림 전송 실패: HTTP " + responseCode);
            return false;
        }

    } catch (e) {
        Log.e("Flutter 앱 알림 전송 오류: " + e);
        return false;
    }
}

// EC2에서 알림 데이터를 가져오는 함수
function fetchNotificationsFromEC2() {
    try {
        Log.d("EC2에서 알림 데이터를 가져오는 중...");

        const URL = Java.type("java.net.URL");
        const BufferedReader = Java.type("java.io.BufferedReader");
        const InputStreamReader = Java.type("java.io.InputStreamReader");
        const StringBuilder = Java.type("java.lang.StringBuilder");

        const url = new URL(EC2_API_URL);
        const connection = url.openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(10000); // 10초 타임아웃
        connection.setReadTimeout(10000);
        connection.setRequestProperty("Accept", "application/json");
        setBotToken(connection);

        const responseCode = connection.getResponseCode();
        if (responseCode !== 200) {
            Log.e("EC2 API 응답 오류: HTTP " + responseCode);
            return false;
        }

        const inputStream = connection.getInputStream();
        if(inputStream == null) {
            throw new Error("EC2 응답 InputStream이 null입니다");
        }

        const reader = new BufferedReader(new InputStreamReader(inputStream, "UTF-8"));
        const response = new StringBuilder();
        let line;

        while ((line = reader.readLine()) !== null) {
            response.append(line);
        }
        reader.close();

        const jsonString = String(response.toString());
        if(jsonString == null || jsonString.length === 0) {
            throw new Error("EC2 응답 본문이 비어있습니다");
        }

        const parsed = JSON.parse(jsonString);
        if(parsed == null || !Array.isArray(parsed)) {
            throw new Error("EC2 알림 데이터가 배열이 아니거나 null입니다");
        }
        TimeAlarmManager.notifications = parsed;
        TimeAlarmManager.nextChangeAt = nextChangeAtOf(parsed);


        const count = TimeAlarmManager.notifications.length;
        const summary = loadSummary(TimeAlarmManager.notifications);
        Log.i("EC2에서 " + count + "개의 알림 데이터를 성공적으로 로드했습니다.");

        // Flutter 앱에 알림 전송
        if (reportsLoad()) {
            sendNotificationToFlutterApp(
                "알림 데이터 업데이트",
                count + "개의 알림이 업데이트되었습니다.",
                {
                    type: "data_update",
                    count: String(count),  // ← 문자열로 변환
                    timestamp: new Date().toISOString()
                }
            );
        }

        return {
            success: true,
            count: count,
            message: summary
        };

    } catch (e) {
        Log.e("EC2에서 데이터 가져오기 실패: " + e);

        // 에러 발생 시에도 Flutter 앱에 알림
        sendNotificationToFlutterApp(
            "알림 데이터 로드 실패",
            "데이터를 가져오는 중 오류가 발생했습니다.",
            {
                type: "error",
                error: String(e),
                timestamp: new Date().toISOString()
            }
        );

        return {
            success: false,
            message: "데이터 로드 실패: " + e
        };
    }
}

// 매일 00시 10분(KST)에 데이터 로드
//
// 예전에는 다음 00:10 까지 setTimeout 을 걸고 그 뒤 24시간 setInterval 로
// 돌렸는데, 기기가 절전에 들어가면 타이머 시계가 멈춰 날마다 로드가 늦어졌다
// (서버 로그 실측: 00:10 → 01~02시 → 06~08시 → 09시대, 재컴파일하면 00:10 으로
// 복귀). 그래서 긴 타이머를 쓰지 않는다. 30초마다 도는 알람 틱에서 실제
// 시계(Date.now)로 "오늘 00:10 이 지났고 아직 오늘 로드를 안 했으면 로드" 한다.
// 시각은 에폭 밀리초로만 계산해 엔진의 로컬 시간대에 기대지 않는다.
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOAD_AT_MS = 10 * 60 * 1000; // 00:10
const LOAD_RETRY_MS = 10 * 60 * 1000; // 실패하면 10분 뒤 다시

// KST 기준 날짜 번호 (1970-01-01 KST 부터 며칠째)
function kstDayIndex(ms) {
    return Math.floor((ms + KST_OFFSET_MS) / DAY_MS);
}

// 알림 한 줄 — "2026년 9월 20일 21시 0분 - 이름". 이름이 없으면 본문 첫 줄
const DAY_OF_WEEK_LABEL = {
    '일': '일요일', 'sunday': '일요일', 'sun': '일요일',
    '월': '월요일', 'monday': '월요일', 'mon': '월요일',
    '화': '화요일', 'tuesday': '화요일', 'tue': '화요일',
    '수': '수요일', 'wednesday': '수요일', 'wed': '수요일',
    '목': '목요일', 'thursday': '목요일', 'thu': '목요일',
    '금': '금요일', 'friday': '금요일', 'fri': '금요일',
    '토': '토요일', 'saturday': '토요일', 'sat': '토요일'
};

function titleOf(n) {
    const title = n.title ? String(n.title).trim() : "";
    if (title) return title;
    return String(n.message || "").split("\n")[0].trim().slice(0, 40) || "(내용 없음)";
}

// 발송 주기와 시각 — "2026년 9월 20일 21시 0분" / "매주 월요일 21시 0분" / "매일 21시 0분"
function scheduleOf(n) {
    const when = n.hour + "시 " + n.minute + "분";
    if (n.year !== undefined && n.month !== undefined && n.day !== undefined) {
        return n.year + "년 " + n.month + "월 " + n.day + "일 " + when;
    }
    if (n.dayOfWeek !== undefined) {
        const label = DAY_OF_WEEK_LABEL[String(n.dayOfWeek).toLowerCase()] || String(n.dayOfWeek);
        return "매주 " + label + " " + when;
    }
    return "매일 " + when;
}

function describeNotification(n) {
    return scheduleOf(n) + " - " + titleOf(n);
}

// 정확한 날짜 → 요일 → 매일 순, 그 안에서는 시각 순
function sortKey(n) {
    if (n.year !== undefined) return [0, n.year, n.month, n.day, n.hour, n.minute];
    if (n.dayOfWeek !== undefined) {
        const dow = DAY_OF_WEEK_INDEX[String(n.dayOfWeek).toLowerCase()];
        return [1, dow === undefined ? 9 : dow, 0, 0, n.hour, n.minute];
    }
    return [2, 0, 0, 0, n.hour, n.minute];
}

// 로드 요약과 !알림확인 목록이 같은 순서를 쓴다. !알림확인 [번호] 의 번호가 이 순서다
function sortedNotifications(notifications) {
    return notifications.slice().sort((a, b) => {
        const ka = sortKey(a), kb = sortKey(b);
        for (let i = 0; i < ka.length; i += 1) if (ka[i] !== kb[i]) return ka[i] - kb[i];
        return 0;
    });
}

function loadSummary(notifications) {
    const count = notifications.length;
    const head = "EC2에서 " + count + "개의 알림 데이터를 성공적으로 로드했습니다.";
    if (count === 0) return head;
    const lines = sortedNotifications(notifications).map(describeNotification);
    return head + "\n\n" + lines.join("\n");
}

function loadAndRemember(reason) {
    const now = Date.now();
    TimeAlarmManager.lastLoadTryAt = now;
    const result = fetchNotificationsFromEC2();
    if (result && result.success) {
        TimeAlarmManager.lastLoadDay = kstDayIndex(now);
        Log.i(reason + " 로드 완료: " + result.count + "개");
        if (reportsLoad()) notifyAdmin(result.message);
    }
    return result;
}

// 알람 틱마다 부른다. 오늘(KST) 00:10 이 지났는데 오늘 로드가 없으면 로드한다
function maybeLoadForToday() {
    const now = Date.now();
    if ((now + KST_OFFSET_MS) % DAY_MS < LOAD_AT_MS) return;
    if (TimeAlarmManager.lastLoadDay === kstDayIndex(now)) return;
    if (now - TimeAlarmManager.lastLoadTryAt < LOAD_RETRY_MS) return;
    Log.i("예약된 시간(00:10 KST)이 지나 데이터를 로드합니다.");
    loadAndRemember("예약");
}

// 서버가 매일·매주 항목에 실어 주는 changeAt(변경 예약 시각) 중 가장 이른 것.
// 예약이 없으면 null
function nextChangeAtOf(notifications) {
    let earliest = null;
    notifications.forEach(n => {
        if (!n.changeAt) return;
        const at = Date.parse(n.changeAt);
        if (isNaN(at)) return;
        if (earliest === null || at < earliest) earliest = at;
    });
    return earliest;
}

// 변경 예약 시각이 지나면 다시 로드한다. 서버가 그때 본문을 바꿔 두므로 받아
// 오기만 하면 된다. 서버와 시계가 어긋나 아직 안 바뀌었으면 changeAt 이 그대로
// 돌아오고, 1분 뒤 다시 받는다.
const CHANGE_RETRY_MS = 60 * 1000;

function maybeReloadForChange() {
    const now = Date.now();
    const at = TimeAlarmManager.nextChangeAt;
    if (at === null || now < at) return;
    if (now - TimeAlarmManager.lastLoadTryAt < CHANGE_RETRY_MS) return;
    Log.i("변경 예약 시각(" + kstStamp(at) + ")이 지나 데이터를 다시 로드합니다.");
    loadAndRemember("변경 예약");
}

function scheduleDataLoad() {
    // 예전 스크립트가 남긴 24시간 반복 타이머가 있으면 지운다
    if (TimeAlarmManager.dataLoadIntervalId) {
        clearInterval(TimeAlarmManager.dataLoadIntervalId);
        TimeAlarmManager.dataLoadIntervalId = null;
    }
    // 스크립트 시작 시 즉시 한 번 로드
    loadAndRemember("초기 데이터");
}

// ─────────────────────────────────────────────────────────────────────────────
// 알림 판정
//
// 틱은 30초마다 돌지만 기기가 절전에 들어가면 타이머 시계가 멈춰 틱이 몇 분씩
// 늦게 온다 — 로드 타이머에서 실측한 것과 같은 현상이다. 예전에는 "지금 분이
// 알림 시각과 정확히 같으면" 보냈으므로 틱이 그 분을 건너뛰면 알림도 조용히
// 사라졌다. 그래서 마지막으로 판정한 분을 기억해 두고, 틱마다 그 다음 분부터
// 지금 분까지 차례로 판정한다. 틱이 늦어도 지나간 분의 알림을 따라잡아 보낸다.
//
// 다만 너무 오래 지난 알림은 보내지 않는다 — "잠시 후 패치" 를 한 시간 뒤에
// 받으면 틀린 안내다. 그 경우는 관리자에게 무엇을 못 보냈는지 알린다.
//
// 시각은 에폭 분 번호로만 다루고 KST 달력 값은 UTC 게터에 9시간을 더해 얻는다.
// 엔진의 로컬 시간대에 기대지 않는다.
// ─────────────────────────────────────────────────────────────────────────────
const MINUTE_MS = 60 * 1000;
const CATCH_UP_MINUTES = 30;        // 이보다 오래 지난 알림은 보내지 않는다
const SCAN_LIMIT_MINUTES = 24 * 60; // 못 보낸 알림을 세는 범위 상한

const DAY_OF_WEEK_INDEX = {
    '일': 0, 'sunday': 0, 'sun': 0,
    '월': 1, 'monday': 1, 'mon': 1,
    '화': 2, 'tuesday': 2, 'tue': 2,
    '수': 3, 'wednesday': 3, 'wed': 3,
    '목': 4, 'thursday': 4, 'thu': 4,
    '금': 5, 'friday': 5, 'fri': 5,
    '토': 6, 'saturday': 6, 'sat': 6
};

function currentMinute() {
    return Math.floor(Date.now() / MINUTE_MS);
}

// 에폭 분 번호 → KST 달력 값
function kstFieldsOf(minute) {
    const d = new Date(minute * MINUTE_MS + KST_OFFSET_MS);
    return {
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
        dayOfWeek: d.getUTCDay(),
        hour: d.getUTCHours(),
        minute: d.getUTCMinutes()
    };
}

function kstClock(minute) {
    const t = kstFieldsOf(minute);
    return (t.hour < 10 ? "0" : "") + t.hour + ":" + (t.minute < 10 ? "0" : "") + t.minute;
}

// 에폭 밀리초 → "09-20 14:00" (KST)
function kstStamp(ms) {
    const t = kstFieldsOf(Math.floor(ms / MINUTE_MS));
    return (t.month < 10 ? "0" : "") + t.month + "-" + (t.day < 10 ? "0" : "") + t.day + " " + kstClock(Math.floor(ms / MINUTE_MS));
}

function firstLineOf(message) {
    return String(message).split("\n")[0].slice(0, 30);
}

// 알림이 그 분(KST 달력 값 t)에 나가야 하는가
function isDueAt(n, t) {
    if (n.hour === undefined || n.minute === undefined) return false;
    if (n.hour !== t.hour || n.minute !== t.minute) return false;

    // 1. 특정 날짜
    if (n.year !== undefined && n.month !== undefined && n.day !== undefined) {
        return n.year === t.year && n.month === t.month && n.day === t.day;
    }
    // 2. 요일
    if (n.dayOfWeek !== undefined) {
        return DAY_OF_WEEK_INDEX[String(n.dayOfWeek).toLowerCase()] === t.dayOfWeek;
    }
    // 3. 매일
    return n.year === undefined && n.month === undefined && n.day === undefined;
}

// 방마다 보내고, 못 보낸 방 이름을 돌려준다. bot.send 는 그 방의 답장 가능한
// 알림이 없으면 false 를 돌려주는데, 예전에는 그 값을 버려서 안 나간 줄을 몰랐다.
function sendToRooms(message) {
    const failed = [];
    myRooms().forEach(roomName => {
        if (bot.send(roomName, message)) return;
        failed.push(roomName);
    });
    return failed;
}

// gsbot 은 자기 자신을 재컴파일하면 ClosedByInterruptException 으로 멈춘다
// (2026-11-04 실기기). 그래서 @@스크립트갱신 gsbot 은 이 파일에 요청만 남기고,
// 다른 봇의 스레드인 여기서 대신 컴파일한다. gsbot.js 의 같은 상수와 맞춘다.
// 컴파일이 실패해도 다시 돌지 않도록 요청을 먼저 지운다.
const COMPILE_REQUEST_PATH = `${FileStream.getSdcardPath()}/msgbot/Bots/gsbot/compile_request.txt`;

function handleCompileRequest() {
    try {
        if (String(FileStream.read(COMPILE_REQUEST_PATH) || "").trim() !== "gsbot") return;
        FileStream.write(COMPILE_REQUEST_PATH, "");
        Log.i("gsbot 재컴파일 요청 처리");

        if (BotManager.compile("gsbot") === false) throw new Error("compile 이 false 를 돌려줌");
    } catch (e) {
        Log.e("gsbot 재컴파일 실패: " + e);
        sendNotificationToFlutterApp(
            "gsbot 재컴파일 실패",
            "앱에서 gsbot 을 직접 컴파일해 주세요.",
            { type: "error", error: String(e) }
        );
    }
}

function checkTimeAndNotify() {
    try {
        handleCompileRequest();
        maybeLoadForToday();
        maybeReloadForChange();

        const nowMinute = currentMinute();
        const last = TimeAlarmManager.lastCheckedMinute;
        // 같은 분의 두 번째 틱. 시계가 뒤로 간 경우도 여기서 기준을 다시 잡는다.
        if (last !== null && last >= nowMinute) {
            TimeAlarmManager.lastCheckedMinute = nowMinute;
            return;
        }
        TimeAlarmManager.lastCheckedMinute = nowMinute;

        const notifications = TimeAlarmManager.notifications;
        if (!notifications || notifications.length === 0) return;

        const from = last === null ? nowMinute : Math.max(last + 1, nowMinute - SCAN_LIMIT_MINUTES + 1);
        const sendFrom = nowMinute - CATCH_UP_MINUTES + 1;

        const skipped = [];
        for (let minute = from; minute <= nowMinute; minute++) {
            const t = kstFieldsOf(minute);
            notifications.forEach(notification => {
                try {
                    if (!notification.message || !isDueAt(notification, t)) return;

                    const label = kstClock(minute) + " " + firstLineOf(notification.message);
                    if (minute < sendFrom) {
                        skipped.push(label);
                        return;
                    }

                    const delay = nowMinute - minute;
                    Log.i("알림 전송" + (delay > 0 ? " (" + delay + "분 늦음)" : "") + ": " + label);
                    const failed = sendToRooms(notification.message);
                    if (failed.length > 0) {
                        Log.e("알림을 보내지 못한 방: " + failed.join(" / "));
                        notifyAdmin("알림을 보내지 못한 방: " + failed.join(" / ") + "\n" + label);
                    }
                } catch (e) {
                    Log.e("개별 알림 처리 중 오류: " + e);
                    notifyAdmin("개별 알림 처리 중 오류: " + e);
                }
            });
        }

        if (skipped.length > 0) {
            const text = "알림 확인이 " + (nowMinute - last) + "분 멈춰 있어 지나간 알림 " + skipped.length + "개를 보내지 않았습니다.\n" + skipped.join("\n");
            Log.e(text);
            notifyAdmin(text);
        }

    } catch (e) {
        Log.e("시간 확인 및 알림 전송 중 오류 발생: " + e);
        notifyAdmin("시간 확인 및 알림 전송 중 오류 발생: " + e);
    }
}

function startSyncedAlarmService() {
    if (TimeAlarmManager.intervalId || TimeAlarmManager.initialTimeoutId) {
        Log.d("알람 서비스가 이미 실행 중이거나 예약되어 있습니다.");
        return;
    }

    // 컴파일된 분은 이전 컨텍스트가 이미 봤다. 여기서 기준을 잡아 두면 첫 틱이
    // 절전으로 늦더라도 그 다음 분부터는 따라잡는다.
    if (TimeAlarmManager.lastCheckedMinute === null) {
        TimeAlarmManager.lastCheckedMinute = currentMinute();
    }

    const now = new Date();
    const seconds = now.getSeconds();
    const msUntilNextMinute = (60 - seconds) * 1000 - now.getMilliseconds();

    Log.i(`다음 분 정각까지 ${msUntilNextMinute / 1000}초 대기 후 알람 서비스를 시작합니다.`);

    TimeAlarmManager.initialTimeoutId = setTimeout(() => {
        Log.i("정각 동기화 완료. 첫 확인을 실행하고 30초 간격의 타이머를 시작합니다.");
        checkTimeAndNotify();

        TimeAlarmManager.intervalId = setInterval(checkTimeAndNotify, 30000);
        TimeAlarmManager.initialTimeoutId = null;
    }, msUntilNextMinute);
}

// 현재 로드된 알림 정보와 틱 상태
function getNotificationInfo() {
    let exactCount = 0;
    let weeklyCount = 0;
    let dailyCount = 0;

    const notifications = TimeAlarmManager.notifications || [];
    notifications.forEach(n => {
        if (n.year !== undefined) {
            exactCount++;
        } else if (n.dayOfWeek !== undefined) {
            weeklyCount++;
        } else if (n.hour !== undefined && n.minute !== undefined) {
            dailyCount++;
        }
    });

    const last = TimeAlarmManager.lastCheckedMinute;
    const tick = last === null ? "아직 없음" : kstClock(last) + " (" + (currentMinute() - last) + "분 전)";
    const mine = myRooms();
    const blocked = mine.filter(roomName => !bot.canReply(roomName));
    const moved = TARGET_ROOMS.filter(roomName => !mine.includes(roomName));

    const loaded = notifications.length === 0
        ? "현재 로드된 알림이 없습니다."
        : `현재 로드된 알림:\n- 정확한 시간: ${exactCount}개\n- 요일 시간: ${weeklyCount}개\n- 매일 시간: ${dailyCount}개\n- 총합: ${notifications.length}개`;

    const change = TimeAlarmManager.nextChangeAt === null ? "없음" : kstStamp(TimeAlarmManager.nextChangeAt);

    return `${loaded}\n\n마지막 확인: ${tick}\n다음 변경 예약: ${change}\n답장 불가 방: ${blocked.length > 0 ? blocked.join(" / ") : "없음"}` +
        (moved.length > 0 ? `\n새 봇에 넘긴 방: ${moved.join(" / ")}` : "");
}

const NO_NOTIFICATIONS = "현재 로드된 알림이 없습니다. !알림로드 로 불러올 수 있습니다.";

// !알림확인 — 번호를 매긴 알림 목록, 그 아래에 틱 상태
function notificationList() {
    const notifications = sortedNotifications(TimeAlarmManager.notifications || []);
    if (notifications.length === 0) return NO_NOTIFICATIONS + "\n\n" + getNotificationInfo();
    const lines = notifications.map((n, i) => (i + 1) + ". " + describeNotification(n));
    return "[알림 목록] " + notifications.length + "개\n\n" + lines.join("\n") +
        "\n\n자세히 보기: !알림확인 [번호]\n\n" + getNotificationInfo();
}

// !알림확인 [번호] — 발송 주기와 시각, 구분선, 실제 메시지
function notificationDetail(index) {
    const notifications = sortedNotifications(TimeAlarmManager.notifications || []);
    if (notifications.length === 0) return NO_NOTIFICATIONS;
    if (!(index >= 1 && index <= notifications.length)) {
        return "번호는 1~" + notifications.length + " 사이로 입력해 주세요. 목록은 !알림확인 으로 볼 수 있습니다.";
    }
    const n = notifications[index - 1];
    return "[" + index + "] " + scheduleOf(n) + "\n" + "────────────" + "\n" + String(n.message || "(내용 없음)");
}

// 서비스 시작
scheduleDataLoad(); // 데이터 로드 스케줄링
startSyncedAlarmService(); // 알람 서비스 시작

/**
 * (string) msg.content: 메시지의 내용
 * (string) msg.room: 메시지를 받은 방 이름
 * (User) msg.author: 메시지 전송자
 * (string) msg.author.name: 메시지 전송자 이름
 * (Image) msg.author.avatar: 메시지 전송자 프로필 사진
 * (string) msg.author.avatar.getBase64()
 * (string | null) msg.author.hash: 사용자의 고유 id
 * (boolean) msg.isGroupChat: 단체/오픈채팅 여부
 * (boolean) msg.isDebugRoom: 디버그룸에서 받은 메시지일 시 true
 * (string) msg.packageName: 메시지를 받은 메신저의 패키지명
 * (void) msg.reply(string): 답장하기
 * (boolean) msg.isMention: 메세지 맨션 포함 여부
 * (bigint) msg.logId: 각 메세지의 고유 id
 * (bigint) msg.channelId: 각 방의 고유 id
 */
function onMessage(msg) {
    // 관리자만 명령어 사용 가능
    if (!ADMIN_USERS.includes(msg.author.name)) {
        return;
    }
    // 넘긴 방에서는 새 봇이 답한다. 관리자 갠톡만은 넘긴 뒤에도 듣는다 — 두 봇이 알림을
    // 따로 받아 두므로 !알림로드 를 둘 다 해야 폰이 맡은 방에 옛 알림이 나가지 않는다.
    if (msg.room !== ADMIN_USERS[0] && loadMovedRooms().includes(msg.room)) return;

    const content = msg.content.trim();
    const checkMatch = content.match(/^!알림확인(?:\s+(\d+))?$/);

    // !알림로드 명령어
    if (content === "!알림로드") {
        msg.reply("알림 데이터를 다시 로드하는 중...");

        const result = fetchNotificationsFromEC2();

        if (result.success) {
            msg.reply("✅ " + result.message);
        } else {
            msg.reply("❌ " + result.message);
        }
        // 수동 로드도 날짜를 기억해 같은 날 00:10 예약 로드가 한 번 더 돌지 않게 한다
        if (result.success) TimeAlarmManager.lastLoadDay = kstDayIndex(Date.now());
    }

    // !알림확인 — 목록. !알림확인 [번호] — 그 알림의 발송 시각과 메시지
    else if (checkMatch) {
        msg.reply(checkMatch[1] === undefined ? notificationList() : notificationDetail(Number(checkMatch[1])));
    }

    // !알림도움 명령어
    else if (content === "!알림도움") {
        const helpText =
            "[정기 알림 봇 명령어]\n\n" +
            "!알림로드 - EC2에서 알림 데이터 다시 로드\n" +
            "!알림확인 - 로드된 알림 목록(번호)과 상태\n" +
            "!알림확인 [번호] - 그 알림의 발송 시각과 메시지\n" +
            "!알림도움 - 이 도움말 표시\n\n" +
            "※ 알림은 자동으로 매일 00:10에 업데이트됩니다.";
        msg.reply(helpText);
    }}
bot.addListener(Event.MESSAGE, onMessage);


/**
 * (string) msg.content: 메시지의 내용
 * (string) msg.room: 메시지를 받은 방 이름
 * (User) msg.author: 메시지 전송자
 * (string) msg.author.name: 메시지 전송자 이름
 * (Image) msg.author.avatar: 메시지 전송자 프로필 사진
 * (string) msg.author.avatar.getBase64()
 * (boolean) msg.isDebugRoom: 디버그룸에서 받은 메시지일 시 true
 * (boolean) msg.isGroupChat: 단체/오픈채팅 여부
 * (string) msg.packageName: 메시지를 받은 메신저의 패키지명
 * (void) msg.reply(string): 답장하기
 * (string) msg.command: 명령어 이름
 * (Array) msg.args: 명령어 인자 배열
 */
function onCommand(msg) {}
bot.setCommandPrefix("@"); //@로 시작하는 메시지를 command로 판단
bot.addListener(Event.COMMAND, onCommand);


function onCreate(savedInstanceState, activity) {
    var textView = new Packages.android.widget.TextView(activity);
    textView.setText("Hello, World!");
    textView.setTextColor(Packages.android.graphics.Color.DKGRAY);
    activity.setContentView(textView);
}

function onStart(activity) {}

function onResume(activity) {}

function onPause(activity) {}

function onStop(activity) {}

function onRestart(activity) {}

function onDestroy(activity) {}

function onBackPressed(activity) {}

bot.addListener(Event.Activity.CREATE, onCreate);
bot.addListener(Event.Activity.START, onStart);
bot.addListener(Event.Activity.RESUME, onResume);
bot.addListener(Event.Activity.PAUSE, onPause);
bot.addListener(Event.Activity.STOP, onStop);
bot.addListener(Event.Activity.RESTART, onRestart);
bot.addListener(Event.Activity.DESTROY, onDestroy);
bot.addListener(Event.Activity.BACK_PRESSED, onBackPressed);