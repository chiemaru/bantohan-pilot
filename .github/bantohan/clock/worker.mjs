// 外の時計の本体(Cloudflare Workers)。判定は rules.cjs。守るファイル。
// GitHub の鍵でできるのは、コミットに印(commit status)を付けることだけ。番頭はんは印の中身を読まず、自分で見回る。
import rules from "./rules.cjs";
import { probe } from "./probe.mjs";

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const STATE_KEY = "state";
const enc = new TextEncoder();

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// GitHub が渡す鍵(PKCS#1)を、WebCrypto が読める形(PKCS#8)に包む
export function toPkcs8(pem) {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\\n|\s/g, "")), (c) => c.charCodeAt(0));
  if (!pem.includes("BEGIN RSA PRIVATE KEY")) return der;
  const tlv = (tag, body) => {
    const len = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
    return Uint8Array.from([tag, ...len, ...body]);
  };
  const rsa = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return tlv(0x30, [0x02, 0x01, 0x00, ...rsa, ...tlv(0x04, der)]);
}

export async function appJwt(clientId, pem, now) {
  const key = await crypto.subtle.importKey("pkcs8", toPkcs8(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const part = (o) => b64url(enc.encode(JSON.stringify(o)));
  const t = Math.floor(now / 1000);
  const body = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: t - 60, exp: t + 300, iss: clientId })}`;
  return `${body}.${b64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(body)))}`;
}

const send = (token, path, body) =>
  fetch(`https://api.github.com${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "bantohan-clock" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });

async function gh(env, token, path, body) {
  const res = await send(token, path, body);
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
  return res.json();
}

// 合図用の短時間のトークン。このリポジトリの印だけに絞る
async function bellToken(env, now) {
  const jwt = await appJwt(env.BELL_CLIENT_ID, env.BELL_PRIVATE_KEY, now);
  const r = await gh(env, jwt, `/app/installations/${env.BELL_INSTALLATION_ID}/access_tokens`, { repositories: [env.REPO.split("/")[1]], permissions: { statuses: "write" } });
  return r.token;
}

// 無料枠の計算時間は1回10ミリ秒。応答は1件で約13KBあり、読み解く量がそのまま計算時間になるので、要る分だけ読む。
// 見回りの最後の時刻と報告の有無は state が覚えているので、直近の分だけでよい
export async function readFacts(env, token, now, prev) {
  const iso = (t) => new Date(t).toISOString();
  const wf = (file, q) => gh(env, token, `/repos/${env.REPO}/actions/workflows/${file}/runs?${q}`).then((r) => r.workflow_runs);

  let dotsAt = null;
  for (let page = 1; page <= 3; page++) {
    const list = await gh(env, token, `/repos/${env.REPO}/issues/${env.CONTROL_ISSUE}/comments?since=${iso(now - 3 * HOUR)}&per_page=100&page=${page}`);
    for (const c of list) if (c.user?.login === env.DOTS_LOGIN && c.body?.trim() === "/bantohan check") dotsAt = Math.max(dotsAt ?? 0, Date.parse(c.created_at));
    if (list.length < 100) break;
  }

  // 見回りの実行は、名前で種類を見分ける(bantohan-watchdog.yml の run-name)
  const runs = await wf("bantohan-watchdog.yml", "per_page=10");
  const bells = [];
  for (const st of ["queued", "in_progress"]) bells.push(...(await wf("bantohan-bell.yml", `event=status&status=${st}&per_page=5`)));
  const okRuns = runs.filter((r) => r.status === "completed" && r.conclusion === "success").map((r) => ({ name: r.display_title.replace(/^bantohan-watchdog /, ""), at: Date.parse(r.updated_at) }));
  const patrols = okRuns.filter((r) => /^(check|schedule)( paused)?$/.test(r.name));
  const bellsDone = okRuns.map((r) => r.name.match(/^bell-([0-9]+)/)?.[1]).filter(Boolean).map(Number);
  const busy = runs.some((r) => r.status !== "completed") || bells.some((r) => /^bantohan-bell [0-9]+$/.test(r.display_title) && r.status !== "completed");

  // 停止中か: 見回りの名前・停止・再開のうち、いちばん新しいものに従う(停止の変数そのものは公開されていない)
  const last = async (file) => Date.parse((await wf(file, "status=success&per_page=1"))[0]?.updated_at) || 0;
  const seen = runs.length ? { at: Date.parse(runs[0].created_at), paused: / paused$/.test(runs[0].display_title) } : { at: 0, paused: false };
  const [pausedAt, resumedAt] = [await last("bantohan-pause.yml"), await last("bantohan-resume.yml")];
  const paused = Math.max(pausedAt, resumedAt) > seen.at ? pausedAt > resumedAt : seen.paused;

  // その日の報告が済んだ実行を探す。報告は朝いちばんの実行がすることが多いので古い順に見る
  const day = rules.dayStart(now);
  let reported = prev?.report?.day === day && prev.report.ok === true;
  // 確かめる相手の1つが落ちて実行全体が失敗でも、報告は届いていることがある(report ジョブの結果で決める)
  const beats = [];
  if (!reported) for (const st of ["success", "failure"]) beats.push(...(await wf("bantohan-heartbeat.yml", `status=${st}&per_page=100&created=>=${iso(day)}`)));
  for (const r of beats.sort((a, b) => a.id - b.id).slice(0, 10)) {
    const jobs = (await gh(env, token, `/repos/${env.REPO}/actions/runs/${r.id}/jobs?per_page=20`)).jobs;
    if ((reported = jobs.some((j) => j.name === "report" && j.conclusion === "success"))) break;
  }
  return { dotsAt, patrolAt: patrols.length ? Math.max(...patrols.map((r) => r.at)) : null, bellsDone, busy, paused, reported };
}

