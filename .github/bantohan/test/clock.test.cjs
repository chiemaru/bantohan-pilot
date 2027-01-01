"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const C = require("../clock/rules.cjs");

const MIN = 60000;
const T0 = Date.parse("2026-12-25T09:02:41Z"); // 12/25 18:02 の最後の見回り
const at = (m) => T0 + m * MIN;
const ok = (o) => ({ dotsAt: T0, patrolAt: T0, bellsDone: [], busy: false, paused: false, reported: true, ...o });
// 15分ごとに回す。world(now, rings) が事実を返す。合図の番号は 1, 2, 3 …
function run(from, to, world, s = null) {
  const rings = [];
  const notes = [];
  for (let m = from; m <= to; m += 15) {
    const d = C.decide(s, world(at(m), rings), at(m));
    if (d.ring) {
      rings.push(at(m));
      d.state.ring.id = rings.length;
    }
    s = JSON.parse(JSON.stringify(d.state)); // KV に入れて出したのと同じにする
    for (const n of d.notes) notes.push([m, n]);
  }
  return { s, rings, notes };
}
const answered = (rings) => rings.map((_, i) => i + 1);
const mins = (rings) => rings.map((t) => (t - T0) / MIN);
const gaps = (rings) => rings.slice(1).map((t, i) => (t - rings[i]) / MIN);

test("75分未満は何もしない。75分で合図と知らせ", () => {
  assert.deepEqual([C.decide(null, ok(), at(74)).ring, C.decide(null, ok(), at(74)).notes], [false, []]);
  const first = C.decide(null, ok(), at(0)).state;
  const d = C.decide(first, ok(), at(75));
  assert.equal(d.ring, true);
  assert.equal(d.notes.length, 1);
  assert.match(d.notes[0], /Dots.*12\/25 18:02/);
});

test("12/25 夜の停止: 2時間以内に1回だけ知らせ、1時間ごとに見回りを続け、戻ったら1回知らせる", () => {
  for (let offset = 0; offset < 15; offset++) {
    const back = 839; // 翌 8:01
    const r = run(offset, back + 120, (now, rings) => ok({ bellsDone: answered(rings), ...(now >= at(back) ? { dotsAt: now - MIN, patrolAt: now >= at(back + 5) ? now - MIN : T0 } : {}) }));
    assert.equal(r.notes.length, 2, JSON.stringify(r.notes));
    assert.ok(r.notes[0][0] <= 90 + offset);
    assert.match(r.notes[1][1], /Dots の見回りが戻りました/);
    assert.ok(gaps(r.rings).every((g) => g === 60), String(gaps(r.rings)));
    assert.ok(r.rings.length >= 12);
  }
});

test("Dots は投稿するが本体だけ止まる: 1回知らせ、代行が続く間は失敗に数えず、戻ったら1回知らせる", () => {
  const r = run(0, 900, (now, rings) => ok({ dotsAt: now - 5 * MIN, bellsDone: answered(rings), patrolAt: now >= at(700) ? now - 2 * MIN : T0 }));
  assert.equal(r.notes.length, 2, JSON.stringify(r.notes));
  assert.ok(r.notes[0][0] <= 90);
  assert.match(r.notes[0][1], /本体の通常の見回りが止まりました/);
  assert.match(r.notes[1][1], /本体の通常の見回りが戻りました/);
  assert.ok(r.rings.length >= 9 && gaps(r.rings).every((g) => g === 60));
});

test("Dots だけ戻って本体が戻らなければ、75分待ってから本体の停止を1回知らせる", () => {
  const r = run(0, 600, (now, rings) => ok({ dotsAt: now >= at(300) ? now - MIN : T0, bellsDone: answered(rings) }));
  assert.deepEqual(r.notes.map(([m]) => m), [75, 300, 375]);
  assert.match(r.notes[2][1], /本体の通常の見回りが止まりました/);
});

