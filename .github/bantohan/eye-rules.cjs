// 見る役(bantohan-eye)の判定。外部とやりとりしない部分だけ。守るファイル。
// 決まりの正は、非公開の設計書 private-recovery.md。見る相手は非公開なので、ここの結果(キーや文)を公開の記録に出さない。
"use strict";

const crypto = require("node:crypto");

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const GRACE = 15 * MIN; // 出来事から動き出すまで待つ時間
const OVER = 10 * MIN; // 判定が持つ待ち時間の上限に足す時間
const QUEUE = 20 * MIN; // 判定が始まらないまま待てる時間
const LATE = 90 * MIN; // 上限を過ぎてから、起こせないと知らせるまで
const AGAIN = 30 * MIN; // 起こした結果を待つ時間
const TRIES = 2; // 同じ止まりを起こす回数
const PER_DAY = 4; // 1つのリポジトリで、24時間に起こす回数
const PER_MONTH = 80; // 2つのリポジトリ合わせて、1か月に起こす回数
const MAX_MINUTES = 240; // 起こすための別枠。起こした分とそこから派生した分の、1か月の上限
const PLAIN_PER_DAY = 14; // 判定の定期実行の、2つのリポジトリの1日あたり(2026-12-23〜26 の実測)
const MARGIN = 333; // 通常運用の余裕(2ドル分)。ほかの非公開リポジトリの利用もここに含める
const UNKNOWN_LIMIT = 360; // 時間切れの上限を知らないワークフロー(GitHub の既定)
const SETTLE = 3 * HOUR; // 起こした分の、実際の分数を確かめられるようになるまで

const WAKE = "bantohan-wake"; // 受け手が見る印
const NOTE = "bantohan-eye-note"; // 知らせたことの記録(受け手は見ない)

// 時間切れの上限の合計(分)。wake: 受け手+main-guard+判定 / claude: それに加えて、やり直しの Claude とその後の確かめ
const KINDS = {
  design: {
    gate: "design-gate.yml", claude: "design-claude.yml", wake: "design-wake.yml", others: ["design-triage.yml"],
    prefix: "design/", mark: "design-gate", command: /^\/design\s+(fix|resume)\b/, human: ["passed", "shin"],
    reserve: { wake: 8 + 15 + 13, claude: 50 + 15 + 13 },
    limits: { "design-gate.yml": 13, "design-claude.yml": 50, "design-triage.yml": 25, "design-relay.yml": 3, "design-wake.yml": 8, "main-guard.yml": 15, "test.yml": 5 },
  },
  card: {
    gate: "bantohan-gate.yml", claude: "bantohan-claude.yml", wake: "bantohan-wake.yml", others: ["bantohan-start.yml", "test.yml"],
    prefix: "bantohan/", mark: "bantohan-gate", command: /^\/bantohan\s+(fix|resume)\b/, human: ["verify", "shin", "merged", "done"],
    reserve: { wake: 8 + 15 + 30, claude: 10 + 68 + 10 + 15 + 30 },
    limits: { "bantohan-gate.yml": 30, "bantohan-claude.yml": 68, "bantohan-start.yml": 10, "bantohan-check.yml": 10, "bantohan-relay.yml": 3, "bantohan-wake.yml": 8, "main-guard.yml": 15, "test.yml": 10 },
  },
};
const DAYS = "bantohan-eye-minutes"; // 終わった日の消費の記録(受け手は見ない)
const GUARD = "main-guard.yml";
const WAIT = { fix: 90, triage: 30, codex: 45, codexLimited: 110, checks: 30, direction: 120, final: 120, rethink: 120 }; // 判定が持つ待ち時間(分)

const ms = (t) => Date.parse(t);
const active = (r) => r.status !== "completed";
const hash = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 8);

function parseRecord(kind, comments) {
  const re = new RegExp(`<!--\\s*${KINDS[kind].mark}:v1\\s+(\\{[\\s\\S]*?\\})\\s*-->`);
  const c = comments.find((x) => x.user?.login === "github-actions[bot]" && re.test(String(x.body)));
  try {
    return c ? JSON.parse(String(c.body).match(re)[1]) : null;
  } catch {
    return null;
  }
}

const forPr = (r, n) => new RegExp(`PR#(${n}(?![0-9])|all\\b)`).test(String(r.display_title));

// ---------- 止まっているか ----------
// 返す止まり: { key, what, due, blocked, claude }。due は上限を過ぎた時刻、blocked は今は起こせない(処理中・順番待ち)

