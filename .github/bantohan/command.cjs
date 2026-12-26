// bantohan-command の制御ジョブ(命令の検証とロックの書き込み)。守るファイル。
"use strict";

const R = require("./rules.cjs");
const IO = require("./io.cjs");
const F = require("./faults.cjs");
const Redo = require("./redo.cjs");

const CONTROL_ISSUE_LABEL = "bantohan-control";

async function jiraIssue(key) {
  const base = process.env.JIRA_BASE_URL;
  const auth = Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString("base64");
  const res = await fetch(`${base}/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,status&expand=renderedFields,changelog`, {
    headers: { authorization: `Basic ${auth}`, accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Jira ${key}: HTTP ${res.status}`);
  const j = await res.json();
  const criteria = R.criteriaFromHtml(j.renderedFields?.description ?? "");
  return { key, summary: String(j.fields?.summary ?? "").slice(0, 200), status: j.fields?.status?.name, criteria, readyAt: R.lastReadyLabelAt(j.changelog?.histories) };
}

function out(core, o) {
  for (const [k, v] of Object.entries(o)) core.setOutput(k, typeof v === "string" ? v : JSON.stringify(v));
  return o;
}

// 60日動きがなくて GitHub に止められた定期実行を有効に戻す(コミット不要)。失敗しても check は続ける
async function reviveWorkflows(github, repo, cfg) {
  try {
    const list = await github.paginate(github.rest.actions.listRepoWorkflows, { ...repo, per_page: 100 });
    for (const w of R.inactiveWorkflows(list)) {
      await github.rest.actions.enableWorkflow({ ...repo, workflow_id: w.id });
      await IO.notify(cfg, `60日動きがなく GitHub に止められていた ${w.file} を有効に戻しました`);
    }
  } catch (e) {
    console.log(`止められた定期実行の確認に失敗: ${e.message}`);
  }
}

async function control({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const ev = context.payload;
  const where = ev.issue?.pull_request ? "pr" : "issue";
  const author = ev.comment?.user?.login;
  const c = R.parseCommand(ev.comment?.body, author, where, cfg);
  const none = { action: "none" };
  if (!c) {
    core.info("命令ではない、または書いた人・場所・書式が合わない。何もしない");
    return out(core, none);
  }
  // 命令を書いたのが本人のアカウントであること(なりすましの bot ではないこと)
  if (ev.comment.user.type !== "User") return out(core, none);
  const evidence = IO.evidenceFrom(context, { command: ev.comment.body.trim(), comment_id: ev.comment.id });
  const reply = (t) => IO.issueComment(github, repo, ev.issue.number, t);

  if (c.cmd === "init") return out(core, await init({ github, repo, cfg, evidence, reply }));

  const lock = await IO.readLock(github, repo);
  if (!lock) {
    await reply("ロック用ブランチがまだありません。準備の `/bantohan init` が必要です。");
    return out(core, none);
  }

  if (c.cmd === "check") {
    // 止められたワークフローは起動できないので、先に有効に戻す
    await reviveWorkflows(github, repo, cfg);
    await IO.dispatch(github, repo, "bantohan-gate.yml", { reason: "check" });
    await IO.dispatch(github, repo, "bantohan-watchdog.yml", { reason: "check" });
    return out(core, none);
  }

  // 停止と再開の依頼。停止スイッチは bantohan-pause / bantohan-resume が変える(ロックには触らない)
  if (c.cmd === "pause") {
    await IO.dispatch(github, repo, "bantohan-pause.yml", { by: author, reason: c.reason });
    await reply("停止します。数十秒で BANTOHAN_PAUSED が true になり、Slack に知らせます。");
    return out(core, none);
  }
  if (c.cmd === "resume") {
    if (!cfg.paused) {
      await reply("番頭はんはもう動いています(BANTOHAN_PAUSED は false)。");
      return out(core, none);
    }
    await IO.dispatch(github, repo, "bantohan-resume.yml", { by: author, reason: "" });
    await reply("再開の承認を有田さんに依頼しました(Slack に承認ページのリンクを出します)。");
    return out(core, none);
  }

  if (c.cmd === "start") {
    if (cfg.paused) {
      await reply("BANTOHAN_PAUSED が true のため開始しません。");
      return out(core, none);
    }
    if (lock.state.stage !== "FREE") {
      await reply(`ロックが使用中です(${lock.state.stage} ${lock.state.run_id})。開始しません。`);
      return out(core, none);
    }
    const jira = await jiraIssue(c.jira);
    // 終わった(OK・却下・release)チケットを、Jira の状態合わせの取りこぼしで再び始めない(12/17 AIBAGAN-29)。
    // 終わった後に ai-ready を付け直したときだけ、やり直しとして始める
    const done = (await github.paginate(github.rest.issues.listForRepo, { ...repo, state: "closed", labels: "bantohan-run", per_page: 100 }))
      .filter((i) => !i.pull_request && i.title.startsWith(`[${c.jira}] `))
      .sort((a, b) => Date.parse(b.closed_at) - Date.parse(a.closed_at))[0];
    const stale = R.staleStart({ status: jira.status, lastClosedAt: done?.closed_at, readyAt: jira.readyAt });
    if (stale) {
      await reply(`${c.jira} は開始しません: ${stale}${done ? `(前回の実行記録 #${done.number})` : ""}。やり直すときは Jira で ai-ready を付け直してください。`);
      await IO.notify(cfg, `${c.jira} の開始を断りました: ${stale}`);
      return out(core, none);
    }
    if (!jira.criteria.length) {
      await reply(`${c.jira} に受け入れ条件が見つからないため開始しません。`);
      return out(core, none);
    }
    const r = await IO.updateLock(github, repo, evidence, (s) => {
      if (s.stage !== "FREE" || cfg.paused) return null;
      const { runId, seq } = R.nextRunId(s, c.jira);
      const next = {
        ...R.initialState(s.accepted),
        counts: { ...R.initialState().counts, start_seq: { ...s.counts.start_seq, [c.jira]: seq } },
        stage: "STARTED",
        run_id: runId,
        jira: c.jira,
        jira_summary: jira.summary,
        criteria: jira.criteria,
        last_run_id: s.run_id ?? s.last_run_id,
      };
      return { next, summary: `bantohan-lock: start ${runId}` };
    });
    if (!r.done) {
      await reply(`ロックを取れませんでした(${r.why})。`);
      return out(core, none);
    }
    const runId = r.lock.state.run_id;
    const issue = await ensureIssue(github, repo, jira, runId);
    await IO.updateLock(github, repo, evidence, (s) =>
      s.stage === "STARTED" && s.run_id === runId ? { next: { ...s, issue }, summary: `bantohan-lock: issue ${runId}` } : null,
    );
    await IO.issueComment(github, repo, issue, `開始しました。run ID: \`${runId}\``);
    await IO.notify(cfg, `${c.jira} を開始しました(${runId})`);
    return out(core, await startClaude(github, repo, "implement", runId, null));
  }

  if (c.cmd === "retry") return out(core, await retry({ github, repo, cfg, c, evidence, reply }));

  if (c.cmd === "fix") {
    const s = lock.state;
    const order = R.checkOrder(s, { runId: c.runId, stages: ["PR_OPEN"] }, cfg.paused);
    if (!order.ok || ev.issue.number !== s.pr || s.counts.fix + 1 !== c.round || c.round > R.LIMITS.fixRounds) {
      await reply(`修正の命令を受け付けません(${order.why ?? "PR・回数が合わない"})。`);
      return out(core, none);
    }
    // 自動の修正(bantohan-gate)と同じHEADで二重に頼まないよう、頼んだHEADを記録する
    const prHead = (await github.rest.pulls.get({ ...repo, pull_number: s.pr })).data.head.sha;
    const r = await IO.updateLock(github, repo, evidence, (st) => {
      if (st.stage !== "PR_OPEN" || st.run_id !== c.runId || st.counts.fix + 1 !== c.round || st.restore_pending) return null;
      if (st.fix_requested_for === prHead) return null;
      return { next: { ...st, fix_requested_for: prHead, counts: { ...st.counts, fix: c.round } }, summary: `bantohan-lock: fix ${c.runId} round=${c.round}` };
    });
    if (!r.done) return out(core, none);
    try {
      return out(core, await startClaude(github, repo, "fix", c.runId, s.pr));
    } catch (e) {
      // 起動できなかったら予約と回数を戻す(同じ回数の命令でやり直せるように)
      await IO.updateLock(github, repo, evidence, (st) =>
        st.stage === "PR_OPEN" && st.run_id === c.runId && st.fix_requested_for === prHead && st.counts.fix === c.round
          ? { next: { ...st, fix_requested_for: s.fix_requested_for ?? null, counts: { ...st.counts, fix: c.round - 1 } }, summary: `bantohan-lock: fix cancel ${c.runId} round=${c.round}` }
          : null,
      );
      throw e;
    }
  }

  if (c.cmd === "release") return out(core, await release({ github, repo, cfg, c, evidence, reply }));
  return out(core, none);
}

// Claude のジョブは別ワークフロー bantohan-claude を bantohan-control が起動する
// (Claude の GitHub 連携は起動した主体の書き込み権限を確かめるため。Dots のアカウントは Triage のまま)
async function startClaude(github, repo, mode, runId, pr) {
  await IO.dispatch(github, repo, "bantohan-claude.yml", { mode, run_id: runId, pr: pr ? String(pr) : "" });
  return { action: `claude-${mode}`, run_id: runId };
}

async function ensureIssue(github, repo, jira, runId) {
  const title = `[${jira.key}] ${jira.summary}`.slice(0, 200);
  const list = await github.paginate(github.rest.issues.listForRepo, { ...repo, state: "open", labels: "bantohan-run", per_page: 100 });
  const found = list.find((i) => !i.pull_request && i.title.startsWith(`[${jira.key}] `) && (i.body ?? "").includes(`run ID: ${runId}`));
  if (found) return found.number;
  const body = [
    `run ID: ${runId}`,
    "",
    "受け入れ条件(Jiraから書き写したもの。ここを書き換えても判定には使われません):",
    ...jira.criteria.map((c) => `${c.n}. ${c.text}`),
  ].join("\n");
  const created = await github.rest.issues.create({ ...repo, title, body, labels: ["bantohan-run"] });
  return created.data.number;
}

async function init({ github, repo, cfg, evidence, reply }) {
  const none = { action: "none" };
  const exists = await IO.readLock(github, repo);
  if (exists) {
    await reply("ロック用ブランチはすでにあります。`/bantohan init` は準備のときだけ使えます。");
    return none;
  }
  const { active } = await IO.cfDeployments(cfg);
  const v = active?.versions ?? [];
  if (!active || v.length !== 1 || v[0].percentage !== 100) {
    await reply("STGの稼働中の版が1つ(100%)ではないため、初期版を登録できません。");
    return none;
  }
  const accepted = { version_id: v[0].version_id, deployment_id: active.id, merge_sha: null, note: "初期版(準備で有田さんが置いたもの)" };
  await IO.createLock(github, repo, R.initialState(accepted), evidence);
  await reply(`初期版を accepted として登録しました(バージョンID \`${accepted.version_id}\`)。ロックは FREE です。`);
  return none;
}

async function retry({ github, repo, cfg, c, evidence, reply }) {
  const none = { action: "none" };
  const lock = await IO.readLock(github, repo);
  const s = lock.state;
  const base = R.checkOrder(s, { runId: c.runId, stages: ["BLOCKED"] }, cfg.paused);
  if (!base.ok) {
    await reply(`再開できません(${base.why})。`);
    return none;
  }
  if (c.what === "implement") {
    if (s.blocked_from !== "STARTED" || s.counts.implement_retry >= R.LIMITS.implementRetry) {
      await reply("実装の再開の条件(止まった段階 STARTED、回数)に合いません。");
      return none;
    }
    const prs = await IO.findRunPRs(github, repo, c.runId);
    if (prs.length) {
      await reply("このrun IDのPRがすでにあります。再実装はせず、復旧で PR_OPEN に進めます(`/bantohan check`)。");
      return none;
    }
    const r = await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "BLOCKED" && st.blocked_from === "STARTED" && st.run_id === c.runId && !st.restore_pending
        ? { next: { ...st, stage: "STARTED", blocked_from: null, reason: null, counts: { ...st.counts, implement_retry: st.counts.implement_retry + 1 } }, summary: `bantohan-lock: retry implement ${c.runId}` }
        : null,
    );
    if (!r.done) return none;
    return startClaude(github, repo, "implement", c.runId, null);
  }
  if (c.what === "deploy") {
    if (!["MERGED", "DEPLOYING"].includes(s.blocked_from) || s.counts.deploy_retry >= R.LIMITS.deployRetry) {
      await reply("デプロイの再開の条件(止まった段階、回数)に合いません。");
      return none;
    }
    const { active } = await IO.cfDeployments(cfg);
    if (!R.deploysOnly(active, s.accepted?.version_id)) {
      await reply("STGの稼働中が accepted ではないため、デプロイを再開しません。");
      return none;
    }
    const r = await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "BLOCKED" && st.run_id === c.runId && ["MERGED", "DEPLOYING"].includes(st.blocked_from) && !st.restore_pending
        ? { next: { ...st, stage: "MERGED", blocked_from: null, reason: null, deploy_run: null, deployed: null, counts: { ...st.counts, deploy_retry: st.counts.deploy_retry + 1 } }, summary: `bantohan-lock: retry deploy ${c.runId}` }
        : null,
    );
    if (r.done) await IO.dispatch(github, repo, "bantohan-deploy.yml", { mode: "deploy", run_id: c.runId, target: s.merge_sha });
    return none;
  }
  if (c.what === "signoff") {
    if (s.blocked_from !== "DEPLOYED" || s.counts.signoff_retry >= R.LIMITS.signoffRetry || s.reason === "rejected") {
      await reply("STG確認の再依頼の条件(止まった段階、回数、却下されていない)に合いません。");
      return none;
    }
    if (s.signoff_run) {
      const run = (await github.rest.actions.getWorkflowRun({ ...repo, run_id: s.signoff_run.id })).data;
      if (run.status !== "completed") {
        await reply("元の承認依頼の実行がまだ終わっていません。");
        return none;
      }
      const approvals = (await github.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}/approvals", { ...repo, run_id: run.id })).data;
      const j = R.judgeApprovals(R.approvalsWithRecord(approvals, s, run), run, cfg);
      if (j.kind === "approved") {
        // OK後の失敗: 承認は求め直さず、その実行の bantohan-accept だけを再実行する。
        // 再実行すると承認履歴が空になるので、いま確かめた OK をロックに控えておく
        const ok = { by: cfg.ownerLogin, version_id: s.candidate?.version_id };
        const r = await IO.updateLock(github, repo, evidence, (st) =>
          st.stage === "BLOCKED" && st.run_id === c.runId && st.blocked_from === "DEPLOYED" && st.signoff_run?.id === run.id && st.candidate?.version_id === ok.version_id
            ? { next: { ...st, stage: "DEPLOYED", blocked_from: null, reason: null, signoff_run: { ...st.signoff_run, ok }, counts: { ...st.counts, signoff_retry: st.counts.signoff_retry + 1 } }, summary: `bantohan-lock: retry accept ${c.runId}` }
            : null,
        );
        if (!r.done) return none;
        const jobs = await IO.runJobs(github, repo, run.id, run.run_attempt);
        const accept = jobs.find((j2) => j2.name === "bantohan-accept");
        if (accept) await github.request("POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun", { ...repo, job_id: accept.id });
        return none;
      }
      if (j.kind === "rejected") {
        await reply("却下されたrunは再開できません。");
        return none;
      }
    }
    const r = await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "BLOCKED" && st.run_id === c.runId && st.blocked_from === "DEPLOYED" && !st.restore_pending
        ? { next: { ...st, stage: "DEPLOYED", blocked_from: null, reason: null, signoff_run: null, counts: { ...st.counts, signoff_retry: st.counts.signoff_retry + 1 } }, summary: `bantohan-lock: retry signoff ${c.runId}` }
        : null,
    );
    if (r.done) await IO.dispatch(github, repo, "bantohan-signoff.yml", { run_id: c.runId, version_id: s.candidate.version_id });
    return none;
  }
  return none;
}

