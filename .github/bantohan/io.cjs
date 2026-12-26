// 番頭はんの外部とのやりとり(GitHub、Cloudflare、Slack、Jira)。
// 守るファイル。actions/github-script の中から require して使う。外部の依存関係は使わない。
"use strict";

const crypto = require("node:crypto");
const R = require("./rules.cjs");
const F = require("./faults.cjs");
const N = require("./notice.cjs");

const LOCK_BRANCH = "bantohan-lock";
const LOCK_FILE = "lock.json";

function cfgFromEnv(env = process.env) {
  return {
    appLogin: env.BANTOHAN_APP_LOGIN || "bantohan-control[bot]",
    appSlug: env.BANTOHAN_APP_SLUG || "bantohan-control",
    dotsLogin: env.BANTOHAN_DOTS_LOGIN || "chiemaru-bantohan",
    ownerLogin: env.BANTOHAN_OWNER_LOGIN || "shin-arita",
    claudeAppLogin: env.BANTOHAN_CLAUDE_APP_LOGIN || "claude[bot]",
    codexLogin: env.BANTOHAN_CODEX_LOGIN || "chatgpt-codex-connector[bot]",
    codexCleanPattern: env.BANTOHAN_CODEX_CLEAN_PATTERN || "",
    paused: String(env.BANTOHAN_PAUSED || "").toLowerCase() === "true",
    stgUrl: env.BANTOHAN_STG_URL || "",
    cfAccount: env.CF_ACCOUNT_ID || "",
    cfScript: env.CF_SCRIPT_NAME || "bantohan-pilot-stg",
    cfReadToken: env.CF_READ_TOKEN || "",
    slackWebhook: env.SLACK_WEBHOOK_URL || "",
    recovery: require("./recovery.cjs").parseMode(env.BANTOHAN_RECOVERY),
  };
}

// 知らせを出す実行用。Slack に送れないときに Issue で知らせるため、GitHub への書き方も持たせる
function cfgFor(github, repo) {
  return { ...cfgFromEnv(), notice: { github, repo } };
}

// ---------- ロック ----------

async function readLock(github, repo) {
  let ref;
  try {
    ref = await github.rest.git.getRef({ ...repo, ref: `heads/${LOCK_BRANCH}` });
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
  const sha = ref.data.object.sha;
  const file = await github.rest.repos.getContent({ ...repo, path: LOCK_FILE, ref: sha });
  const state = JSON.parse(Buffer.from(file.data.content, "base64").toString("utf8"));
  return { sha, state };
}

async function commitState(github, repo, state, parents, summary) {
  const content = JSON.stringify(state, null, 2) + "\n";
  const tree = await github.rest.git.createTree({
    ...repo,
    tree: [{ path: LOCK_FILE, mode: "100644", type: "blob", content }],
  });
  const message = `${summary}\n\n${state.stage} ${state.run_id ?? "-"}`;
  const commit = await github.rest.git.createCommit({ ...repo, message, tree: tree.data.sha, parents });
  return commit.data.sha;
}

// 今読んだ先頭だけを親にした1コミットで、早送りだけの更新(force: false)。負けたら false
async function writeLock(github, repo, lock, nextState, summary, evidence) {
  const state = { ...nextState, evidence, at: new Date().toISOString() };
  const sha = await commitState(github, repo, state, [lock.sha], summary);
  try {
    await github.rest.git.updateRef({ ...repo, ref: `heads/${LOCK_BRANCH}`, sha, force: false });
    return { sha, state };
  } catch (e) {
    if (e.status === 422 || e.status === 409) return null; // 先に誰かが書いた
    throw e;
  }
}

async function createLock(github, repo, state, evidence) {
  const s = { ...state, evidence, at: new Date().toISOString() };
  const sha = await commitState(github, repo, s, [], "bantohan-lock: init");
  await github.rest.git.createRef({ ...repo, ref: `refs/heads/${LOCK_BRANCH}`, sha });
  return { sha, state: s };
}

// 先頭を読み直しながら更新を試す。decide(state) は { next, summary } か null(何もしない)を返す
async function updateLock(github, repo, evidence, decide, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const lock = await readLock(github, repo);
    if (!lock) return { done: false, why: "ロック用ブランチが無い" };
    const d = await decide(structuredClone(lock.state), lock);
    if (!d) return { done: false, why: "条件が合わない", lock };
    const w = await writeLock(github, repo, lock, d.next, d.summary, evidence);
    if (w) return { done: true, lock: w, prev: lock };
  }
  return { done: false, why: "書き込みの競合が続いた" };
}

