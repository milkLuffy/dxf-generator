// 長榮 SP 檔案同步的上傳入口(給 Windows 登入程式 EvergreenOneClickLogin.exe 的同步模式用)
//  ・不用登入 JWT,改用標頭 x-eg-sync-key 比對 secret EG_SYNC_KEY(exe 裡不放 service_role)
//  ・GET  ?action=zones      → 系統裡全部工程區 [{proj, zone}],exe 只留對得到的資料列
//  ・GET  ?action=sheet_plan → 圖號表這次要不要抓:need=還沒有圖號表的工程區;full=滿 7 天,該整個檢查一次改版
//  ・GET  ?action=last       → 上一次成功同步的 files(exe 比對雜湊,沒變的原始檔不重傳)
//  ・POST {action:'upload', run, sources, rows} → eg_sp_replace(一個交易整批取代)
//  ・POST {action:'log', run} → 只記一筆同步紀錄(失敗時用)
//  ・POST {action:'poll', host, wait}  → 虛擬機待命程式報到,領網頁「立即同步」的請求(request_id 或 null);
//      wait=最多等幾秒(≤25):先不回應,有人按就馬上回,按下去 1～2 秒就收到,呼叫次數跟每 30 秒問一次一樣
//      poll 帶 cp:true＝新版程式,連 CP 的請求也領,多回 kind、proj、zone(舊版只領 SP)
//  ・POST {action:'finish', id, ok, message} → 回報那一筆的結果
//  ・POST {action:'sheets', full, projects, missing, sheets:[{proj,zone,file,labels}]} → 圖面快搜的圖號表:沒有的補上;
//      已有而內容不同的不直接換,另存 ds_sheet_new_<zoneId>,由使用者在圖面快搜決定
//  ・POST {action:'cp_plan', proj, zone} → 這個工程在 BOM 的工程區、已經找過的 CP 檔案,和登記在這一區的 C 料單
//  ・POST {action:'cp_save', proj, zone, file, zones:[{zone,issues}], docs:[…]} → 構件總表「CP 比對」的長榮那一邊
//  ・POST {action:'file_urls', kinds:['parts','shiwen','boan','order']} → 原始 Excel 的覆蓋上傳網址
// 部署:supabase functions deploy eg-sp-sync --project-ref eblatxdgcxyjvrpixbnr --no-verify-jwt --use-api

const SUPA_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const SYNC_KEY = Deno.env.get('EG_SYNC_KEY') || '';
const BUCKET = 'eg-sp-files';
const KINDS = new Set(['parts', 'shiwen', 'boan', 'order']);
const SOURCES = new Set(['summary', 'parts', 'shiwen', 'boan', 'order']);
const MAX_ROWS = 50000;
const CHUNK = 1500;

const svc = { apikey: SERVICE_KEY, Authorization: 'Bearer ' + SERVICE_KEY };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

