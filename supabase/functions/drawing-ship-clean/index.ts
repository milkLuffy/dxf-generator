// 圖面快搜:構件出貨滿 14 天,把那一頁圖面換成「已移除」說明頁(pg_cron 每天 03:00 起每 5 分鐘呼叫一次,一次處理一段 PDF)
//  ・哪些頁到期由資料庫函式 drawing_ship_next 決定;頁碼不變,所以標記、搜尋都照舊
//  ・新檔傳好、資料改指過去,才刪舊檔;中途失敗就刪掉新檔,下次再做
//  ・body {dry:true} 只試算大小,不寫入
import * as lib from 'npm:pdf-lib@1.17.1';
import { blankPages } from './clean.js';
import { NOTE_JPG, NOTE_W, NOTE_H } from './note.js';

const SUPA_URL = Deno.env.get('SUPABASE_URL')!;
const KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CRON_SECRET = Deno.env.get('PUSH_CRON_SECRET') || '';
const BUCKET = 'drawing-pdfs';
const AUTH = { apikey: KEY, Authorization: 'Bearer ' + KEY };
const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'Content-Type': 'application/json' } });

async function rpc(name: string, body: unknown) {
  const r = await fetch(`${SUPA_URL}/rest/v1/rpc/${name}`, { method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${name} HTTP ${r.status} ${await r.text()}`);
  return r.json();
}
async function upload(path: string, bytes: Uint8Array, type: string, upsert = false) {
  const r = await fetch(`${SUPA_URL}/storage/v1/object/${BUCKET}/${path}`, { method: 'POST', headers: { ...AUTH, 'Content-Type': type, 'x-upsert': String(upsert) }, body: bytes });
  if (!r.ok) throw new Error(`上傳失敗 HTTP ${r.status} ${await r.text()}`);
  await r.body?.cancel();
}
const remove = (path: string) => fetch(`${SUPA_URL}/storage/v1/object/${BUCKET}`, { method: 'DELETE', headers: { ...AUTH, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [path] }) });

Deno.serve(async (req) => {
  if (!CRON_SECRET || req.headers.get('x-cron-secret') !== CRON_SECRET) return json({ error: 'forbidden' }, 403);
  try {
    const { dry } = await req.json().catch(() => ({}));
    const job = await rpc('drawing_ship_next', {});
    if (!job) return json({ ok: true, done: true });
    const start = Number(job.page_start) || 1, pages: number[] = job.pages;
    const res = await fetch(`${SUPA_URL}/storage/v1/object/${BUCKET}/${job.storage_key}`, { headers: AUTH });
    if (!res.ok) throw new Error('下載失敗 HTTP ' + res.status);
    const source = new Uint8Array(await res.arrayBuffer());
    const note = { bytes: Uint8Array.from(atob(NOTE_JPG), (c) => c.charCodeAt(0)), w: NOTE_W, h: NOTE_H };
    const out = await blankPages(lib, source, pages.map((p) => p - start), note);
    const info = { file: job.file_id, part: job.part, pages, before: source.length, after: out.bytes.length };
    if (out.bytes.length >= source.length) throw new Error('換完沒有變小,先不處理 ' + JSON.stringify(info));
    if (dry) return json({ ok: true, dry: true, ...info });

    const [proj, zone] = String(job.base_key).split('/');
    const dir = `${proj}/${zone}/${job.file_id}`;
    const newKey = `${dir}/part-${String(job.part).padStart(3, '0')}-r${Date.now()}.pdf`;
    await upload(newKey, out.bytes, 'application/pdf');
    let saved = false;
    try { saved = await rpc('drawing_ship_done', { p_id: job.file_id, p_old_key: job.storage_key, p_new_key: newKey, p_size: out.bytes.length, p_pages: pages }); }
    finally { if (!saved) await remove(newKey); }
    if (!saved) return json({ ok: false, error: '圖面剛被更新過,下次再處理', ...info });
    await remove(job.storage_key);
    for (const p of pages) await upload(`${dir}/preview-p${String(p).padStart(3, '0')}.jpg`, note.bytes, 'image/jpeg', true);
    console.log('已移除', JSON.stringify(info));
    return json({ ok: true, ...info });
  } catch (e) {
    console.error(e);
    return json({ ok: false, error: String((e as Error)?.message || e) }, 500);
  }
});