function evidenceFrom(context, extra = {}) {
  return {
    workflow: context.workflow,
    run_id: context.runId,
    attempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
    job: context.job,
    actor: context.actor,
    ...extra,
  };
}

function thisRun(context) {
  return { id: context.runId, attempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1) };
}

// ---------- 通知 ----------

async function notify(cfg, text, { urgent = false } = {}) {
  const body = { text: `${urgent ? ":rotating_light: 【緊急】" : ""}[番頭はん] ${text}` };
  console.log(`notify: ${body.text}`);
  if (!cfg.slackWebhook) return;
  try {
    await N.send(cfg.slackWebhook, body.text, { retry: Boolean(cfg.recovery) });
    console.log("notify: 届いた");
  } catch (e) {
    console.log(`Slack通知に失敗: ${e.message}`);
    await noticeByIssue(cfg, { unknown: Boolean(e.unknown), urgent });
  }
}

// Slack に送れなかったことを Issue に残す。失敗しても、本体の処理は止めない
async function noticeByIssue(cfg, { unknown, urgent }, env = process.env) {
  if (!cfg.recovery || !cfg.notice) return;
  const url = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : "";
  try {
    await N.post(cfg.notice, cfg.ownerLogin, { from: env.GITHUB_WORKFLOW || "番頭はん", url, unknown, urgent });
  } catch (e) {
    console.log(`Issue での知らせにも失敗: ${e.message}`);
  }
}

async function issueComment(github, repo, issue, text) {
  if (!issue) return;
  await github.rest.issues.createComment({ ...repo, issue_number: issue, body: text });
}

// run が終わったら実行記録の Issue を閉じる。閉じられなくても run の結果は変えない(記録の後片付けなので)
async function closeRunIssue(github, repo, issue, reason) {
  if (!issue) return;
  try {
    await github.rest.issues.update({ ...repo, issue_number: issue, state: "closed", state_reason: reason === "accepted" ? "completed" : "not_planned" });
  } catch (e) {
    console.log(`実行記録の Issue #${issue} を閉じられませんでした: ${e.message}`);
  }
}

// ---------- ワークフローの起動と実行 ----------

async function dispatch(github, repo, workflowFile, inputs) {
  await github.rest.actions.createWorkflowDispatch({ ...repo, workflow_id: workflowFile, ref: "main", inputs });
}

async function listRuns(github, repo, workflowFile, params = {}) {
  const r = await github.rest.actions.listWorkflowRuns({ ...repo, workflow_id: workflowFile, per_page: 50, ...params });
  return r.data.workflow_runs;
}

// Claude の実装・修正が動いている(か、起動直後で一覧に出る前)かどうか。
// 命令の実行(bantohan-command)は STARTED を書いてから bantohan-claude を起動するので、両方を見る。
// 起動要求から実行が一覧に出るまでの遅れに備え、命令の実行の完了から graceMs の間も動いているとみなす。
async function claudeBusy(github, repo, { runId = null, includeCommand = true, graceMs = 3 * 60 * 1000 } = {}) {
  const mine = (r) => !runId || (r.display_title ?? r.name ?? "").includes(runId);
  const claude = (await listRuns(github, repo, "bantohan-claude.yml")).filter(mine);
  if (claude.some((r) => r.status !== "completed")) return true;
  if (!includeCommand) return false;
  const command = await listRuns(github, repo, "bantohan-command.yml");
  if (command.some((r) => r.status !== "completed")) return true;
  const lastCommand = command.map((r) => Date.parse(r.updated_at)).filter(Number.isFinite).sort((a, b) => b - a)[0];
  return Boolean(lastCommand && Date.now() - lastCommand < graceMs);
}