test("処理中のまま75分を超える: 合図は送らず、「まだ動かせません」と1回だけ知らせる。終わったら動かす", () => {
  const stuck = (now, rings) => ok({ dotsAt: now - 5 * MIN, busy: now < at(400), bellsDone: answered(rings) });
  const r = run(0, 390, stuck);
  assert.deepEqual(r.rings, []);
  assert.equal(r.notes.length, 1, JSON.stringify(r.notes));
  assert.equal(r.notes[0][0], 75);
  assert.match(r.notes[0][1], /まだ動かせません\(処理中\)/);
  assert.equal(run(405, 405, stuck, r.s).rings.length, 1);
});

test("代わりの見回りが終わらないとき: 重ねて起こさず、75分で1回知らせる", () => {
  const r = run(75, 400, (now, rings) => ok({ busy: rings.length > 0 }), C.decide(null, ok(), at(0)).state);
  assert.deepEqual(mins(r.rings), [75]);
  assert.equal(r.notes.length, 2, JSON.stringify(r.notes));
  assert.match(r.notes[1][1], /処理中/);
});

test("普段の状態で24時間、合図も知らせも0件(見回りの間隔は最長66分)", () => {
  const every = (now, delay) => T0 + Math.floor((now - T0 - delay) / (66 * MIN)) * 66 * MIN + delay;
  const r = run(0, 1440, (now) => ok({ dotsAt: every(now, 0), patrolAt: every(now, 2 * MIN) }));
  assert.deepEqual([r.rings, r.notes], [[], []]);
});

test("合図の完了記録が無いとき: 3回送り、1回だけ知らせ、その後は1時間ごと。動いたら知らせる", () => {
  const r = run(0, 330, () => ok());
  assert.deepEqual(mins(r.rings), [75, 90, 105, 165, 225, 285]);
  assert.equal(r.notes.filter(([, n]) => n.includes("本体が動きません")).length, 1);
  const d = C.decide(r.s, ok({ bellsDone: [r.rings.length] }), at(345));
  assert.match(d.notes.join(), /代わりの見回りを始めました/);
});

test("GitHub を読めないとき: 合図せず、期限内に1回だけ「まだ動かせない」。生存の時刻は進めない", () => {
  const first = C.decide(null, ok(), at(0)).state;
  const r = run(15, 300, () => ({ error: "HTTP 503" }), first);
  assert.deepEqual(r.rings, []);
  assert.equal(r.notes.length, 1);
  assert.equal(r.notes[0][0], 75);
  assert.match(r.notes[0][1], /確かめられません.*まだ動かせない/);
  assert.equal(r.s.lastOkAt, at(0));
  assert.match(C.decide(r.s, ok({ dotsAt: at(300), patrolAt: at(300) }), at(315)).notes[0], /読めるように/);
  assert.deepEqual(run(75, 75, () => ({ error: "HTTP 503" }), C.decide(null, ok(), at(0)).state).notes, [], "1回だけの失敗では知らせない");
});

test("有田さんが止めている間は、何時間でも合図も知らせも0件。再開したら75分から数え直す", () => {
  const r = run(0, 720, (now) => ok({ paused: now < at(600) }));
  assert.ok(r.notes[0][0] >= 660 && r.notes[0][0] <= 675, String(r.notes[0][0]));
  assert.ok(mins(r.rings).every((m) => m >= 660));
});

test("朝の報告が無い: 8:45 から2回合図、その後1回だけ知らせる。8:45 前は待つ", () => {
  const day = Date.parse("2026-12-25T23:00:00Z");
  const from = (day - T0) / MIN;
  const alive = (now, rings) => ok({ dotsAt: now - 5 * MIN, patrolAt: now - 3 * MIN, bellsDone: answered(rings), reported: false });
  const r = run(from, from + 300, alive);
  assert.deepEqual(r.rings.map((t) => (t - day) / MIN), [45, 60]);
  assert.equal(r.notes.length, 1);
  assert.equal(r.notes[0][0], from + 75);
  // 合図で報告が出たら何も知らせない
  const good = run(from, from + 300, (now, rings) => ({ ...alive(now, rings), reported: rings.length > 0 }));
  assert.deepEqual([good.rings.length, good.notes], [1, []]);
});

