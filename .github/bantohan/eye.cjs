// 見る役(bantohan-eye): 非公開の2つのリポジトリの状態を読み、止まっているときだけ印を付けて起こす。守るファイル。
// このリポジトリの実行の記録は公開なので、出してよいのは「成功したか・起こした件数・決まった文」だけ。
// - 非公開側は、下の client だけで読む(actions/github-script の Octokit は、デバッグの記録に住所を出すことがある)
// - エラーの中身・API の応答・PR の番号・題名・チケットのキーは、記録・成果物・ジョブの出力に出さない。詳しい中身は Slack だけに書く
// 変数 BANTOHAN_EYE: 空 = 無効 / design・card = その片方だけで試す / on = 有田さんが採用した後の通常運用
"use strict";

const crypto = require("node:crypto");
const E = require("./eye-rules.cjs");
const N = require("./notice.cjs");

const EYE_FILE = "bantohan-eye.yml";
const DESIGN_REPO = "bantohan-design";
const PAGES = 20;
const FAILS = 3; // 続けて読めなかったら知らせる回数

// 中身を持たないエラー。message は決まった文だけ
class Unread extends Error {}

function client(token) {
  const call = async (path, init = {}) => {
    let res;
    try {
      res = await fetch(`https://api.github.com${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "bantohan-eye" },
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) return await res.json();
    } catch {
      throw new Unread("応答がない");
    }
    throw new Unread("読めない");
  };
  const pages = async (path, pick = (x) => x, enough = () => false) => {
    const out = [];
    for (let page = 1; page <= PAGES; page++) {
      const list = pick(await call(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`));
      if (!Array.isArray(list)) throw new Unread("形が違う");
      out.push(...list);
      if (list.length < 100 || enough(list)) return out;
    }
    throw new Unread("多すぎて読み切れない"); // 途中までの数で上限を判断しない
  };
  return { call, pages };
}

// 見る相手。App が入っているのが、決めた2つだけであることも確かめる
async function targets(api) {
  const list = (await api.call("/installation/repositories?per_page=100")).repositories;
  const design = list?.filter((r) => r.name === DESIGN_REPO) ?? [];
  const card = list?.filter((r) => r.name !== DESIGN_REPO) ?? [];
  if (design.length !== 1 || card.length !== 1) throw new Unread("App の入っているリポジトリが設計と違う");
  return { design: `/repos/${design[0].full_name}`, card: `/repos/${card[0].full_name}` };
}

const runsOf = (api, base, file, query = "") => api.pages(`${base}/actions/workflows/${file}/runs?${query}`, (x) => x.workflow_runs);
const recent = async (api, base, file) => (await api.call(`${base}/actions/workflows/${file}/runs?per_page=100`)).workflow_runs;
const mainSha = async (api, base) => (await api.call(`${base}/commits/main/status?per_page=1`)).sha;
const guardStopped = async (api, base) => (await api.call(`${base}/issues?labels=main-guard:stopped&state=open&per_page=1`)).length > 0;

// ---------- 1つのリポジトリの今 ----------

async function look(api, kind, base, { ticket, logins, now }) {
  const K = E.KINDS[kind];
  const main = await mainSha(api, base);
  if (!/^[0-9a-f]{40}$/.test(main ?? "")) throw new Unread("main が読めない");
  if (await guardStopped(api, base)) return { main, stalls: [], runs: {} };
  const runs = {};
  for (const file of [K.gate, K.claude, K.wake, E.GUARD, ...K.others]) runs[file] = await recent(api, base, file);

  const merged = (await api.call(`${base}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=30`)).find((p) => p.merge_commit_sha === main && p.merged_at);
  const seen = Object.values(runs).flat().filter((r) => r.head_sha === main).map((r) => Date.parse(r.created_at));
  const since = merged ? Date.parse(merged.merged_at) : seen.length ? Math.min(...seen) : null;
  const stalls = [E.guardStall({ main, runs, since, now })];

  const full = base.replace("/repos/", "");
  const open = (await api.pages(`${base}/pulls?state=open&base=main`)).filter((p) => !p.draft && p.head.repo?.full_name === full && p.head.ref.startsWith(K.prefix));
  for (const pr of open) {
    const comments = await api.pages(`${base}/issues/${pr.number}/comments`);
    const reviews = await api.pages(`${base}/pulls/${pr.number}/reviews`);
    const s = E.prStall(kind, { pr, comments, reviews, runs, logins, now });
    if (s) stalls.push({ ...s, url: pr.html_url });
  }
  if (kind === "card" && ticket?.id && !open.length) {
    const waiting = (await api.call(`${base}/issues?labels=bantohan:merged&state=closed&per_page=1`)).length > 0;
    stalls.push(E.ticketStall({ ticket, open: open.length, merged: waiting, runs, now }));
  }
  return { main, runs, stalls: stalls.filter(Boolean) };
}

