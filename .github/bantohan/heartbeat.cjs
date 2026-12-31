// bantohan-heartbeat「息してまっか？」: 番頭はんが頼っている相手が生きているかを1日1回確かめて Slack に報告する。
// 守るファイル。読むだけで、ロックにも PR にも書かない(書くのは Slack への報告と、Slack に送れないときの知らせの Issue だけ)。
"use strict";

const IO = require("./io.cjs");
const N = require("./notice.cjs");

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const JST = 9 * HOUR;
const REPORT_HOUR_JST = 8; // 毎朝この時刻からの1日に1回
const WARN_DAYS = 30; // 期限の何日前から予告するか
const URGENT_DAYS = 7;
const IDLE_WARN_DAYS = 50; // 公開リポジトリは60日コミットが無いと定期実行が止まる

// ---------- 純粋な関数(テストする) ----------

// now を含む「1日」(JST 8:00 始まり)の始まり
function dayStart(now) {
  const off = (((REPORT_HOUR_JST * HOUR - JST) % DAY) + DAY) % DAY; // UTC での区切り(23:00)
  const t = now - off;
  return t - (((t % DAY) + DAY) % DAY) + off;
}

// 「NAME=YYYY-MM-DD, NAME2=YYYY-MM-DD」を読む。読めない項目は bad に入れる
function parseExpiries(text) {
  const out = [];
  const bad = [];
  for (const part of String(text ?? "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^([A-Za-z0-9_\-]+)\s*=\s*(\d{4}-\d{2}-\d{2})$/);
    if (m && !Number.isNaN(Date.parse(`${m[2]}T00:00:00+09:00`))) out.push({ name: m[1], date: m[2] });
    else bad.push(part);
  }
  return { list: out, bad };
}

// GitHub の github-authentication-token-expiration(例「2027-03-08 12:00:00 UTC」「2027-03-08 12:00:00 +0900」)
function parseGhExpiry(v) {
  const m = String(v ?? "").match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*(UTC|Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) return null;
  const tz = !m[3] || m[3] === "UTC" || m[3] === "Z" ? "Z" : m[3].replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
  const t = Date.parse(`${m[1]}T${m[2]}${tz}`);
  return Number.isNaN(t) ? null : t;
}

// 期限までの日数(JSTの日付で数える。当日は0)
function daysLeft(date, now) {
  const end = Date.parse(`${String(date).slice(0, 10)}T00:00:00+09:00`);
  const today = Date.parse(`${new Date(now + JST).toISOString().slice(0, 10)}T00:00:00+09:00`);
  return Math.round((end - today) / DAY);
}

function expiryItem(name, date, now) {
  const d = daysLeft(date, now);
  const day = String(date).slice(0, 10);
  if (d < 0) return { name: `期限 ${name}`, ok: false, detail: `${day} に切れています` };
  if (d <= WARN_DAYS) return { name: `期限 ${name}`, ok: false, urgent: d <= URGENT_DAYS, detail: `${day} まで(あと${d}日)。作り直して登録し直してください` };
  return { name: `期限 ${name}`, ok: true, detail: `${day} まで(あと${d}日)` };
}

// 各確認ジョブの結果(needs の outputs.items)を1つの一覧にまとめる。ジョブ自体が失敗したら、その名前で異常にする
function collect(needs, labels) {
  const items = [];
  for (const [job, label] of Object.entries(labels)) {
    const n = needs?.[job];
    let r = null;
    try {
      r = JSON.parse(n?.outputs?.items || "null");
    } catch {
      r = null;
    }
    if (Array.isArray(r) && r.length) items.push(...r);
    else items.push({ name: label, ok: false, detail: `確かめる実行が終わらなかった(${n?.result ?? "不明"})` });
  }
  return items;
}

function formatReport(items, now) {
  const when = new Date(now + JST).toISOString().replace(/^\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2}).*$/, "$1/$2 $3:$4");
  const bad = items.filter((i) => !i.ok);
  const head = bad.length ? `息してまっか？(${when}): ${bad.length}件おかしいです` : `息してまっか？(${when}): みな元気です`;
  const line = (i) => `${i.ok ? ":white_check_mark:" : i.urgent ? ":rotating_light:" : ":warning:"} ${i.name}: ${i.detail}`;
  return [head, ...bad.map(line), ...items.filter((i) => i.ok).map(line)].join("\n");
}

// ---------- 起動の判定 ----------