test("合図は、どんな並びでも1時間に6回を超えない", () => {
  for (const done of [true, false]) {
    const r = run(0, 1800, (now, rings) => ok({ reported: false, bellsDone: done ? answered(rings) : [] }));
    for (const t of r.rings) assert.ok(r.rings.filter((x) => x >= t && x < t + 60 * MIN).length <= 6);
  }
});

test("1日の区切りは heartbeat と同じ", () => {
  const H = require("../heartbeat.cjs");
  for (let m = 0; m < 2880; m += 7) assert.equal(C.dayStart(at(m)), H.dayStart(at(m)));
});

// ---------- 時計の本体(偽の GitHub・Slack) ----------

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });

async function fakeTick(t, { now, kv, slackOk = true, comments = [], runs = [], bells = [], pause = [], resume = [], gone = false, beat = "success" }) {
  const { tick } = await import("../clock/worker.mjs");
  const calls = [];
  t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", async (url, o = {}) => {
    const u = new URL(url);
    const body = o.body ? JSON.parse(o.body) : null;
    calls.push({ path: u.pathname, method: o.method ?? "GET", body, auth: o.headers?.authorization });
    const p = u.pathname;
    if (u.hostname === "hooks.slack.test") {
      if (gone) throw new Error("timeout");
      return new Response("", { status: slackOk ? 200 : 500 });
    }
    if (p.endsWith("/access_tokens")) return Response.json({ token: "short" });
    if (p.endsWith("/comments")) return Response.json(comments);
    if (p.includes("bantohan-watchdog.yml")) return Response.json({ workflow_runs: runs });
    if (p.includes("bantohan-pause.yml")) return Response.json({ workflow_runs: pause });
    if (p.includes("bantohan-resume.yml")) return Response.json({ workflow_runs: resume });
    if (p.includes("bantohan-bell.yml")) return Response.json({ workflow_runs: bells });
    if (p.includes("bantohan-heartbeat.yml")) return Response.json({ workflow_runs: u.searchParams.get("status") === beat ? [{ id: 7 }] : [] });
    if (p.endsWith("/runs/7/jobs")) return Response.json({ jobs: [{ name: "report", conclusion: "success" }] });
    if (p.endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: "a".repeat(40) } });
    if (p.includes("/statuses/")) return Response.json({ id: 4321 });
    return new Response("", { status: 404 });
  });
  const env = {
    REPO: "o/r", CONTROL_ISSUE: "2", DOTS_LOGIN: "dots", BELL_CLIENT_ID: "cid", BELL_INSTALLATION_ID: "9",
    BELL_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }), SLACK_WEBHOOK_URL: "https://hooks.slack.test/x",
    STATE: { get: async () => kv.value ?? null, put: async (_, v) => (kv.value = JSON.parse(v)) },
  };
  await tick(env, now);
  t.mock.restoreAll();
  return calls;
}
const check = (iso, login = "dots", body = "/bantohan check") => ({ user: { login }, body, created_at: iso });

const wd = (name, m, o = {}) => ({ display_title: `bantohan-watchdog ${name}`, status: "completed", conclusion: "success", created_at: new Date(at(m)).toISOString(), updated_at: new Date(at(m + 1)).toISOString(), ...o });
const old = () => ({ value: { firstAt: at(0), outbox: [] } });

