/**
 * health.js — 봇이 제대로 돌고 있는지 판단할 재료를 모은다
 *
 * Iris 의 /reply 는 접수했다고만 답한다. 카카오톡이 로그아웃돼 있어도 성공이다. 정말 나간
 * 메시지는 카카오톡 DB 에 적혀 웹훅으로 돌아오므로, 돌아왔는지로 확인한다.
 *
 * 고장인지 가려 푸시를 보내는 일은 따로 도는 guard.js 가 한다. 대화 내용은 담지 않는다.
 */
const CONFIRM_MS = 2 * 60 * 1000;    // 이 안에 돌아오지 않으면 나가지 않은 것으로 본다
const LOST_LIMIT = 200;
const RESTART_GAP_MS = 5000;

/** @param {() => number} now 시험에서 시간을 건너뛸 때만 Date.now 가 아닌 것을 쓴다 */
function createHealth(now) {
    const startedAt = now();
    const iris = { ok: null, since: startedAt };
    let irisStartedAt = null;
    let heardAt = null;              // 어느 방이든 마지막으로 웹훅이 온 때. 켜진 뒤로 없으면 null
    let deafSince = null;            // 보낸 것이 돌아오지 않고 그 뒤로 아무것도 오지 않은 때
    let pending = [];                // 보냈지만 아직 돌아오지 않은 것
    let lost = [];                   // 나가지 않은 것

    function lose(entry) {
        if (entry.probe) return;     // 확인용 메시지는 사람이 기다리는 것이 아니다
        lost.push({ room: entry.room, at: entry.at, lostAt: now() });
        lost = lost.slice(-LOST_LIMIT);
    }

    return {
        /** Iris 가 접수했다. */
        accepted(roomId, room, probe) { pending.push({ roomId, room, probe, at: now() }); },

        /** Iris 가 받지 않았다. */
        refused(room, probe) { lose({ room, probe, at: now() }); },

        /** 웹훅이 왔다. 내가 보낸 것이면 그 방에서 가장 먼저 보낸 것이 나간 것으로 친다. */
        heard(roomId, mine) {
            heardAt = now();
            deafSince = null;
            const i = mine ? pending.findIndex((entry) => entry.roomId === roomId) : -1;
            if (i >= 0) pending.splice(i, 1);
        },

        /** @param {number|null} started Iris 가 켜진 때. 연결되지 않으면 null */
        irisChecked(started) {
            const ok = started !== null;
            // 꺼져 있던 동안의 웹훅은 다시 오지 않는다. 돌아오지 않은 까닭을 알 수 없게 된다
            if (!ok || (irisStartedAt !== null && Math.abs(started - irisStartedAt) > RESTART_GAP_MS)) pending = [];
            if (ok) irisStartedAt = started;
            if (iris.ok !== ok) { iris.ok = ok; iris.since = now(); }
        },

        irisOk: () => iris.ok,
        quietMs: () => now() - (heardAt === null ? startedAt : heardAt),

        status() {
            const late = pending.filter((entry) => now() - entry.at >= CONFIRM_MS);
            pending = pending.filter((entry) => !late.includes(entry));
            late.forEach(lose);
            const unheard = late.find((entry) => heardAt === null || entry.at > heardAt);
            if (unheard && deafSince === null) deafSince = unheard.at;
            return { startedAt, iris, heardAt, deafSince, lost };
        },
    };
}

module.exports = { createHealth };