// f: { pr, comments, reviews, runs: { ワークフロー: [実行] }, logins: { codex, dots, owner }, now }
function prStall(kind, f) {
  const K = KINDS[kind];
  const { pr, comments, runs, now } = f;
  const n = pr.number;
  const head = pr.head.sha;
  const st = parseRecord(kind, comments);
  const gates = (runs[K.gate] ?? []).filter((r) => forPr(r, n));
  const claudes = (runs[K.claude] ?? []).filter((r) => forPr(r, n));
  const busy = [...gates, ...claudes, ...K.others.flatMap((w) => runs[w] ?? []).filter((r) => forPr(r, n) || r.head_sha === head)].some(active);
  const step = !st ? "new" : st.fix ? "fix" : st.triage ? "triage" : st.phase;
  const stall = (what, due, more = {}) => ({ key: `${n}:${head}:${step}`, what, due, blocked: busy, ...more });
  const judged = (t) => gates.some((r) => ms(r.created_at) >= t && (active(r) || r.conclusion === "success"));

  const queued = gates.filter((r) => active(r) && r.status !== "in_progress").map((r) => ms(r.created_at)).sort((a, b) => a - b)[0];
  if (queued && now - queued > QUEUE) return { ...stall("判定が順番待ちのまま", queued + QUEUE, { blocked: true }), key: `${n}:${head}:queue` };
  if (!st) {
    const s = stall("判定が一度も動いていない", ms(pr.created_at) + GRACE);
    return now >= s.due ? s : null;
  }

  const found = [];
  const add = (what, due, more) => found.push(stall(what, due, more));
  // 版が変わった時刻は、その版で最初に動いた実行で見る。無ければ PR の更新の時刻
  const headAt = Math.min(...Object.values(runs).flat().filter((r) => r.head_sha === head).map((r) => ms(r.created_at)), ms(pr.updated_at));
  const command = comments.find((c) => c.user?.login === f.logins.owner && K.command.test(String(c.body).trim()) && !(st.handled ?? []).includes(c.id));
  if (command) add("有田さんの命令が拾われていない", ms(command.created_at) + GRACE);
  if (st.phase === "shin" && !st.fix && st.failed_fix) add("落ちた Claude のやり直しを確かめられていない", ms(st.phase_at) + GRACE, { claude: true });

  if (K.human.includes(st.phase) && !st.fix && !st.triage) {
    // 有田さんの番。合格の後に新しい版が来たときだけ見る
    if (st.phase !== "shin" && st.phase_head !== head && !judged(headAt)) add("新しい版が判定されていない", headAt + GRACE);
  } else {
    // 出来事の取りこぼし。判定をわざと起こさないコメント(Codex への頼みと、Codex の「レビュー中」)は数えない(両リポジトリの gate の条件と同じ)
    const quiet = (c) => String(c.body).startsWith("@codex review") || (c.user.login === f.logins.codex && String(c.body).includes('"status":"running"') && !/"status":"(completed|failed)"/.test(String(c.body)));
    const watched = [f.logins.codex, f.logins.dots, f.logins.owner];
    const events = [
      ...comments.filter((c) => watched.includes(c.user?.login) && !quiet(c)).map((c) => ms(c.user.login === f.logins.codex ? c.updated_at : c.created_at)),
      // レビューは、判定が読む Codex のものだけ。提出そのものは判定を起こさず、続く「終わった」コメントが起こす。それが来ないときは、ここで拾う
      ...(f.reviews ?? []).filter((r) => r.user?.login === f.logins.codex).map((r) => ms(r.submitted_at)),
      ...(kind === "card" ? (runs["test.yml"] ?? []).filter((r) => r.head_sha === head && !active(r)).map((r) => ms(r.updated_at)) : []),
      ...((st.fix?.from_head ?? st.phase_head) !== head ? [headAt] : []),
    ].filter(Number.isFinite);
    const last = events.length ? Math.max(...events) : null;
    if (last && !judged(last)) add("出来事が判定に届いていない", last + GRACE);

    if (st.fix) {
      const done = claudes.filter((r) => !active(r) && ms(r.created_at) >= ms(st.fix.at) - MIN).map((r) => ({ at: ms(r.updated_at), ok: r.conclusion === "success" })).sort((a, b) => b.at - a.at)[0];
      // 落ちたときに Claude の実行が自分で起こす判定は、実行の終わる前なので数えない
      if (done && head === st.fix.from_head && !judged(done.at)) add(done.ok ? "Claude の終わりが判定に届いていない" : "Claude の処理が落ちた", done.at + GRACE, { claude: !done.ok });
      add("Claude の直しを待ちすぎ", ms(st.fix.at) + WAIT.fix * MIN + OVER);
    } else if (st.triage) add("仕分けを待ちすぎ", ms(st.triage.at) + WAIT.triage * MIN + OVER);
    else if (st.phase === "codex") {
      if (st.codex_requested_for !== head) add("Codex に頼まれていない", ms(st.phase_at) + GRACE);
      else if (!st.codex_late_notified) {
        const limited = comments.some((c) => c.user?.login === f.logins.codex && /usage limits/i.test(String(c.body)) && ms(c.created_at) >= ms(st.codex_requested_at));
        add("Codex を待ちすぎ", ms(st.codex_requested_at) + (limited ? WAIT.codexLimited : WAIT.codex) * MIN + OVER);
      }
    } else if (st.phase === "checks") {
      if (st.ci_requested_for !== head) add("テストの段階から進まない", ms(st.phase_at) + WAIT.checks * MIN + OVER);
      else if (!st.ci_late_notified) add("テストを待ちすぎ", ms(st.ci_requested_at) + WAIT.checks * MIN + OVER);
    } else if (WAIT[st.phase] && !st.dots_late_notified) add("Dots を待ちすぎ", ms(st.phase_at) + WAIT[st.phase] * MIN + OVER);
  }
  return found.filter((s) => now >= s.due).sort((a, b) => a.due - b.due)[0] ?? null;
}

