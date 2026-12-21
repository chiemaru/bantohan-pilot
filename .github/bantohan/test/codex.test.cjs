"use strict";
const test = require("node:test");
const assert = require("node:assert");
const IO = require("../io.cjs");

const body = (json) => `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${json} -->\n\n<details>...</details>`;

test("Codexの要約コメントから状態を読む(指摘なし)", () => {
  const j = '{"code_review":{"commit_sha":"e3a2d718ac4359e6b403c0a100a5e4cd49a473b2","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"},"security_review":{"commit_sha":null,"has_any_findings":null,"has_unresolved_findings":null,"status":null}}';
  const s = IO.parseCodexState(body(j));
  assert.strictEqual(s.commit_sha, "e3a2d718ac4359e6b403c0a100a5e4cd49a473b2");
  assert.strictEqual(s.status, "completed");
  assert.strictEqual(s.has_unresolved_findings, false);
});

test("HTMLの文字参照で書かれた波かっこも読む", () => {
  const j = '&#123;"code_review":&#123;"commit_sha":"abc","has_any_findings":null,"has_unresolved_findings":null,"status":"running"&#125;&#125;';
  const s = IO.parseCodexState(body(j));
  assert.strictEqual(s.status, "running");
});

test("状態が無い・壊れているときは null", () => {
  assert.strictEqual(IO.parseCodexState("@codex review"), null);
  assert.strictEqual(IO.parseCodexState("<!-- codex-review-state:v1 {broken} -->"), null);
});

const C = "chatgpt-codex-connector[bot]";
const cm = (login, body, at) => ({ user: { login }, body, created_at: at });

test("依頼の後に Codex が「usage limits」を書いたら上限", () => {
  const cs = [cm("chiemaru-bantohan", "@codex review", "2026-12-21T01:00:00Z"), cm(C, "You have reached your Codex usage limits for code reviews.", "2026-12-21T01:01:00Z")];
  assert.strictEqual(IO.codexLimited(cs, C), true);
});

test("上限の後に頼み直していれば上限とみなさない", () => {
  const cs = [
    cm("chiemaru-bantohan", "@codex review", "2026-12-21T01:00:00Z"),
    cm(C, "You have reached your Codex usage limits for code reviews.", "2026-12-21T01:01:00Z"),
    cm("shin-arita", "@codex review", "2026-12-21T01:02:00Z"),
  ];
  assert.strictEqual(IO.codexLimited(cs, C), false);
});

test("Codex 以外が書いた「usage limits」は数えない", () => {
  const cs = [cm("chiemaru-bantohan", "@codex review", "2026-12-21T01:00:00Z"), cm("someone", "usage limits", "2026-12-21T01:01:00Z")];
  assert.strictEqual(IO.codexLimited(cs, C), false);
});

test("上限の判定は今の HEAD に依頼済みのときだけ(HEAD が変わった直後は依頼待ちのまま)", async () => {
  const comments = [cm("chiemaru-bantohan", "@codex review", "2026-12-21T01:00:00Z"), cm(C, "You have reached your Codex usage limits for code reviews.", "2026-12-21T01:01:00Z")];
  const github = { paginate: async (fn) => (fn === "reviews" ? [] : comments), rest: { pulls: { listReviews: "reviews" }, issues: { listComments: "comments" } } };
  const cfg = { codexLogin: C };
  const now = await IO.verifyCodex(github, { owner: "o", repo: "r" }, 1, "new", cfg, "old");
  assert.strictEqual(now.missing, true);
  assert.ok(!now.limited);
  const req = await IO.verifyCodex(github, { owner: "o", repo: "r" }, 1, "new", cfg, "new");
  assert.strictEqual(req.limited, true);
});
