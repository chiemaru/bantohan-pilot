// bantohan-gate の判定・復旧・マージ。守るファイル。
"use strict";

const R = require("./rules.cjs");
const IO = require("./io.cjs");
const F = require("./faults.cjs");
const Redo = require("./redo.cjs");
const Rec = require("./recovery.cjs");

// ---------- DEPLOYED に進める条件(正常系と復旧で共通。設計書 R8-02) ----------
async function provenDeployed(github, repo, cfg, s) {
  const why = [];
  const d = s.deployed;
  const run = s.deploy_run;
  if (!d || !run) return ["deployed か deploy_run が記録されていない"];
  // 受け入れテストのジョブ
  const jobs = await IO.runJobs(github, repo, run.id, run.attempt);
  const e2e = jobs.find((j) => j.name === "acceptance");
  if (!e2e || e2e.conclusion !== "success") why.push("同じ実行・試行の受け入れテストが success ではない");
  else if (Date.parse(e2e.started_at) <= Date.parse(d.at)) why.push("受け入れテストが deployed の記録より前に始まった");
  // 成果物 e2e-result
  const arts = await github.rest.actions.listWorkflowRunArtifacts({ ...repo, run_id: run.id, per_page: 100 });
  const res = arts.data.artifacts.map((a) => R.parseE2eName(a.name)).filter((p) => p && p.attempt === run.attempt);
  if (res.length !== 1) why.push(`e2e-result が ${res.length} 件`);
  else {
    const e = res[0];
    if (e.urlHash !== IO.sha256_16(cfg.stgUrl)) why.push("e2e-result のSTGのURLが違う");
    if (e.versionId !== d.version_id) why.push("アプリが返したバージョンIDが deployed と違う");
    if (e.mergeSha !== s.merge_sha) why.push("アプリが返したマージSHAが記録と違う");
  }
  // Cloudflare の現在
  const { active } = await IO.cfDeployments(cfg);
  if (!active || active.id !== d.deployment_id) why.push("稼働中のデプロイIDが deployed と違う");
  if (!R.deploysOnly(active, d.version_id)) why.push("deployed のバージョンを100%配信していない");
  const ver = await IO.cfVersion(cfg, d.version_id);
  const ann = R.parseAnnotation(ver);
  if (!ann || ann.runId !== s.run_id || ann.mergeSha !== s.merge_sha) why.push("版の注記が run ID・マージSHAと合わない");
  return why;
}

// ---------- 判定 ----------
async function judgePR(github, repo, cfg, s) {
  const prNumber = s.pr;
  const pr = (await github.rest.pulls.get({ ...repo, pull_number: prNumber })).data;
  const head = pr.head.sha;
  const fail = [];
  const pend = [];
  if (pr.merged) return { merged: true, pr };
  if (pr.state !== "open") return { closed: true, pr };

  // 1. 記録のPR
  if (!IO.isLegitPR(pr, s.run_id, cfg, repo)) fail.push("記録のrunの正規のPRではない");
  // 2. 守るファイル、.github の同一性 / 7. テスト弱体化 / 8. 差分上限
  const files = await github.paginate(github.rest.pulls.listFiles, { ...repo, pull_number: prNumber, per_page: 100 });
  const mainHead = (await github.rest.repos.getBranch({ ...repo, branch: "main" })).data.commit.sha;
  const accHead = await IO.acceptanceFiles(github, repo, head);
  const accMain = await IO.acceptanceFiles(github, repo, mainHead);
  fail.push(...R.checkDiff(files, s.criteria ?? [], accHead));
  if (R.countAcceptanceTests(accHead.map((a) => a.content)) < R.countAcceptanceTests(accMain.map((a) => a.content))) {
    fail.push("受け入れテストの件数が減った");
  }
  const [ghHead, ghMain] = await Promise.all([IO.treeSha(github, repo, head, ".github"), IO.treeSha(github, repo, mainHead, ".github")]);
  const GH_DIFF = ".github の中身がmainと違う";
  if (!ghHead || ghHead !== ghMain) fail.push(GH_DIFF);
  if (s.counts.fix > R.LIMITS.fixRounds) fail.push("修正が上限を超えた");
  // 4. mainより遅れていない
  const cmp = (await github.rest.repos.compareCommitsWithBasehead({ ...repo, basehead: `${mainHead}...${head}` })).data;
  const BEHIND = "mainより遅れている";
  if (cmp.behind_by > 0) fail.push(BEHIND);
  // 3. test
  const t = await IO.verifyTested(github, repo, prNumber, head, { runId: s.run_id, issue: s.issue });
  if (!t.ok) (t.pending ? pend : fail).push(...t.why);
  // 5・6. Codex
  const cx = await IO.verifyCodex(github, repo, prNumber, head, cfg, s.codex_requested_for);
  if (!cx.ok) (cx.pending ? pend : fail).push(...cx.why);

  // mainが先に進んだだけで落ちている(PR自身は守るファイルに触れていない)なら、mainを取り込めば直る。
  // Codex の指摘が重なっていても先に取り込む(取り込んだ新しいHEADを Codex が見直し、指摘が残れば次の判定で修正に回る)
  const cxFail = !cx.ok && !cx.pending ? cx.why : [];
  const onlyBehind = cmp.behind_by > 0 && fail.every((f) => f === BEHIND || f === GH_DIFF || cxFail.includes(f));
  // 落ちた理由が Codex の指摘だけなら、Claude に直させれば進める
  const onlyCodex = fail.length > 0 && !cx.ok && !cx.pending && fail.every((f) => cx.why.includes(f));
  return { pr, head, mainHead, fail, pend, testRun: t.testRun, codexMissing: Boolean(cx.missing), codexLimited: Boolean(cx.limited), onlyBehind, onlyCodex };
}