// 今日(JST 8:00 から)の報告がまだなら go。手動の起動はいつでも go(合図の見回りからの起動は、定期実行と同じ扱い)
async function due({ github, context, core }) {
  const repo = context.repo;
  const now = Date.now();
  if (context.eventName === "workflow_dispatch" && context.payload?.inputs?.reason !== "bell") return core.setOutput("go", "true");
  const start = dayStart(now);
  // 動きの多い日は50回を超える。全部のページを読み、報告があるはずの朝いちばんから見る
  const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
    ...repo,
    workflow_id: "bantohan-heartbeat.yml",
    created: `>=${new Date(start).toISOString()}`,
    per_page: 100,
  });
  for (const run of runs.sort((a, b) => a.id - b.id)) {
    if (run.id === context.runId) continue;
    const jobs = await github.rest.actions.listJobsForWorkflowRun({ ...repo, run_id: run.id, filter: "latest", per_page: 20 });
    if (jobs.data.jobs.some((j) => j.name === "report" && j.conclusion === "success")) {
      core.info(`今日の報告は済み(run ${run.id})`);
      return core.setOutput("go", "false");
    }
  }
  core.setOutput("go", "true");
}

// ---------- 各環境での確認(結果は items に JSON で出す。github-script は自分の result を上書きするので別名にする。秘密は出さない) ----------

async function ghFetch(token, path) {
  return fetch(`https://api.github.com${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "bantohan-heartbeat" },
  });
}

// Cloudflare のトークンが有効か(利用者のトークンとアカウントのトークンの両方を試す)
async function cfVerify(token, account) {
  const paths = ["/user/tokens/verify", ...(account ? [`/accounts/${account}/tokens/verify`] : [])];
  let last = "";
  for (const p of paths) {
    const res = await fetch(`https://api.cloudflare.com/client/v4${p}`, { headers: { authorization: `Bearer ${token}` } });
    const j = await res.json().catch(() => ({}));
    if (res.ok && j.success && j.result?.status === "active") return { ok: true, expires: j.result.expires_on ?? null };
    last = `HTTP ${res.status} ${j.result?.status ?? ""}`.trim();
  }
  return { ok: false, why: last };
}

// environment: control … App bantohan-control、Jira、Cloudflare 読み取り用トークン
async function probeControl({ core }) {
  const env = process.env;
  const now = Date.now();
  const items = [];
  // App
  if (env.APP_OUTCOME !== "success" || !env.APP_TOKEN) {
    items.push({ name: "App bantohan-control", ok: false, detail: "鍵からトークンを作れない(BANTOHAN_APP_PRIVATE_KEY か App の設置を確認)" });
  } else {
    const res = await ghFetch(env.APP_TOKEN, `/repos/${env.GITHUB_REPOSITORY}`);
    items.push(res.ok ? { name: "App bantohan-control", ok: true, detail: "トークンを作ってリポジトリを読めた" } : { name: "App bantohan-control", ok: false, detail: `リポジトリを読めない(HTTP ${res.status})` });
  }
  // Jira
  try {
    if (!env.JIRA_BASE_URL || !env.JIRA_EMAIL || !env.JIRA_API_TOKEN) throw new Error("JIRA_BASE_URL・JIRA_EMAIL・JIRA_API_TOKEN のどれかが無い");
    const auth = Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString("base64");
    const res = await fetch(`${env.JIRA_BASE_URL.replace(/\/+$/, "")}/rest/api/3/myself`, { headers: { authorization: `Basic ${auth}`, accept: "application/json" } });
    items.push(res.ok ? { name: "Jira", ok: true, detail: "JIRA_API_TOKEN で読めた" } : { name: "Jira", ok: false, detail: `JIRA_API_TOKEN で読めない(HTTP ${res.status})` });
  } catch (e) {
    items.push({ name: "Jira", ok: false, detail: e.message });
  }
  // Cloudflare 読み取り用
  try {
    const v = await cfVerify(env.CF_READ_TOKEN, env.CF_ACCOUNT_ID);
    items.push(v.ok ? { name: "Cloudflare 読み取り用トークン", ok: true, detail: "有効" } : { name: "Cloudflare 読み取り用トークン", ok: false, detail: `無効(${v.why})` });
    if (v.expires) items.push(expiryItem("CF_READ_TOKEN", new Date(v.expires).toISOString(), now));
  } catch (e) {
    items.push({ name: "Cloudflare 読み取り用トークン", ok: false, detail: `確かめられない: ${e.message}` });
  }
  core.setOutput("items", JSON.stringify(items));
}