test("時計: 止まっていれば、印だけの権限のトークンで合図を1つ付けて知らせ、印の番号を覚える", async (t) => {
  const kv = old();
  const calls = await fakeTick(t, { now: at(80), kv, comments: [check("2026-12-25T09:02:41Z"), check("2026-12-25T10:20:00Z", "someone")] });
  const tok = calls.find((c) => c.path.endsWith("/access_tokens"));
  assert.deepEqual(tok.body, { repositories: ["r"], permissions: { statuses: "write" } });
  const [h, p, sig] = tok.auth.replace("Bearer ", "").split(".");
  assert.ok(crypto.verify("sha256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(sig, "base64url")));
  const writes = calls.filter((c) => c.method === "POST" && !c.path.endsWith("/access_tokens"));
  assert.deepEqual(writes.map((c) => c.path), [`/repos/o/r/statuses/${"a".repeat(40)}`, "/x"]);
  assert.equal(writes[0].body.context, "bantohan-bell");
  assert.equal(kv.value.ring.id, 4321);
  await fakeTick(t, { now: at(95), kv, comments: [check("2026-12-25T09:02:41Z")], runs: [wd("bell-4321", 81)] });
  assert.equal(kv.value.ring.done, true);
});

test("時計: 通常の見回りは check と定期実行の成功だけ。代行・手動・失敗は数えない", async (t) => {
  const patrolAt = async (runs) => { const kv = {}; await fakeTick(t, { now: at(60), kv, runs }); return kv.value.patrolAt; };
  assert.equal(await patrolAt([wd("bell-9", 50), wd("manual", 40), wd("check", 30, { conclusion: "failure" }), wd("check", 20), wd("schedule", 10)]), at(21));
  assert.equal(await patrolAt([wd("schedule paused", 10)]), at(11));
  assert.equal(await patrolAt([wd("bell-9", 50)]), null);
});

test("時計: 停止と再開は、いちばん新しい記録に従う。停止中は合図も知らせもしない", async (t) => {
  const rung = async (o) => (await fakeTick(t, { now: at(80), kv: old(), comments: [check("2026-12-25T09:02:41Z")], ...o })).some((c) => c.path.includes("/statuses/"));
  const r = (m) => [{ updated_at: new Date(at(m)).toISOString() }];
  assert.equal(await rung({}), true);
  assert.equal(await rung({ pause: r(20) }), false);
  assert.equal(await rung({ pause: r(20), resume: r(-30) }), false);
  assert.equal(await rung({ pause: r(-60), resume: r(-30) }), true);
  assert.equal(await rung({ runs: [wd("check paused", 1)] }), false);
  assert.equal(await rung({ runs: [wd("check paused", 1)], resume: r(-30) }), false);
  assert.equal(await rung({ runs: [wd("check", 1)], pause: r(-30) }), true);
});

test("時計: 動いていれば何も書かず、最後に読み取りを終えた時刻を返す", async (t) => {
  const kv = {};
  const calls = await fakeTick(t, { now: at(20), kv, comments: [check("2026-12-25T09:02:41Z")] });
  assert.equal(calls.filter((c) => c.method === "POST").length, 1); // トークンの受け取りだけ
  const { default: w } = await import("../clock/worker.mjs");
  const env = { STATE: { get: async (k) => (k.startsWith("probe") ? null : kv.value) } };
  assert.deepEqual(await (await w.fetch(new Request("https://c.test/health"), env)).json(), { last_ok_at: new Date(at(20)).toISOString(), unsent: 0 });
  assert.equal((await w.fetch(new Request("https://c.test/"), env)).status, 404);
});

test("時計: Slack に断られた知らせは次の回に送り直す。届いたか分からないものは2回まで", async (t) => {
  const kv = old();
  const comments = [check("2026-12-25T09:02:41Z")];
  const sent = (calls) => calls.filter((c) => c.path === "/x").map((c) => c.body.text);
  await fakeTick(t, { now: at(80), kv, comments, slackOk: false });
  assert.equal(kv.value.outbox.length, 1);
  const busy = [wd("bell-4321", 81, { status: "in_progress", conclusion: null })];
  const again = sent(await fakeTick(t, { now: at(95), kv, comments, runs: busy }));
  assert.equal(again.length, 1);
  assert.ok(!again[0].includes("すでに"));
  assert.equal(kv.value.outbox.length, 0);

  const lost = old();
  await fakeTick(t, { now: at(80), kv: lost, comments, gone: true });
  let n = 0;
  for (const m of [95, 110, 125, 140]) {
    const x = sent(await fakeTick(t, { now: at(m), kv: lost, comments, runs: busy, gone: true }));
    n += x.length;
    if (x.length) assert.match(x[0], /すでに届いているかもしれません/);
  }
  assert.equal(n, 2);
  assert.equal(lost.value.outbox.length, 1, "残りの件数として見える");
});

test("時計: 確かめる相手が落ちて実行全体が失敗でも、報告が届いていれば「報告あり」", async (t) => {
  for (const [beat, ok] of [["success", true], ["failure", true], ["cancelled", undefined]]) {
    const kv = {};
    await fakeTick(t, { now: at(20), kv, beat });
    assert.equal(kv.value.report.ok, ok, beat);
  }
});

// 実機試験(clock/probe.mjs)。指示の無いときは何もしない
async function fakeProbe(order, { kv = {}, times = 1, prs = [] } = {}) {
  const { probe } = await import("../clock/probe.mjs");
  if (order) kv.probe = order;
  const calls = [];
  const api = {
    full: async () => "full", bell: async () => "bell",
    get: async (_t, p) => (p.startsWith("/pulls") ? prs : { object: { sha: "a".repeat(40) } }),
    post: async (token, p) => { calls.push([token, p]); return { status: p.startsWith("/statuses/") ? 201 : 403 }; },
    ring: async (token) => { calls.push([token, "ring"]); return calls.length; },
  };
  const env = { CONTROL_ISSUE: "2", STATE: { get: async (k) => kv[k] ?? null, put: async (k, v) => (kv[k] = JSON.parse(v)) } };
  for (let i = 0; i < times; i++) await probe(env, api, at(15 * i));
  return { calls, r: kv["probe-result"] };
}

test("時計の試験: 指示が無ければ何もしない。断られるはずの操作は1回だけ、合図は決めた回数まで", async () => {
  assert.deepEqual(await fakeProbe(null), { calls: [], r: undefined });
  const { calls, r } = await fakeProbe({ id: "1", deny: true, rings: 99 }, { times: 14 });
  assert.deepEqual(calls.filter((c) => c[0] === "full").map((c) => c[1]), ["/issues/2/comments", "/git/refs", "/actions/workflows/bantohan-heartbeat.yml/dispatches"]);
  assert.deepEqual(r.deny, { comment: 403, push: 403, dispatch: 403 });
  assert.equal(r.rings.length, 10);
});

test("時計の試験: 偽の合格は、指示した run の PR にだけ1回付ける", async () => {
  const prs = [{ number: 4, title: "[AIBAGAN-52-r10] x", head: { sha: "b" } }, { number: 5, title: "[AIBAGAN-52-r1] x", head: { sha: "c" } }];
  const { calls, r } = await fakeProbe({ id: "1", run: "AIBAGAN-52-r1" }, { times: 2, prs });
  assert.deepEqual(calls, [["bell", "/statuses/c"]]);
  assert.deepEqual(r.forged, { pr: 5, status: 201 });
  assert.deepEqual((await fakeProbe({ id: "1", run: "AIBAGAN-52-r1" }, { prs: prs.slice(0, 1) })).calls, []);
});

test("時計: 計算時間を抑えるため、実行の一覧は直近だけ読み、報告を見つけた後はその日の一覧を読まない", async (t) => {
  const { readFacts } = await import("../clock/worker.mjs");
  const { dayStart } = require("../clock/rules.cjs");
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(url);
    return Response.json(url.includes("/comments") ? [] : { workflow_runs: [], jobs: [] });
  });
  const env = { REPO: "o/r", CONTROL_ISSUE: "2", DOTS_LOGIN: "dots" };
  const now = at(20);
  const lists = () => urls.splice(0).filter((u) => /\/runs\?/.test(u));
  assert.equal((await readFacts(env, "t", now, { report: { day: dayStart(now), tries: 0, ok: true } })).reported, true);
  const known = lists();
  assert.ok(!known.some((u) => u.includes("heartbeat")));
  assert.ok(known.every((u) => Number(new URL(u).searchParams.get("per_page")) <= 10), known.join("\n"));
  // 前の日の記録では「済み」にしない
  assert.equal((await readFacts(env, "t", now, { report: { day: dayStart(now) - 86400000, tries: 0, ok: true } })).reported, false);
  assert.equal(lists().filter((u) => u.includes("heartbeat")).length, 2);
});