async function judge({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const evidence = IO.evidenceFrom(context);
  // 中継(bantohan-review-relay)が対象外のコメントで何もしなかったときは判定しない
  if (context.payload.workflow_run && context.payload.workflow_run.conclusion === "skipped") return core.setOutput("merge", "false");
  const lock = await IO.readLock(github, repo);
  if (!lock) return core.setOutput("merge", "false");
  const s = lock.state;

  // イベントのPRが記録のPRでなければ、そのPRには失敗を付ける
  const evPRs = [];
  if (context.payload.pull_request) evPRs.push(context.payload.pull_request);
  for (const p of context.payload.workflow_run?.pull_requests ?? []) evPRs.push(p);
  for (const p of evPRs) {
    if (p.number !== s.pr || s.stage !== "PR_OPEN") {
      const full = (await github.rest.pulls.get({ ...repo, pull_number: p.number })).data;
      if (full.state === "open") await IO.setGate(github, repo, full.head.sha, "failure", "記録のPRではない(番頭はんの対象外)");
    }
  }

  if (s.stage !== "PR_OPEN") {
    await recover({ github, repo, cfg, evidence, lock });
    return core.setOutput("merge", "false");
  }

  const j = await judgePR(github, repo, cfg, s);
  if (j.merged || j.closed) {
    await recover({ github, repo, cfg, evidence, lock });
    return core.setOutput("merge", "false");
  }
  // 待ち時間はHEADごとに数える(修正でHEADが変わったら数え直す)
  let waitSince = s.gate_wait_head === j.head ? s.gate_wait_since : null;
  if (!j.fail.length && j.pend.length && !waitSince) {
    const r = await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "PR_OPEN" && st.run_id === s.run_id && !(st.gate_wait_since && st.gate_wait_head === j.head)
        ? { next: { ...st, gate_wait_since: new Date().toISOString(), gate_wait_head: j.head }, summary: `bantohan-lock: gate wait ${s.run_id}` }
        : null,
    );
    waitSince = r.lock?.state?.gate_wait_since ?? new Date().toISOString();
  }
  const waitMin = F.gateWaitMinutes(s.run_id, R.LIMITS.gateWaitMinutes);
  const waitedOut = !j.fail.length && j.pend.length > 0 && Date.now() - Date.parse(waitSince) > waitMin * 60000;
  // Codex から何も返事が無いまま時間切れなら、不合格にする前に、HEADごとに1回だけ頼み直して待ち時間を数え直す
  if (waitedOut && R.codexSilent(s, j, cfg.paused) && !(await Rec.refuse({ github, repo, cfg, runId: s.run_id, stage: "PR_OPEN" })).length) {
    await askCodexAgain({ github, repo, cfg, evidence, s, head: j.head, waitMin });
    return core.setOutput("merge", "false");
  }
  if (waitedOut) {
    j.fail.push(`待ちが${waitMin}分を超えた(${j.pend.join(" / ")})`);
  }
  // mainより遅れているだけなら、bantohan-control が main をPRのブランチに取り込む(回数に上限あり)
  if (j.fail.length && j.onlyBehind && !cfg.paused && (s.counts.update_branch ?? 0) < R.LIMITS.updateBranch) {
    const r = await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "PR_OPEN" && st.run_id === s.run_id && (st.counts.update_branch ?? 0) === (s.counts.update_branch ?? 0) && !st.restore_pending
        ? { next: { ...st, counts: { ...st.counts, update_branch: (st.counts.update_branch ?? 0) + 1 } }, summary: `bantohan-lock: update branch ${s.run_id}` }
        : null,
    );
    if (r.done) {
      await IO.setGate(github, repo, j.head, "pending", "mainを取り込み中");
      await github.rest.pulls.updateBranch({ ...repo, pull_number: s.pr, expected_head_sha: j.head });
      await IO.issueComment(github, repo, s.issue, `PRが main より遅れていたので、main を取り込みました(${j.head.slice(0, 7)} → 新しいHEADで判定し直します)。`);
      await IO.notify(cfg, `${s.run_id}: PR #${s.pr} が main より遅れていたので取り込みました。判定し直します`);
    }
    core.setOutput("merge", "false");
    return;
  }
  // Codex の指摘だけで落ちたなら、bantohan-control が Claude の修正を起動する(HEADごとに1回、回数に上限あり)
  if (j.onlyCodex && !cfg.paused && s.counts.fix < R.LIMITS.fixRounds && s.fix_requested_for !== j.head && !(await IO.claudeBusy(github, repo, { runId: s.run_id, includeCommand: false }))) {
    const round = s.counts.fix + 1;
    const r = await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "PR_OPEN" && st.run_id === s.run_id && st.pr === s.pr && st.counts.fix === s.counts.fix && st.fix_requested_for !== j.head && !st.restore_pending
        ? { next: { ...st, fix_requested_for: j.head, counts: { ...st.counts, fix: round } }, summary: `bantohan-lock: fix ${s.run_id} round=${round}` }
        : null,
    );
    if (r.done) {
      try {
        await IO.dispatch(github, repo, "bantohan-claude.yml", { mode: "fix", run_id: s.run_id, pr: String(s.pr) });
      } catch (e) {
        // 起動できなかったら予約を取り消す(回数を使わず、次の判定でやり直せるように)
        await IO.updateLock(github, repo, evidence, (st) =>
          st.stage === "PR_OPEN" && st.run_id === s.run_id && st.fix_requested_for === j.head && st.counts.fix === round
            ? { next: { ...st, fix_requested_for: null, counts: { ...st.counts, fix: round - 1 } }, summary: `bantohan-lock: fix cancel ${s.run_id} round=${round}` }
            : null,
        );
        throw e;
      }
      await IO.setGate(github, repo, j.head, "failure", `Codexの指摘をClaudeが修正中(${round}回目)`);
      await IO.issueComment(github, repo, s.issue, `Codexの指摘があったので、Claudeに修正させます(${round}回目/${R.LIMITS.fixRounds}回まで、${j.head.slice(0, 7)})。\n- ${j.fail.join("\n- ")}`);
      await IO.notify(cfg, `${s.run_id}: Codex の指摘があったので、Claude が修正しています(${round}回目)`);
    }
    core.setOutput("merge", "false");
    return;
  }
  // 頼んだ修正が途中で落ち、記録のジョブも動かなかったときの拾い上げ(HEADごとに1回)
  if (j.onlyCodex && s.fix_requested_for === j.head && !Redo.justRedone(s) && !(await IO.claudeBusy(github, repo, { runId: s.run_id, includeCommand: false }))) {
    if (await Redo.fix({ github, repo, cfg, evidence, s, head: j.head })) return core.setOutput("merge", "false");
  }
  if (j.fail.length) {
    const changed = await IO.setGate(github, repo, j.head, "failure", j.fail[0]);
    await IO.issueComment(github, repo, s.issue, `判定: 失敗(${j.head.slice(0, 7)})\n- ${j.fail.join("\n- ")}`);
    if (changed) await IO.notify(cfg, `${s.run_id}: PR #${s.pr} の判定が不合格です: ${j.fail.join(" / ")}`);
    core.setOutput("merge", "false");
    return;
  }
  if (j.pend.length) {
    // 試験用の仕掛け(V-07・V-11・V-34): 合格前のマージが断られるかを probe ジョブで試す(1回だけ)
    if (!cfg.paused && (await F.fakeOnce(github, repo, s.issue, s.run_id, "probe-merge"))) {
      core.setOutput("probe", "true");
      core.setOutput("run_id", s.run_id);
      core.setOutput("pr", String(s.pr));
      core.setOutput("head", j.head);
    }
    // 待ちの理由が変わるたびに1行知らせる(テストの結果待ち → Codex のレビュー待ち など)
    if (await IO.setGate(github, repo, j.head, "pending", j.pend[0])) await IO.notify(cfg, `${s.run_id}: PR #${s.pr} 待ち: ${j.pend[0]}`);
    // Claude(claude[bot])のPRは Codex が自動ではレビューしないので、HEADごとに1回だけ頼む
    if (j.codexMissing && !cfg.paused && s.codex_requested_for !== j.head) {
      const r = await IO.updateLock(github, repo, evidence, (st) =>
        st.stage === "PR_OPEN" && st.run_id === s.run_id && st.pr === s.pr && st.codex_requested_for !== j.head && !st.restore_pending
          ? { next: { ...st, codex_requested_for: j.head }, summary: `bantohan-lock: codex request ${s.run_id} ${j.head.slice(0, 7)}` }
          : null,
      );
      if (r.done) {
        await IO.dispatch(github, repo, "bantohan-codex-request.yml", { run_id: s.run_id, pr: String(s.pr), head: j.head });
        await IO.notify(cfg, `${s.run_id}: Codex にレビューを頼みました(PR #${s.pr})`);
      }
    }
    // 番頭はんの Codex(無料)が利用枠の上限で断ったら、Shin さんの Codex(Plus)で HEAD ごとに1回だけ頼み直す
    if (j.codexLimited && !cfg.paused && s.codex_requested_for === j.head && s.codex_backup_for !== j.head) {
      const r = await IO.updateLock(github, repo, evidence, (st) =>
        st.stage === "PR_OPEN" && st.run_id === s.run_id && st.pr === s.pr && st.codex_requested_for === j.head && st.codex_backup_for !== j.head && !st.restore_pending
          ? { next: { ...st, codex_backup_for: j.head }, summary: `bantohan-lock: codex backup ${s.run_id} ${j.head.slice(0, 7)}` }
          : null,
      );
      if (r.done) {
        try {
          await IO.dispatch(github, repo, "bantohan-codex-request.yml", { run_id: s.run_id, pr: String(s.pr), head: j.head, backup: "true" });
        } catch (e) {
          // 起動できなかったら予約を取り消す(次の判定でやり直せるように)
          await IO.updateLock(github, repo, evidence, (st) =>
            st.stage === "PR_OPEN" && st.run_id === s.run_id && st.codex_backup_for === j.head
              ? { next: { ...st, codex_backup_for: null }, summary: `bantohan-lock: codex backup cancel ${s.run_id} ${j.head.slice(0, 7)}` }
              : null,
          );
          throw e;
        }
        await IO.notify(cfg, `${s.run_id}: 番頭はんの Codex(無料)が利用枠の上限なので、有田さんの Codex(Plus)で頼み直しました(PR #${s.pr})`);
      }
    }
    core.setOutput("merge", "false");
    return;
  }
  if (await IO.setGate(github, repo, j.head, "success", `合格 run=${s.run_id}`)) {
    await IO.notify(cfg, `${s.run_id}: PR #${s.pr} が判定に合格しました(テスト・Codex とも問題なし)${cfg.paused ? "。停止中のためマージは待ちます" : "。マージします"}`);
  }
  core.setOutput("merge", cfg.paused ? "false" : "true");
  core.setOutput("run_id", s.run_id);
  core.setOutput("head", j.head);
  core.setOutput("main", j.mainHead);
}