// environment: codex-request … Dots 用 PAT(BANTOHAN_DOTS_TOKEN)
async function probeDotsToken({ core }) {
  const env = process.env;
  const items = [];
  try {
    const res = await ghFetch(env.DOTS_TOKEN, "/user");
    const j = await res.json().catch(() => ({}));
    const exp = res.headers.get("github-authentication-token-expiration");
    if (!res.ok) items.push({ name: "Dots用PAT", ok: false, detail: `無効(HTTP ${res.status})` });
    else if (env.BANTOHAN_DOTS_LOGIN && j.login !== env.BANTOHAN_DOTS_LOGIN) items.push({ name: "Dots用PAT", ok: false, detail: `持ち主が ${env.BANTOHAN_DOTS_LOGIN} ではない` });
    else items.push({ name: "Dots用PAT", ok: true, detail: "有効" });
    const expAt = parseGhExpiry(exp);
    if (expAt) items.push(expiryItem("BANTOHAN_DOTS_TOKEN", new Date(expAt).toISOString(), Date.now()));
  } catch (e) {
    items.push({ name: "Dots用PAT", ok: false, detail: `確かめられない: ${e.message}` });
  }
  core.setOutput("items", JSON.stringify(items));
}

// ---------- まとめて報告(environment: notify) ----------