async function runJobs(github, repo, runId, attempt) {
  const r = await github.rest.actions.listJobsForWorkflowRunAttempt({ ...repo, run_id: runId, attempt_number: attempt, per_page: 100 });
  return r.data.jobs;
}

// ---------- PR ----------

async function findRunPRs(github, repo, runId) {
  const all = await github.paginate(github.rest.pulls.list, { ...repo, state: "all", per_page: 100 });
  const related = all.filter((p) => (p.title ?? "").includes(runId) || p.head?.ref === `bantohan/${runId}`);
  return related;
}

function isLegitPR(pr, runId, cfg, repo) {
  return (
    pr.user?.login === cfg.claudeAppLogin &&
    pr.head?.ref === `bantohan/${runId}` &&
    pr.head?.repo?.full_name === `${repo.owner}/${repo.repo}` &&
    pr.base?.ref === "main" &&
    (pr.title ?? "").startsWith(`[${runId}] `)
  );
}

// ---------- Cloudflare(読み取り。書き込みは bantohan-deploy の stg ジョブだけ) ----------

async function cf(cfg, token, path, init = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${cfg.cfAccount}/workers/scripts/${cfg.cfScript}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    const err = new Error(`Cloudflare API ${path}: HTTP ${res.status} ${JSON.stringify(json.errors ?? [])}`);
    err.status = res.status;
    throw err;
  }
  return json.result;
}

// 稼働中のデプロイ(一覧の先頭)と、直近の履歴
async function cfDeployments(cfg, token = cfg.cfReadToken) {
  const r = await cf(cfg, token, "/deployments");
  const list = r.deployments ?? [];
  return { active: list[0] ?? null, history: list };
}

async function cfVersion(cfg, versionId, token = cfg.cfReadToken) {
  return cf(cfg, token, `/versions/${versionId}`);
}

// ---------- 判定に使うGitHubの一次情報 ----------

// test の実行と成果物 tested-sha を照合する(合格の条件3)
async function verifyTested(github, repo, prNumber, headSha, { runId = null, issue = null, faultList } = {}) {
  const runs = await listRuns(github, repo, "test.yml", { event: "pull_request", head_sha: headSha });
  const why = [];
  // 試験用の仕掛け(V-32): この判定の間ずっと、別の実行の成果物にすり替える(1回の判定だけ)
  // test がすべて終わってから使う(実行中の判定で目印を使い切らないように)
  let otherRun = null;
  if (runId && runs.length && runs.every((x) => x.status === "completed") && (await F.fakeOnce(github, repo, issue, runId, "tested-artifacts", faultList ? { list: faultList } : undefined))) {
    const ids = new Set(runs.map((x) => x.id));
    otherRun = (await listRuns(github, repo, "test.yml", { event: "pull_request", status: "success" })).find((x) => !ids.has(x.id)) ?? null;
    if (!otherRun) return { ok: false, why: ["試験用の仕掛け: すり替える別の実行が見つからない"] };
  }
  for (const run of runs) {
    if (!run.path?.endsWith(".github/workflows/test.yml")) continue;
    if (!(run.pull_requests ?? []).some((p) => p.number === prNumber)) continue;
    const latest = await github.rest.actions.getWorkflowRun({ ...repo, run_id: run.id });
    const attempt = latest.data.run_attempt;
    if (latest.data.status !== "completed") return { ok: false, pending: true, why: ["test が実行中"] };
    if (latest.data.conclusion !== "success") return { ok: false, why: [`test の結論 ${latest.data.conclusion}`] };
    const arts = await github.rest.actions.listWorkflowRunArtifacts({ ...repo, run_id: otherRun?.id ?? run.id, per_page: 100 });
    const parsed = arts.data.artifacts.map((a) => ({ a, p: R.parseTestedShaName(a.name) })).filter((x) => x.p);
    const mine = parsed.filter((x) => x.p.attempt === attempt && x.a.workflow_run?.id === run.id);
    if (mine.length !== 1) {
      why.push(`実行 ${run.id} の試行 ${attempt} に tested-sha が ${mine.length} 件`);
      continue;
    }
    const t = mine[0].p;
    if (t.pr === prNumber && t.eventHead === headSha && t.checkedOut === headSha) {
      return { ok: true, testRun: { id: run.id, attempt, head_sha_reported: run.head_sha } };
    }
    why.push(`tested-sha が一致しない(PR ${t.pr}, ${t.eventHead.slice(0, 7)}, ${t.checkedOut.slice(0, 7)})`);
  }
  return { ok: false, pending: why.length === 0, why: why.length ? why : ["test の結果がまだ無い"] };
}