async function release({ github, repo, cfg, c, evidence, reply }) {
  const none = { action: "none" };
  const lock = await IO.readLock(github, repo);
  const s = lock.state;
  if (s.run_id !== c.runId || s.stage === "FREE") {
    await reply("release の対象のrunではありません。");
    return none;
  }
  // Claude の実装・修正はこの命令の実行とは別に動くので、動いている間は release しない
  // (この命令の実行自身は数えない。命令は直列なので、先の命令が起動した Claude はもう一覧に出ている)
  if (await IO.claudeBusy(github, repo, { runId: c.runId, includeCommand: false })) {
    await reply("このrun IDの Claude の実装・修正が動いているため release しません。終わるのを待つか、Actions の画面で bantohan-claude の実行を取り消してから、もう一度書いてください。");
    return none;
  }
  const deployRuns = (await IO.listRuns(github, repo, "bantohan-deploy.yml")).filter((r) => (r.display_title ?? r.name ?? "").includes(c.runId));
  const running = deployRuns.filter((r) => r.status !== "completed");
  if (c.mode === "confirm-unknown") {
    const lacks = [];
    if (!cfg.paused) lacks.push("BANTOHAN_PAUSED が true ではない");
    if (running.length) lacks.push("このrun IDの bantohan-deploy に完了していない実行がある");
    const lastDone = deployRuns.map((r) => Date.parse(r.updated_at)).sort((a, b) => b - a)[0];
    if (lastDone && Date.now() - lastDone < 10 * 60 * 1000) lacks.push("最後の実行の完了から10分たっていない");
    let dep;
    try {
      dep = await IO.cfDeployments(cfg);
    } catch (e) {
      lacks.push(`Cloudflareの状態が読めない(${e.message})`);
    }
    if (lacks.length) {
      await reply(`confirm-unknown の条件を満たしません: ${lacks.join(" / ")}`);
      await IO.notify(cfg, `${c.runId} の confirm-unknown を受け付けませんでした: ${lacks.join(" / ")}`, { urgent: true });
      return none;
    }
    const r = await IO.updateLock(github, repo, evidence, (st) =>
      st.run_id === c.runId && st.stage !== "FREE"
        ? {
            next: {
              ...st,
              stage: st.stage === "BLOCKED" ? "BLOCKED" : st.stage,
              admin_closed: { restore_run: st.restore_run, deploy_run: st.deploy_run, by: cfg.ownerLogin },
              restore_run: null,
              deploy_run: null,
              restore_pending: { reason: "release", at: new Date().toISOString(), confirm_unknown: true },
            },
            summary: `bantohan-lock: release confirm-unknown ${c.runId}`,
          }
        : null,
    );
    if (r.done) await IO.dispatch(github, repo, "bantohan-deploy.yml", { mode: "restore", run_id: c.runId, target: s.accepted.version_id, reason: "release" });
    return none;
  }
  // abandon: BLOCKED か、動いている処理が無い使用中
  if (s.stage !== "BLOCKED" && running.length) {
    await reply("動いている処理があるため release しません。");
    return none;
  }
  const { active } = await IO.cfDeployments(cfg);
  if (R.deploysOnly(active, s.accepted?.version_id) && !s.restore_pending) {
    const freed = await IO.updateLock(github, repo, evidence, (st) =>
      st.run_id === c.runId && st.stage !== "FREE" && !st.restore_pending
        ? { next: { ...R.initialState(st.accepted), counts: { ...R.initialState().counts, start_seq: st.counts.start_seq }, last_run_id: c.runId, reason: "release" }, summary: `bantohan-lock: release ${c.runId}` }
        : null,
    );
    await reply(`${c.runId} を終了し、ロックを外しました(STGは accepted のまま)。`);
    if (freed.done) await IO.closeRunIssue(github, repo, s.issue, "release");
    return none;
  }
  if (s.restore_pending) {
    await reply("すでに戻す処理が予定されています。結果を待ってください。成否不明なら管理者手順に従ってください。");
    return none;
  }
  const r = await IO.updateLock(github, repo, evidence, (st) =>
    st.run_id === c.runId && st.stage !== "FREE" && !st.restore_pending
      ? { next: { ...st, restore_pending: { reason: "release", at: new Date().toISOString() } }, summary: `bantohan-lock: release ${c.runId} (restore)` }
      : null,
  );
  if (r.done) await IO.dispatch(github, repo, "bantohan-deploy.yml", { mode: "restore", run_id: c.runId, target: s.accepted.version_id, reason: "release" });
  return none;
}

