// 外の時計の合図を受けた見回り(bantohan-bell)と、時計の生存確認。守るファイル。
// 合図は「起きて」の意味だけ。だれが鳴らしたかは確かめるが、中身は読まない。することは毎回自分で確かめて決める。
"use strict";

const IO = require("./io.cjs");
const R = require("./rules.cjs");
const { jiraIssue, reviveWorkflows, CONTROL_ISSUE_LABEL } = require("./command.cjs");

const MIN = 60 * 1000;
const START_TRIES = 2; // 同じ ai-ready に開始の命令を書く回数の上限(Jira 自動化と Dots が書いた分も数える)
const CLOCK_STALE = 45 * MIN;
const CLOCK_DEPLOYS = 2; // 24時間に自動で置き直す回数の上限
const DEPLOY_FILE = "bantohan-clock-deploy.yml";

// ---------- 判定(副作用なし) ----------

// 始まっていないチケットから、開始の命令を書くものを1つ選ぶ。tickets: [{key, readyAt}](作成順)
function pickStart(tickets, comments, dotsLogin) {
  for (const t of tickets) {
    if (!R.RE.jiraKey.test(t.key) || !t.readyAt) continue;
    const tried = comments.filter((c) => c.user?.login === dotsLogin && c.body?.trim() === `/bantohan start ${t.key}` && Date.parse(c.created_at) >= t.readyAt);
    if (tried.length < START_TRIES) return t.key;
  }
  return null;
}

// 時計をどうするか。lastRunAt: 時計が最後に動いた時刻(読めなければ null)、deploys: 24時間以内の置き直し
function clockAction(lastRunAt, deploys, now) {
  if (lastRunAt && now - lastRunAt < CLOCK_STALE) return "ok";
  if (deploys.some((d) => d.status !== "completed" || now - Date.parse(d.created_at) < CLOCK_STALE)) return "wait";
  return deploys.length < CLOCK_DEPLOYS ? "deploy" : "notify";
}

// ---------- 見回り ----------

// Dots の /bantohan check と同じ。停止中は何もしない
async function patrol({ github, context, core }) {
  const cfg = IO.cfgFor(github, context.repo);
  if (cfg.paused) return core.info("停止中(BANTOHAN_PAUSED が true)。何もしない");
  await reviveWorkflows(github, context.repo, cfg);
  await IO.dispatch(github, context.repo, "bantohan-gate.yml", { reason: "bell" });
  await IO.dispatch(github, context.repo, "bantohan-watchdog.yml", { reason: "bell" });
}

// 始まっていない ai-ready のチケットを探す。命令の可否は、命令を受ける側(bantohan-command)がもう一度確かめる
async function findStart({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  if (cfg.paused) return;
  const lock = await IO.readLock(github, repo);
  if (lock?.state.stage !== "FREE") return core.info("ロックが使用中。拾わない");
  const project = process.env.BANTOHAN_JIRA_PROJECT || "AIBAGAN";
  if (!/^[A-Z][A-Z0-9]{0,9}$/.test(project)) throw new Error("BANTOHAN_JIRA_PROJECT の形が違う");
  const auth = Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString("base64");
  const q = new URLSearchParams({ jql: `project = ${project} AND status = 未着手 AND labels = ai-ready ORDER BY created ASC`, fields: "summary", maxResults: "10" });
  const res = await fetch(`${process.env.JIRA_BASE_URL}/rest/api/3/search/jql?${q}`, { headers: { authorization: `Basic ${auth}`, accept: "application/json" } });
  if (!res.ok) throw new Error(`Jira の検索: HTTP ${res.status}`);
  const keys = ((await res.json()).issues ?? []).map((i) => i.key);
  if (!keys.length) return core.info("始まっていないチケットは無い");
  const tickets = [];
  for (const key of keys) tickets.push({ key, readyAt: (await jiraIssue(key)).readyAt });
  const ctl = (await github.rest.issues.listForRepo({ ...repo, labels: CONTROL_ISSUE_LABEL, state: "open", per_page: 5 })).data.find((i) => !i.pull_request);
  if (!ctl) throw new Error("制御用Issue(ラベル bantohan-control)が無い");
  const since = new Date(Math.min(...tickets.map((t) => t.readyAt ?? Date.now()))).toISOString();
  const comments = await github.paginate(github.rest.issues.listComments, { ...repo, issue_number: ctl.number, since, per_page: 100 });
  const key = pickStart(tickets, comments, cfg.dotsLogin);
  if (!key) return core.info("どれも開始の命令を書き済み");
  core.setOutput("key", key);
  core.setOutput("issue", String(ctl.number));
}

// ---------- 時計の生存確認(見張り役の実行のたび) ----------

async function watchClock({ github, context, core }) {
  const cfg = IO.cfgFor(github, context.repo);
  const url = process.env.BANTOHAN_CLOCK_URL;
  if (!url) return core.info("BANTOHAN_CLOCK_URL が無い(時計はまだ置いていない)");
  if (cfg.paused) return core.info("停止中。置き直さない");
  const now = Date.now();
  let lastRunAt = null;
  let unsent = 0;
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(15000) });
    if (res.ok) {
      const h = await res.json();
      lastRunAt = Date.parse(h.last_run_at) || null;
      unsent = Number(h.unsent) || 0;
    }
  } catch (e) {
    core.info(`時計に届かない: ${e.message}`);
  }
  if (unsent) await IO.notify(cfg, `外の時計が Slack に送れていません(${unsent}件たまっています)`);
  const deploys = await IO.listRuns(github, context.repo, DEPLOY_FILE, { created: `>=${new Date(now - 24 * 60 * MIN).toISOString()}` });
  const what = clockAction(lastRunAt, deploys, now);
  core.info(`時計: ${what}`);
  if (what === "deploy") {
    await IO.dispatch(github, context.repo, DEPLOY_FILE, {});
    await IO.notify(cfg, "外の時計が止まっているので、自動で置き直します");
  }
  if (what === "notify") await IO.notify(cfg, "【有田さんの番】外の時計が、置き直しても動きません。Claude に調べるよう伝えてください");
}

module.exports = { pickStart, clockAction, patrol, findStart, watchClock };
