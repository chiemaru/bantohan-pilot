"use strict";
// Slack が使えないときの、Issue での知らせ
const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const N = require("../notice.cjs");
const IO = require("../io.cjs");

const repo = { owner: "o", repo: "r" };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function hub(issues = []) {
  const w = { issues, comments: [], beforeCreate: null };
  const open = () => w.issues.filter((i) => i.state === "open");
  w.github = {
    paginate: async (fn) => fn(),
    rest: {
      issues: {
        listForRepo: open,
        create: async (o) => { w.beforeCreate?.(); const n = 100 + w.issues.length; w.issues.push({ number: n, title: o.title, body: o.body, state: "open", user: { type: "Bot" } }); return { data: { number: n } }; },
        createComment: async (o) => { w.comments.push(o); },
        update: async (o) => { w.issues.find((i) => i.number === o.issue_number).state = o.state; },
      },
    },
  };
  w.cfg = { slackWebhook: "https://hooks.slack.test/x", ownerLogin: "shin-arita", notice: { github: w.github, repo } };
  w.open = open;
  return w;
}
const slack = (...statuses) => { const s = { n: 0 }; globalThis.fetch = async () => { const x = statuses[Math.min(s.n++, statuses.length - 1)]; if (x === 0) throw new Error("timeout"); return { ok: x === 200, status: x }; }; return s; };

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
    await assert.rejects(N.send("u", "x", { wait: 0 }));
    assert.equal(s.n, 1);
  }
});

test("送れない間は1つの Issue にまとめ、呼びかけは最初と急ぎだけ", async () => {
  const w = hub();
  slack(404);
  await IO.notify(w.cfg, "1つ目");
  await IO.notify(w.cfg, "2つ目 ~~~ @someone");
  await IO.notify(w.cfg, "3つ目", { urgent: true });
  assert.equal(w.issues.length, 1);
  assert.match(w.issues[0].body, /^@shin-arita [\s\S]*1つ目/);
  assert.equal(w.comments.length, 2);
  assert.ok(!w.comments[0].body.includes("@shin-arita"));
  assert.equal(w.comments[0].body.match(/~~~/g).length, 2, "本文から囲みを抜け出せない");
  assert.match(w.comments[1].body, /^@shin-arita 急ぎ/);
});

test("同時に2つ開いたら古いほうに寄せる。人が作った同じ題名の Issue は使わない", async () => {
  const w = hub([{ number: 1, title: N.TITLE, state: "open", user: { type: "User" } }]);
  w.beforeCreate = () => w.issues.push({ number: 50, title: N.TITLE, state: "open", user: { type: "Bot" } });
  slack(404);
  await IO.notify(w.cfg, "x");
  assert.deepEqual(w.open().map((i) => i.number), [1, 50]);
  assert.equal(w.comments[0].issue_number, 50);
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

test("Slack が戻ったら、知らせの Issue を閉じる", async () => {
  const w = hub();
  slack(404);
  await IO.notify(w.cfg, "x");
  await N.close(w.cfg.notice, await N.openNotices(w.cfg.notice));
  assert.equal(w.open().length, 0);
});
