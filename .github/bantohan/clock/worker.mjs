// 外の時計の本体(Cloudflare Workers)。判定は rules.cjs。守るファイル。
// GitHub の鍵でできるのは、コミットに印(commit status)を付けることだけ。番頭はんは印の中身を読まず、自分で見回る。
import rules from "./rules.cjs";

const HOUR = 3600 * 1000;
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

async function gh(env, token, path, body) {
  const res = await fetch(`https://api.github.com${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "bantohan-clock" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
  return res.json();
}

// 合図用の短時間のトークン。このリポジトリの印だけに絞る
async function bellToken(env, now) {
  const jwt = await appJwt(env.BELL_CLIENT_ID, env.BELL_PRIVATE_KEY, now);
  const r = await gh(env, jwt, `/app/installations/${env.BELL_INSTALLATION_ID}/access_tokens`, { repositories: [env.REPO.split("/")[1]], permissions: { statuses: "write" } });
  return r.token;
}

async function readFacts(env, token, now) {
  const iso = (t) => new Date(t).toISOString();
  const wf = (file, q) => gh(env, token, `/repos/${env.REPO}/actions/workflows/${file}/runs?${q}`).then((r) => r.workflow_runs);

  let dotsAt = null;
  for (let page = 1; page <= 3; page++) {
    const list = await gh(env, token, `/repos/${env.REPO}/issues/${env.CONTROL_ISSUE}/comments?since=${iso(now - 3 * HOUR)}&per_page=100&page=${page}`);
    for (const c of list) if (c.user?.login === env.DOTS_LOGIN && c.body?.trim() === "/bantohan check") dotsAt = Math.max(dotsAt ?? 0, Date.parse(c.created_at));
    if (list.length < 100) break;
  }

  const bells = await wf("bantohan-bell.yml", "status=success&per_page=20");
  const times = bells.map((r) => Date.parse(r.created_at));

  // その日の報告が済んだ実行を探す。報告は朝いちばんの実行がすることが多いので古い順に見る
  let reported = false;
  const beats = await wf("bantohan-heartbeat.yml", `status=success&per_page=100&created=>=${iso(rules.dayStart(now))}`);
  for (const r of beats.reverse().slice(0, 10)) {
    const jobs = (await gh(env, token, `/repos/${env.REPO}/actions/runs/${r.id}/jobs?per_page=20`)).jobs;
    if ((reported = jobs.some((j) => j.name === "report" && j.conclusion === "success"))) break;
  }
  return { dotsAt, patrolAt: times.length ? Math.max(...times) : null, bellsLastHour: times.filter((t) => now - t < HOUR).length, reported };
}

async function ringBell(env, token) {
  const { object } = await gh(env, token, `/repos/${env.REPO}/git/ref/heads/main`);
  await gh(env, token, `/repos/${env.REPO}/statuses/${object.sha}`, { state: "success", context: "bantohan-bell", description: "見回りの合図" });
}

async function slack(env, text) {
  const res = await fetch(env.SLACK_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Slack HTTP ${res.status}`);
}

export async function tick(env, now = Date.now()) {
  const prev = await env.STATE.get(STATE_KEY, "json");
  let token;
  let facts;
  try {
    token = await bellToken(env, now);
    facts = await readFacts(env, token, now);
  } catch (e) {
    facts = { error: e.message };
  }
  const { state, ring, notes } = rules.decide(prev, facts, now);
  // 送れなかった合図も1回と数える。次の回に送り直す
  if (ring) await ringBell(env, token).catch((e) => console.log(`合図を送れない: ${e.message}`));
  // Slack に送れなかった文は残し、次の回に送り直す(時刻は知らせが必要になった時)
  const outbox = [...(prev?.outbox ?? []), ...notes.map((n) => `[番頭はん 時計] ${n}(${rules.jst(now)})`)].slice(-10);
  while (outbox.length) {
    try {
      await slack(env, outbox[0]);
      outbox.shift();
    } catch (e) {
      console.log(`Slack に送れない: ${e.message}`);
      break;
    }
  }
  await env.STATE.put(STATE_KEY, JSON.stringify({ ...state, outbox }));
}

export default {
  async scheduled(_event, env) {
    await tick(env);
  },
  // 番頭はんが、時計の生存を確かめるための窓口。最後に動いた時刻と、Slack に送れずに残っている件数だけを返す
  async fetch(req, env) {
    if (new URL(req.url).pathname !== "/health") return new Response("not found", { status: 404 });
    const s = await env.STATE.get(STATE_KEY, "json");
    return Response.json({ last_run_at: s?.lastRunAt ? new Date(s.lastRunAt).toISOString() : null, unsent: s?.outbox?.length ?? 0 });
  },
};
