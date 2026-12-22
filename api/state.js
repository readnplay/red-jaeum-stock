// 빨강 자음 재고: 상태 한 덩어리를 Neon(Postgres)에 저장해요. 접속 주소는 환경변수에서만 읽어요.
const { neon } = require('@neondatabase/serverless');
const DBURL = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const sql = DBURL ? neon(DBURL) : null;
const COLS = ['lots', 'days', 'plan', 'orders', 'notes'];
const EMPTY = () => ({ v: 0, cfg: {}, lots: {}, days: {}, plan: {}, orders: {}, notes: {} });
let ready = false;
async function init() {
  if (ready) return;
  await sql`CREATE TABLE IF NOT EXISTS stock_state (k text PRIMARY KEY, ver int NOT NULL, body jsonb NOT NULL)`;
  await sql`CREATE TABLE IF NOT EXISTS stock_backup (d date PRIMARY KEY, body jsonb NOT NULL)`;
  await sql`INSERT INTO stock_state (k, ver, body) VALUES ('main', 0, ${JSON.stringify(EMPTY())}::jsonb) ON CONFLICT (k) DO NOTHING`;
  ready = true;
}
async function load() {
  await init();
  const r = await sql`SELECT ver, body FROM stock_state WHERE k = 'main'`;
  return { ...EMPTY(), ...r[0].body, v: r[0].ver };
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
  if (!sql) return res.status(500).json({ error: 'no_store' });
  try {
    if (req.method === 'GET') return res.status(200).json(await load());
    if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
    const op = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    for (let i = 0; i < 6; i++) {
      const st = await load(), v = st.v;
      if (!apply(st, op || {})) return res.status(400).json({ error: 'bad_op' });
      st.v = v + 1;
      const body = JSON.stringify(st);
      const u = await sql`UPDATE stock_state SET ver = ${v + 1}, body = ${body}::jsonb WHERE k = 'main' AND ver = ${v} RETURNING ver`;
      if (u.length) {
        await sql`INSERT INTO stock_backup (d, body) VALUES ((now() AT TIME ZONE 'Asia/Seoul')::date, ${body}::jsonb) ON CONFLICT (d) DO UPDATE SET body = EXCLUDED.body`;
        return res.status(200).json(st);
      }
    }
    return res.status(409).json({ error: 'busy' });
  } catch (e) { console.error(e); return res.status(500).json({ error: 'server' }); }
};
