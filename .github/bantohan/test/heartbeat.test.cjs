"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const H = require("../heartbeat.cjs");

const at = (iso) => Date.parse(iso);

test("1日は JST 8:00 に始まる", () => {
  assert.equal(new Date(H.dayStart(at("2026-12-13T23:05:00Z"))).toISOString(), "2026-12-13T23:00:00.000Z"); // JST 12/14 8:05
  assert.equal(new Date(H.dayStart(at("2026-12-13T22:59:00Z"))).toISOString(), "2026-12-12T23:00:00.000Z"); // JST 12/14 7:59
  assert.equal(new Date(H.dayStart(at("2026-12-13T06:00:00Z"))).toISOString(), "2026-12-12T23:00:00.000Z"); // JST 12/13 15:00
  assert.equal(new Date(H.dayStart(at("2026-12-12T23:00:00Z"))).toISOString(), "2026-12-12T23:00:00.000Z");
});

test("期限の変数を読む", () => {
  const r = H.parseExpiries("CLAUDE_CODE_OAUTH_TOKEN=2027-12-12, JIRA_API_TOKEN = 2027-06-01\nbad, X=2027-13-99");
  assert.deepEqual(r.list, [
    { name: "CLAUDE_CODE_OAUTH_TOKEN", date: "2027-12-12" },
    { name: "JIRA_API_TOKEN", date: "2027-06-01" },
  ]);
  assert.deepEqual(r.bad, ["bad", "X=2027-13-99"]);
  assert.deepEqual(H.parseExpiries(""), { list: [], bad: [] });
  assert.deepEqual(H.parseExpiries(undefined), { list: [], bad: [] });
});

test("GitHub の期限ヘッダを読む", () => {
  assert.equal(H.parseGhExpiry("2027-03-08 12:00:00 UTC"), at("2027-03-08T12:00:00Z"));
  assert.equal(H.parseGhExpiry("2027-03-08 12:00:00 +0900"), at("2027-03-08T03:00:00Z"));
  assert.equal(H.parseGhExpiry(null), null);
  assert.equal(H.parseGhExpiry("あした"), null);
});

test("期限は30日前から予告、7日前から緊急、過ぎたら異常", () => {
  const now = at("2026-12-13T06:00:00Z"); // JST 12/13
  assert.equal(H.daysLeft("2026-12-14", now), 1);
  assert.equal(H.expiryItem("A", "2027-03-08", now).ok, true);
  const w = H.expiryItem("A", "2027-01-10", now);
  assert.equal(w.ok, false);
  assert.ok(!w.urgent);
  assert.match(w.detail, /あと28日/);
  assert.equal(H.expiryItem("A", "2026-12-20", now).urgent, true);
  assert.match(H.expiryItem("A", "2026-12-12", now).detail, /切れています/);
});

test("確認ジョブの結果をまとめる。失敗したジョブは異常にする", () => {
  const needs = {
    control: { result: "success", outputs: { items: JSON.stringify([{ name: "Jira", ok: true, detail: "x" }]) } },
    claude: { result: "failure", outputs: {} },
    dots_token: { result: "success", outputs: { items: "壊れた" } },
  };
  const items = H.collect(needs, { control: "C", claude: "Claude", dots_token: "PAT" });
  assert.deepEqual(items.map((i) => [i.name, i.ok]), [["Jira", true], ["Claude", false], ["PAT", false]]);
  assert.match(items[1].detail, /failure/);
});

test("報告は異常を先に並べる", () => {
  const now = at("2026-12-13T23:03:00Z");
  const t = H.formatReport([{ name: "A", ok: true, detail: "a" }, { name: "B", ok: false, detail: "b" }, { name: "C", ok: false, urgent: true, detail: "c" }], now);
  const lines = t.split("\n");
  assert.equal(lines[0], "息してまっか？(12/14 08:03): 2件おかしいです");
  assert.match(lines[1], /:warning: B/);
  assert.match(lines[2], /:rotating_light: C/);
  assert.match(lines[3], /:white_check_mark: A/);
  assert.match(H.formatReport([{ name: "A", ok: true, detail: "a" }], now), /みな元気です/);
});

test("due: 1日に50回を超えて動いても、朝の報告を見つけて2通目を出さない", async () => {
  // GitHub と同じく新しい順。報告は朝いちばん(id 1)の実行がした
  const ids = Array.from({ length: 130 }, (_, i) => 130 - i);
  let looked = 0;
  const actions = {
    listWorkflowRuns: async ({ per_page: n, page = 1 }) => ({ data: { workflow_runs: ids.slice((page - 1) * n, page * n).map((id) => ({ id })) } }),
    listJobsForWorkflowRun: async ({ run_id }) => (looked++, { data: { jobs: [{ name: "report", conclusion: run_id === 1 ? "success" : "skipped" }] } }),
  };
  const paginate = async (fn, o) => {
    const all = [];
    for (let page = 1; ; page++) {
      const list = (await fn({ ...o, page })).data.workflow_runs;
      all.push(...list);
      if (list.length < o.per_page) return all;
    }
  };
  const out = {};
  await H.due({ github: { rest: { actions }, paginate }, context: { repo: { owner: "o", repo: "r" }, runId: 130, eventName: "workflow_run" }, core: { info: () => {}, setOutput: (k, v) => (out[k] = v) } });
  assert.deepEqual(out, { go: "false" });
  assert.equal(looked, 1);
});