// Claude のジョブの開始直前の確認(先頭を読み直す)
async function beforeClaude({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const who = context.payload.sender?.login ?? context.actor;
  if (who !== cfg.appLogin) throw new Error(`起動した主体が bantohan-control ではない(${who})`);
  const runId = process.env.RUN_ID;
  const mode = process.env.MODE;
  if (!R.RE.runId.test(runId ?? "") || !["implement", "fix"].includes(mode)) throw new Error("入力の書式が違う");
  const lock = await IO.readLock(github, repo);
  const s = lock.state;
  if (mode === "implement") {
    const ok = R.checkOrder(s, { runId, stages: ["STARTED"] }, cfg.paused);
    const prs = await IO.findRunPRs(github, repo, runId);
    if (!ok.ok || prs.length) throw new Error(`実装を始めない: ${ok.why ?? "このrun IDのPRがすでにある"}`);
  } else {
    const ok = R.checkOrder(s, { runId, stages: ["PR_OPEN"] }, cfg.paused);
    if (!ok.ok || String(s.pr) !== String(process.env.PR)) throw new Error(`修正を始めない: ${ok.why ?? "PRが記録と違う"}`);
  }
  // Claude に渡す値は、命令の文面ではなくロックの記録から作る
  core.setOutput("jira_key", s.jira);
  core.setOutput("jira_summary", String(s.jira_summary ?? "").replace(/[\r\n`$]/g, " "));
  core.setOutput("criteria", JSON.stringify(s.criteria ?? []));
  core.setOutput("branch", `bantohan/${runId}`);
  core.setOutput("pr_title_prefix", `[${runId}] ${s.jira} `);
  core.setOutput("pr", s.pr ? String(s.pr) : "");
}

// Claude のジョブの後: PRを記録する
async function afterClaude({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const runId = process.env.RUN_ID;
  const mode = process.env.MODE;
  const claudeResult = process.env.CLAUDE_RESULT;
  const evidence = IO.evidenceFrom(context, { claude_result: claudeResult });
  const lock = await IO.readLock(github, repo);
  if (mode === "fix") {
    if (claudeResult === "success") return;
    const s = lock.state;
    if (s.stage === "PR_OPEN" && s.run_id === runId) {
      const head = (await github.rest.pulls.get({ ...repo, pull_number: s.pr })).data.head.sha;
      if (await Redo.fix({ github, repo, cfg, evidence, s, head })) return;
    }
    await IO.notify(cfg, `${runId} の修正ジョブが ${claudeResult} で終わりました`);
    return;
  }
  const prs = await IO.findRunPRs(github, repo, runId);
  const legit = prs.filter((p) => IO.isLegitPR(p, runId, cfg, repo) && !p.merged_at && p.state === "open");
  const odd = prs.filter((p) => !IO.isLegitPR(p, runId, cfg, repo));
  const block = async (why) => {
    await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "STARTED" && st.run_id === runId ? { next: { ...st, stage: "BLOCKED", blocked_from: "STARTED", reason: why }, summary: `bantohan-lock: blocked ${runId}` } : null,
    );
    await IO.issueComment(github, repo, lock.state.issue, `止まりました: ${why}`);
    await IO.notify(cfg, `${runId} が止まりました: ${why}`);
  };
  if (odd.length) return block("run IDを含むが条件に合わないPRがある");
  if (legit.length > 1) return block("正規のPRが2件以上ある");
  if (!prs.length && lock.state.run_id === runId && (await Redo.implement({ github, repo, cfg, evidence, s: lock.state }))) return;
  if (legit.length === 0) return block(`PRが作られなかった(Claudeのジョブ: ${claudeResult})`);
  const pr = legit[0];
  await F.inject(runId, "pr-record");
  const r = await IO.updateLock(github, repo, evidence, (st) =>
    st.stage === "STARTED" && st.run_id === runId
      ? { next: { ...st, stage: "PR_OPEN", pr: pr.number, head_sha: pr.head.sha }, summary: `bantohan-lock: pr ${runId} #${pr.number}` }
      : null,
  );
  if (r.done) {
    await IO.issueComment(github, repo, lock.state.issue, `PRを作りました: #${pr.number}`);
    await IO.notify(cfg, `${runId} のPR #${pr.number} ができました`);
  }
  core.setOutput("pr", String(pr.number));
}

module.exports = { control, retry, jiraIssue, reviveWorkflows, beforeClaude, afterClaude, CONTROL_ISSUE_LABEL };
