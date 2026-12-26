// 番頭はんの判定ルール(外部とやりとりしない純粋な関数だけ)。
// 守るファイル。PRからは変更できず、変更は管理者の手作業(設計書「守るファイルと運転スイッチ」)。
"use strict";

const STAGES = ["FREE", "STARTED", "PR_OPEN", "MERGED", "DEPLOYING", "DEPLOYED", "BLOCKED"];
const LIMITS = {
  implementRetry: 1,
  fixRounds: 2,
  deployRetry: 1,
  signoffRetry: 2,
  diffFiles: 20,
  diffLines: 500,
  gateWaitMinutes: 30,
  updateBranch: 3,
};
const PROTECTED = [/^\.github\//, /^CLAUDE\.md$/, /^wrangler\.toml$/];

const RE = {
  sha: /^[0-9a-f]{40}$/,
  runId: /^[A-Z][A-Z0-9]{0,9}-[1-9][0-9]{0,5}-r[1-9][0-9]{0,2}$/,
  jiraKey: /^[A-Z][A-Z0-9]{0,9}-[1-9][0-9]{0,5}$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  deploymentId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
};

function initialState(accepted) {
  return {
    v: 1,
    stage: "FREE",
    blocked_from: null,
    run_id: null,
    jira: null,
    criteria: [],
    issue: null,
    pr: null,
    head_sha: null,
    merge_sha: null,
    candidate: null,
    accepted: accepted ?? null,
    deploy_run: null,
    deployed: null,
    restore_pending: null,
    restore_run: null,
    signoff_run: null,
    counts: { implement_retry: 0, fix: 0, deploy_retry: 0, signoff_retry: 0, update_branch: 0, start_seq: {} },
    gate_wait_since: null,
    gate_wait_head: null,
    codex_requested_for: null,
    codex_backup_for: null,
    codex_retry_for: null,
    fix_requested_for: null,
    fix_redo_for: null,
    redo_at: null,
    reason: null,
    last_run_id: null,
    evidence: null,
    at: null,
  };
}

// 番頭run ID: <Jiraキー>-r<そのキーで何回目か>
function nextRunId(state, jiraKey) {
  const seq = (state.counts.start_seq?.[jiraKey] ?? 0) + 1;
  return { runId: `${jiraKey}-r${seq}`, seq };
}

// 命令コメントの解析。合わなければ null(何もしない)。本文はシェルに渡さない。
// where: "issue" | "pr"
function parseCommand(body, author, where, cfg) {
  if (typeof body !== "string") return null;
  const line = body.trim();
  if (line.includes("\n")) return null; // 1行だけを命令として扱う
  const dots = author === cfg.dotsLogin;
  const shin = author === cfg.ownerLogin;
  let m;
  if ((m = line.match(/^\/bantohan start ([A-Z][A-Z0-9]{0,9}-[1-9][0-9]{0,5})$/))) {
    if (!dots || where !== "issue") return null;
    return { cmd: "start", jira: m[1] };
  }
  if ((m = line.match(/^\/bantohan retry (\S+) (implement|deploy|signoff)$/))) {
    if (!dots || where !== "issue" || !RE.runId.test(m[1])) return null;
    return { cmd: "retry", runId: m[1], what: m[2] };
  }
  if ((m = line.match(/^\/bantohan fix (\S+) round=([12])$/))) {
    if (!dots || where !== "pr" || !RE.runId.test(m[1])) return null;
    return { cmd: "fix", runId: m[1], round: Number(m[2]) };
  }
  if (line === "/bantohan check") {
    if ((!dots && !shin) || where !== "issue") return null;
    return { cmd: "check" };
  }
  if ((m = line.match(/^\/bantohan release (\S+)(?: (abandon|confirm-unknown))?$/))) {
    if (!shin || where !== "issue" || !RE.runId.test(m[1])) return null;
    return { cmd: "release", runId: m[1], mode: m[2] ?? "abandon" };
  }
  // 止めるのは安全なので Dots・Shin のどちらでも。理由は任意(1行、Slack に出す)
  if ((m = line.match(/^\/bantohan pause(?: (.{1,100}))?$/))) {
    if ((!dots && !shin) || where !== "issue") return null;
    return { cmd: "pause", reason: m[1] ?? "" };
  }
  // 再開の依頼。動かし始めるのは Shin の承認(Environment protected-merge)を通ったときだけ
  if (line === "/bantohan resume") {
    if ((!dots && !shin) || where !== "issue") return null;
    return { cmd: "resume" };
  }
  if (line === "/bantohan init") {
    // 準備のときだけ。ロック用ブランチがまだ無いときに、Shinが置いた初期版を accepted として登録する
    if (!shin || where !== "issue") return null;
    return { cmd: "init" };
  }
  return null;
}

// 60日動きがないと GitHub が定期実行のワークフローを止める(disabled_inactivity)。番頭はんのものだけ有効に戻す。
// 人が手で止めたもの(disabled_manually)には触らない
function inactiveWorkflows(workflows) {
  return (workflows ?? [])
    .filter((w) => w.state === "disabled_inactivity" && /^\.github\/workflows\/(bantohan-[a-z-]+|test)\.yml$/.test(w.path ?? ""))
    .map((w) => ({ id: w.id, file: w.path.replace(/^\.github\/workflows\//, "") }));
}

// 共通の判定順序(設計書 R9-04)。
// op: { kind, runId, runRef?: {field, id, attempt}, restore?: bool, allowedWhilePaused?: bool,
//       stages?: [..], allowWithRestorePending?: bool }
// 返り値: { ok: true } または { ok: false, step, why }
function checkOrder(state, op, paused) {
  // 1. 持ち主と実行ID
  if (op.runId !== undefined && state.run_id !== op.runId) {
    return { ok: false, step: 1, why: `run ID が違う(記録 ${state.run_id}、入力 ${op.runId})` };
  }
  if (op.runRef) {
    const rec = state[op.runRef.field];
    if (!rec || rec.id !== op.runRef.id || rec.attempt !== op.runRef.attempt) {
      return { ok: false, step: 1, why: `${op.runRef.field} がこの実行ではない` };
    }
  }
  // 2. 戻す予定
  if (state.restore_pending && !op.restore && !op.allowWithRestorePending) {
    return { ok: false, step: 2, why: "restore_pending がある" };
  }
  // 3. 戻す実行
  if (op.restore && op.restoreRunMustBe) {
    const r = state.restore_run;
    if (!r || r.id !== op.restoreRunMustBe.id || r.attempt !== op.restoreRunMustBe.attempt) {
      return { ok: false, step: 3, why: "restore_run がこの実行ではない" };
    }
  }
  // 4. 運転スイッチ
  if (paused && !op.allowedWhilePaused) {
    return { ok: false, step: 4, why: "BANTOHAN_PAUSED が true" };
  }
  // 5. 段階
  if (op.stages && !op.stages.includes(state.stage)) {
    return { ok: false, step: 5, why: `段階が ${state.stage}(必要: ${op.stages.join("/")})` };
  }
  return { ok: true };
}

function isProtectedPath(path) {
  return PROTECTED.some((re) => re.test(path));
}

// PRの変更ファイル一覧(GitHub API の pulls.listFiles の形)から、守るファイル・テスト弱体化・差分上限を判定
function checkDiff(files, criteria, acceptanceFilesAtHead) {
  const problems = [];
  const prot = files.filter((f) => isProtectedPath(f.filename) || (f.previous_filename && isProtectedPath(f.previous_filename)));
  if (prot.length) problems.push(`守るファイルの変更: ${prot.map((f) => f.filename).join(", ")}`);

  const lines = files.reduce((n, f) => n + (f.additions ?? 0) + (f.deletions ?? 0), 0);
  if (files.length > LIMITS.diffFiles) problems.push(`変更ファイル数 ${files.length} が上限 ${LIMITS.diffFiles} を超えた`);
  if (lines > LIMITS.diffLines) problems.push(`変更行数 ${lines} が上限 ${LIMITS.diffLines} を超えた`);

  for (const f of files) {
    const isTest = /^test\//.test(f.filename) || /\.test\.[cm]?js$/.test(f.filename);
    if (!isTest) continue;
    if (f.status === "removed") problems.push(`テストファイルの削除: ${f.filename}`);
    if (f.status === "renamed" && !/^test\//.test(f.filename)) problems.push(`テストを test/ の外へ移動: ${f.filename}`);
    const added = (f.patch ?? "").split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
    if (added.some((l) => /\.(skip|only|todo)\s*\(|\{\s*(skip|only|todo)\s*:\s*true/.test(l))) {
      problems.push(`テストの無効化(skip/only/todo)の追加: ${f.filename}`);
    }
    if (f.patch === undefined && f.changes > 0) problems.push(`差分が大きすぎて確認できない: ${f.filename}`);
  }

  // 受け入れ条件ごとのテスト(AC-N)が、HEADの test/acceptance/ にあるか
  for (const c of criteria) {
    const tag = `AC-${c.n}`;
    const found = acceptanceFilesAtHead.some((a) => a.path.includes(tag) || a.content.includes(tag));
    if (!found) problems.push(`受け入れ条件 ${c.n} のテスト(${tag})が無い`);
  }
  return problems;
}

// 受け入れテストの件数(test( の数)が減っていないか。base/head はファイル内容の配列
function countAcceptanceTests(contents) {
  return contents.reduce((n, c) => n + (c.match(/\btest\s*\(/g) ?? []).length, 0);
}

// 成果物名: tested-sha.<PR番号>.<イベントのHEAD>.<取り出したSHA>.<試行回数>
function parseTestedShaName(name) {
  const m = /^tested-sha\.([1-9][0-9]{0,6})\.([0-9a-f]{40})\.([0-9a-f]{40})\.([1-9][0-9]{0,2})$/.exec(name ?? "");
  if (!m) return null;
  return { pr: Number(m[1]), eventHead: m[2], checkedOut: m[3], attempt: Number(m[4]) };
}

// 成果物名: e2e-result.<試行回数>.<STGのURLのSHA-256先頭16桁>.<バージョンID>.<マージSHA>
function parseE2eName(name) {
  const m = /^e2e-result\.([1-9][0-9]{0,2})\.([0-9a-f]{16})\.([0-9a-f-]{36})\.([0-9a-f]{40})$/.exec(name ?? "");
  if (!m || !RE.uuid.test(m[3])) return null;
  return { attempt: Number(m[1]), urlHash: m[2], versionId: m[3], mergeSha: m[4] };
}

// Cloudflare のデプロイ1件が「バージョン v を100%配信」か
function deploysOnly(deployment, versionId) {
  const vs = deployment?.versions ?? [];
  return vs.length === 1 && vs[0].version_id === versionId && vs[0].percentage === 100;
}

// 版の注記(wrangler deploy --tag <run ID> --message "bantohan run=<run ID> sha=<SHA>")
function annotationFor(runId, mergeSha) {
  return { tag: runId, message: `bantohan run=${runId} sha=${mergeSha}` };
}
function parseAnnotation(version) {
  const a = version?.annotations ?? version?.metadata?.annotations ?? {};
  const m = /^bantohan run=(\S+) sha=([0-9a-f]{40})$/.exec(a["workers/message"] ?? "");
  if (!m) return null;
  if (a["workers/tag"] !== undefined && a["workers/tag"] !== m[1]) return null;
  return { runId: m[1], mergeSha: m[2] };
}

// 成否不明の原則: 前の実行のジョブと手順から分類する(設計書 R9-02)
// job: GitHub API の jobs.listJobsForWorkflowRunAttempt の1件(STGジョブ)。無ければ null
// 返り値: "not-started" | "checked-only" | "finished" | "unknown" | "running"
function classifyWrite(job, writeStepName, resultStepName) {
  if (!job) return "not-started";
  if (job.status !== "completed") return job.status === "queued" ? "not-started" : "running";
  const steps = job.steps ?? [];
  const write = steps.find((s) => s.name === writeStepName);
  if (!write || write.status !== "completed" || write.conclusion === "skipped") {
    return write && write.status === "in_progress" ? "unknown" : "checked-only";
  }
  const result = steps.find((s) => s.name === resultStepName);
  if (result && result.status === "completed" && result.conclusion === "success") return "finished";
  return "unknown";
}

// 有効な承認依頼の判定(設計書 R8-05)
function validSignoff(state, run, cfg) {
  const why = [];
  if (!run) return ["実行が無い"];
  if (!String(run.path ?? "").endsWith(".github/workflows/bantohan-signoff.yml")) why.push("bantohan-signoff の実行ではない");
  if (run.event !== "workflow_dispatch") why.push("workflow_dispatch ではない");
  if ((run.triggering_actor?.login ?? run.actor?.login) !== cfg.appLogin) why.push("起動したのが bantohan-control ではない");
  if (!state.signoff_run || state.signoff_run.id !== run.id) why.push("signoff_run と一致しない");
  if (state.stage !== "DEPLOYED") why.push(`段階が ${state.stage}`);
  if (state.restore_pending) why.push("restore_pending がある");
  if (!state.candidate) why.push("candidate が無い");
  return why;
}

// 再実行(run_attempt 2 以降)では承認履歴の API が空を返す(12/26 AIBAGAN-50 の実機で確認)。
// そのときだけ、/bantohan retry が再実行の前に確かめてロックに控えた OK を使う。同じ実行・同じ候補の控えに限る
function approvalsWithRecord(approvals, state, run) {
  const list = approvals ?? [];
  const ok = state.signoff_run?.ok;
  if (list.length || !(run.run_attempt > 1) || !ok) return list;
  if (state.signoff_run.id !== run.id || !ok.version_id || ok.version_id !== state.candidate?.version_id) return list;
  return [{ environments: [{ name: "stg-signoff" }], state: "approved", user: { login: ok.by } }];
}

// 承認履歴(GET /actions/runs/{id}/approvals)から stg-signoff の審査を1つに決める
function judgeApprovals(approvals, run, cfg) {
  const forEnv = (approvals ?? []).filter((a) => (a.environments ?? []).some((e) => e.name === "stg-signoff"));
  const other = (approvals ?? []).filter((a) => !forEnv.includes(a));
  if (other.length) return { kind: "undecidable", why: "stg-signoff 以外の審査がある" };
  if (forEnv.length > 1) return { kind: "undecidable", why: "審査が2件以上" };
  if (forEnv.length === 1) {
    const a = forEnv[0];
    if (a.user?.login !== cfg.ownerLogin) return { kind: "undecidable", why: "審査した人が有田さんではない" };
    if (a.state === "rejected") {
      return run.conclusion === "failure" ? { kind: "rejected" } : { kind: "undecidable", why: "却下なのに実行が失敗していない" };
    }
    if (a.state === "approved") return { kind: "approved" };
    return { kind: "undecidable", why: `審査の状態 ${a.state}` };
  }
  if (["cancelled", "timed_out", "failure", "skipped", "stale", "startup_failure"].includes(run.conclusion)) {
    return { kind: "cancelled-or-timeout" };
  }
  return { kind: "undecidable", why: `審査0件で結論 ${run.conclusion}` };
}

// Jira の説明文から受け入れ条件を取り出す。「受け入れ条件」の見出しの後の番号付き行
function parseCriteria(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const start = lines.findIndex((l) => /受け入れ条件|Acceptance Criteria/i.test(l));
  if (start < 0) return [];
  const out = [];
  for (const l of lines.slice(start + 1)) {
    const m = /^\s*(?:AC-)?([1-9][0-9]?)[.)．、:]\s*(.+)$/.exec(l);
    if (m) out.push({ n: Number(m[1]), text: m[2].trim().slice(0, 300) });
    else if (out.length && /^\s*$/.test(l)) continue;
    else if (out.length && /^\s*#|^\S.*[:：]\s*$/.test(l)) break;
  }
  return out.slice(0, 20);
}

// Jira の説明文(renderedFields の HTML)から受け入れ条件を取り出す。
// 番号付きリストは HTML では番号が消えるので、見出しの後の最初のリストの「外側の項目」に順に番号を振る(リストがあればこれを優先)。
// 項目の中の段落や入れ子のリストは、その項目の文につなぐ。リストの後の段落(注記など)は条件に数えない。
function criteriaFromHtml(html) {
  const decode = (s) =>
    s.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  const tokens = String(html ?? "").match(/<[^>]*>|[^<]+/g) ?? [];
  const BLOCK = /^<\/?(p|h\d|li|ol|ul|div|br)\b/i;
  const H_OPEN = /^<h\d\b/i;
  const HMARK = "\u0003"; // 見出しの行の印(リストの無い形で、次の見出しで止めるため)
  // 文の中の改行は空白にする(リンクなどの HTML の改行で行を分けない)。<pre> の中だけは改行を残す
  let inPre = false;
  const blockText = tokens
    .map((t) => {
      if (!t.startsWith("<")) return inPre ? decode(t) : decode(t).replace(/\s+/g, " ");
      if (/^<pre\b/i.test(t)) inPre = true;
      if (/^<\/pre\b/i.test(t)) inPre = false;
      return H_OPEN.test(t) ? `\n${HMARK}` : BLOCK.test(t) || /^<\/?pre\b/i.test(t) ? "\n" : "";
    })
    .join("");
  const HEAD = /受け入れ条件|Acceptance Criteria/i;
  const items = [];
  let seen = false;
  let depth = 0;
  for (const t of tokens) {
    if (!seen) {
      if (!t.startsWith("<") && HEAD.test(decode(t))) seen = true;
      continue;
    }
    if (!t.startsWith("<")) {
      if (depth > 0 && items.length) items[items.length - 1] += decode(t);
      continue;
    }
    const m = /^<(\/?)(ol|ul|li)\b/i.exec(t);
    if (!m) {
      if (depth === 0 && H_OPEN.test(t)) break; // 次の節に入ったら探さない
      if (depth > 0 && items.length && BLOCK.test(t)) items[items.length - 1] += " ";
      continue;
    }
    const close = m[1] === "/";
    if (m[2].toLowerCase() !== "li") {
      depth += close ? -1 : 1;
      if (depth <= 0 && items.length) break;
      depth = Math.max(depth, 0);
      continue;
    }
    if (!close && depth === 1) items.push("");
    else if (depth > 0 && items.length) items[items.length - 1] += " ";
  }
  const picked = items.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (picked.length) return picked.slice(0, 20).map((s, n) => ({ n: n + 1, text: s.slice(0, 300) }));
  // リストが無いときだけ、番号を手で書いた段落を読む
  const numbered = parseCriteria(blockText.replaceAll(HMARK, ""));
  if (numbered.length) return numbered;
  const lines = blockText.split("\n").map((l) => l.trim()).filter((l) => l && l !== HMARK);
  const idx = lines.findIndex((l) => HEAD.test(l));
  if (idx < 0) return [];
  const rest = lines.slice(idx + 1);
  const end = rest.findIndex((l) => l.startsWith(HMARK));
  return (end < 0 ? rest : rest.slice(0, end)).slice(0, 20).map((s, n) => ({ n: n + 1, text: s.slice(0, 300) }));
}

// 止まった実行の自動の後始末(Shin 決定 12/17「安全なときだけ自動」)
// 成否不明・STGの状態が分からない・想定外の版のときは自動にせず、Shin の release を待つ
const AUTO_RELEASE_WAIT_MS = 10 * 60 * 1000;
function isUnknownReason(reason) {
  return /unknown|成否が不明|取得できない|想定外/.test(String(reason ?? ""));
}
// 同じ止まり方を見分ける印。retry で回数が増えると、次に止まったときは別の印になる
function blockedKey(s) {
  const c = s.counts ?? {};
  return [s.run_id, s.blocked_from, s.reason, c.implement_retry ?? 0, c.deploy_retry ?? 0, c.signoff_retry ?? 0, c.fix ?? 0].join("|");
}
// 自動の後始末をしてよいか。STG と動いている実行は呼び出し側が確かめて渡す
function autoReleaseCheck(s, { paused, now, stgIsAccepted, busy, lastRunDoneAt }) {
  const why = [];
  if (s.stage !== "BLOCKED") why.push("BLOCKED ではない");
  if (paused) why.push("BANTOHAN_PAUSED が true");
  if (s.restore_pending) why.push("戻す予定がある");
  if (isUnknownReason(s.reason)) why.push("成否不明など有田さんの判断が要る止まり方");
  if (!s.blocked_seen || s.blocked_seen.key !== blockedKey(s)) why.push("止まった時刻が未記録");
  else if (now - Date.parse(s.blocked_seen.at) < AUTO_RELEASE_WAIT_MS) why.push("止まってから10分たっていない");
  if (busy) why.push("動いている実行がある");
  if (lastRunDoneAt && now - lastRunDoneAt < AUTO_RELEASE_WAIT_MS) why.push("最後の実行の完了から10分たっていない");
  if (stgIsAccepted !== true) why.push("STGが確認済みの版だけを配信していると確かめられない");
  return why;
}

// Claude のジョブが、自動でやり直してよい落ち方か。job: GitHub API のジョブ1件(無ければ null)。
// 始める前の確認(CLAUDE_GUARD_STEP)で止まったのは守りなので、やり直さない。取り消し・時間切れ・手順の記録が無いときもやり直さない
const CLAUDE_GUARD_STEP = "始めてよいか確かめる";
function claudeCrashed(job) {
  if (job?.status !== "completed" || job.conclusion !== "failure") return false;
  const guard = (job.steps ?? []).find((x) => x.name === CLAUDE_GUARD_STEP);
  return Boolean(guard && ["success", "skipped"].includes(guard.conclusion));
}

// Codex に頼み直してよいか: 返事が何も無いまま待ち時間を過ぎ、残りの待ちが Codex だけで、この HEAD でまだ頼み直していないとき。
// Codex が「実行中」と返しているときと、利用枠の上限のときは頼み直さない
function codexSilent(s, j, paused) {
  return !paused && !j.fail.length && j.pend.length === 1 && j.codexMissing && s.codex_retry_for !== j.head;
}

// Jira の変更履歴から、ai-ready が最後に付いた時刻を返す(無ければ null)
function lastReadyLabelAt(histories) {
  let at = null;
  for (const h of histories ?? []) {
    for (const it of h.items ?? []) {
      if (it.field !== "labels") continue;
      const before = String(it.fromString ?? "").split(/\s+/);
      const after = String(it.toString ?? "").split(/\s+/);
      if (after.includes("ai-ready") && !before.includes("ai-ready")) {
        const t = Date.parse(h.created);
        if (!at || t > at) at = t;
      }
    }
  }
  return at;
}
// 終わったチケットの取りこぼしによる再開かどうか。理由の文字列か null を返す
function staleStart({ status, lastClosedAt, readyAt }) {
  if (status === "完了" || status === "Done") return "Jira で完了になっている";
  if (!lastClosedAt) return null;
  if (readyAt && readyAt > Date.parse(lastClosedAt)) return null;
  return "前回の実行が終わった後に ai-ready が付け直されていない";
}

module.exports = {
  CLAUDE_GUARD_STEP,
  claudeCrashed,
  codexSilent,
  lastReadyLabelAt,
  staleStart,
  AUTO_RELEASE_WAIT_MS,
  isUnknownReason,
  blockedKey,
  autoReleaseCheck,
  STAGES,
  LIMITS,
  RE,
  initialState,
  nextRunId,
  parseCommand,
  inactiveWorkflows,
  checkOrder,
  isProtectedPath,
  checkDiff,
  countAcceptanceTests,
  parseTestedShaName,
  parseE2eName,
  deploysOnly,
  annotationFor,
  parseAnnotation,
  classifyWrite,
  validSignoff,
  approvalsWithRecord,
  judgeApprovals,
  parseCriteria,
  criteriaFromHtml,
};