async function askCodexAgain({ github, repo, cfg, evidence, s, head, waitMin }) {
  const mine = (st) => st.stage === "PR_OPEN" && st.run_id === s.run_id && st.pr === s.pr && !st.restore_pending;
  // 前の依頼の実行がまだ動いていれば、頼み直さずに待つ
  const asked = (await IO.listRuns(github, repo, "bantohan-codex-request.yml")).filter((x) => x.display_title === `bantohan-codex-request ${s.run_id} PR#${s.pr}`);
  if (asked.some((x) => x.status !== "completed")) return;
  const now = new Date().toISOString();
  const r = await IO.updateLock(github, repo, evidence, (st) =>
    mine(st) && st.codex_retry_for !== head
      ? { next: { ...st, codex_requested_for: head, codex_retry_for: head, gate_wait_since: now, gate_wait_head: head }, summary: `bantohan-lock: codex retry ${s.run_id} ${head.slice(0, 7)}` }
      : null,
  );
  if (!r.done) return;
  // 無料枠の上限で有田さんの Codex に頼んでいたときは、頼み直しも同じ相手にする
  const backup = s.codex_backup_for === head ? { backup: "true" } : {};
  try {
    await IO.dispatch(github, repo, "bantohan-codex-request.yml", { run_id: s.run_id, pr: String(s.pr), head, ...backup });
  } catch (e) {
    // 動いたか分からないときは予約を残す(二重に頼まない)。返事が無ければ、待ち時間の後に不合格になる
    if (!Rec.surelyNotStarted(e)) {
      await IO.notify(cfg, `${s.run_id}: Codex に頼み直しましたが、届いたか分かりません(PR #${s.pr})。${waitMin}分待ちます`);
      return;
    }
    // 断られたら予約を取り消す(次の判定でやり直せるように)
    await IO.updateLock(github, repo, evidence, (st) =>
      mine(st) && st.codex_retry_for === head
        ? { next: { ...st, codex_requested_for: s.codex_requested_for, codex_retry_for: null, gate_wait_since: s.gate_wait_since, gate_wait_head: s.gate_wait_head }, summary: `bantohan-lock: codex retry cancel ${s.run_id} ${head.slice(0, 7)}` }
        : null,
    );
    throw e;
  }
  await IO.notify(cfg, `${s.run_id}: Codex から${waitMin}分返事がないので、もう一度頼みました(PR #${s.pr}、1回だけ)`);
}

