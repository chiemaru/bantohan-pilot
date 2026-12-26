// Claude の処理(実装・修正)が途中で落ちたときの、1回だけの自動のやり直し。守るファイル。
// やり直すのは「Claude の処理そのものの失敗」だけ。守りの確認で止まったもの・人が取り消したもの・
// 最後まで動いて PR を作らなかったものは、動かさない。
"use strict";

const IO = require("./io.cjs");
const R = require("./rules.cjs");
const Rec = require("./recovery.cjs");

const FILE = "bantohan-claude.yml";
const LISTED_MS = 3 * 60 * 1000; // 起動の要求から、実行が一覧に出るまでの余裕

// 起動したばかりで、実行がまだ一覧に出ていないかもしれない間は true
function justRedone(s, now = Date.now()) {
  return Boolean(s.redo_at && now - Date.parse(s.redo_at) < LISTED_MS);
}

// この run の最後の Claude の実行が、やり直してよい落ち方か
async function crashed(github, repo, mode, runId) {
  const runs = (await IO.listRuns(github, repo, FILE)).filter((r) => r.display_title === `bantohan-claude ${mode} ${runId}`);
  const last = runs.sort((a, b) => b.id - a.id)[0];
  if (!last) return false;
  const jobs = await IO.runJobs(github, repo, last.id, last.run_attempt);
  return R.claudeCrashed(jobs.find((j) => j.name === "claude"));
}

// 落ちた実装が、作業ブランチへの push をまだしていないか。確かめられなければ「していない」とは言わない
async function nothingPushed(github, repo, runId) {
  try {
    await github.rest.git.getRef({ ...repo, ref: `heads/bantohan/${runId}` });
    return false;
  } catch (e) {
    if (e.status === 404) return true;
    console.log(`作業ブランチを確かめられない: ${e.message}`);
    return false;
  }
}

// 回数を先にロックへ書いてから起動する。書けた1つだけが起動するので、二重には動かない。
// 返り値: true = 起動した、または他の実行が先に進めた(呼び出し側は何もしない)
async function start({ github, repo, cfg, evidence, s, mode, take, undo }) {
  const why = await Rec.refuse({ github, repo, cfg, runId: s.run_id, stage: s.stage });
  if (why.length) {
    console.log(`Claude をやり直さない: ${why.join(" / ")}`);
    return false;
  }
  const r = await IO.updateLock(github, repo, evidence, (st) => (st.run_id === s.run_id && !st.restore_pending ? take(st) : null));
  if (!r.done) return true;
  try {
    await IO.dispatch(github, repo, FILE, { mode, run_id: s.run_id, pr: mode === "fix" ? String(s.pr) : "" });
  } catch (e) {
    console.log(`Claude のやり直しを起動できない: ${e.message}`);
    // 断られたと言い切れるときだけ回数を戻す。動いたか分からないときは戻さず、呼び出し側が止めて知らせる
    if (Rec.surelyNotStarted(e)) await IO.updateLock(github, repo, evidence, (st) => (st.run_id === s.run_id ? undo(st) : null));
    return false;
  }
  const what = mode === "fix" ? "修正" : "実装";
  await IO.issueComment(github, repo, s.issue, `Claude の${what}が途中で落ちたので、自動でやり直します(1回だけ)。`);
  await IO.notify(cfg, `${s.run_id}: Claude の${what}が途中で落ちたので、自動でやり直します(1回だけ)`);
  return true;
}

// 実装のやり直し。PR が無いことは呼び出し側が確かめる。回数は /bantohan retry implement と共通
async function implement({ github, repo, cfg, evidence, s }) {
  const n = s.counts.implement_retry;
  if (!cfg.recovery || cfg.paused || s.stage !== "STARTED" || s.restore_pending || n >= R.LIMITS.implementRetry) return false;
  if (!(await crashed(github, repo, "implement", s.run_id))) return false;
  if (!(await nothingPushed(github, repo, s.run_id))) return false;
  return start({
    github, repo, cfg, evidence, s, mode: "implement",
    take: (st) =>
      st.stage === "STARTED" && st.counts.implement_retry === n
        ? { next: { ...st, redo_at: new Date().toISOString(), counts: { ...st.counts, implement_retry: n + 1 } }, summary: `bantohan-lock: redo implement ${s.run_id}` }
        : null,
    undo: (st) =>
      st.stage === "STARTED" && st.counts.implement_retry === n + 1
        ? { next: { ...st, redo_at: null, counts: { ...st.counts, implement_retry: n } }, summary: `bantohan-lock: redo implement cancel ${s.run_id}` }
        : null,
  });
}

// 修正のやり直し。HEAD ごとに1回。Claude が push してから落ちたとき(HEAD が変わった)は、新しい HEAD の判定に任せる
async function fix({ github, repo, cfg, evidence, s, head }) {
  if (!cfg.recovery || cfg.paused || s.stage !== "PR_OPEN" || s.restore_pending || s.fix_requested_for !== head || s.fix_redo_for === head) return false;
  if (!(await crashed(github, repo, "fix", s.run_id))) return false;
  return start({
    github, repo, cfg, evidence, s, mode: "fix",
    take: (st) =>
      st.stage === "PR_OPEN" && st.pr === s.pr && st.fix_requested_for === head && st.fix_redo_for !== head
        ? { next: { ...st, fix_redo_for: head, redo_at: new Date().toISOString() }, summary: `bantohan-lock: redo fix ${s.run_id}` }
        : null,
    undo: (st) => (st.fix_redo_for === head ? { next: { ...st, fix_redo_for: null, redo_at: null }, summary: `bantohan-lock: redo fix cancel ${s.run_id}` } : null),
  });
}

module.exports = { justRedone, implement, fix };
