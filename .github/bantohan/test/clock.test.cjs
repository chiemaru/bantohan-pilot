"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const C = require("../clock/rules.cjs");

const MIN = 60000;
const T0 = Date.parse("2026-12-25T09:02:41Z"); // 12/25 18:02 の最後の見回り
const at = (m) => T0 + m * MIN;
const ok = (o) => ({ dotsAt: T0, patrolAt: null, reported: true, bellsLastHour: 0, ...o });
// 15分ごとに回す。world(now, rings) が事実を返す
function run(from, to, world, s = null) {
  const rings = [];
  const notes = [];
  for (let m = from; m <= to; m += 15) {
    const d = C.decide(s, world(at(m), rings), at(m));
    s = JSON.parse(JSON.stringify(d.state)); // KV に入れて出したのと同じにする
    if (d.ring) rings.push(at(m));
    for (const n of d.notes) notes.push([m, n]);
  }
  return { s, rings, notes };
}
const answers = (o = {}) => (_, rings) => ok({ patrolAt: rings.length ? rings.at(-1) + 5000 : null, ...o });

test("75分未満は何もしない。75分で合図と知らせ", () => {
  assert.deepEqual([C.decide(null, ok(), at(74)).ring, C.decide(null, ok(), at(74)).notes], [false, []]);
  const d = C.decide(null, ok(), at(75));
  assert.equal(d.ring, true);
  assert.equal(d.notes.length, 1);
  assert.match(d.notes[0], /12\/25 18:02/);
});

test("12/25 夜の停止: 2時間以内に1回だけ知らせ、1時間ごとに見回りを続け、戻ったら1回知らせる", () => {
  for (let offset = 0; offset < 15; offset++) {
    const back = 839; // 翌 8:01
    const r = run(offset, back + 30, (now, rings) => answers(now >= at(back) ? { dotsAt: at(back) } : {})(now, rings));
    assert.equal(r.notes.length, 2, JSON.stringify(r.notes));
    assert.ok(r.notes[0][0] <= 90);
    assert.match(r.notes[1][1], /戻りました/);
    const gaps = r.rings.slice(1).map((t, i) => (t - r.rings[i]) / MIN);
    assert.ok(gaps.every((g) => g === 60), String(gaps));
    assert.ok(r.rings.length >= 12);
  }
});

test("普段の状態で24時間、合図も知らせも0件(見回りの間隔は最長66分)", () => {
  const r = run(0, 1440, (now) => ok({ dotsAt: T0 + Math.floor((now - T0) / (66 * MIN)) * 66 * MIN }));
  assert.deepEqual([r.rings, r.notes], [[], []]);
});

test("番頭はんが応えないとき: 3回送り、1回だけ知らせ、その後は1時間ごと。動いたら知らせる", () => {
  const r = run(75, 330, () => ok());
  assert.deepEqual(r.rings.map((t) => (t - T0) / MIN), [75, 90, 105, 165, 225, 285]);
  assert.equal(r.notes.filter(([, n]) => n.includes("合図を3回")).length, 1);
  const d = C.decide(r.s, ok({ patrolAt: at(286) }), at(345));
  assert.match(d.notes.join(), /応えて動き始めました/);
});

test("GitHub を読めないとき: 合図せず、1時間で1回だけ「確かめられません」", () => {
  const r = run(75, 300, () => ({ error: "HTTP 503" }));
  assert.deepEqual(r.rings, []);
  assert.equal(r.notes.length, 1);
  assert.equal(r.notes[0][0], 135);
  assert.match(r.notes[0][1], /確かめられません/);
  assert.match(C.decide(r.s, ok({ dotsAt: at(300) }), at(315)).notes[0], /読めるように/);
});

test("朝の報告が無い: 8:45 から2回合図、その後1回だけ知らせる。8:45 前は待つ", () => {
  const day = Date.parse("2026-12-25T23:00:00Z");
  const from = (day - T0) / MIN;
  const alive = (now, rings) => answers({ dotsAt: now - 5 * MIN, reported: false })(now, rings);
  const r = run(from, from + 300, alive);
  assert.deepEqual(r.rings.map((t) => (t - day) / MIN), [45, 60]);
  assert.equal(r.notes.length, 1);
  assert.equal(r.notes[0][0], from + 75);
  // 合図で報告が出たら何も知らせない
  const good = run(from, from + 300, (now, rings) => ({ ...alive(now, rings), reported: rings.length > 0 }));
  assert.deepEqual([good.rings.length, good.notes], [1, []]);
});