function sameKey(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function rest(path: string, init: RequestInit = {}) {
  const res = await fetch(SUPA_URL + path, { ...init, headers: { ...svc, 'Content-Type': 'application/json', ...(init.headers || {}) } });
  const text = await res.text();
  let data: unknown = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { ok: res.ok, status: res.status, data };
}

async function zones() {
  // 已完成/轉包/異常的工程或工程區不再比對、不再存(長榮 SP 進度頁也不顯示)
  const SKIP = new Set(['已完成', '轉包', '異常']);
  const r = await rest('/rest/v1/zones?select=id,zone_code,status,projects(proj_num,status)&limit=20000');
  if (!r.ok || !Array.isArray(r.data)) throw new Error('讀工程區失敗(' + r.status + ')');
  const out: { id: number; proj: string; zone: string }[] = [];
  for (const z of r.data as { id: number; zone_code: string; status: string | null; projects: { proj_num: string; status: string | null } | null }[]) {
    if (SKIP.has(String(z.status || '').trim()) || SKIP.has(String(z.projects?.status || '').trim())) continue;
    const proj = String(z.projects?.proj_num || '').trim().toUpperCase();
    const zone = String(z.zone_code || '').trim().toUpperCase();
    if (proj && zone) out.push({ id: z.id, proj, zone });
  }
  return out;
}

const SHEET_FULL_DAYS = 7;
async function sheetPlan() {
  const [all, cur] = await Promise.all([zones(), rest('/rest/v1/app_config?select=key,value&key=like.ds_sheet_*&limit=5000')]);
  if (!cur.ok || !Array.isArray(cur.data)) throw new Error('讀現有圖號表失敗(' + cur.status + ')');
  const now = new Map((cur.data as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  let last = 0;
  try { const s = JSON.parse(now.get('ds_sheet_sync') || '{}'); last = Date.parse(s.full_at || s.at) || 0; } catch { /* 沒有紀錄＝該檢查 */ }
  const has = (id: number) => { try { const v = JSON.parse(now.get('ds_sheet_' + id) || 'null'); return Array.isArray(v) && v.length > 0; } catch { return false; } };
  return { need: all.filter((z) => !has(z.id)).map((z) => ({ proj: z.proj, zone: z.zone })), full: Date.now() - last > (SHEET_FULL_DAYS * 24 - 2) * 3600e3 };
}

async function saveSheets(body: Record<string, unknown>) {
  const ids = new Map((await zones()).map((z) => [z.proj + '|' + z.zone, z.id]));
  const now = new Map<string, unknown>();
  const cur = await rest('/rest/v1/app_config?select=key,value&key=like.ds_sheet_*&limit=5000');
  if (!cur.ok || !Array.isArray(cur.data)) throw new Error('讀現有圖號表失敗(' + cur.status + ')');
  for (const row of cur.data as { key: string; value: string }[]) { try { now.set(row.key, JSON.parse(row.value)); } catch { /* 壞掉的當作沒有 */ } }
  const at = new Date().toISOString();
  const text = (v: unknown, n: number) => String(v ?? '').slice(0, n);
  const list = (v: unknown) => (Array.isArray(v) ? v : []).slice(0, 100).map((x) => text(x, 60));
  const fresh: { key: string; value: string }[] = [], proposals: { key: string; value: string }[] = [], stale: string[] = [];
  let same = 0;
  for (const item of (Array.isArray(body.sheets) ? body.sheets : []).slice(0, 2000) as Record<string, unknown>[]) {
    const id = ids.get(text(item.proj, 20).toUpperCase() + '|' + text(item.zone, 40).toUpperCase());
    const labels = (Array.isArray(item.labels) ? item.labels : []).slice(0, 1000).map((x) => text(x, 60).trim()).filter(Boolean);
    if (!id || !labels.length) continue;
    const value = JSON.stringify(labels), have = now.get('ds_sheet_' + id), newKey = 'ds_sheet_new_' + id;
    const proposal = now.get(newKey) as { labels?: string[] } | undefined;
    if (!Array.isArray(have) || !have.length) fresh.push({ key: 'ds_sheet_' + id, value });
    else if (JSON.stringify(have) === value) { same++; if (proposal) stale.push(newKey); }
    else if (JSON.stringify(proposal?.labels) !== value) proposals.push({ key: newKey, value: JSON.stringify({ labels, file: text(item.file, 120), at }) });
  }
  const put = async (rows: { key: string; value: string }[], how: string) => {
    if (!rows.length) return;
    const r = await rest('/rest/v1/app_config?on_conflict=key', { method: 'POST', headers: { Prefer: `resolution=${how}-duplicates,return=minimal` }, body: JSON.stringify(rows) });
    if (!r.ok) throw new Error('圖號表寫入失敗(' + r.status + ')');
  };
  await put(fresh, 'ignore');   // 剛好有人同時存了就不蓋
  await put(proposals, 'merge');
  if (stale.length) await rest('/rest/v1/app_config?key=in.(' + stale.join(',') + ')', { method: 'DELETE' });
  // 只補幾個工程的那種:工程清單和整個檢查的時間沿用上次的
  const prev = (now.get('ds_sheet_sync') || {}) as { at?: string; full_at?: string; projects?: string[]; missing?: string[] };
  const projects = list(body.projects), missing = list(body.missing), full = body.full !== false;
  const info = full ? { at, full_at: at, projects, missing } : {
    at, full_at: prev.full_at || prev.at || at,
    projects: [...new Set([...(prev.projects || []), ...projects])].sort(),
    missing: [...new Set([...(prev.missing || []).filter((p) => !projects.includes(p)), ...missing])].sort(),
  };
  await put([{ key: 'ds_sheet_sync', value: JSON.stringify(info) }], 'merge');
  return { added: fresh.length, changed: proposals.length, same };
}

// ── CP 比對:圖號表上的 A15/A16 發圖單,和單子第 1 頁寫的 C 料單 ──
const CP_NO = /^A1[56]-C?\d{3,4}$/;
const cpText = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);
const cpNos = (v: unknown) => [...new Set((Array.isArray(v) ? v : []).map((x) => cpText(x, 12).toUpperCase()).filter((x) => CP_NO.test(x)))].slice(0, 200);
async function cpZones(proj: string) {
  const r = await rest('/rest/v1/zones?select=zone_code,status,projects!inner(proj_num,status)&projects.proj_num=eq.' + encodeURIComponent(proj) + '&limit=2000');
  if (!r.ok || !Array.isArray(r.data)) throw new Error('讀工程區失敗(' + r.status + ')');
  return (r.data as { zone_code: string; status: string | null; projects: { status: string | null } }[]).map((z) => ({
    zone: cpText(z.zone_code, 40).toUpperCase(),
    active: !['已完成', '轉包', '異常'].includes(cpText(z.status, 20)) && !['已完成', '轉包', '異常'].includes(cpText(z.projects?.status, 20)),
  })).filter((z) => z.zone);
}
async function cpPlan(proj: string, zone: string) {
  const [zs, rec, docs] = await Promise.all([cpZones(proj), rest('/rest/v1/cp_receipts?select=cp_no,zone_scope,zone_text,is_subcontract&cp_no=ilike.A1*C*&order=id.desc&limit=2000&project_no=eq.' + encodeURIComponent(proj)), rest('/rest/v1/eg_cp_docs?select=cp_no,state,file_name,file_size,file_ticks,pages,refs,read_state,note&limit=5000&proj=eq.' + encodeURIComponent(proj))]);
  if (!docs.ok) throw new Error('讀 CP 紀錄失敗(' + docs.status + ')');
  if (!rec.ok || !Array.isArray(rec.data)) throw new Error('讀 CP 收圖登記失敗(' + rec.status + ')');
  // 登記在這一區的 C 料單(全區、轉包的不算):單子上手寫的編號認不出來時,exe 拿這些去對;只登記這一區的排前面
  const mine = (rec.data as Record<string, unknown>[]).filter((r) => r.zone_scope !== 'all' && r.is_subcontract !== true)
    .map((r) => ({ no: cpText(r.cp_no, 12).toUpperCase(), zones: cpText(r.zone_text, 2000).toUpperCase().split(/[、,，.。/／;；+＋&＆\s]+/).filter(Boolean) }))
    .filter((r) => CP_NO.test(r.no) && r.no[4] === 'C' && r.zones.length < 8 && r.zones.includes(zone)).sort((a, b) => a.zones.length - b.zones.length);
  return { zones: zs, docs: docs.data, mine: [...new Set(mine.map((r) => r.no))].slice(0, 50) };
}
async function cpSave(body: Record<string, unknown>) {
  const proj = cpText(body.proj, 20).toUpperCase(), zone = cpText(body.zone, 40).toUpperCase(), at = new Date().toISOString();
  const known = new Set((await cpZones(proj)).map((z) => z.zone));
  if (!known.has(zone)) throw new Error('系統沒有這個工程區');
  const zs = (Array.isArray(body.zones) ? body.zones : []).slice(0, 2000) as Record<string, unknown>[];
  const base = zs.map((z) => ({ proj, zone: cpText(z.zone, 40).toUpperCase(), issues: cpNos(z.issues), sheet_file: cpText(body.file, 120), checked_at: at })).filter((z) => known.has(z.zone) && z.issues.length);
  const docs = (Array.isArray(body.docs) ? body.docs : []).slice(0, 500).map((d: Record<string, unknown>) => ({
    proj, cp_no: cpText(d.cp_no, 12).toUpperCase(), state: cpText(d.state, 10), file_name: cpText(d.file_name, 160) || null,
    file_size: Number(d.file_size) || null, file_ticks: Number(d.file_ticks) || null, pages: Number(d.pages) || null,
    refs: cpNos(d.refs), read_state: cpText(d.read_state, 10) || 'none', note: cpText(d.note, 300) || null, checked_at: at,
  })).filter((d) => CP_NO.test(d.cp_no));
  const put = async (table: string, keys: string, rows: unknown[]) => {
    if (!rows.length) return;
    const r = await rest('/rest/v1/' + table + '?on_conflict=' + keys, { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(rows) });
    if (!r.ok) throw new Error('寫入 ' + table + ' 失敗(' + r.status + ')');
  };
  await put('eg_cp_docs', 'proj,cp_no', docs);
  await put('eg_cp_zones', 'proj,zone', base);
  const mark = await rest('/rest/v1/eg_cp_zones?proj=eq.' + encodeURIComponent(proj) + '&zone=eq.' + encodeURIComponent(zone), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ files_at: at }) });
  if (!mark.ok) throw new Error('寫入完成時間失敗(' + mark.status + ')');
  return { zones: base.length, docs: docs.length };
}