// main の確かめ。since: main が更新された時刻(分からなければ null。受け手がもう一度確かめる)
function guardStall({ main, runs, since, now }) {
  const mine = runs[GUARD] ?? [];
  if (mine.some((r) => r.head_sha === main && r.conclusion === "success")) return null;
  const due = since === null ? now : since + GRACE;
  return now >= due ? { key: `guard:${main}`, what: "main の確かめが済んでいない", due, blocked: mine.some(active) } : null;
}

// 始まっていないチケット。ticket: { id(元に戻せない印), late }
function ticketStall({ ticket, open, merged, runs, now }) {
  if (!ticket?.id || open || merged) return null;
  if ([KINDS.card.claude, "bantohan-start.yml", KINDS.card.gate].some((w) => (runs[w] ?? []).some(active))) return null;
  return { key: `ticket:${ticket.id}`, what: "ai-ready のチケットが始まっていない", due: ticket.late ? now - LATE - MIN : now, blocked: false, claude: true };
}

// ---------- 起こした記録(印の説明の欄。140文字まで) ----------

const KEYS_PER_MARK = 10;

function describe(minutes, keys) {
  return `e1 ${minutes} ${keys.map(hash).join(",")}`;
}
function parseMark(s, login) {
  if (s.creator?.login !== login || ![WAKE, NOTE].includes(s.context)) return null;
  const m = String(s.description).match(/^e1 (\d+) ([0-9a-f]{8}(?:,[0-9a-f]{8})*)$/);
  return m ? { type: s.context, at: ms(s.created_at), minutes: Number(m[1]), keys: m[2].split(",") } : null;
}

// ---------- 起こすか・知らせるか ----------

// f: { kind, stalls, marks(このリポジトリ), total(2つの今月の起こした回数), reply: { state: "paused" | "unstarted" | "ok" | null, paused: [停止中だった起こした時刻] }, budget(分)→{ok, why}, now }
// 返すもの: { wake: [止まり] , minutes, tell: [{ key, text, stall }] }
function plan(f) {
  const { now } = f;
  const has = (e, key) => e.keys.includes(hash(key));
  const wakes = f.marks.filter((e) => e.type === WAKE);
  const told = (key) => f.marks.some((e) => e.type === NOTE && has(e, key));
  const lastWake = Math.max(0, ...wakes.map((e) => e.at));
  const out = { wake: [], minutes: 0, tell: [] };
  const tell = (key, text, stall = null) => {
    if (!told(key) && !out.tell.some((t) => t.key === key)) out.tell.push({ key, text, stall });
  };
  const month = new Date(now).toISOString().slice(0, 7);
  const day = new Date(now).toISOString().slice(0, 10);

  // 有田さんが止めている間は、1日1回だけ様子を見る。失敗に数えず、知らせもしない
  if (f.reply.state === "paused" && now - lastWake < DAY) return out;
  if (f.reply.state === "unstarted" && f.stalls.length) {
    tell(`unstarted:${month}`, "起こす処理が始まりませんでした。Actions の枠を使い切ったおそれがあります。予算は自動では増やしません");
    if (now - lastWake < DAY) return out;
  }

  const want = [];
  const stuck = (s, why) => {
    if (now - s.due > LATE) tell(`late:${s.key}`, `止まったまま90分たちましたが、起こせません(${why})`, s);
  };
  for (const s of f.stalls) {
    const mine = wakes.filter((e) => has(e, s.key));
    const count = mine.filter((e) => !f.reply.paused.includes(e.at)).length; // 停止中に起こした分は、失敗に数えない
    if (mine.some((e) => now - e.at < AGAIN)) continue;
    if (count >= TRIES) tell(`gaveup:${s.key}`, `${TRIES}回起こしても解けないので、もう起こしません`, s);
    else if (s.blocked) stuck(s, "処理が動いているか、順番待ち");
    else want.push(s);
  }
  if (!want.length) return out;

  const wake = want.sort((a, b) => a.due - b.due).slice(0, KEYS_PER_MARK);
  const reserve = KINDS[f.kind].reserve;
  const minutes = reserve.wake + wake.filter((s) => s.claude).length * reserve.claude;
  let why = "";
  if (wakes.filter((e) => now - e.at < DAY).length >= PER_DAY) why = `24時間に${PER_DAY}回の上限`;
  else if (f.total >= PER_MONTH) why = `1か月に${PER_MONTH}回の上限`;
  else {
    const b = f.budget(minutes);
    if (!b.ok) why = b.why;
  }
  if (why) {
    tell(`cap:${day}`, `上限のため、新しい復旧を始めません(${why})`);
    for (const s of want) stuck(s, why);
    return out;
  }
  return { ...out, wake, minutes };
}