// ---------- 起こした記録 ----------

const monthStart = (now) => Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);

// 印は、付けたときの main の先頭に残る。今月と直近7日に先頭だったコミットを全部見る
async function ledger(api, base, main, login, now) {
  const from = Math.min(monthStart(now), now - 7 * E.DAY);
  const closed = await api.pages(`${base}/pulls?state=closed&base=main&sort=updated&direction=desc`, (x) => x, (l) => Date.parse(l.at(-1).updated_at) < from);
  const guards = await runsOf(api, base, E.GUARD, `created=${encodeURIComponent(`>=${new Date(from - E.DAY).toISOString()}`)}`);
  // 期間の始めに先頭だったコミットも入れるため、マージは期間の前の最後の1つまで見る
  const merges = closed.filter((p) => p.merged_at).sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at));
  const before = merges.findIndex((p) => Date.parse(p.merged_at) < from);
  const shas = new Set([main, ...guards.map((r) => r.head_sha), ...(before < 0 ? merges : merges.slice(0, before + 1)).map((p) => p.merge_commit_sha)]);
  const all = [];
  for (const sha of shas) for (const s of await api.pages(`${base}/commits/${sha}/statuses`)) all.push(s);
  const days = new Map(all.map((s) => E.parseDay(s, login)).filter(Boolean).map((d) => [d.day, d.minutes]));
  return { days, marks: all.map((s) => E.parseMark(s, login)).filter((m) => m && m.at >= from) };
}

// 起こしたときの、受け手の様子。実行の名前の終わりが「 -」のものは、この印とは別の印の実行
async function replyOf(api, base, K, marks, runs) {
  const list = (runs[K.wake] ?? []).filter((r) => !String(r.display_title).endsWith(" -")).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const wakes = marks.filter((m) => m.type === E.WAKE).map((m) => m.at).sort((a, b) => a - b);
  const runFor = (at) => list.find((r) => Date.parse(r.created_at) >= at - E.MIN && Date.parse(r.created_at) < at + 10 * E.MIN);
  const isPaused = (r) => Boolean(r) && String(r.display_title).includes("停止中");
  const paused = wakes.filter((at) => isPaused(runFor(at)));
  const run = wakes.length ? runFor(wakes.at(-1)) : null;
  if (!run) return { state: null, paused };
  if (isPaused(run)) return { state: "paused", paused };
  if (run.status !== "completed" || run.conclusion !== "failure") return { state: "ok", paused };
  const jobs = (await api.call(`${base}/actions/runs/${run.id}/jobs?per_page=100`)).jobs;
  return { state: jobs.every((j) => !(j.steps ?? []).length) ? "unstarted" : "ok", paused };
}

// ---------- 分数 ----------

// 1日分の消費と、実行中の上限。実行は1日に数百件あり、1か月分をまとめて読むと GitHub の回数の上限を超えるので、
// 終わった日の合計は非公開側に記録して、次からは読み直さない
async function dayUsage(api, base, kind, day, pick = () => true) {
  const all = await api.pages(`${base}/actions/runs?created=${day}`, (x) => x.workflow_runs);
  if (all.length >= 1000) throw new Unread("多すぎて読み切れない"); // 絞り込んだ一覧は1,000件までしか返らない
  const list = all.filter(pick);
  const running = list.filter((r) => r.status !== "completed").reduce((s, r) => s + E.limitOf(kind, r), 0);
  // やり直しが動いている実行は、終わった前の回の分も数える
  const done = list.filter((r) => (r.status === "completed" ? r.conclusion !== "skipped" : r.run_attempt > 1)).map((r) => r.id);
  let used = 0;
  const next = async () => {
    for (let id = done.pop(); id; id = done.pop()) {
      const m = E.billed(await api.pages(`${base}/actions/runs/${id}/jobs?filter=all`, (x) => x.jobs));
      used += m; // await をまたいで足すと、並べて読んだ分が消える
    }
  };
  await Promise.all(Array.from({ length: 8 }, next));
  return { used, running };
}

