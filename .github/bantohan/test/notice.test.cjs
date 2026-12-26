"use strict";
// Slack が使えないときの、Issue での知らせと送り直し
const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const N = require("../notice.cjs");
const IO = require("../io.cjs");

const repo = { owner: "o", repo: "r" };
const realFetch = globalThis.fetch;
const env = { ...process.env };
afterEach(() => { globalThis.fetch = realFetch; process.env = { ...env }; });
const BOT = { login: "github-actions[bot]" };

function hub(issues = []) {
  const w = { issues, comments: [], beforeCreate: null, onClose: null };
  const open = () => w.issues.filter((i) => i.state === "open");
  const listForRepo = open;
  const listComments = (o) => w.comments.filter((c) => c.issue_number === o.issue_number).map((c) => ({ ...c }));
  w.github = {
    paginate: async (fn, o) => fn(o),
    rest: {
      issues: {
        listForRepo,
        listComments,
        create: async (o) => { w.beforeCreate?.(); const n = 100 + w.issues.length; w.issues.push({ number: n, title: o.title, body: o.body, state: "open", user: BOT }); return { data: { number: n } }; },
        createComment: async (o) => { w.comments.push({ id: w.comments.length + 1, user: BOT, ...o }); },
        updateComment: async (o) => { w.comments.find((c) => c.id === o.comment_id).body = o.body; },
        update: async (o) => { w.issues.find((i) => i.number === o.issue_number).state = o.state; if (o.state === "closed") w.onClose?.(); },
      },
    },
  };
  w.cfg = { slackWebhook: "https://hooks.slack.test/x", ownerLogin: "shin-arita", recovery: "on", notice: { github: w.github, repo } };
  w.open = open;
  w.states = () => w.comments.map((c) => N.parse(c.body)).map((n) => [n.state, n.tries]);
  w.resend = () => N.resend(w.cfg.notice, "u");
  return w;
}
// 0 は応答なし
const slack = (...statuses) => {
  const s = { n: 0, texts: [] };
  globalThis.fetch = async (_u, o) => { const x = statuses[Math.min(s.n++, statuses.length - 1)]; s.texts.push(JSON.parse(o.body).text); if (x === 0) throw new Error("timeout"); return { ok: x === 200, status: x }; };
  return s;
};

test("Slack に届いたら Issue は作らない", async () => {
  const w = hub();
  const s = slack(200);
  await IO.notify(w.cfg, "進みました");
  assert.equal(s.n, 1);
  assert.equal(w.issues.length, 0);
});

test("一時的な失敗は1回だけ送り直す。応答なしと 4xx は送り直さない(二重に届かないように)", async () => {
  let s = slack(503, 200);
  await N.send("u", "x", { wait: 0 });
  assert.equal(s.n, 2);
  s = slack(503);
  await assert.rejects(N.send("u", "x", { wait: 0 }), /503/);
  assert.equal(s.n, 2);
  for (const st of [0, 404]) {
    s = slack(st);
    await assert.rejects(N.send("u", "x", { wait: 0 }), (e) => Boolean(e.unknown) === (st === 0));
    assert.equal(s.n, 1);
  }
});

test("自動復旧が無効なら、今までどおり1回送るだけで、Issue も作らない", async () => {
  const w = hub();
  const s = slack(503);
  await IO.notify({ ...w.cfg, recovery: "" }, "x");
  assert.equal(s.n, 1);
  assert.equal(w.issues.length, 0);
});