// ---------- 分数 ----------

// 1回の実行の課金される分。ジョブごとに1分へ切り上げる
function billed(jobs) {
  return jobs.filter((j) => j.conclusion !== "skipped" && j.started_at).reduce((s, j) => s + Math.max(1, Math.ceil(((j.completed_at ? ms(j.completed_at) : ms(j.started_at)) - ms(j.started_at)) / MIN)), 0);
}

// cap: 起こすための別枠(分) / marks: 今月の起こした記録 [{ minutes(予約), actual(確かめられていなければ null) }]
// 判定の定期実行・出来事で動く通常の処理は、別枠に入れない
function budget({ cap, marks }) {
  const used = marks.reduce((s, m) => s + (m.actual ?? m.minutes), 0);
  return (minutes) => {
    if (!Number.isInteger(cap) || cap < 1 || cap > MAX_MINUTES) return { ok: false, why: "月の上限の分数が決まっていない" };
    return used + minutes <= cap ? { ok: true } : { ok: false, why: `月${cap}分の上限(使った分と予約 ${used}分、今回の予約 ${minutes}分)` };
  };
}

// 終わった日の消費の記録。{ day: "2027-01-02", minutes } か null
function parseDay(s, login) {
  const m = s.creator?.login === login && s.context === DAYS ? /^d1 (\d{4}-\d\d-\d\d) (\d{1,5})$/.exec(s.description ?? "") : null;
  return m ? { day: m[1], minutes: Number(m[2]) } : null;
}

// 動いている・順番待ちの実行が、これから使い得る最大の分
const limitOf = (kind, run) => KINDS[kind].limits[String(run.path ?? "").split("@")[0].split("/").pop()] ?? UNKNOWN_LIMIT;

// 共有の予算(見積もり)。total: 使える全体(毎月の枠+予算の分) / used: 2つのリポジトリの今月の消費 / running: 実行中の上限の合計
function shared({ total, used, running, marks, now }) {
  const d = new Date(now);
  const days = (Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - now) / DAY;
  const plain = Math.ceil(PLAIN_PER_DAY * days) + MARGIN;
  const held = marks.reduce((s, m) => s + (m.actual === null ? m.minutes : 0), 0);
  return (minutes) => {
    if (!Number.isInteger(total) || total < 1) return { ok: false, why: "使える全体の分数が決まっていない" };
    if (![used, running].every(Number.isFinite)) return { ok: false, why: "今月の消費を確かめられない" };
    const sum = used + running + plain + held + minutes;
    return sum <= total ? { ok: true } : { ok: false, why: `Actions の共有の予算(使える全体 ${total}分に対し、使った分 ${used}分、実行中の上限 ${running}分、月末までの通常の分と余裕 ${plain}分、予約 ${held + minutes}分)` };
  };
}

module.exports = { DAYS, parseDay, limitOf, shared, MARGIN, PLAIN_PER_DAY, MIN, HOUR, DAY, SETTLE, WAKE, NOTE, GUARD, KINDS, hash, parseRecord, prStall, guardStall, ticketStall, describe, parseMark, plan, billed, budget };