async function ringBell(env, token) {
  const { object } = await gh(env, token, `/repos/${env.REPO}/git/ref/heads/main`);
  // 印の番号が、合図の番号になる(bantohan-bell はこの番号の名前で見回りを起こす)
  return (await gh(env, token, `/repos/${env.REPO}/statuses/${object.sha}`, { state: "success", context: "bantohan-bell", description: "見回りの合図" })).id;
}

async function slack(env, text) {
  const res = await fetch(env.SLACK_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw Object.assign(new Error(`Slack HTTP ${res.status}`), { refused: true });
}

export async function tick(env, now = Date.now()) {
  const prev = await env.STATE.get(STATE_KEY, "json");
  let token;
  let facts;
  try {
    token = await bellToken(env, now);
    facts = await readFacts(env, token, now, prev);
  } catch (e) {
    facts = { error: e.message };
  }
  const { state, ring, notes } = rules.decide(prev, facts, now);
  // 送れなかった合図は番号が無いままになり、次の回に失敗と数えられる
  if (ring) {
    try {
      state.ring.id = await ringBell(env, token);
    } catch (e) {
      console.log(`合図を送れない: ${e.message}`);
    }
  }
  const outbox = [...(prev?.outbox ?? []), ...notes.map((n) => ({ text: `[番頭はん 時計] ${n}(${rules.jst(now)})`, tries: 0, at: now }))].slice(-20);
  await env.STATE.put(STATE_KEY, JSON.stringify({ ...state, outbox: await deliver(env, outbox, now) }));
}

// Slack に送れなかった知らせは残し、次の回に送り直す。届いたか分からないものは2回まで、断られたものは1日まで。
// 上限に達したものは送らずに1日残し、残っている件数で番頭はんに知らせてもらう
async function deliver(env, outbox, now) {
  const left = [];
  let down = false;
  for (const m of outbox) {
    if (now - m.at >= 2 * DAY) continue;
    if (down || now - m.at >= DAY || (m.unknown && m.tries >= 3)) {
      left.push(m);
      continue;
    }
    try {
      await slack(env, m.unknown ? `${m.text}(すでに届いているかもしれません)` : m.text);
    } catch (e) {
      console.log(`Slack に送れない: ${e.message}`);
      down = true;
      left.push({ ...m, tries: m.tries + 1, unknown: m.unknown || !e.refused });
    }
  }
  return left;
}

// 実機試験(普段は指示が無いので何もしない)。失敗しても時計の仕事には影響させない
export async function runProbe(env, now = Date.now()) {
  const base = `/repos/${env.REPO}`;
  try {
    await probe(env, {
      full: async () => (await gh(env, await appJwt(env.BELL_CLIENT_ID, env.BELL_PRIVATE_KEY, now), `/app/installations/${env.BELL_INSTALLATION_ID}/access_tokens`, {})).token,
      bell: () => bellToken(env, now),
      get: (token, path) => gh(env, token, base + path),
      post: (token, path, body) => send(token, base + path, body),
      ring: (token) => ringBell(env, token),
    }, now);
  } catch (e) {
    console.log(`試験に失敗: ${e.message}`);
  }
}

export default {
  async scheduled(_event, env) {
    await tick(env);
    await runProbe(env);
  },
  // 番頭はんが、時計の生存を確かめるための窓口。最後に読み取りを終えた時刻と、Slack に送れずに残っている件数を返す(試験の間は、その結果の番号も)
  async fetch(req, env) {
    if (new URL(req.url).pathname !== "/health") return new Response("not found", { status: 404 });
    const s = await env.STATE.get(STATE_KEY, "json");
    const trial = (await env.STATE.get("probe", "json")) && (await env.STATE.get("probe-result", "json"));
    return Response.json({ last_ok_at: s?.lastOkAt ? new Date(s.lastOkAt).toISOString() : null, unsent: s?.outbox?.length ?? 0, ...(trial ? { probe: trial } : {}) });
  },
};