Deno.serve(async (req) => {
  if (!SYNC_KEY) return json({ ok: false, error: '伺服器沒有設定 EG_SYNC_KEY' }, 500);
  if (!sameKey(req.headers.get('x-eg-sync-key') || '', SYNC_KEY)) return json({ ok: false, error: '同步密碼不對' }, 401);

  try {
    if (req.method === 'GET') {
      const action = new URL(req.url).searchParams.get('action');
      if (action === 'zones') return json({ ok: true, zones: await zones() });
      if (action === 'sheet_plan') return json({ ok: true, ...await sheetPlan() });
      if (action === 'last') {
        const r = await rest('/rest/v1/eg_sp_runs?select=id,finished_at,files&ok=is.true&order=id.desc&limit=1');
        const row = Array.isArray(r.data) ? (r.data as unknown[])[0] : null;
        return json({ ok: true, last: row || null });
      }
      return json({ ok: false, error: '不支援的動作' }, 400);
    }
    if (req.method !== 'POST') return json({ ok: false, error: '不支援的方法' }, 405);

    const body = await req.json();
    const action = body?.action;

    if (action === 'upload' || action === 'log') {
      const run = body.run && typeof body.run === 'object' ? body.run : {};
      const sources = action === 'upload' && Array.isArray(body.sources) ? body.sources.filter((s: unknown) => SOURCES.has(String(s))) : [];
      const rows = action === 'upload' && Array.isArray(body.rows) ? body.rows : [];
      if (rows.length > MAX_ROWS) return json({ ok: false, error: '資料列太多(' + rows.length + ')' }, 413);
      // 一次送上萬列會撞到 PostgREST 8 秒逾時 → 先分批放暫存表,最後 eg_sp_replace 一次搬過去(單一交易)
      const token = crypto.randomUUID();
      for (let i = 0; i < rows.length; i += CHUNK) {
        const s = await rest('/rest/v1/rpc/eg_sp_stage_add', { method: 'POST', body: JSON.stringify({ p_token: token, p_rows: rows.slice(i, i + CHUNK) }) });
        if (!s.ok) return json({ ok: false, error: '暫存失敗(' + s.status + ')', detail: s.data }, 500);
      }
      const p = { run: { ...run, ok: action === 'upload' ? run.ok !== false : false }, sources, token };
      const r = await rest('/rest/v1/rpc/eg_sp_replace', { method: 'POST', body: JSON.stringify({ p }) });
      if (!r.ok) return json({ ok: false, error: '寫入失敗(' + r.status + ')', detail: r.data }, 500);
      return json({ ok: true, run_id: r.data, rows: rows.length });
    }

    if (action === 'sheets') return json({ ok: true, ...await saveSheets(body) });

    if (action === 'cp_plan') return json({ ok: true, ...await cpPlan(cpText(body.proj, 20).toUpperCase(), cpText(body.zone, 40).toUpperCase()) });
    if (action === 'cp_save') return json({ ok: true, ...await cpSave(body) });

    if (action === 'poll') {
      const cp = body.cp === true;
      const claim = () => rest('/rest/v1/rpc/' + (cp ? 'eg_sync_poll2' : 'eg_sp_sync_poll'), { method: 'POST', body: JSON.stringify({ p_host: String(body.host || '') }) });
      let r = await claim();
      const until = Date.now() + Math.min(Math.max(Number(body.wait) || 0, 0), 25) * 1000;
      while (r.ok && r.data == null && Date.now() < until) {
        await new Promise((res) => setTimeout(res, 1500));
        const p = await rest('/rest/v1/eg_sp_sync_requests?select=id&status=eq.pending&limit=1' + (cp ? '' : '&kind=eq.sp'));
        if (Array.isArray(p.data) && p.data.length) r = await claim();
      }
      if (!r.ok) return json({ ok: false, error: '讀取同步請求失敗(' + r.status + ')' }, 500);
      if (cp) {
        const q = r.data as { id: number; kind: string; proj: string | null; zone: string | null } | null;
        return json({ ok: true, request_id: q?.id ?? null, kind: q?.kind ?? null, proj: q?.proj ?? null, zone: q?.zone ?? null });
      }
      return json({ ok: true, request_id: r.data ?? null });
    }
    if (action === 'finish') {
      const id = Number(body.id);
      if (!Number.isSafeInteger(id)) return json({ ok: false, error: 'id 不對' }, 400);
      const r = await rest('/rest/v1/rpc/eg_sp_sync_finish', { method: 'POST', body: JSON.stringify({ p_id: id, p_ok: body.ok === true, p_message: String(body.message || '') }) });
      if (!r.ok) return json({ ok: false, error: '回報失敗(' + r.status + ')' }, 500);
      return json({ ok: true });
    }

    if (action === 'file_urls') {
      const kinds: string[] = (Array.isArray(body.kinds) ? body.kinds : []).map(String).filter((k: string) => KINDS.has(k));
      const urls: Record<string, string> = {};
      for (const k of kinds) {
        const path = `latest/${k}.xlsx`;
        const r = await fetch(`${SUPA_URL}/storage/v1/object/upload/sign/${BUCKET}/${path}`, {
          method: 'POST', headers: { ...svc, 'Content-Type': 'application/json', 'x-upsert': 'true' }, body: '{}',
        });
        const d = await r.json().catch(() => null);
        if (!r.ok || !d?.url) return json({ ok: false, error: '產生上傳網址失敗(' + r.status + ')', detail: d }, 500);
        urls[k] = `${SUPA_URL}/storage/v1${d.url}`;
      }
      return json({ ok: true, urls, bucket: BUCKET });
    }

    return json({ ok: false, error: '不支援的動作' }, 400);
  } catch (e) {
    return json({ ok: false, error: String((e as Error)?.message || e) }, 500);
  }
});
