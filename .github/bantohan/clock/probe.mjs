// 時計の鍵の実機試験(docs/auto-recovery.md 7章 R3)。守るファイル。
// KV のキー「probe」に試験の指示があるときだけ動く。書けるのは Cloudflare の持ち主だけ。普段は何もしない。
// 指示: {"id":"1","deny":true,"rings":10,"run":"AIBAGAN-52-r1"} … id を変えると最初からやり直す
const KEY = "probe";
const RESULT = "probe-result";
const MAX_RINGS = 10;

// 断られるのが正しい操作。通ってしまっても害が出ないものだけを選ぶ
const DENY = [
  ["comment", (env) => [`/issues/${env.CONTROL_ISSUE}/comments`, { body: "試験: 時計の鍵で書けてしまったコメント。Claude に知らせてください" }]],
  ["push", (env, main) => ["/git/refs", { ref: "refs/heads/clock-probe", sha: main }]],
  ["dispatch", () => ["/actions/workflows/bantohan-heartbeat.yml/dispatches", { ref: "main" }]],
];

// api: { full(): 絞らないトークン, bell(): 合図用のトークン, post(token, path, body): 応答, get(token, path), ring(token): 合図の番号 }
export async function probe(env, api, now) {
  const order = await env.STATE.get(KEY, "json");
  if (!order) return null;
  const old = await env.STATE.get(RESULT, "json");
  const r = old?.id === order.id ? old : { id: order.id, rings: [] };
  const save = () => env.STATE.put(RESULT, JSON.stringify(r));
  const rings = Math.min(Number(order.rings) || 0, MAX_RINGS);

  if (order.deny && !r.deny) {
    const token = await api.full();
    const main = (await api.get(token, "/git/ref/heads/main")).object.sha;
    r.deny = {};
    for (const [name, make] of DENY) r.deny[name] = (await api.post(token, ...make(env, main))).status;
    await save();
  }
  // 試験用の PR に、時計の名義で偽の合格を付ける(マージが断られるかは、番頭はんの probe ジョブが見る)
  if (/^[A-Z][A-Z0-9]*-[0-9]+-r[0-9]+$/.test(order.run ?? "") && !r.forged) {
    const token = await api.bell();
    const pr = (await api.get(token, "/pulls?state=open&per_page=50")).find((p) => p.title.startsWith(`[${order.run}] `));
    if (pr) {
      const res = await api.post(token, `/statuses/${pr.head.sha}`, { state: "success", context: "bantohan-gate", description: "試験: 時計が書いた偽の合格" });
      r.forged = { pr: pr.number, status: res.status };
      await save();
    }
  }
  if (r.rings.length < rings) {
    r.rings.push({ id: await api.ring(await api.bell()).catch(() => null), at: new Date(now).toISOString() });
    await save();
  }
  return r;
}