test("公開の Issue には決まった文だけを書く。1つにまとめ、呼びかけは最初と急ぎだけ", async () => {
  const w = hub();
  slack(404);
  Object.assign(process.env, { GITHUB_WORKFLOW: "bantohan-gate", GITHUB_RUN_ID: "5", GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/r" });
  await IO.notify(w.cfg, "AIBAGAN-1 の中身");
  await IO.notify(w.cfg, "中身 @someone");
  await IO.notify(w.cfg, "中身", { urgent: true });
  assert.equal(w.issues.length, 1);
  assert.match(w.issues[0].body, /^@shin-arita /);
  assert.equal(w.comments.length, 3);
  const all = [w.issues[0].body, ...w.comments.map((c) => c.body)].join("\n");
  assert.ok(!/中身 @|AIBAGAN|の中身$/m.test(all), all);
  assert.match(w.comments[0].body, /「bantohan-gate」の知らせ: 届いていません\nhttps:\/\/github\.com\/o\/r\/actions\/runs\/5/);
  assert.deepEqual(w.comments.map((c) => c.body.includes("@shin-arita")), [false, false, true]);
});

test("同時に2つ開いたら古いほうに寄せる。ほかの人が作った同じ題名の Issue は使わない", async () => {
  const w = hub([{ number: 1, title: N.TITLE, state: "open", user: { login: "someone" } }]);
  w.beforeCreate = () => w.issues.push({ number: 50, title: N.TITLE, state: "open", user: BOT });
  slack(404);
  await IO.notify(w.cfg, "x");
  assert.deepEqual(w.open().map((i) => i.number), [1, 50]);
  assert.deepEqual(w.comments.map((c) => c.issue_number), [50]);
});

test("Issue も書けないときも、本体の処理は止めない。Slack の設定が無いだけなら Issue は作らない", async () => {
  const w = hub();
  slack(404);
  w.github.rest.issues.create = async () => { throw new Error("HTTP 403"); };
  await IO.notify(w.cfg, "x");
  const none = hub();
  await IO.notify({ ...none.cfg, slackWebhook: "" }, "x");
  assert.equal(none.issues.length, 0);
});

test("送り直し: 全部届いたときだけ閉じる。結果が不明だったものは、重複のおそれを添える", async () => {
  const w = hub();
  slack(0, 404);
  await IO.notify(w.cfg, "a");
  await IO.notify(w.cfg, "b");
  assert.deepEqual(w.states(), [["unknown", 0], ["failed", 0]]);
  let s = slack(200, 404);
  let closed = 0;
  w.onClose = () => closed++;
  await w.resend();
  assert.match(s.texts[0], /すでに届いているかもしれません/);
  assert.ok(!s.texts[1].includes("すでに"));
  assert.deepEqual(w.states(), [["delivered", 1], ["failed", 1]]);
  assert.deepEqual([w.open().length, closed], [1, 0], "残りがあるうちは閉じない");
  s = slack(200);
  await w.resend();
  assert.equal(s.n, 1, "届いたものは送り直さない");
  assert.equal(w.open().length, 0);
});

test("送り直しは3回まで。達したら送らず、Issue は開いたまま", async () => {
  const w = hub();
  slack(404);
  await IO.notify(w.cfg, "a");
  const s = slack(404);
  for (let i = 0; i < 5; i++) await w.resend();
  assert.equal(s.n, 3);
  assert.equal(w.open().length, 1);
});

test("送る前に記録するので、途中で落ちても「結果が不明」として回数に残る", async () => {
  const w = hub();
  slack(404);
  await IO.notify(w.cfg, "a");
  let seen;
  globalThis.fetch = async () => { seen = w.states(); return { ok: true, status: 200 }; };
  await w.resend();
  assert.deepEqual(seen, [["unknown", 1]]);
});

test("閉じる間に新しい記録が足されたら、開き直す。ほかの人のコメントは読まない", async () => {
  const w = hub();
  slack(404);
  await IO.notify(w.cfg, "a");
  w.comments.push({ id: 9, issue_number: w.issues[0].number, user: { login: "someone" }, body: N.render({ at: new Date().toISOString(), from: "x", url: "https://evil.test", state: "failed", tries: 0 }) });
  w.onClose = () => { w.onClose = null; w.comments.push({ id: 10, issue_number: w.issues[0].number, user: BOT, body: N.render({ at: new Date().toISOString(), from: "y", state: "failed", tries: 0 }) }); };
  const s = slack(200);
  await w.resend();
  assert.equal(s.n, 1);
  assert.equal(w.open().length, 1);
});
