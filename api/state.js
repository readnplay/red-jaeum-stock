// 빨강 자음 재고: 상태 한 덩어리를 Upstash Redis에 저장해요. 키는 환경변수에서만 읽어요.
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const KEY = 'redjaeum:state';
const COLS = ['lots', 'days', 'plan', 'orders', 'notes'];
const EMPTY = () => ({ v: 0, cfg: {}, lots: {}, days: {}, plan: {}, orders: {}, notes: {} });
const SCRIPT = "local c=redis.call('GET',KEYS[1]) local v=0 if c then v=cjson.decode(c).v end if v==tonumber(ARGV[1]) then redis.call('SET',KEYS[1],ARGV[2]) redis.call('SET',KEYS[2],ARGV[2]) return 1 end return 0";

async function redis(cmd) {
  const r = await fetch(URL_, { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}
async function load() {
  const s = await redis(['GET', KEY]);
  return s ? { ...EMPTY(), ...JSON.parse(s) } : EMPTY();
}
function apply(st, op) {
  const ok = x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(x);
  const small = d => d && typeof d === 'object' && !Array.isArray(d) && JSON.stringify(d).length < 2000;
  if (op.type === 'cfg' && small(op.data)) { st.cfg = { ...st.cfg, ...op.data }; return true; }
  if (!COLS.includes(op.col) || !ok(op.id)) return false;
  if (op.type === 'del') { delete st[op.col][op.id]; return true; }
  if (op.type === 'put' && small(op.data)) {
    st[op.col][op.id] = { ...(st[op.col][op.id] || {}), ...op.data };
    if (op.col === 'notes') { // 메모는 최근 200개만
      const ids = Object.keys(st.notes).sort((a, b) => (st.notes[a].at < st.notes[b].at ? 1 : -1));
      for (const id of ids.slice(200)) delete st.notes[id];
    }
    return true;
  }
  return false;
}
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!URL_ || !TOKEN) return res.status(500).json({ error: 'no_store' });
  try {
    if (req.method === 'GET') return res.status(200).json(await load());
    if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
    const op = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    for (let i = 0; i < 6; i++) {
      const st = await load(), v = st.v;
      if (!apply(st, op || {})) return res.status(400).json({ error: 'bad_op' });
      st.v = v + 1;
      const bak = 'redjaeum:bak:' + new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
      if (await redis(['EVAL', SCRIPT, '2', KEY, bak, String(v), JSON.stringify(st)]) === 1) return res.status(200).json(st);
    }
    return res.status(409).json({ error: 'busy' });
  } catch (e) { return res.status(500).json({ error: 'server' }); }
};
