// 試験用の仕掛け(段階1の宿題 B: 外から狙って起こせない瞬間を実機で起こす)。守るファイル。
// test-faults.json に書いたチケットでだけ動く。一覧の変更は bantohan-protected-merge(Shin の承認1回)を通す。
// 一覧に無いチケット、一覧が無い・空のときは何もしない(本運用の動きは変わらない)。
"use strict";

const fs = require("node:fs");
const path = require("node:path");

// 仕掛けを入れられる場所と、そこで使える do。ここに無い組み合わせは使えない
const POINTS = {
  "merge-before": { what: "gate の merge で、ルールセットと再判定を確かめる前(delay で外から割り込む時間を作る)", dos: ["crash", "delay"] },
  "merge-after": { what: "gate の merge で、PR をマージした直後・ロックを MERGED にする前", dos: ["crash", "delay"] },
  "merge-main": { what: "gate の merge で、main の先頭を読み直したところ(fake-moved: 1回だけ「判定後に main が進んだ」ことにする)", dos: ["fake-moved"] },
  "pr-record": { what: "bantohan-claude の記録で、PR を見つけた後・ロックを PR_OPEN にする前", dos: ["crash"] },
  "tested-artifacts": { what: "gate の test 確認で、成果物 tested-sha を読むところ(fake-other-run: 1回だけ別の実行の成果物にすり替える)", dos: ["fake-other-run"] },
  "deploy-start": { what: "bantohan-deploy で、ロックを DEPLOYING にした直後・STG に書き込む前", dos: ["crash", "delay"] },
  "deploy-write": { what: "bantohan-deploy の stg ジョブで、書き込みの代わりに「書き込み失敗」と報告する(fail)", dos: ["fail"] },
  "deploy-record": { what: "bantohan-deploy で、STG に書き込んだ後・deployed を記録する前", dos: ["crash", "delay"] },
  "settle-approvals": { what: "bantohan-settle で、承認履歴を読んだところ(fake-other-reviewer: 審査した人を有田さん以外にすり替える)", dos: ["fake-other-reviewer"] },
  "probe-merge": { what: "gate の判定が待ちの間に、番頭はん以外の名義の偽の合格を書き、合格前のマージを GITHUB_TOKEN と App の両方で試す(attempt: 1回だけ。どちらも GitHub に断られるのが正しい。by を書くと、その名義の偽の合格が付くまで待ってから試す)", dos: ["attempt"] },
  "stg-clock": { what: "bantohan-deploy の stg ジョブで、STG 用のトークンで外の時計の中身を読む・書くのを試す(attempt: 両方断られるのが正しい)", dos: ["attempt"] },
  "accept-active": { what: "bantohan-accept で、STG の稼働中の版を読んだところ(fake-other-version: 1回だけ「承認待ちの間に STG が変わった」ことにする)", dos: ["fake-other-version"] },
  "gate-wait": { what: "gate の判定の待ち時間の上限(分)", dos: [] },
};
const MAX_DELAY_SEC = 600;

function jiraOf(runId) {
  const m = /^([A-Z][A-Z0-9]+-\d+)-r\d+$/.exec(String(runId ?? ""));
  return m ? m[1] : null;
}

// 一覧の形を確かめる。おかしな項目は使わない(理由を返す)
function validate(list) {
  const ok = [];
  const bad = [];
  for (const f of Array.isArray(list?.faults) ? list.faults : []) {
    const why = [];
    if (!/^[A-Z][A-Z0-9]+-\d+$/.test(String(f?.jira ?? ""))) why.push("jira の書式");
    if (!POINTS[f?.at]) why.push(`場所 ${f?.at} は無い`);
    if (f?.at === "gate-wait") {
      if (!(Number.isInteger(f.minutes) && f.minutes >= 1 && f.minutes <= 60)) why.push("minutes は1〜60");
    } else if (POINTS[f?.at] && !POINTS[f.at].dos.includes(f?.do)) {
      why.push(`${f.at} で使える do は ${POINTS[f.at].dos.join("・")}`);
    } else if (f?.do === "delay") {
      if (!(Number.isInteger(f.seconds) && f.seconds >= 1 && f.seconds <= MAX_DELAY_SEC)) why.push(`seconds は1〜${MAX_DELAY_SEC}`);
    }
    (why.length ? bad : ok).push(why.length ? `${JSON.stringify(f)}: ${why.join("、")}` : f);
  }
  return { ok, bad };
}

function load(dir = __dirname) {
  try {
    return validate(JSON.parse(fs.readFileSync(path.join(dir, "test-faults.json"), "utf8")));
  } catch (e) {
    if (e.code === "ENOENT") return { ok: [], bad: [] };
    return { ok: [], bad: [`test-faults.json が読めない: ${e.message}`] };
  }
}

function find(list, runId, at) {
  const key = jiraOf(runId);
  if (!key) return null;
  return list.find((f) => f.jira === key && f.at === at && (!f.run || f.run === runId)) ?? null;
}

// 場所 at に仕掛けがあれば起こす。crash は例外、delay は待つ
async function inject(runId, at, { list = load().ok, log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const f = find(list, runId, at);
  if (!f || !["crash", "delay"].includes(f.do)) return null;
  if (f.do === "delay") {
    log(`試験用の仕掛け: ${runId} ${at} で ${f.seconds} 秒待ちます`);
    await sleep(f.seconds * 1000);
    return f;
  }
  log(`試験用の仕掛け: ${runId} ${at} でわざと止めます`);
  throw new Error(`試験用の仕掛け: ${at} でわざと止めました(${runId})`);
}

// すり替え(fake-*・fail)の仕掛けがあれば、その項目を返す。無ければ null
function fake(runId, at, { list = load().ok } = {}) {
  const f = find(list, runId, at);
  return f && !["crash", "delay"].includes(f.do) ? f : null;
}

// 1回だけ使う仕掛け: 実行記録の Issue に目印のコメントが無ければ、目印を書いて true を返す。
// 2回目からは false(次の判定は本物どおりに進む)。目印が書けなければ仕掛けは使わない
async function fakeOnce(github, repo, issue, runId, at, { list = load().ok, log = console.log } = {}) {
  const f = fake(runId, at, { list });
  if (!f || !Number.isInteger(issue)) return null;
  const mark = `<!-- bantohan-fault ${runId} ${at} -->`;
  const comments = await github.paginate(github.rest.issues.listComments, { ...repo, issue_number: issue, per_page: 100 });
  if (comments.some((c) => String(c.body ?? "").includes(mark))) return null;
  await github.rest.issues.createComment({ ...repo, issue_number: issue, body: `${mark}\n試験用の仕掛け: ${at} で ${f.do} を1回だけ使います(${f.test ?? runId})。` });
  log(`試験用の仕掛け: ${runId} ${at} で ${f.do} を1回だけ使います`);
  return f;
}

function gateWaitMinutes(runId, normal, list = load().ok) {
  const f = find(list, runId, "gate-wait");
  return f ? f.minutes : normal;
}

module.exports = { POINTS, MAX_DELAY_SEC, jiraOf, validate, load, find, inject, fake, fakeOnce, gateWaitMinutes };