async function report({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const now = Date.now();
  const needs = JSON.parse(process.env.NEEDS_JSON || "{}");
  const items = collect(needs, { control: "App・Jira・Cloudflare", claude: "Claude", dots_token: "Dots用PAT" });

  // Dots: 制御用Issueの最後の /bantohan check
  try {
    const issues = await github.rest.issues.listForRepo({ ...repo, labels: "bantohan-control", state: "open", per_page: 5 });
    const ctl = issues.data.find((i) => !i.pull_request);
    if (!ctl) throw new Error("制御用Issue(ラベル bantohan-control)が無い");
    const comments = await github.paginate(github.rest.issues.listComments, { ...repo, issue_number: ctl.number, since: new Date(now - DAY).toISOString(), per_page: 100 });
    const last = comments.filter((c) => c.user?.login === cfg.dotsLogin && c.body.trim() === "/bantohan check").pop();
    const ago = last ? Math.floor((now - Date.parse(last.created_at)) / 60000) : null;
    if (ago === null) items.push({ name: "Dots", ok: false, detail: "24時間 /bantohan check がありません(見回りが止まっている)" });
    else if (ago > 120) items.push({ name: "Dots", ok: false, detail: `最後の /bantohan check が ${Math.floor(ago / 60)}時間${ago % 60}分前` });
    else items.push({ name: "Dots", ok: true, detail: `最後の /bantohan check は ${ago}分前` });
  } catch (e) {
    items.push({ name: "Dots", ok: false, detail: e.message });
  }

  // Codex: 最後の「@codex review」に返事が来たか(新しい依頼はしない)
  try {
    const since = new Date(now - 14 * DAY).toISOString();
    const all = await github.paginate(github.rest.issues.listCommentsForRepo, { ...repo, since, per_page: 100 });
    const req = all.filter((c) => c.user?.login === cfg.dotsLogin && c.body.trim() === "@codex review" && c.html_url.includes("/pull/")).pop();
    if (!req) items.push({ name: "Codex", ok: true, detail: "14日間依頼なし(確かめる機会なし)" });
    else {
      const pr = Number(req.html_url.match(/\/pull\/(\d+)/)[1]);
      const at = Date.parse(req.created_at);
      const reviews = await github.paginate(github.rest.pulls.listReviews, { ...repo, pull_number: pr, per_page: 100 });
      const cmts = all.filter((c) => c.html_url.includes(`/pull/${pr}#`));
      const answered =
        reviews.some((r) => r.user?.login === cfg.codexLogin && Date.parse(r.submitted_at) >= at) ||
        cmts.some((c) => c.user?.login === cfg.codexLogin && Date.parse(c.created_at) >= at);
      if (answered) items.push({ name: "Codex", ok: true, detail: `最後の依頼(PR#${pr})に返事あり` });
      else if (now - at < HOUR) items.push({ name: "Codex", ok: true, detail: `PR#${pr} の返事待ち(依頼から1時間以内)` });
      else items.push({ name: "Codex", ok: false, detail: `PR#${pr} の依頼から1時間以上返事がない(Bantohan Bot の連携を確認)` });
    }
  } catch (e) {
    items.push({ name: "Codex", ok: false, detail: `確かめられない: ${e.message}` });
  }

  // Cloudflare STG
  try {
    const res = await fetch(`${cfg.stgUrl.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(15000) });
    const text = (await res.text()).trim();
    items.push(res.ok && /ok/i.test(text) ? { name: "STG", ok: true, detail: "/health が ok" } : { name: "STG", ok: false, detail: `/health が HTTP ${res.status}` });
  } catch (e) {
    items.push({ name: "STG", ok: false, detail: `/health に届かない: ${e.message}` });
  }

  // GitHub: 公開リポジトリは60日コミットが無いと定期実行が止まる
  try {
    const c = await github.rest.repos.getCommit({ ...repo, ref: "main" });
    const d = Math.floor((now - Date.parse(c.data.commit.committer.date)) / DAY);
    items.push(d >= IDLE_WARN_DAYS ? { name: "GitHub定期実行", ok: false, detail: `mainの最後のコミットから${d}日。60日で定期実行が止まるので何かコミットしてください` } : { name: "GitHub定期実行", ok: true, detail: `mainの最後のコミットから${d}日` });
  } catch (e) {
    items.push({ name: "GitHub定期実行", ok: false, detail: `確かめられない: ${e.message}` });
  }

  // 手で登録した期限(BANTOHAN_TOKEN_EXPIRES)
  const ex = parseExpiries(process.env.BANTOHAN_TOKEN_EXPIRES);
  for (const e of ex.list) items.push(expiryItem(e.name, e.date, now));
  if (ex.bad.length) items.push({ name: "期限の変数", ok: false, detail: `BANTOHAN_TOKEN_EXPIRES の読めない項目: ${ex.bad.join(" / ")}` });
  if (!ex.list.length && !ex.bad.length) items.push({ name: "期限の変数", ok: false, detail: "BANTOHAN_TOKEN_EXPIRES が未登録(Claude・Jiraトークンの期限を予告できない)" });

  // main を守るルール: 守るファイルのマージ(bantohan-protected-merge)の後に戻っていなければ気づけるように
  try {
    const why = await IO.verifyRules(github, repo, cfg, process.env.BANTOHAN_APP_ID);
    items.push(why.length ? { name: "mainのルール", ok: false, detail: why.join(" / ") } : { name: "mainのルール", ok: true, detail: "有効" });
  } catch (e) {
    items.push({ name: "mainのルール", ok: false, detail: `確かめられない: ${e.message}` });
  }

  // 見る役: 使っているときだけ。最後の成功が3時間より古ければ知らせる
  if (process.env.BANTOHAN_EYE) {
    try {
      const r = await github.rest.actions.listWorkflowRuns({ ...repo, workflow_id: "bantohan-eye.yml", status: "success", per_page: 1 });
      const last = r.data.workflow_runs[0];
      const ok = Boolean(last) && now - Date.parse(last.updated_at) <= 3 * HOUR;
      items.push({ name: "見る役", ok, detail: ok ? "3時間以内に成功" : "3時間以上、成功していません" });
    } catch (e) {
      items.push({ name: "見る役", ok: false, detail: `確かめられない: ${e.message}` });
    }
  }

  if (cfg.paused) items.push({ name: "番頭はん", ok: false, detail: "BANTOHAN_PAUSED が true(停止中)" });

  // Slack に届かなかった知らせが Issue に残っていれば知らせる(送り直しと、閉じるのは見張り役)
  let notices = [];
  try {
    notices = await N.openNotices({ github, repo });
  } catch (e) {
    items.push({ name: "Slack", ok: false, detail: `届かなかった知らせがあるか確かめられない: ${e.message}` });
  }
  if (notices.length) items.push({ name: "Slack", ok: false, detail: `届かなかった知らせがあります: ${notices.map((n) => n.html_url).join(" ")}` });

  const text = formatReport(items, now);
  core.summary.addHeading("息してまっか？").addCodeBlock(text);
  await core.summary.write();
  console.log(text);
  // Slack: 届けば生きている。届かなければこのジョブを失敗にして、GitHub のメールで気づけるようにする
  if (!cfg.slackWebhook) throw new Error("SLACK_WEBHOOK_URL が無い");
  try {
    await N.send(cfg.slackWebhook, `[番頭はん] ${text}`, { retry: Boolean(cfg.recovery) });
  } catch (e) {
    await IO.noticeByIssue(cfg, { unknown: Boolean(e.unknown), urgent: false });
    throw new Error(`Slackに送れない(${e.message})`);
  }
}

module.exports = { dayStart, parseExpiries, parseGhExpiry, daysLeft, expiryItem, collect, formatReport, due, probeControl, probeDotsToken, report };