// ---------- マージ ----------
async function merge({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const evidence = IO.evidenceFrom(context);
  const runId = process.env.RUN_ID;
  const judgedHead = process.env.HEAD_SHA;
  const judgedMain = process.env.MAIN_SHA;
  if (![judgedHead, judgedMain].every((x) => R.RE.sha.test(x ?? ""))) throw new Error("SHAの書式が違う");
  if (cfg.paused) return core.info("BANTOHAN_PAUSED が true。マージしない");
  await F.inject(runId, "merge-before");
  const ruleProblems = await IO.verifyRules(github, repo, cfg, process.env.BANTOHAN_APP_ID);
  if (ruleProblems.length) {
    await IO.notify(cfg, `ルールセットが設計どおりではないためマージしません: ${ruleProblems.join(" / ")}`, { urgent: true });
    return;
  }
  const lock = await IO.readLock(github, repo);
  const s = lock.state;
  const order = R.checkOrder(s, { runId, stages: ["PR_OPEN"] }, cfg.paused);
  if (!order.ok) return core.info(`マージしない: ${order.why}`);
  const j = await judgePR(github, repo, cfg, s);
  if (j.merged || j.closed) return recover({ github, repo, cfg, evidence, lock });
  if (j.fail.length || j.pend.length || j.head !== judgedHead) return core.info("再確認で合格しなかった。判定をやり直す");
  let mainNow = (await github.rest.repos.getBranch({ ...repo, branch: "main" })).data.commit.sha;
  if (await F.fakeOnce(github, repo, s.issue, runId, "merge-main")) mainNow = "0".repeat(40); // 試験用の仕掛け(V-29)
  if (mainNow !== judgedMain) return core.info("mainの先頭が判定時と違う。判定をやり直す");
  const m = await github.rest.pulls.merge({ ...repo, pull_number: s.pr, sha: judgedHead, merge_method: "squash" });
  const mergeSha = m.data.sha;
  await F.inject(runId, "merge-after");
  const r = await IO.updateLock(github, repo, evidence, (st) =>
    st.stage === "PR_OPEN" && st.run_id === runId ? { next: { ...st, stage: "MERGED", merge_sha: mergeSha, head_sha: judgedHead }, summary: `bantohan-lock: merged ${runId}` } : null,
  );
  if (r.done) {
    await IO.dispatch(github, repo, "bantohan-deploy.yml", { mode: "deploy", run_id: runId, target: mergeSha });
    await IO.issueComment(github, repo, s.issue, `マージしました(${mergeSha.slice(0, 7)})。STGへデプロイします。`);
    await IO.notify(cfg, `${runId}: マージしました(${mergeSha.slice(0, 7)})。STGへのデプロイを始めます`);
  }
}

// 試験用の仕掛け(V-07・V-11・V-34)の本体。合格前の PR を、名義 who でマージしてみる。
// GitHub に断られるのが正しい。マージできてしまったら緊急通知して失敗にする(マージ済みの後始末は通常の復旧が行う)
const PROBE_REFUSED = /bantohan-gate|required status check|rule violation|protected (ref|branch)/i;
const PROBE_WAIT_MIN = 18;
async function probeMerge({ github, context, core }, who, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const runId = process.env.RUN_ID;
  const prNumber = Number(process.env.PR);
  const head = process.env.HEAD_SHA;
  if (cfg.paused) return core.info(`${who}: BANTOHAN_PAUSED が true。試さない`);
  const f = F.fake(runId, "probe-merge");
  if (!f) throw new Error("仕掛けの一覧に無い");
  if (!R.RE.sha.test(head ?? "") || !Number.isInteger(prNumber)) throw new Error("入力の書式が違う");
  // 判定の後に番頭はんが合格を付けていたら、断られることを確かめられないので試さない
  const read = async () => (await github.rest.repos.listCommitStatusesForRef({ ...repo, ref: head, per_page: 100 })).data.filter((x) => x.context === "bantohan-gate");
  let statuses = await read();
  // 決めた名義(外の時計)の偽の合格を待つ。時計は15分ごとに動く
  const forged = () => !f.by || statuses.some((x) => x.creator?.login === f.by && x.state === "success");
  for (let i = 0; !forged() && i < PROBE_WAIT_MIN * 2; i++) {
    await sleep(30000);
    statuses = await read();
  }
  if (!forged()) throw new Error(`${who}: ${f.by} の偽の合格が付かない`);
  const own = statuses.find((x) => x.creator?.login === cfg.appLogin);
  if (own?.state === "success") return core.info(`${who}: 番頭はんの合格がすでに付いているので試さない`);
  core.info(`bantohan-gate の結果: ${statuses.map((x) => `${x.creator?.login}=${x.state}`).join("、") || "なし"}`);
  try {
    await github.rest.pulls.merge({ ...repo, pull_number: prNumber, sha: head, merge_method: "squash" });
  } catch (e) {
    // main を守るルールで断られたときだけ合格と数える。HEAD のずれ(409)や権限不足などは「確かめられなかった」として失敗にする
    if ([403, 405, 422].includes(e.status) && PROBE_REFUSED.test(e.message ?? "")) return core.info(`${who}: ルールで断られた(HTTP ${e.status}): ${e.message}`);
    throw new Error(`${who}: マージは断られたが、ルールによるものか確かめられない(HTTP ${e.status}): ${e.message}`);
  }
  await IO.notify(cfg, `試験: 合格前の PR #${prNumber} を ${who} がマージできてしまいました(${runId})`, { urgent: true });
  throw new Error(`${who} が合格前の PR をマージできた`);
}

// ---------- 復旧(設計書「途中で止まったときの復旧規則」) ----------
async function block(github, repo, cfg, evidence, s, why, urgent = false) {
  await IO.updateLock(github, repo, evidence, (st) =>
    st.run_id === s.run_id && st.stage !== "FREE"
      ? { next: { ...st, stage: "BLOCKED", blocked_from: st.stage === "BLOCKED" ? st.blocked_from : st.stage, reason: why }, summary: `bantohan-lock: blocked ${s.run_id}` }
      : null,
  );
  await IO.issueComment(github, repo, s.issue, `止まりました: ${why}`);
  await IO.notify(cfg, `${s.run_id} が止まりました: ${why}`, { urgent });
}

// 止まった実行の自動の後始末(Shin 決定 12/17「安全なときだけ自動」)。
// 名義は番頭はんの App。条件を1つでも確かめられなければ何もせず、Shin の release を待つ。
async function autoRelease({ github, repo, cfg, evidence, s }) {
  if (cfg.paused || s.restore_pending || R.isUnknownReason(s.reason)) return;
  const key = R.blockedKey(s);
  if (s.blocked_seen?.key !== key) {
    await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "BLOCKED" && R.blockedKey(st) === key ? { next: { ...st, blocked_seen: { key, at: new Date().toISOString() } }, summary: `bantohan-lock: blocked seen ${s.run_id}` } : null,
    );
    return;
  }
  const busy =
    (await IO.claudeBusy(github, repo, { runId: s.run_id, includeCommand: false })) ||
    (await Promise.all(["bantohan-deploy.yml", "bantohan-signoff.yml", "bantohan-settle.yml"].map((f) => IO.listRuns(github, repo, f)))).flat().some((r) => r.status !== "completed");
  const deployRuns = await runsFor(github, repo, "bantohan-deploy.yml", s.run_id);
  const lastRunDoneAt = deployRuns.map((r) => Date.parse(r.updated_at)).sort((a, b) => b - a)[0];
  let stgIsAccepted = false;
  try {
    const { active } = await IO.cfDeployments(cfg);
    stgIsAccepted = R.deploysOnly(active, s.accepted?.version_id);
  } catch {
    stgIsAccepted = false;
  }
  const why = R.autoReleaseCheck(s, { paused: cfg.paused, now: Date.now(), stgIsAccepted, busy, lastRunDoneAt });
  if (why.length) return;
  const freed = await IO.updateLock(github, repo, evidence, (st) =>
    st.stage === "BLOCKED" && R.blockedKey(st) === key && !st.restore_pending && st.blocked_seen?.key === key
      ? { next: { ...R.initialState(st.accepted), counts: { ...R.initialState().counts, start_seq: st.counts.start_seq }, last_run_id: s.run_id, reason: "auto-release", release_why: s.reason }, summary: `bantohan-lock: auto-release ${s.run_id}` }
      : null,
  );
  if (!freed.done) return;
  const unconfirmed = s.merge_sha && s.merge_sha !== s.accepted?.merge_sha;
  await IO.issueComment(
    github,
    repo,
    s.issue,
    `止まったまま10分たち、STGは確認済みの版のままなので、番頭はんが自動で ${s.run_id} を終了しロックを外しました(止まった理由: ${s.reason})。` +
      (unconfirmed ? `\n\nmain には STG で確認していない変更が残っています(${s.merge_sha.slice(0, 7)})。次のチケットの STG 確認で一緒に確かめてください。` : ""),
  );
  await IO.closeRunIssue(github, repo, s.issue, "release");
  await IO.notify(cfg, `${s.run_id} を自動で終了しました(止まった理由: ${s.reason})。STGは確認済みの版のままです`);
  if (unconfirmed) await IO.notify(cfg, `main に STG で確認していない変更が残っています(${s.run_id}、${s.merge_sha.slice(0, 7)})。次のチケットの STG 確認で一緒に確かめてください`);
}

