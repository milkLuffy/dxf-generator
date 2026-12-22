// 長榮原始 Excel 的「短網址」:Excel 開網路檔案的位置最多 218 個字,Storage 的簽名網址超過 300 字開不起來
//  ・POST {kind}(帶登入者的 Authorization)→ {url}:先用「登入者自己的權限」向 Storage 要一次簽名,要得到才發憑證
//  ・GET/HEAD /eg-xl/<憑證>/<檔名>.xlsx → 檔案內容。憑證＝種類＋到期時間＋HMAC,10 分鐘有效,不存資料庫
// 部署:supabase functions deploy eg-xl --project-ref eblatxdgcxyjvrpixbnr --no-verify-jwt --use-api
// Secret:EG_XL_SECRET(隨機字串)
const SUPA_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SECRET = Deno.env.get('EG_XL_SECRET') || '';
const BUCKET = 'eg-sp-files';
const NAMES: Record<string, string> = { parts: '缺料追蹤表', shiwen: '世文月計畫', boan: '外包月計畫', order: 'SP加工順序表' };
const TTL = 600;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, GET, HEAD, OPTIONS' };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

async function mac(text: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text))).slice(0, 16);
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}
function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

Deno.serve(async (req) => {
  if (SECRET.length < 32) return json({ error: '伺服器沒有設定 EG_XL_SECRET' }, 500);
  // Excel 開檔前會先用 OPTIONS 探路:回 200、不宣告 WebDAV,它就會當唯讀檔案抓
  if (req.method === 'OPTIONS') return new Response(null, { status: 200, headers: { ...CORS, Allow: 'GET, HEAD, POST, OPTIONS' } });

  if (req.method === 'POST') {
    const kind = String((await req.json().catch(() => null))?.kind || '');
    if (!Object.hasOwn(NAMES, kind)) return json({ error: '不支援的檔案' }, 400);
    const auth = req.headers.get('authorization') || '';
    const ok = await fetch(`${SUPA_URL}/storage/v1/object/sign/${BUCKET}/latest/${kind}.xlsx`, {
      method: 'POST', headers: { apikey: ANON_KEY, Authorization: auth, 'Content-Type': 'application/json' }, body: '{"expiresIn":60}',
    });
    await ok.body?.cancel();
    if (!auth || !ok.ok) return json({ error: '沒有權限或檔案不存在' }, 403);
    const exp = Math.floor(Date.now() / 1000) + TTL;
    const t = `${kind}.${exp.toString(36)}`;
    return json({ url: `${SUPA_URL}/functions/v1/eg-xl/${t}.${await mac(t)}/${encodeURIComponent(NAMES[kind])}.xlsx` });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return json({ error: '不支援的方法' }, 405);
  const seg = new URL(req.url).pathname.split('/').filter(Boolean);
  const [kind, exp, sig] = (seg[seg.indexOf('eg-xl') + 1] || '').split('.');
  if (!kind || !exp || !sig || !Object.hasOwn(NAMES, kind) || !same(sig, await mac(`${kind}.${exp}`))) return json({ error: '網址不正確' }, 404);
  if (parseInt(exp, 36) < Date.now() / 1000) return json({ error: '網址過期,請回網頁重按一次' }, 410);

  const f = await fetch(`${SUPA_URL}/storage/v1/object/${BUCKET}/latest/${kind}.xlsx`, { headers: { apikey: SERVICE_KEY, Authorization: 'Bearer ' + SERVICE_KEY } });
  if (!f.ok) { await f.body?.cancel(); return json({ error: '讀不到檔案' }, 502); }
  const h = new Headers({ ...CORS, 'Content-Type': XLSX, 'Cache-Control': 'no-store', 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(NAMES[kind])}.xlsx` });
  for (const k of ['content-length', 'last-modified', 'etag']) { const v = f.headers.get(k); if (v) h.set(k, v); }
  if (req.method === 'HEAD') { await f.body?.cancel(); return new Response(null, { status: 200, headers: h }); }
  return new Response(f.body, { status: 200, headers: h });
});