// Codex のレビュー(合格の条件5・6)
// Codex の結果は2つの形で来る: (a) HEADに対する APPROVED のレビュー、(b) Codex の要約コメントに埋め込まれた
// codex-review-state(HEADのSHA・completed・未解決の指摘なし)。指摘があるときは COMMENTED のレビューと行コメントが付く。
function parseCodexState(body) {
  const text = String(body ?? "").replace(/&#123;/g, "{").replace(/&#125;/g, "}");
  const m = text.match(/<!--\s*codex-review-state:v1\s+(\{[\s\S]*?\})\s*-->/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]).code_review ?? null;
  } catch {
    return null;
  }
}

// Codex が利用枠の上限で断ったか: いちばん新しい「@codex review」の依頼より後に、Codex が「usage limits」の一言を書いていれば上限
function codexLimited(comments, codexLogin) {
  const t = (c) => Date.parse(c.created_at);
  const req = comments.filter((c) => /^\s*@codex review\b/.test(String(c.body ?? ""))).pop();
  const lim = comments.filter((c) => c.user?.login === codexLogin && /usage limits/i.test(String(c.body ?? ""))).pop();
  return Boolean(req && lim && t(lim) >= t(req));
}

// requestedFor: ロックの codex_requested_for。上限の判定は、今の HEAD に依頼済みのときだけ行う
// (HEAD が変わった直後に前の HEAD への上限の返事が残っていても、新しい HEAD の依頼を止めないため)
async function verifyCodex(github, repo, prNumber, headSha, cfg, requestedFor = null) {
  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...repo, pull_number: prNumber, per_page: 100 });
  const codex = reviews.filter((r) => r.user?.login === cfg.codexLogin && r.commit_id === headSha);
  const comments = await github.paginate(github.rest.issues.listComments, { ...repo, issue_number: prNumber, per_page: 100 });
  const states = comments.filter((c) => c.user?.login === cfg.codexLogin).map((c) => parseCodexState(c.body)).filter(Boolean);
  const st = states.filter((x) => x.commit_sha === headSha).pop() ?? null;
  const last = codex[codex.length - 1];
  const approved = last && (last.state === "APPROVED" || (cfg.codexCleanPattern && new RegExp(cfg.codexCleanPattern).test(last.body ?? "")));
  if (!approved) {
    if (requestedFor === headSha && (!st || st.status !== "completed") && codexLimited(comments, cfg.codexLogin)) {
      return { ok: false, pending: true, limited: true, why: ["Codexが利用枠の上限でレビューを断った"] };
    }
    if (!st) return { ok: false, pending: true, missing: true, why: ["HEADに対するCodexのレビューがまだ無い"] };
    if (st.status !== "completed") return { ok: false, pending: true, why: ["HEADに対するCodexのレビューが実行中"] };
  }
  const clean = approved || (st.has_unresolved_findings === false && st.has_any_findings !== null);
  const q = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){nodes{isResolved isOutdated resolvedBy{login} comments(first:1){nodes{author{login}}}}}}}}`;
  const g = await github.graphql(q, { o: repo.owner, r: repo.repo, n: prNumber });
  const threads = g.repository.pullRequest.reviewThreads.nodes;
  const codexBare = cfg.codexLogin.replace(/\[bot\]$/, "");
  const bad = threads.filter((t) => {
    const author = t.comments.nodes[0]?.author?.login;
    if (author !== codexBare && author !== cfg.codexLogin) return false;
    const by = t.resolvedBy?.login;
    if (t.isResolved && (by === codexBare || by === cfg.codexLogin || by === cfg.ownerLogin)) return false;
    // HEADに対するCodexの再レビューが「未解決の指摘なし」なら、前の指摘のスレッドは片付いたとみなす
    // (Claude はスレッドを解決できない。修正後も行が変わらずに outdated にならないスレッドがある: PR #20 で確認)
    if (st?.commit_sha === headSha && st.has_unresolved_findings === false && st.has_any_findings !== null) return false;
    return true;
  });
  const why = [];
  if (!clean) why.push("Codexのレビューが「指摘なし」の形ではない");
  if (bad.length) why.push(`未解決か、決められた人以外が解決したCodexのスレッドが ${bad.length} 件`);
  return { ok: why.length === 0, why };
}

async function treeSha(github, repo, commitSha, dir) {
  const c = await github.rest.git.getCommit({ ...repo, commit_sha: commitSha });
  const t = await github.rest.git.getTree({ ...repo, tree_sha: c.data.tree.sha });
  return t.data.tree.find((e) => e.path === dir && e.type === "tree")?.sha ?? null;
}

async function acceptanceFiles(github, repo, ref) {
  try {
    const r = await github.rest.repos.getContent({ ...repo, path: "test/acceptance", ref });
    const out = [];
    for (const f of r.data.filter((x) => x.type === "file").slice(0, 50)) {
      const c = await github.rest.repos.getContent({ ...repo, path: f.path, ref });
      out.push({ path: f.path, content: Buffer.from(c.data.content, "base64").toString("utf8") });
    }
    return out;
  } catch (e) {
    if (e.status === 404) return [];
    throw e;
  }
}

// ルールセットがmainに効いているか(公開リポジトリでは読み取り権限で読める)
async function verifyRules(github, repo, cfg, appId) {
  const r = await github.rest.repos.getBranchRules({ ...repo, branch: "main", per_page: 100 });
  const rules = r.data;
  const has = (t) => rules.some((x) => x.type === t);
  const why = [];
  if (!has("pull_request")) why.push("PR経由の規則が無い");
  if (!has("non_fast_forward")) why.push("強制pushの禁止が無い");
  if (!has("deletion")) why.push("削除の禁止が無い");
  if (!has("update")) why.push("更新者の制限が無い");
  const sc = rules.find((x) => x.type === "required_status_checks");
  const checks = sc?.parameters?.required_status_checks ?? [];
  if (!(checks.length === 1 && checks[0].context === "bantohan-gate" && String(checks[0].integration_id) === String(appId))) {
    why.push("必須チェックが bantohan-gate(送り元 bantohan-control)の1つだけになっていない");
  }
  if (!sc?.parameters?.strict_required_status_checks_policy) why.push("「マージ前に最新にする」が無効");
  const pr = rules.find((x) => x.type === "pull_request");
  if (pr && pr.parameters?.required_approving_review_count !== 0) why.push("必要な承認が0件ではない");
  return why;
}

// 返り値: 直前の bantohan-gate と状態か説明が変わったら true(Slack の知らせを同じ内容で繰り返さないため)
async function setGate(github, repo, sha, state, description) {
  const desc = String(description).slice(0, 139);
  let changed = true;
  try {
    const list = (await github.rest.repos.listCommitStatusesForRef({ ...repo, ref: sha, per_page: 100 })).data;
    const prev = list.find((x) => x.context === "bantohan-gate");
    changed = !prev || prev.state !== state || (prev.description ?? "") !== desc;
  } catch {
    changed = true;
  }
  await github.rest.repos.createCommitStatus({ ...repo, sha, state, context: "bantohan-gate", description: desc });
  return changed;
}

function sha256_16(s) {
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
}

module.exports = {
  LOCK_BRANCH,
  cfgFromEnv,
  cfgFor,
  readLock,
  writeLock,
  createLock,
  updateLock,
  evidenceFrom,
  thisRun,
  notify,
  noticeByIssue,
  issueComment,
  closeRunIssue,
  dispatch,
  listRuns,
  claudeBusy,
  runJobs,
  findRunPRs,
  isLegitPR,
  cf,
  cfDeployments,
  cfVersion,
  verifyTested,
  verifyCodex,
  codexLimited,
  treeSha,
  acceptanceFiles,
  verifyRules,
  setGate,
  parseCodexState,
  sha256_16,
};
