// 外の時計の判定。15分ごとに、番頭はんが動いているかを見て、することを決める。
// Cloudflare にも GitHub にも触れない(VPS に移すときもこのまま使う)。守るファイル。
// 証拠A: Dots の /bantohan check の投稿 / 証拠B: 通常の見回り(check か定期実行)の成功 / 証拠C: 「息してまっか？」の今日の報告
// 合図で動いた見回り(代行)は、AにもBにも数えない。
"use strict";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LIMITS = {
  silent: 75 * MIN, // AかBがこれだけ無ければ止まったとみなす(12/22〜26 の Dots の間隔は最長65分)
  ringEvery: HOUR, // 止まっている間、番頭はんに代わりの見回りをさせる間隔
  ringRetry: 14 * MIN, // 合図の完了記録が無いとき、失敗と数えるまで(次の15分の回)
  ringTries: 3, // 続けてこれだけ失敗したら知らせる
  reportDue: 45 * MIN, // JST 8:00 からこれだけ過ぎて報告が無ければ合図
  reportTries: 2,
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

const newest = (...t) => Math.max(...t.map((x) => x ?? 0)) || null;

// prev: 前回の状態(初回は null)
// facts: { dotsAt, patrolAt, bellsDone, busy, paused, reported }(時刻はミリ秒か null)。読めなかったときは { error }
//   bellsDone: 見回りが成功した合図の番号 / busy: 見回りか合図がまだ処理中 / paused: 有田さんが止めている
// 返す: { state, ring, notes } … ring: 合図を送るか、notes: Slack に出す文
function decide(prev, facts, now) {
  const s = { firstAt: now, ...structuredClone(prev ?? {}) };
  const notes = [];
  const done = (ring) => ({ state: s, ring, notes });
  const aBase = () => newest(s.dotsAt, s.firstAt, s.pausedAt);
  const bBase = () => newest(s.patrolAt, s.firstAt, s.pausedAt, s.aBackAt); // Aが戻った直後は、Bが続くのを待つ

  // 読めないときは「止まった」と決めつけず、合図もしない。ただし期限を過ぎたことは知らせる
  if (facts.error) {
    s.unreadableSince ??= now;
    const since = s.aDown || s.bNoted ? s.unreadableSince : Math.min(aBase(), bBase());
    if (!s.unreadableNoted && now - since >= LIMITS.silent && now - s.unreadableSince >= LIMITS.ringRetry) {
      s.unreadableNoted = true;
      notes.push(`GitHub を読めず、番頭はんが動いているか確かめられません(${facts.error})。まだ動かせないので、15分ごとに読み直します`);
    }
    return done(false);
  }
  if (s.unreadableNoted) notes.push("GitHub を読めるようになりました");
  delete s.unreadableSince;
  delete s.unreadableNoted;
  s.lastOkAt = now;
  s.dotsAt = newest(s.dotsAt, facts.dotsAt);
  s.patrolAt = newest(s.patrolAt, facts.patrolAt);

  // 有田さんが止めている間は、止まったと決めず、合図も送らない。再開したら数え直す
  if (facts.paused) {
    s.pausedAt = now;
    for (const k of ["aDown", "bNoted", "ring", "fails", "gaveUp", "blockedSince", "blockedNoted"]) delete s[k];
    return done(false);
  }

  // 前の合図の結果
  if (s.ring && !s.ring.done && facts.bellsDone.includes(s.ring.id)) {
    s.ring.done = true;
    if (s.gaveUp) notes.push("番頭はんが合図に応えて、代わりの見回りを始めました");
    delete s.fails;
    delete s.gaveUp;
  }

  const wait = facts.busy ? "。いまは前の処理が終わっていないので、まだ動かせません(処理中)。終わりしだい、代わりに見回ります" : "。番頭はんが代わりに1時間ごとに見回ります";
  const last = (t) => (t ? `最後は ${jst(t)}` : "最後は不明");

  // 証拠A
  const aDown = now - aBase() >= LIMITS.silent;
  if (aDown && !s.aDown) {
    notes.push(`Dots の見回りが止まりました(${last(s.dotsAt)})${wait}。設計レビューを待っているときは、Dots に一言送ってください`);
    if (facts.busy) s.blockedNoted = true;
    s.aDown = true;
  } else if (!aDown && s.aDown) {
    notes.push("Dots の見回りが戻りました");
    delete s.aDown;
    s.aBackAt = now;
  }
  // 証拠B。Aが止まるとBも続けて途切れるので、Aを知らせてある間は重ねて知らせない
  const bDown = now - bBase() >= LIMITS.silent;
  if (bDown && !aDown && !s.bNoted) {
    notes.push(`番頭はん本体の通常の見回りが止まりました(${last(s.patrolAt)})${wait}`);
    if (facts.busy) s.blockedNoted = true;
    s.bNoted = true;
  } else if (!bDown && s.bNoted) {
    notes.push("番頭はん本体の通常の見回りが戻りました");
    delete s.bNoted;
  }
  const down = aDown || bDown;

  // 証拠C
  const day = dayStart(now);
  if (s.report?.day !== day) s.report = { day, tries: 0 };
  const r = s.report;
  let wantReport = false;
  if (facts.reported) {
    if (r.noted && !r.ok) notes.push("「息してまっか？」の報告が戻りました");
    r.ok = true;
  } else if (!r.ok && now - day >= LIMITS.reportDue && now - reportBase(s) >= LIMITS.reportDue && (!r.at || now - r.at >= LIMITS.ringRetry)) {
    if (r.tries < LIMITS.reportTries) wantReport = true;
    else if (!r.noted) {
      r.noted = true;
      notes.push("【有田さんの番】今日の「息してまっか？」の報告がありません。合図を2回送っても戻りませんでした。Claude に調べるよう伝えてください");
    }
  }

  // 処理中の間は、二重に起こさない。長引いたら1回知らせる
  if (facts.busy && (down || wantReport)) {
    s.blockedSince ??= now;
    if (!s.blockedNoted && now - s.blockedSince >= LIMITS.silent) {
      s.blockedNoted = true;
      notes.push("前の見回りの処理が終わらず、番頭はんをまだ動かせません(処理中)");
    }
    return done(false);
  }
  delete s.blockedSince;
  delete s.blockedNoted;

  // 合図: 完了記録が無ければ失敗と数え、3回までは次の回に、その後は1時間ごとに送り直す
  let ring = wantReport;
  const since = s.ring ? now - s.ring.at : Infinity;
  if (s.ring && !s.ring.done && !s.ring.failed && since >= LIMITS.ringRetry) {
    s.ring.failed = true;
    s.fails = (s.fails ?? 0) + 1;
    if (s.fails >= LIMITS.ringTries && !s.gaveUp) {
      s.gaveUp = true;
      notes.push("【有田さんの番】本体が動きません。番頭はんに合図を3回送っても、見回りが終わった記録がありません。Claude に調べるよう伝えてください。合図は1時間ごとに続けます");
    }
  }
  if (down) {
    const retry = s.ring?.failed && s.fails < LIMITS.ringTries;
    if (retry || since >= LIMITS.ringEvery - LIMITS.skew) ring = true;
  } else if (!wantReport && s.ring?.failed) {
    // もう起こす用が無い
    delete s.ring;
    delete s.fails;
    delete s.gaveUp;
  }
  if (ring) {
    s.ring = { at: now, id: null }; // 番号は、合図を送れた後に入れる。送れなければ失敗と数えられる
    if (wantReport) {
      r.tries += 1;
      r.at = now;
    }
  }
  return done(ring);
}

// 「息してまっか？」を待ち始める時刻。止めていた間と、時計を置いた直後は待つ
function reportBase(s) {
  return newest(s.firstAt, s.pausedAt);
}

module.exports = { LIMITS, dayStart, jst, decide };