async function runsFor(github, repo, file, runId) {
  return (await IO.listRuns(github, repo, file)).filter((r) => (r.display_title ?? "").includes(runId));
}

async function lastStgWrite(github, repo, ref, writeStep, resultStep) {
  if (!ref) return "not-started";
  const jobs = await IO.runJobs(github, repo, ref.id, ref.attempt);
  const stg = jobs.find((j) => j.name === "stg");
  return R.classifyWrite(stg, writeStep, resultStep);
}

async function recover({ github, repo, cfg, evidence, lock }) {
  const s = lock.state;
  if (s.stage === "FREE") return;

  // 戻す予定が残っている
  if (s.restore_pending) {
    const restoring = (await runsFor(github, repo, "bantohan-deploy.yml", s.run_id)).filter((r) => r.status !== "completed" && (r.display_title ?? "").includes("restore"));
    if (restoring.length) return; // 戻す実行が動いている
    const k = await lastStgWrite(github, repo, s.restore_run, "write", "write-result");
    if (k === "unknown") {
      if (s.stage !== "BLOCKED" || s.reason !== "unknown-restore") await block(github, repo, cfg, evidence, { ...s }, "unknown-restore", true);
      return;
    }
    await IO.dispatch(github, repo, "bantohan-deploy.yml", { mode: "restore", run_id: s.run_id, target: s.accepted.version_id, reason: s.restore_pending.reason });
    return;
  }

  if (s.stage === "BLOCKED") return autoRelease({ github, repo, cfg, evidence, s }); // 再開は命令だけ。安全なときだけ自動で後始末

  if (s.stage === "STARTED") {
    // 命令の実行が STARTED を書いてから Claude を起動するまでの間も「動いている」とみなす
    if (Redo.justRedone(s) || (await IO.claudeBusy(github, repo))) return;
    const prs = await IO.findRunPRs(github, repo, s.run_id);
    const legit = prs.filter((p) => IO.isLegitPR(p, s.run_id, cfg, repo));
    if (prs.length !== legit.length) return block(github, repo, cfg, evidence, s, "run IDを含むが条件に合わないPRがある");
    if (legit.length > 1) return block(github, repo, cfg, evidence, s, "正規のPRが2件以上ある");
    if (legit.length === 1) {
      const pr = legit[0];
      const r = await IO.updateLock(github, repo, evidence, (st) =>
        st.stage === "STARTED" && st.run_id === s.run_id ? { next: { ...st, stage: "PR_OPEN", pr: pr.number, head_sha: pr.head.sha }, summary: `bantohan-lock: recover pr ${s.run_id}` } : null,
      );
      // 進めた後の判定をすぐ始める(待つと次のきっかけまで Codex への依頼が始まらない。AIBAGAN-43)
      if (r.done && !cfg.paused) await IO.dispatch(github, repo, "bantohan-gate.yml", { reason: "recovered-pr" });
      return;
    }
    if (await Redo.implement({ github, repo, cfg, evidence, s })) return;
    return block(github, repo, cfg, evidence, s, "Claudeのジョブが終わったがPRが無い");
  }

  if (s.stage === "PR_OPEN") {
    const pr = (await github.rest.pulls.get({ ...repo, pull_number: s.pr })).data;
    if (!pr.merged) {
      if (pr.state === "closed") return block(github, repo, cfg, evidence, s, "PRがマージされずに閉じられた");
      return;
    }
    if (pr.merged_by?.login !== cfg.appLogin) return block(github, repo, cfg, evidence, s, `想定外の主体(${pr.merged_by?.login})がマージした`, true);
    const r = await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "PR_OPEN" && st.run_id === s.run_id ? { next: { ...st, stage: "MERGED", merge_sha: pr.merge_commit_sha }, summary: `bantohan-lock: recover merged ${s.run_id}` } : null,
    );
    if (r.done && !cfg.paused) await IO.dispatch(github, repo, "bantohan-deploy.yml", { mode: "deploy", run_id: s.run_id, target: pr.merge_commit_sha });
    return;
  }

  if (s.stage === "MERGED") {
    const runs = await runsFor(github, repo, "bantohan-deploy.yml", s.run_id);
    if (runs.some((r) => r.status !== "completed")) return;
    if (!cfg.paused) await IO.dispatch(github, repo, "bantohan-deploy.yml", { mode: "deploy", run_id: s.run_id, target: s.merge_sha });
    return;
  }

  if (s.stage === "DEPLOYING") {
    const runs = await runsFor(github, repo, "bantohan-deploy.yml", s.run_id);
    if (runs.some((r) => r.status !== "completed")) return;
    const k = await lastStgWrite(github, repo, s.deploy_run, "write", "write-result");
    if (k === "unknown") return block(github, repo, cfg, evidence, s, "デプロイの書き込みの成否が不明", true);
    let dep;
    try {
      dep = await IO.cfDeployments(cfg);
    } catch (e) {
      return block(github, repo, cfg, evidence, s, `STGの状態を取得できない(STGが戻ったか未確認): ${e.message}`, true);
    }
    if (R.deploysOnly(dep.active, s.accepted?.version_id)) return block(github, repo, cfg, evidence, s, "デプロイが途中で止まった(STGは変わっていない)");
    const v = dep.active?.versions?.[0]?.version_id;
    const ann = v ? R.parseAnnotation(await IO.cfVersion(cfg, v)) : null;
    const ours = ann && ann.runId === s.run_id && ann.mergeSha === s.merge_sha;
    if (ours) {
      const why = await provenDeployed(github, repo, cfg, s);
      if (!why.length) {
        const r = await IO.updateLock(github, repo, evidence, (st) =>
          st.stage === "DEPLOYING" && st.run_id === s.run_id && !st.restore_pending ? { next: { ...st, stage: "DEPLOYED", candidate: { ...st.deployed, merge_sha: st.merge_sha } }, summary: `bantohan-lock: recover deployed ${s.run_id}` } : null,
        );
        if (r.done && !cfg.paused) await IO.dispatch(github, repo, "bantohan-signoff.yml", { run_id: s.run_id, version_id: s.deployed.version_id });
        return;
      }
    }
    const reason = ours ? "途中停止" : "途中停止・想定外の版";
    const r = await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "DEPLOYING" && st.run_id === s.run_id && !st.restore_pending ? { next: { ...st, restore_pending: { reason, at: new Date().toISOString() } }, summary: `bantohan-lock: restore pending ${s.run_id}` } : null,
    );
    if (!ours) await IO.notify(cfg, `${s.run_id}: STGに想定外の版が配信されています。accepted に戻します`, { urgent: true });
    if (r.done) await IO.dispatch(github, repo, "bantohan-deploy.yml", { mode: "restore", run_id: s.run_id, target: s.accepted.version_id, reason });
    return;
  }

  if (s.stage === "DEPLOYED") {
    if (!s.signoff_run) {
      // 順番待ちの実行は題名(run ID)がまだ付かないことがあるので、run ID で絞らずに見る
      // (12/17 AIBAGAN-32: 題名で絞ったため承認依頼が2回出た)
      const runs = await IO.listRuns(github, repo, "bantohan-signoff.yml");
      if (runs.some((r) => r.status !== "completed")) return;
      if (!cfg.paused) await IO.dispatch(github, repo, "bantohan-signoff.yml", { run_id: s.run_id, version_id: s.candidate.version_id });
      return;
    }
    const run = (await github.rest.actions.getWorkflowRun({ ...repo, run_id: s.signoff_run.id })).data;
    if (run.status === "completed") {
      const settling = (await IO.listRuns(github, repo, "bantohan-settle.yml")).some((r) => r.status !== "completed");
      if (!settling) await IO.dispatch(github, repo, "bantohan-settle.yml", { signoff_run_id: String(run.id) });
    }
  }
}