const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
// 今月の日。closed は、終わって3時間たち、記録してよい日
function monthDays(now) {
  const out = [];
  for (let t = monthStart(now); t <= now; t += E.DAY) out.push({ day: dayOf(t), closed: now >= t + E.DAY + E.SETTLE });
  return out;
}

// 今月の合計。終わった日の記録が1日でも欠けていれば、確かめられないとする
async function usage(api, base, kind, days, now) {
  const total = { used: 0, running: 0 };
  // 先月の実行のうち、今月に入ってからやり直したもの・まだ動いているもの(GitHub でやり直せるのは30日前まで)
  const start = monthStart(now);
  for (let t = start - 30 * E.DAY; t < start; t += E.DAY) {
    const u = await dayUsage(api, base, kind, dayOf(t), (r) => r.status !== "completed" || (r.run_attempt > 1 && Date.parse(r.run_started_at) >= start));
    total.used += u.used;
    total.running += u.running;
  }
  for (const d of monthDays(now)) {
    const known = days.get(d.day);
    if (d.closed && known === undefined) throw new Unread("終わった日の記録が無い");
    // やり直した実行は、最初に動いた日の一覧に出る。記録できるようになった後のやり直しは、記録に足す(二重に数えることはあっても、漏らさない)
    const again = (r) => r.run_attempt > 1 && Date.parse(r.run_started_at) >= Date.parse(d.day) + E.DAY + E.SETTLE;
    const u = await dayUsage(api, base, kind, d.day, d.closed ? again : undefined);
    total.used += u.used + (d.closed ? known : 0);
    total.running += u.running;
  }
  return total;
}

// まだ記録の無い、終わった日を1日分だけ記録する。月の途中で使い始めると、1時間に1日分ずつ追い付く
async function fillDay(api, base, kind, main, days, now) {
  const d = monthDays(now).find((x) => x.closed && !days.has(x.day));
  if (!d) return;
  const u = await dayUsage(api, base, kind, d.day);
  if (u.running) return; // まだ動いているものがある
  await api.call(`${base}/statuses/${main}`, { method: "POST", body: JSON.stringify({ state: "success", context: E.DAYS, description: `d1 ${d.day} ${u.used}` }) });
}

// 起こした後の3時間に動いたものを、ワークフローを問わず全部その復旧から派生した分とみなす(ふつうの処理も混ざるので多めになる)
async function spent(api, base, marks, now) {
  const wakes = marks.filter((m) => m.type === E.WAKE && m.at >= monthStart(now)).sort((a, b) => a.at - b.at);
  const counted = new Set();
  const out = [];
  for (const w of wakes) {
    const at = (t) => new Date(t).toISOString().replace(/\.\d+/, "");
    const list = now - w.at < E.SETTLE ? null : await api.pages(`${base}/actions/runs?created=${at(w.at - E.MIN)}..${at(w.at + E.SETTLE)}`, (x) => x.workflow_runs);
    if (list?.length >= 1000) throw new Unread("多すぎて読み切れない");
    if (!list || list.some((r) => r.event !== "schedule" && r.status !== "completed")) {
      out.push({ minutes: w.minutes, actual: null });
      continue;
    }
    let actual = 0;
    for (const r of list) {
      if (r.event === "schedule" || r.conclusion === "skipped" || counted.has(r.id)) continue;
      counted.add(r.id);
      const m = E.billed(await api.pages(`${base}/actions/runs/${r.id}/jobs?filter=all`, (x) => x.jobs));
      actual += m;
    }
    out.push({ minutes: w.minutes, actual });
  }
  return out;
}

// ---------- 本体 ----------

