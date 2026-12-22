// 빨강 자음 재고: 상태 한 덩어리를 Neon(Postgres)에 저장해요. 접속 주소는 환경변수에서만 읽어요.
const { neon } = require('@neondatabase/serverless');
const DBURL = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const sql = DBURL ? neon(DBURL) : null;
const COLS = ['lots', 'days', 'plan', 'orders', 'notes'];
const EMPTY = () => ({ v: 0, cfg: {}, lots: {}, days: {}, plan: {}, orders: {}, notes: {}, auto: {} });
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
// 매출 사이트에서 '자석글자 한글 / 빨강자음' 판매 수량을 받아와요 (읽기만).
const SALES = 'https://readnplay-sales.vercel.app/api/sales';
function parseCsv(t) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
async function fetchSales() {
  const kst = d => new Date(Date.now() + 9 * 3600e3 - d * 864e5).toISOString().slice(0, 10);
  const from = kst(60);
  const r = await fetch(SALES + '?lines=1&from=' + from + '&to=' + kst(-1), { cache: 'no-store' });
  if (!r.ok) throw new Error('sales ' + r.status);
  const rows = parseCsv((await r.text()).replace(/^\uFEFF/, ''));
  const h = rows[0], ix = n => h.indexOf(n);
  const [D, C, P, V, Q, K] = ['날짜', '판매처', '제품', '세부분류', '수량', '주문키'].map(ix);
  if ([D, C, P, V, Q, K].includes(-1)) throw new Error('sales columns');
  const days = {}, rocket = {};
  for (const x of rows.slice(1)) {
    if (x[P] !== '자석글자 한글' || x[V] !== '빨강자음' || !(x[D] >= from)) continue;
    const q = Number(x[Q]) || 0, ch = x[C];
    if (ch === '쿠팡로켓') { // 주문키 'R:계정:...' 에서 계정을 읽어요
      const acc = (x[K] || '').split(':')[1] === '리드앤플레이' ? 'r' : 'g';
      const o = rocket[x[D]] || (rocket[x[D]] = { g: 0, r: 0 });
      o[acc] += q; continue;
    }
    const d = days[x[D]] || (days[x[D]] = { naver: 0, gmarket: 0, other: 0 });
    if (ch === '네이버' || ch === 'N배송') d.naver += q; else if (ch === '지마켓') d.gmarket += q; else d.other += q;
  }
  return { ver: 2, days, rocket, from, at: new Date().toISOString() };
}
async function syncIfStale(st) {
  if (st.auto && st.auto.ver === 2 && st.auto.at && Date.now() - Date.parse(st.auto.at) < 10 * 60e3) return st;
  try {
    const auto = await fetchSales();
    const next = { ...st, auto, v: st.v + 1 };
    const u = await sql`UPDATE stock_state SET ver = ${next.v}, body = ${JSON.stringify(next)}::jsonb WHERE k = 'main' AND ver = ${st.v} RETURNING ver`;
    return u.length ? next : st;
  } catch (e) { console.error(e); return st; }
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
    if (req.method === 'GET') return res.status(200).json(await syncIfStale(await load()));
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