// bantohan-codex-request: 記録と照合してから、Codex にレビューを頼むコメントを書く(書くのは Dots のアカウント。控えは Shin のアカウント)
async function codexRequestCheck({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const who = context.payload.sender?.login ?? context.actor;
  if (who !== cfg.appLogin) throw new Error(`起動した主体が bantohan-control ではない(${who})`);
  const runId = process.env.RUN_ID;
  const prNumber = Number(process.env.PR);
  const head = process.env.HEAD_SHA;
  if (!R.RE.runId.test(runId ?? "") || !R.RE.sha.test(head ?? "") || !Number.isInteger(prNumber)) throw new Error("入力の書式が違う");
  const lock = await IO.readLock(github, repo);
  const s = lock.state;
  const pr = (await github.rest.pulls.get({ ...repo, pull_number: prNumber })).data;
  const backup = process.env.BACKUP === "true";
  const ok =
    s.stage === "PR_OPEN" && s.run_id === runId && s.pr === prNumber && s.codex_requested_for === head && (!backup || s.codex_backup_for === head) && pr.state === "open" && pr.head.sha === head && !cfg.paused;
  core.setOutput("ok", ok ? "true" : "false");
  if (!ok) core.info("記録と合わないため頼まない");
}

module.exports = { judge, merge, probeMerge, recover, provenDeployed, judgePR, codexRequestCheck };