async function run({ github, context, core, env = process.env, now = Date.now() }) {
  const pilot = { github, repo: context.repo };
  const mode = String(env.BANTOHAN_EYE ?? "").trim();
  const kinds = mode === "on" ? ["design", "card"] : ["design", "card"].filter((k) => k === mode);
  if (!kinds.length) return core.info("見る役は無効");
  if (String(env.BANTOHAN_PAUSED ?? "").toLowerCase() === "true") return core.info("停止中。何もしない");
  const label = { design: "設計書", card: "カード" };
  // 知らせの中身は Slack だけ。届かなければ、公開の Issue には決まった文だけを残す
  const slack = async (text) => {
    try {
      await N.send(env.SLACK_WEBHOOK_URL, `[番頭はん 見る役] ${text}`);
    } catch (e) {
      await N.post(pilot, env.BANTOHAN_OWNER_LOGIN || "shin-arita", { from: "非公開の作業", unknown: Boolean(e.unknown) });
    }
  };
  let woke = 0;
  let failed = false;
  try {
    const api = client(env.EYE_TOKEN);
    const base = await targets(api);
    const login = env.BANTOHAN_EYE_LOGIN;
    if (!login) throw new Unread("App の名前が決まっていない");
    const logins = { codex: "chatgpt-codex-connector[bot]", dots: env.BANTOHAN_DOTS_LOGIN || "chiemaru-bantohan", owner: env.BANTOHAN_OWNER_LOGIN || "shin-arita" };
    const ticket = { id: /^[0-9a-f]{16}$/.test(env.TICKET_ID ?? "") ? env.TICKET_ID : "", late: env.TICKET_LATE === "true" };
    if (kinds.includes("card") && env.TICKET_RESULT !== "success") failed = true;

    const seen = {};
    for (const kind of kinds) {
      try {
        seen[kind] = await look(api, kind, base[kind], { ticket, logins, now });
      } catch {
        failed = true;
      }
    }
    // 上限は2つのリポジトリの合計で見るので、どちらかの記録が読めなければ起こさない
    const main = {};
    const book = {};
    for (const kind of ["design", "card"]) {
      main[kind] = seen[kind]?.main ?? (await mainSha(api, base[kind]));
      book[kind] = await ledger(api, base[kind], main[kind], login, now);
    }
    if (Object.values(seen).some((s) => s.stalls.length)) {
      const marks = {};
      const cost = [];
      for (const kind of ["design", "card"]) {
        marks[kind] = book[kind].marks;
        cost.push(...(await spent(api, base[kind], marks[kind], now)));
      }
      // 今日の実行を全部読むので、起こすと決まってから1回だけ読む
      let month;
      const consumed = async () => {
        try {
          const list = [await usage(api, base.design, "design", book.design.days, now), await usage(api, base.card, "card", book.card.days, now)];
          return { used: list[0].used + list[1].used, running: list[0].running + list[1].running };
        } catch {
          return { used: NaN, running: NaN }; // 起こさずに知らせる
        }
      };
      const wakes = () => Object.values(marks).flat().filter((m) => m.type === E.WAKE && m.at >= monthStart(now));
      for (const kind of kinds) {
        const s = seen[kind];
        if (!s?.stalls.length) continue;
        const cap = /^\d{1,3}$/.test(env.BANTOHAN_EYE_MINUTES ?? "") ? Number(env.BANTOHAN_EYE_MINUTES) : NaN;
        const budget = E.budget({ cap, marks: cost });
        const facts = { kind, stalls: s.stalls, marks: marks[kind], total: wakes().length, reply: await replyOf(api, base[kind], E.KINDS[kind], marks[kind], s.runs), now };
        let p = E.plan({ ...facts, budget });
        if (p.wake.length) {
          month ??= await consumed();
          const total = /^\d{1,5}$/.test(env.BANTOHAN_EYE_TOTAL ?? "") ? Number(env.BANTOHAN_EYE_TOTAL) : NaN;
          const share = E.shared({ total, ...month, marks: cost, now });
          p = E.plan({ ...facts, budget: (minutes) => (budget(minutes).ok ? share(minutes) : budget(minutes)) });
        }
        const mark = (context, minutes, keys) =>
          api.call(`${base[kind]}/statuses/${s.main}`, { method: "POST", body: JSON.stringify({ state: "success", context, description: E.describe(minutes, keys) }) });
        if (p.wake.length && (await mainSha(api, base[kind])) === s.main && !(await guardStopped(api, base[kind]))) {
          try {
            await mark(E.WAKE, p.minutes, p.wake.map((x) => x.key));
            woke++;
          } catch {
            failed = true; // 付いたか分からない。もう一度は付けず、次の見回りで記録を読み直す
            await slack(`${label[kind]}: 起こす印を付けられたか分かりません。次の見回りで確かめます`);
          }
          const minutes = p.minutes;
          marks[kind].push({ type: E.WAKE, at: now, minutes, keys: p.wake.map((x) => E.hash(x.key)) });
          cost.push({ minutes, actual: null });
        }
        for (const t of p.tell) {
          await mark(E.NOTE, 0, [t.key]); // 先に記録する(同じことを2回知らせない)
          await slack(`【有田さんの番】${label[kind]}: ${t.text}${t.stall ? `\n${t.stall.what}` : ""}${t.stall?.url ? `\n${t.stall.url}` : ""}`);
        }
      }
    }
    for (const kind of ["design", "card"]) await fillDay(api, base[kind], kind, main[kind], book[kind].days, now);
  } catch {
    failed = true;
  }
  core.info(`起こした件数: ${woke}`);
  if (!failed) return;
  // 3回続けて読めなかったときに1回だけ知らせる
  try {
    const runs = (await github.rest.actions.listWorkflowRuns({ ...context.repo, workflow_id: EYE_FILE, status: "completed", per_page: 10 })).data.workflow_runs.filter((r) => r.id !== context.runId);
    const row = runs.findIndex((r) => r.conclusion !== "failure");
    if ((row < 0 ? runs.length : row) === FAILS - 1) await slack(`【有田さんの番】見る役が${FAILS}回続けて状態を読めませんでした。その間は起こしません。Claude に調べるよう伝えてください`);
  } catch {
    core.info("続けて失敗した回数を確かめられない");
  }
  core.setFailed("状態を読めないところがあった");
}

