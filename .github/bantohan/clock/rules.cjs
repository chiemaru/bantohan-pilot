// 外の時計の判定。15分ごとに、番頭はんが動いているかを見て、することを決める。
// Cloudflare にも GitHub にも触れない(VPS に移すときもこのまま使う)。守るファイル。
"use strict";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LIMITS = {
  dotsSilent: 75 * MIN, // Dots の見回りがこれだけ無ければ止まったとみなす(12/22〜26 の間隔は最長65分)
  ringEvery: HOUR, // Dots が止まっている間、番頭はんに見回りをさせる間隔
  ringRetry: 14 * MIN, // 合図に応えが無いとき、送り直すまで(次の15分の回)
  ringTries: 3,
  reportDue: 45 * MIN, // JST 8:00 からこれだけ過ぎて「息してまっか？」の報告が無ければ合図
  reportTries: 2,
  unreadable: HOUR, // GitHub をこれだけ読めなければ知らせる
  bellsPerHour: 6, // これを超えて鳴ったら、鍵が漏れたおそれ
  skew: MIN, // GitHub との時計のずれ
};

// now を含む「1日」(JST 8:00 = UTC 23:00 始まり)の始まり
function dayStart(now) {
  return Math.floor((now - 23 * HOUR) / DAY) * DAY + 23 * HOUR;
}

function jst(t) {
  const s = new Date(t + 9 * HOUR).toISOString();
  return `${s.slice(5, 7)}/${s.slice(8, 10)} ${s.slice(11, 16)}`;
}

// prev: 前回の状態(初回は null)
// facts: { dotsAt, patrolAt, reported, bellsLastHour } … 時刻はミリ秒か null。読めなかったときは { error }
// 返す: { state, ring, notes } … ring: 合図を送るか、notes: Slack に出す文
function decide(prev, facts, now) {
  const s = { firstAt: now, ...structuredClone(prev ?? {}), lastRunAt: now };
  const notes = [];

  // 読めないときは「止まった」と決めつけない
  if (facts.error) {
    s.unreadableSince ??= now;
    if (!s.unreadableNoted && now - s.unreadableSince >= LIMITS.unreadable) {
      s.unreadableNoted = true;
      notes.push(`1時間以上 GitHub を読めず、番頭はんが動いているか確かめられません(${facts.error})。読めるまで15分ごとに試します`);
    }
    return { state: s, ring: false, notes };
  }
  if (s.unreadableNoted) notes.push("GitHub を読めるようになりました");
  delete s.unreadableSince;
  delete s.unreadableNoted;

  if ((facts.bellsLastHour ?? 0) > LIMITS.bellsPerHour) {
    if (!s.bellsNoted) notes.push(`【有田さんの番】番頭はんを起こす合図が1時間に${facts.bellsLastHour}回ありました。合図用の鍵が漏れたおそれがあるので、GitHub で合図用の App を止めてください`);
    s.bellsNoted = true;
  } else delete s.bellsNoted;

  // 前の合図に応えたか
  if (s.ring && facts.patrolAt != null && facts.patrolAt >= s.ring.at - LIMITS.skew) {
    if (s.ring.gaveUp) notes.push("番頭はんが合図に応えて動き始めました");
    delete s.ring;
  }

  // Dots の見回り
  s.dotsAt = Math.max(s.dotsAt ?? 0, facts.dotsAt ?? 0) || null;
  const lastDots = s.dotsAt ?? s.firstAt;
  let want = false;
  if (now - lastDots >= LIMITS.dotsSilent) {
    if (!s.dotsDown) notes.push(`Dots の見回りが止まりました(最後は ${s.dotsAt ? jst(s.dotsAt) : "不明"})。番頭はんが代わりに1時間ごとに見回ります。設計レビューを待っているときは、Dots に一言送ってください`);
    s.dotsDown = true;
    want = now - Math.max(lastDots, facts.patrolAt ?? 0) >= LIMITS.ringEvery - LIMITS.skew;
  } else if (s.dotsDown) {
    notes.push("Dots の見回りが戻りました");
    delete s.dotsDown;
  }

  // 「息してまっか？」の今日の報告
  const day = dayStart(now);
  if (s.report?.day !== day) s.report = { day, tries: 0 };
  const r = s.report;
  if (facts.reported) {
    if (r.noted && !r.ok) notes.push("「息してまっか？」の報告が戻りました");
    r.ok = true;
  } else if (!r.ok && now - day >= LIMITS.reportDue && (!r.at || now - r.at >= LIMITS.ringRetry)) {
    if (r.tries < LIMITS.reportTries) {
      r.tries += 1;
      r.at = now;
      want = true;
    } else if (!r.noted) {
      r.noted = true;
      notes.push("【有田さんの番】今日の「息してまっか？」の報告がありません。合図を2回送っても戻りませんでした。Claude に調べるよう伝えてください");
    }
  }

  // 合図: 応えを待っている間は送り直しの決まりに従う
  let ring = false;
  if (s.ring) {
    const since = now - s.ring.at;
    if (s.ring.tries < LIMITS.ringTries) ring = since >= LIMITS.ringRetry;
    else {
      if (!s.ring.gaveUp && since >= LIMITS.ringRetry) {
        s.ring.gaveUp = true;
        notes.push("【有田さんの番】番頭はんに合図を3回送っても動きません。Claude に調べるよう伝えてください。合図は1時間ごとに続けます");
      }
      ring = since >= LIMITS.ringEvery - LIMITS.skew;
    }
  } else ring = want;
  if (ring) s.ring = { ...s.ring, at: now, tries: (s.ring?.tries ?? 0) + 1 };
  return { state: s, ring, notes };
}

module.exports = { LIMITS, dayStart, jst, decide };