test("1日の区切りは heartbeat と同じ", () => {
  const H = require("../heartbeat.cjs");
  for (let m = 0; m < 2880; m += 7) assert.equal(C.dayStart(at(m)), H.dayStart(at(m)));
});

test("合図が1時間に7回以上なら、鍵の漏れを1回だけ知らせる", () => {
  assert.deepEqual(C.decide(null, ok({ bellsLastHour: 6 }), at(10)).notes, []);
  const d = C.decide(null, ok({ bellsLastHour: 7 }), at(10));
  assert.match(d.notes[0], /鍵が漏れた/);
  assert.deepEqual(C.decide(d.state, ok({ bellsLastHour: 9 }), at(25)).notes, []);
});

// ---------- 時計の本体(偽の GitHub・Slack) ----------

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });

async function fakeTick(t, { now, kv, slackOk = true, comments = [], bells = [] }) {
  const { tick } = await import("../clock/worker.mjs");
  const calls = [];
  t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", async (url, o = {}) => {
    const u = new URL(url);
    const body = o.body ? JSON.parse(o.body) : null;
    calls.push({ path: u.pathname, method: o.method ?? "GET", body, auth: o.headers?.authorization });
    const p = u.pathname;
    if (u.hostname === "hooks.slack.test") return new Response("", { status: slackOk ? 200 : 500 });
    if (p.endsWith("/access_tokens")) return Response.json({ token: "short" });
    if (p.endsWith("/comments")) return Response.json(comments);
    if (p.includes("bantohan-bell.yml")) return Response.json({ workflow_runs: bells });
    if (p.includes("bantohan-heartbeat.yml")) return Response.json({ workflow_runs: [{ id: 7 }] });
    if (p.endsWith("/runs/7/jobs")) return Response.json({ jobs: [{ name: "report", conclusion: "success" }] });
    if (p.endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: "a".repeat(40) } });
    if (p.includes("/statuses/")) return Response.json({});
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

test("時計: 止まっていれば、印だけの権限のトークンで合図を1つ付けて知らせる", async (t) => {
  const calls = await fakeTick(t, { now: at(80), kv: {}, comments: [check("2026-12-25T09:02:41Z"), check("2026-12-25T10:20:00Z", "someone")] });
  const tok = calls.find((c) => c.path.endsWith("/access_tokens"));
  assert.deepEqual(tok.body, { repositories: ["r"], permissions: { statuses: "write" } });
  const [h, p, sig] = tok.auth.replace("Bearer ", "").split(".");
  assert.ok(crypto.verify("sha256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(sig, "base64url")));
  const writes = calls.filter((c) => c.method === "POST" && !c.path.endsWith("/access_tokens"));
  assert.deepEqual(writes.map((c) => c.path), [`/repos/o/r/statuses/${"a".repeat(40)}`, "/x"]);
  assert.equal(writes[0].body.context, "bantohan-bell");
});

test("時計: 動いていれば何も書かず、最後に動いた時刻を返す", async (t) => {
  const kv = {};
  const calls = await fakeTick(t, { now: at(20), kv, comments: [check("2026-12-25T09:02:41Z")] });
  assert.equal(calls.filter((c) => c.method === "POST").length, 1); // トークンの受け取りだけ
  const { default: w } = await import("../clock/worker.mjs");
  const env = { STATE: { get: async () => kv.value } };
  assert.deepEqual(await (await w.fetch(new Request("https://c.test/health"), env)).json(), { last_run_at: new Date(at(20)).toISOString(), unsent: 0 });
  assert.equal((await w.fetch(new Request("https://c.test/"), env)).status, 404);
});

test("時計: Slack に送れなかった知らせは、次の回に1回だけ送り直す", async (t) => {
  const kv = {};
  const comments = [check("2026-12-25T09:02:41Z")];
  await fakeTick(t, { now: at(80), kv, comments, slackOk: false });
  assert.equal(kv.value.outbox.length, 1);
  const bells = [{ created_at: new Date(at(81)).toISOString() }];
  const calls = await fakeTick(t, { now: at(95), kv, comments, bells });
  assert.equal(calls.filter((c) => c.path === "/x").length, 1);
  assert.equal(kv.value.outbox.length, 0);
});