// ---------- Jira(読むだけ。環境 control のジョブで動く) ----------

// 15分以上始まっていない ai-ready のチケットがあるか。キーと時刻は出さず、元に戻せない印だけを次のジョブに渡す
async function findTicket({ core, env = process.env, now = Date.now() }) {
  try {
    const project = env.BANTOHAN_EYE_JIRA_PROJECT ?? "";
    if (!/^[A-Z][A-Z0-9]{0,9}$/.test(project)) throw new Unread("読めない");
    const auth = Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString("base64");
    const get = async (path) => {
      const res = await fetch(`${env.JIRA_BASE_URL.replace(/\/+$/, "")}${path}`, { headers: { authorization: `Basic ${auth}`, accept: "application/json" }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Unread("読めない");
      return res.json();
    };
    const jql = `project = ${project} AND status = "未着手" AND labels = ai-ready ORDER BY created ASC`;
    const key = (await get(`/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&maxResults=1&fields=summary`)).issues?.[0]?.key;
    if (!key) return core.info("確かめた");
    const j = await get(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=created&expand=changelog`);
    const at = readyAt(j.changelog, j.fields?.created);
    if (at === null) throw new Unread("読めない");
    if (now - at >= 15 * E.MIN) {
      core.setOutput("id", crypto.createHmac("sha256", env.JIRA_API_TOKEN).update(`${key} ${at}`).digest("hex").slice(0, 16));
      core.setOutput("late", String(now - at >= 105 * E.MIN));
    }
    core.info("確かめた");
  } catch {
    core.setFailed("チケットの状態を読めない");
  }
}

// ai-ready が最後に付いた時刻。履歴を全部読めなければ null。付けた記録が無ければ、作ったときから付いていたとみなす
function readyAt(changelog, created) {
  const list = changelog?.histories ?? [];
  const has = (s) => String(s ?? "").split(/\s+/).includes("ai-ready");
  const times = list.filter((h) => (h.items ?? []).some((i) => i.field === "labels" && has(i.toString) && !has(i.fromString))).map((h) => Date.parse(h.created));
  if (!(changelog?.total <= list.length)) return null;
  const t = times.length ? Math.max(...times) : Date.parse(created);
  return Number.isFinite(t) ? t : null;
}

module.exports = { run, findTicket, readyAt, client, targets };
