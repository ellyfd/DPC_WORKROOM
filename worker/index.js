// DPC Hub Worker — D1 for state, R2 for uploaded files, Static Assets for the SPA.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Uploaded-By, X-Tool-Id, X-Filename",
};

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS });
    }

    try {
      if (url.pathname === "/api/state") {
        if (request.method === "GET") return await getState(env, url);
        if (request.method === "PUT") {
          if (!writeOriginAllowed(request)) return jsonError("origin not allowed", 403);
          return await putState(request, env);
        }
        return jsonError("method not allowed", 405);
      }
      if (url.pathname === "/api/upload" && request.method === "POST") {
        if (!writeOriginAllowed(request)) return jsonError("origin not allowed", 403);
        return await uploadFile(request, env);
      }
      if (url.pathname === "/api/hit" && request.method === "POST") {
        if (!writeOriginAllowed(request)) return jsonError("origin not allowed", 403);
        return await recordHit(request, env);
      }
      if (url.pathname === "/admin/ledger" && (request.method === "GET" || request.method === "POST")) {
        return await adminLedger(request, env, url);
      }
      if (url.pathname.startsWith("/files/")) {
        const key = decodeURIComponent(url.pathname.slice("/files/".length));
        return await downloadFile(env, key);
      }
      if (url.pathname.startsWith("/p/")) {
        return await servePage(env, url);
      }
    } catch (err) {
      return jsonError(err?.message || String(err), 500);
    }

    // Fall back to static assets. Force no-cache on the HTML shell so the
    // ?v=... query strings on script.js / styles.css always pick up changes.
    const res = await env.ASSETS.fetch(request);
    const isHtml = (res.headers.get("Content-Type") || "").startsWith("text/html");
    if (isHtml) {
      const headers = new Headers(res.headers);
      headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
      return new Response(res.body, { status: res.status, headers });
    }
    return res;
  },

  // Daily cron (wrangler.toml [triggers]): snapshot the whole state blob to
  // R2 so a bad write or bug can never lose data permanently.
  async scheduled(_event, env) {
    await backupState(env);
    // Trim the monthly usage rollup past its serving window.
    try {
      await env.DB.prepare("DELETE FROM hits_monthly WHERE month < ?")
        .bind(monthFloor(STATS_KEEP_MONTHS))
        .run();
    } catch {} // table not created yet → nothing to trim
  },
};

/* Writes must come from the app itself (same-origin), local dev, or
   non-browser tools (no Origin header). Sandboxed /p/ pages send
   Origin: "null" and are rejected — an uploaded HTML page must not be able
   to rewrite the shared state or upload files. */
function writeOriginAllowed(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  if (origin === "https://dpcwork.ellyfd.workers.dev") return true;
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host.startsWith("127.");
  } catch {
    return false;
  }
}

const BACKUP_PREFIX = "_backups/";
const BACKUP_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

async function backupState(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind("state").first();
  if (!row) return;
  const day = new Date().toISOString().slice(0, 10);
  await env.FILES.put(`${BACKUP_PREFIX}state-${day}.json`, row.v, {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
  // Prune snapshots older than the retention window.
  const cutoff = Date.now() - BACKUP_KEEP_MS;
  const listing = await env.FILES.list({ prefix: BACKUP_PREFIX });
  for (const obj of listing.objects || []) {
    const uploaded = obj.uploaded ? new Date(obj.uploaded).getTime() : NaN;
    if (Number.isFinite(uploaded) && uploaded < cutoff) {
      try {
        await env.FILES.delete(obj.key);
      } catch {}
    }
  }
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}
function jsonError(message, status = 500) {
  return json({ error: message }, status);
}

const EMPTY_TOMBSTONES = () => ({ tools: {}, tips: {}, categories: {}, creators: {}, brands: {} });
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // purge delete-markers after 30 days
// Aligned with the tombstone TTL so a tool restored from the recycle bin
// still has its uploaded files.
const TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ACTIVITY_CAP = 300;
const DELETED_TOOLS_CAP = 100;

function normalizeState(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const tomb = EMPTY_TOMBSTONES();
  if (s.tombstones && typeof s.tombstones === "object") {
    for (const kind of Object.keys(tomb)) {
      if (s.tombstones[kind] && typeof s.tombstones[kind] === "object") {
        tomb[kind] = { ...s.tombstones[kind] };
      }
    }
  }
  return {
    tools: Array.isArray(s.tools) ? s.tools : [],
    categories: Array.isArray(s.categories) ? s.categories : [],
    creators: Array.isArray(s.creators) ? s.creators : [],
    brands: Array.isArray(s.brands) ? s.brands : [],
    tips: Array.isArray(s.tips) ? s.tips : [],
    tombstones: tomb,
    rev: Number.isFinite(s.rev) ? s.rev : 0,
    // Server-managed only: file keys no longer referenced anywhere, kept in
    // R2 for a grace period so a merge that re-references them can rescue
    // them. Clients never send this — it's carried across writes below.
    trash: s.trash && typeof s.trash === "object" ? { ...s.trash } : {},
    // Server-managed: full copies of deleted tools (the recycle bin) and the
    // recent-changes feed. Clients read these but never send them.
    deletedTools: Array.isArray(s.deletedTools) ? s.deletedTools : [],
    activity: Array.isArray(s.activity) ? s.activity : [],
  };
}

async function getState(env, url) {
  // Conditional read: ?since=<rev> lets a client that already holds rev N
  // skip re-downloading the whole blob. json_extract reads the rev straight
  // out of the stored JSON, so the unchanged path never parses the blob.
  const sinceRaw = url ? url.searchParams.get("since") : null;
  const since = sinceRaw == null ? NaN : parseInt(sinceRaw, 10);
  if (Number.isFinite(since) && since > 0) {
    const r = await env.DB.prepare(
      "SELECT json_extract(v, '$.rev') AS rev FROM kv WHERE k = ?"
    ).bind("state").first();
    if (r && r.rev === since) {
      return json({ unchanged: true, rev: since });
    }
  }

  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind("state").first();
  const state = normalizeState(row ? JSON.parse(row.v) : null);
  return json(state);
}

/* Usage counters live in their own table (not the merged blob) so a click
   never triggers a state write; missing table just means no stats yet.
   Admin-only: shown in /admin/ledger, never sent to the public page. */
async function readStats(env) {
  const stats = {};
  try {
    const { results } = await env.DB.prepare(
      "SELECT tool_id, opens, downloads, last_at FROM hits"
    ).all();
    for (const r of results || []) {
      stats[r.tool_id] = {
        opens: r.opens || 0,
        downloads: r.downloads || 0,
        lastAt: r.last_at || 0,
      };
    }
  } catch {}
  return stats;
}

/* Per-tool usage counters — POST /api/hit {toolId, kind: "open"|"download"}.
   Fire-and-forget from the client; kept out of the state blob so counting a
   click can never conflict with (or spam) the merge machinery. */
let _hitsTableReady = null;
function ensureHitsTable(env) {
  if (!_hitsTableReady) {
    _hitsTableReady = env.DB.batch([
      env.DB.prepare(
        "CREATE TABLE IF NOT EXISTS hits (tool_id TEXT PRIMARY KEY, opens INTEGER DEFAULT 0, downloads INTEGER DEFAULT 0, last_at INTEGER)"
      ),
      // Per-month rollup behind the usage-trend view — lifetime totals alone
      // can't answer "has anyone touched this in the last three months?".
      env.DB.prepare(
        "CREATE TABLE IF NOT EXISTS hits_monthly (tool_id TEXT, month TEXT, opens INTEGER DEFAULT 0, downloads INTEGER DEFAULT 0, PRIMARY KEY (tool_id, month))"
      ),
    ]).catch((e) => {
      _hitsTableReady = null;
      throw e;
    });
  }
  return _hitsTableReady;
}

// "YYYY-MM" bucket for the monthly usage rollup.
function monthKey(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 7);
}

// Oldest "YYYY-MM" still kept/served, counting back from `ts` inclusive.
function monthFloor(keepMonths, ts = Date.now()) {
  const d = new Date(ts);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - (keepMonths - 1));
  return d.toISOString().slice(0, 7);
}

const STATS_KEEP_MONTHS = 12;

async function recordHit(request, env) {
  const body = await request.json().catch(() => ({}));
  const toolId = typeof body.toolId === "string" ? body.toolId.slice(0, 80) : "";
  const kind = body.kind === "download" ? "download" : body.kind === "open" ? "open" : "";
  if (!toolId || !kind) return jsonError("bad hit", 400);
  await ensureHitsTable(env);
  const opens = kind === "open" ? 1 : 0;
  const downloads = kind === "download" ? 1 : 0;
  // 台帳 (admin-only ledger) — never let it break the public counter.
  try {
    await recordLedger(env, toolId, opens, downloads, body.first === true ? 1 : 0);
  } catch {}
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO hits (tool_id, opens, downloads, last_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(tool_id) DO UPDATE SET opens = opens + excluded.opens, downloads = downloads + excluded.downloads, last_at = excluded.last_at"
    ).bind(toolId, opens, downloads, Date.now()),
    env.DB.prepare(
      "INSERT INTO hits_monthly (tool_id, month, opens, downloads) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(tool_id, month) DO UPDATE SET opens = opens + excluded.opens, downloads = downloads + excluded.downloads"
    ).bind(toolId, monthKey(), opens, downloads),
  ]);
  return json({ ok: true });
}

/* ===== 使用台帳 (admin-only usage ledger) =====
   One row per Taiwan-date per tool: the tool's name / creator / type as they
   were that day (so renames and deletions don't rewrite history), plus
   使用人次 (each device counted once a day — the client flags its first hit),
   opens and downloads. No person is recorded — only which tool was used.
   Read it at /admin/ledger (HTTP Basic, password = ADMIN_KEY secret). */

let _ledgerReady = null;
function ensureLedgerTable(env) {
  if (!_ledgerReady) {
    _ledgerReady = env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS ledger_daily (day TEXT, tool_id TEXT, tool_name TEXT, creator TEXT, tool_type TEXT, " +
        "uses INTEGER DEFAULT 0, opens INTEGER DEFAULT 0, downloads INTEGER DEFAULT 0, PRIMARY KEY (day, tool_id))"
    ).run().catch((e) => {
      _ledgerReady = null;
      throw e;
    });
  }
  return _ledgerReady;
}

// "YYYY-MM-DD" in Taiwan time (UTC+8, no DST).
function twDay(ts = Date.now()) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

async function recordLedger(env, toolId, opens, downloads, uses) {
  await ensureLedgerTable(env);
  // Pull just this tool's name / creator / type out of the stored state —
  // server-side, so a client can't credit a tool to someone else.
  const info = await env.DB.prepare(
    "SELECT json_extract(t.value, '$.name') AS name, json_extract(t.value, '$.creator') AS creator, " +
      "json_extract(t.value, '$.type') AS type FROM kv, json_each(kv.v, '$.tools') AS t " +
      "WHERE kv.k = 'state' AND json_extract(t.value, '$.id') = ? LIMIT 1"
  ).bind(toolId).first();
  if (!info) return; // unknown tool id → don't pollute the ledger
  await env.DB.prepare(
    "INSERT INTO ledger_daily (day, tool_id, tool_name, creator, tool_type, uses, opens, downloads) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(day, tool_id) DO UPDATE SET tool_name = excluded.tool_name, creator = excluded.creator, tool_type = excluded.tool_type, " +
      "uses = uses + excluded.uses, opens = opens + excluded.opens, downloads = downloads + excluded.downloads"
  ).bind(twDay(), toolId, info.name || toolId, info.creator || "", info.type || "link", uses, opens, downloads).run();
}

// Ledger password. Normally set once from the page itself (first visit
// shows a "設定密碼" form; stored as a salted PBKDF2 hash in kv 'admin_pw').
// An ADMIN_KEY secret, if someone does configure one, takes precedence.
// To reset a forgotten password: DELETE FROM kv WHERE k = 'admin_pw' in D1.

const PW_ITER = 20000;

function b64(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}


function unb64(str) {
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}


async function hashPassword(pw, saltB64, iter = PW_ITER) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unb64(saltB64), iterations: iter }, key, 256
  );
  return b64(bits);
}


function sameBytes(x, y) {
  const a = new TextEncoder().encode(String(x));
  const b = new TextEncoder().encode(String(y));
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] || 0) ^ (b[i] || 0);
  return diff === 0;
}


async function storedAdminPw(env) {
  try {
    const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'admin_pw'").first();
    const v = row ? JSON.parse(row.v) : null;
    return v && v.salt && v.hash ? v : null;
  } catch {
    return null;
  }
}


function basicPassword(request) {
  const m = (request.headers.get("Authorization") || "").match(/^Basic\s+(.+)$/i);
  if (!m) return null;
  try { return atob(m[1]).split(":").slice(1).join(":"); } catch { return null; }
}


async function adminAuthorized(request, env, stored) {
  const pass = basicPassword(request);
  if (pass == null) return false;
  if (env.ADMIN_KEY) return sameBytes(pass, env.ADMIN_KEY);
  if (!stored) return false;
  return sameBytes(await hashPassword(pass, stored.salt, stored.iter || PW_ITER), stored.hash);
}


function setupPage(message = "") {
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>設定台帳密碼</title>
<style>body{font-family:"Noto Sans TC",system-ui,sans-serif;background:#f5f7fb;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;color:#0f172a}
form{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;width:340px;display:flex;flex-direction:column;gap:12px}
h1{font-size:18px;margin:0}p{margin:0;font-size:13px;color:#64748b;line-height:1.6}
label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:#475569}
input{font:inherit;padding:8px 10px;border:1px solid #cbd5e1;border-radius:6px}
button{font:inherit;padding:9px;border:0;border-radius:6px;background:#2563eb;color:#fff;cursor:pointer}
.err{color:#dc2626;font-size:13px}</style></head><body>
<form method="post" autocomplete="off">
<h1>設定台帳密碼</h1>
<p>第一次使用,請設定一組密碼。設定後只有知道密碼的人能看台帳,而且無法從這裡再改。</p>
${message ? `<div class="err">${message}</div>` : ""}
<label>密碼(至少 6 碼)<input type="password" name="password" minlength="6" required></label>
<label>再輸入一次<input type="password" name="confirm" minlength="6" required></label>
<button type="submit">設定並進入台帳</button>
</form></body></html>`;
}

const ADMIN_HEADERS = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
};

async function adminLedger(request, env, url) {
  const stored = env.ADMIN_KEY ? null : await storedAdminPw(env);
  const htmlHeaders = { ...ADMIN_HEADERS, "Content-Type": "text/html; charset=utf-8" };

  // No password yet → first visit sets one (only possible while unset).
  if (!env.ADMIN_KEY && !stored) {
    if (request.method !== "POST") return new Response(setupPage(), { headers: htmlHeaders });
    const form = await request.formData().catch(() => null);
    const pw = String(form?.get("password") || "");
    const confirm = String(form?.get("confirm") || "");
    if (pw.length < 6) return new Response(setupPage("密碼至少要 6 碼"), { status: 400, headers: htmlHeaders });
    if (pw !== confirm) return new Response(setupPage("兩次輸入的密碼不一樣"), { status: 400, headers: htmlHeaders });
    const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
    const hash = await hashPassword(pw, salt);
    // INSERT OR IGNORE: if someone else set it a moment ago, theirs stands.
    await env.DB.prepare("INSERT OR IGNORE INTO kv (k, v, updated_at) VALUES ('admin_pw', ?, ?)")
      .bind(JSON.stringify({ salt, hash, iter: PW_ITER }), Date.now()).run();
    return new Response(null, { status: 303, headers: { ...ADMIN_HEADERS, Location: "/admin/ledger" } });
  }
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: ADMIN_HEADERS });

  if (!(await adminAuthorized(request, env, stored))) {
    return new Response("需要登入", {
      status: 401,
      headers: { ...ADMIN_HEADERS, "WWW-Authenticate": 'Basic realm="DPC Hub ledger", charset="UTF-8"' },
    });
  }
  const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "");
  const today = twDay();
  const from = isDay(url.searchParams.get("from")) ? url.searchParams.get("from") : today.slice(0, 8) + "01";
  const to = isDay(url.searchParams.get("to")) ? url.searchParams.get("to") : today;
  const creatorFilter = (url.searchParams.get("creator") || "").slice(0, 40);

  let rows = [];
  try {
    await ensureLedgerTable(env);
    const { results } = await env.DB.prepare(
      "SELECT tool_id, MAX(tool_name) AS tool_name, MAX(creator) AS creator, MAX(tool_type) AS tool_type, " +
        "SUM(uses) AS uses, SUM(opens) AS opens, SUM(downloads) AS downloads, COUNT(*) AS days, MAX(day) AS last_day " +
        "FROM ledger_daily WHERE day BETWEEN ? AND ? " + (creatorFilter ? "AND creator = ? " : "") +
        "GROUP BY tool_id ORDER BY uses DESC, opens + downloads DESC"
    ).bind(...(creatorFilter ? [from, to, creatorFilter] : [from, to])).all();
    rows = results || [];
  } catch {}

  const typeLabel = { link: "連結", file: "檔案", page: "頁面" };
  const format = url.searchParams.get("format");
  if (format === "csv" || format === "csv-daily") {
    let csv;
    if (format === "csv-daily") {
      const { results } = await env.DB.prepare(
        "SELECT day, creator, tool_name, tool_type, uses, opens, downloads, tool_id FROM ledger_daily " +
          "WHERE day BETWEEN ? AND ? " + (creatorFilter ? "AND creator = ? " : "") + "ORDER BY day, creator, tool_name"
      ).bind(...(creatorFilter ? [from, to, creatorFilter] : [from, to])).all();
      csv = toCsv(["日期", "製作人", "工具", "類型", "使用人次", "開啟", "下載", "工具ID"],
        (results || []).map((r) => [r.day, r.creator, r.tool_name, typeLabel[r.tool_type] || r.tool_type, r.uses, r.opens, r.downloads, r.tool_id]));
    } else {
      csv = toCsv(["製作人", "工具", "類型", "使用人次", "開啟", "下載", "有使用的天數", "最後使用日", "工具ID"],
        rows.map((r) => [r.creator, r.tool_name, typeLabel[r.tool_type] || r.tool_type, r.uses, r.opens, r.downloads, r.days, r.last_day, r.tool_id]));
    }
    return new Response("\uFEFF" + csv, {
      headers: {
        ...ADMIN_HEADERS,
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="dpc-ledger-${from}_${to}${format === "csv-daily" ? "-daily" : ""}.csv"`,
      },
    });
  }

  // 工具總覽: every tool on the board with its lifetime totals, so ones
  // nobody has opened in 90 days (or ever) stand out for cleanup.
  const STALE_MS = 90 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const [lifetime, monthly, stateRow] = await Promise.all([
    readStats(env),
    readMonthlyStats(env),
    env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind("state").first().catch(() => null),
  ]);
  const boardTools = normalizeState(stateRow ? JSON.parse(stateRow.v) : null).tools || [];
  const months = [];
  {
    const d = new Date(now);
    for (let i = 5; i >= 0; i--) months.push(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  }
  const overview = boardTools.map((t) => {
    const h = lifetime[t.id] || {};
    const total = (h.opens || 0) + (h.downloads || 0);
    const lastAt = h.lastAt || 0;
    const status = !total ? "從未使用" : now - lastAt > STALE_MS ? "90 天沒人用" : "";
    const trend = months.map((m) => { const x = (monthly[t.id] || {})[m]; return x ? (x.opens || 0) + (x.downloads || 0) : 0; });
    return { t, opens: h.opens || 0, downloads: h.downloads || 0, total, lastAt, status, trend };
  }).sort((a, b) => (a.status ? 0 : 1) - (b.status ? 0 : 1) || a.lastAt - b.lastAt || a.total - b.total);
  const staleCount = overview.filter((o) => o.status).length;

  // Per-creator rollup.
  const byCreator = new Map();
  for (const r of rows) {
    const k = r.creator || "(未填)";
    const c = byCreator.get(k) || { tools: 0, uses: 0, opens: 0, downloads: 0 };
    c.tools++; c.uses += r.uses || 0; c.opens += r.opens || 0; c.downloads += r.downloads || 0;
    byCreator.set(k, c);
  }
  const creators = [...byCreator.entries()].sort((a, b) => b[1].uses - a[1].uses);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const q = (extra) => {
    const p = new URLSearchParams({ from, to, ...(creatorFilter ? { creator: creatorFilter } : {}), ...extra });
    return "?" + p.toString();
  };
  const total = rows.reduce((a, r) => ({ uses: a.uses + (r.uses || 0), opens: a.opens + (r.opens || 0), downloads: a.downloads + (r.downloads || 0) }), { uses: 0, opens: 0, downloads: 0 });

  const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>DPC Hub 使用台帳</title>
<style>
body{font-family:"Noto Sans TC",system-ui,sans-serif;margin:0;padding:24px;background:#f5f7fb;color:#0f172a;font-size:14px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 8px}
.muted{color:#64748b;font-size:12.5px}
form{display:flex;flex-wrap:wrap;gap:8px;align-items:end;margin:16px 0;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px}
label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:#475569}
input,select{font:inherit;padding:6px 8px;border:1px solid #cbd5e1;border-radius:6px}
button,.btn{font:inherit;padding:7px 14px;border-radius:6px;border:1px solid #2563eb;background:#2563eb;color:#fff;text-decoration:none;cursor:pointer}
.btn.sec{background:#fff;color:#2563eb}
table{border-collapse:collapse;width:100%;background:#fff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden}
.flag{display:inline-block;padding:1px 8px;border-radius:999px;background:#fef3c7;color:#92400e;font-size:12px}
.flag.never{background:#f1f5f9;color:#475569}
th,td{padding:8px 10px;border-bottom:1px solid #eef2f7;text-align:left;white-space:nowrap}
th{background:#f8fafc;font-size:12.5px;color:#475569}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
tr:last-child td{border-bottom:0}
.wrap{overflow-x:auto}
a{color:#2563eb}
</style></head><body>
<h1>DPC Hub 使用台帳</h1>
<div class="muted">只記錄「哪個工具被用了」,不記錄是誰使用。使用人次 = 同一台電腦同一天對同一個工具只算一次。日期以台灣時間計。</div>
<form method="get">
<label>開始日<input type="date" name="from" value="${esc(from)}"></label>
<label>結束日<input type="date" name="to" value="${esc(to)}"></label>
<label>製作人<select name="creator"><option value="">全部</option>${[...new Set([...creators.map(([k]) => k), creatorFilter].filter(Boolean))].map((k) => `<option${k === creatorFilter ? " selected" : ""}>${esc(k)}</option>`).join("")}</select></label>
<button type="submit">查詢</button>
<a class="btn sec" href="${esc(q({ format: "csv" }))}">下載 CSV(彙總)</a>
<a class="btn sec" href="${esc(q({ format: "csv-daily" }))}">下載 CSV(每日明細)</a>
</form>
<div class="muted">${esc(from)} ~ ${esc(to)} · 共 ${rows.length} 個工具有使用 · 使用人次 ${total.uses} · 開啟 ${total.opens} · 下載 ${total.downloads}</div>

<h2>工具總覽(全部時間)</h2>
<div class="muted">架上全部 ${overview.length} 個工具 · ${staleCount} 個「90 天沒人用」或「從未使用」(排在最上面,可以考慮下架)· 近 6 月 = ${esc(months[0])} ~ ${esc(months[5])} 每月開啟+下載次數</div>
<div class="wrap"><table><thead><tr><th>狀態</th><th>工具</th><th>製作人</th><th>類型</th><th class="n">開啟</th><th class="n">下載</th><th>最後使用</th><th>近 6 月</th></tr></thead><tbody>
${overview.map((o) => `<tr><td>${o.status ? `<span class="flag${o.total ? "" : " never"}">${esc(o.status)}</span>` : ""}</td><td>${esc(o.t.name || o.t.id)}</td><td>${esc(o.t.creator || "(未填)")}</td><td>${esc(typeLabel[o.t.type] || o.t.type || "")}</td><td class="n">${o.opens}</td><td class="n">${o.downloads}</td><td>${o.lastAt ? esc(twDay(o.lastAt)) : "—"}</td><td class="n">${o.trend.join(" · ")}</td></tr>`).join("") || `<tr><td colspan="8" class="muted">架上還沒有工具</td></tr>`}
</tbody></table></div>

<h2>依製作人</h2>
<div class="wrap"><table><thead><tr><th>製作人</th><th class="n">有被使用的工具</th><th class="n">使用人次</th><th class="n">開啟</th><th class="n">下載</th></tr></thead><tbody>
${creators.map(([k, c]) => `<tr><td><a href="${esc(q({ creator: k === "(未填)" ? "" : k }))}">${esc(k)}</a></td><td class="n">${c.tools}</td><td class="n">${c.uses}</td><td class="n">${c.opens}</td><td class="n">${c.downloads}</td></tr>`).join("") || `<tr><td colspan="5" class="muted">這段期間沒有紀錄</td></tr>`}
</tbody></table></div>

<h2>工具明細</h2>
<div class="wrap"><table><thead><tr><th>製作人</th><th>工具</th><th>類型</th><th class="n">使用人次</th><th class="n">開啟</th><th class="n">下載</th><th class="n">有使用的天數</th><th>最後使用日</th></tr></thead><tbody>
${rows.map((r) => `<tr><td>${esc(r.creator || "(未填)")}</td><td>${esc(r.tool_name)}</td><td>${esc(typeLabel[r.tool_type] || r.tool_type)}</td><td class="n">${r.uses || 0}</td><td class="n">${r.opens || 0}</td><td class="n">${r.downloads || 0}</td><td class="n">${r.days || 0}</td><td>${esc(r.last_day)}</td></tr>`).join("") || `<tr><td colspan="8" class="muted">這段期間沒有紀錄</td></tr>`}
</tbody></table></div>
</body></html>`;
  return new Response(html, { headers: { ...ADMIN_HEADERS, "Content-Type": "text/html; charset=utf-8" } });
}

function toCsv(header, rows) {
  const cell = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@]/.test(s)) s = "'" + s; // keep Excel from running it as a formula
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n");
}

/* Monthly rollup { toolId: { "YYYY-MM": {opens, downloads} } } — feeds the
   six-month trend column in the admin ledger's 工具總覽. */
async function readMonthlyStats(env) {
  const out = {};
  try {
    const { results } = await env.DB.prepare(
      "SELECT tool_id, month, opens, downloads FROM hits_monthly WHERE month >= ? ORDER BY month"
    )
      .bind(monthFloor(STATS_KEEP_MONTHS))
      .all();
    for (const r of results || []) {
      (out[r.tool_id] ||= {})[r.month] = { opens: r.opens || 0, downloads: r.downloads || 0 };
    }
  } catch {}
  return out;
}

async function putState(request, env) {
  const body = await request.json();
  const incoming = normalizeState(body);
  const baseRev = Number.isFinite(body.baseRev) ? body.baseRev : null;
  const actor = typeof body.actor === "string" ? body.actor.trim().slice(0, 40) : "";

  // Optimistic-concurrency loop: read → merge → conditional write. If another
  // request lands in between (rev moved), re-read and merge again.
  for (let attempt = 0; attempt < 4; attempt++) {
    const oldRow = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind("state").first();
    const oldRaw = oldRow ? JSON.parse(oldRow.v) : null;
    // Raw rev as stored (null when the row predates revs) — used in the
    // conditional UPDATE below, where json_extract also yields NULL for it.
    const oldRawRev = Number.isFinite(oldRaw?.rev) ? oldRaw.rev : null;
    const oldState = normalizeState(oldRaw);

    // A client that loaded the current rev is up to date — take its state
    // wholesale (reorders, renames and deletions all apply exactly).
    // Anything else (stale tab, old cached script.js with no baseRev) gets
    // MERGED into the stored state so it can't wipe newer tools or resurrect
    // deleted ones.
    const upToDate = baseRev !== null && baseRev === oldState.rev;
    const finalState = upToDate ? { ...incoming } : mergeStates(oldState, incoming);
    finalState.rev = oldState.rev + 1;
    purgeTombstones(finalState.tombstones);

    // File-key trash: unreferenced keys get a grace period instead of an
    // immediate R2 delete; re-referencing a trashed key rescues it. Expired
    // keys are dropped from the stored state now but only physically deleted
    // after the write succeeds (a lost write must not lose files).
    const { trash, expired } = computeTrash(oldState, finalState);
    finalState.trash = trash;
    finalState.deletedTools = computeDeletedTools(oldState, finalState, actor);
    finalState.activity = appendActivity(oldState, finalState, actor);

    const written = oldRow
      ? await env.DB.prepare(
          "UPDATE kv SET v = ?, updated_at = ? WHERE k = 'state' AND json_extract(v, '$.rev') IS ?"
        )
          .bind(JSON.stringify(finalState), Date.now(), oldRawRev)
          .run()
      : await env.DB.prepare(
          "INSERT OR IGNORE INTO kv (k, v, updated_at) VALUES ('state', ?, ?)"
        )
          .bind(JSON.stringify(finalState), Date.now())
          .run();
    if (written.meta && written.meta.changes > 0) {
      await deleteFiles(env, expired);
      return upToDate
        ? json({ ok: true, rev: finalState.rev })
        : json({ ok: true, rev: finalState.rev, merged: true, state: finalState });
    }
  }
  return jsonError("write conflict, please retry", 409);
}

function computeTrash(oldState, finalState) {
  const oldKeys = collectFileKeys(oldState.tools, oldState.tips);
  const newKeys = collectFileKeys(finalState.tools, finalState.tips);
  const trash = { ...oldState.trash };
  for (const key of Object.keys(trash)) {
    if (newKeys.has(key)) delete trash[key]; // re-referenced → rescued
  }
  for (const key of oldKeys) {
    if (!newKeys.has(key) && !trash[key]) trash[key] = new Date().toISOString();
  }
  const cutoff = Date.now() - TRASH_TTL_MS;
  const expired = [];
  for (const [key, at] of Object.entries(trash)) {
    const t = Date.parse(at);
    if (!Number.isFinite(t) || t < cutoff) {
      expired.push(key);
      delete trash[key];
    }
  }
  return { trash, expired };
}

/* Recycle bin: whenever a live tool becomes tombstoned, its full object is
   parked here so it can be restored with one click. Entries leave when the
   tool comes back to life or the tombstone expires (30 days). */
function computeDeletedTools(oldState, finalState, actor) {
  const tomb = finalState.tombstones.tools;
  const liveIds = new Set(finalState.tools.map((t) => t && t.id).filter(Boolean));
  const out = [];
  for (const e of oldState.deletedTools) {
    const id = e && e.tool && e.tool.id;
    if (!id || liveIds.has(id) || !tomb[id]) continue;
    out.push(e);
  }
  const kept = new Set(out.map((e) => e.tool.id));
  const oldById = new Map(oldState.tools.map((t) => [t && t.id, t]));
  for (const [id, at] of Object.entries(tomb)) {
    if (liveIds.has(id) || kept.has(id)) continue;
    const tool = oldById.get(id);
    if (tool) out.push({ tool, deletedAt: at, deletedBy: actor || "" });
  }
  return out.slice(-DELETED_TOOLS_CAP);
}

/* Recent-changes feed, derived from the diff between the stored state and
   what this write produced. Tools and tips only — enough to answer "who
   changed what, when" without drowning in noise. */
function appendActivity(oldState, finalState, actor) {
  const ts = new Date().toISOString();
  const acts = [];
  const push = (action, target) =>
    acts.push({ ts, actor, action, target: String(target || "").slice(0, 60) });

  const wasDeleted = new Set(
    oldState.deletedTools.map((e) => e && e.tool && e.tool.id).filter(Boolean)
  );
  const oldTools = new Map(oldState.tools.map((t) => [t && t.id, t]));
  const newTools = new Map(finalState.tools.map((t) => [t && t.id, t]));
  for (const [id, t] of newTools) {
    if (!id) continue;
    const o = oldTools.get(id);
    if (!o) push(wasDeleted.has(id) ? "還原工具" : "新增工具", t.name || id);
    else if ((t.updated || "") !== (o.updated || "")) push("更新工具", t.name || id);
  }
  for (const [id, o] of oldTools) {
    if (id && !newTools.has(id)) push("刪除工具", o.name || id);
  }

  const oldTips = new Map(oldState.tips.map((t) => [t && t.id, t]));
  const newTips = new Map(finalState.tips.map((t) => [t && t.id, t]));
  const tipLabel = (t) => (t.text || "").slice(0, 24) || "(圖片)";
  for (const [id, t] of newTips) {
    if (!id) continue;
    const o = oldTips.get(id);
    if (!o) push("新增小知識", tipLabel(t));
    else if ((t.updatedAt || "") !== (o.updatedAt || "")) push("更新小知識", tipLabel(t));
  }
  for (const [id, o] of oldTips) {
    if (id && !newTips.has(id)) push("刪除小知識", tipLabel(o));
  }

  if (!acts.length) return oldState.activity;
  return [...oldState.activity, ...acts].slice(-ACTIVITY_CAP);
}

/* Merge a (possibly stale) client state into the stored one.
   Principles: absence is NOT deletion — only an explicit tombstone deletes.
   Tools / tips merge per-entity by id with newest-`updated` wins, so a stale
   tab can never wipe a tool someone else just added, and a deleted tool only
   comes back if it was genuinely re-created after the deletion. */
function mergeStates(oldS, inc) {
  const tombstones = EMPTY_TOMBSTONES();
  for (const kind of Object.keys(tombstones)) {
    tombstones[kind] = mergeTombstoneMap(oldS.tombstones[kind], inc.tombstones[kind]);
  }

  const tools = mergeEntities(
    oldS.tools, inc.tools, (t) => t && t.id, entityTime, tombstones.tools,
    (winner, loser) => unionAttachments(winner, loser, "files")
  );
  const tips = mergeEntities(
    oldS.tips, inc.tips, (t) => t && t.id, entityTime, tombstones.tips,
    (winner, loser) => unionAttachments(winner, loser, "images")
  );
  const categories = mergeEntities(
    oldS.categories, inc.categories, (c) => c && c.name, entityTime, tombstones.categories
  );
  const creators = mergeNames(oldS.creators, inc.creators, tombstones.creators);
  const brands = mergeNames(oldS.brands, inc.brands, tombstones.brands);

  return { tools, categories, creators, brands, tips, tombstones, rev: 0, trash: {} };
}

/* When both sides hold a copy of the same tool/tip, the newer copy wins the
   fields — but attachments are unioned by key so a concurrent edit from a
   stale device can't silently drop a file someone else just uploaded. */
function unionAttachments(winner, loser, field) {
  const wFiles = Array.isArray(winner[field]) ? winner[field] : [];
  const lFiles = Array.isArray(loser?.[field]) ? loser[field] : [];
  const known = new Set(wFiles.map((f) => f && f.key).filter(Boolean));
  const extra = lFiles.filter((f) => f && f.key && !known.has(f.key));
  return extra.length ? { ...winner, [field]: [...wFiles, ...extra] } : winner;
}

function entityTime(e) {
  const t = Date.parse(e?.updated || e?.updatedAt || e?.createdAt || "");
  return Number.isFinite(t) ? t : 0;
}

function mergeTombstoneMap(a, b) {
  const out = { ...(a || {}) };
  for (const [key, at] of Object.entries(b || {})) {
    if (!out[key] || Date.parse(at) > Date.parse(out[key])) out[key] = at;
  }
  return out;
}

function mergeEntities(oldArr, incArr, keyFn, timeFn, tombMap, combine) {
  const oldByKey = new Map();
  for (const e of oldArr) if (keyFn(e)) oldByKey.set(keyFn(e), e);
  const out = [];
  const seen = new Set();
  // Incoming order first (preserves the writing client's sort intent)…
  for (const e of incArr) {
    const key = keyFn(e);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const old = oldByKey.get(key);
    if (!old) { out.push(e); continue; }
    const winner = timeFn(old) > timeFn(e) ? old : e;
    const loser = winner === old ? e : old;
    out.push(combine ? combine(winner, loser) : winner);
  }
  // …then anything only the server knows about (added by someone else).
  for (const e of oldArr) {
    const key = keyFn(e);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  // Tombstones win unless the entity was touched after the deletion.
  return out.filter((e) => {
    const at = tombMap[keyFn(e)];
    return !at || timeFn(e) > Date.parse(at);
  });
}

function mergeNames(oldArr, incArr, tombMap) {
  const out = [];
  for (const name of [...incArr, ...oldArr]) {
    if (typeof name !== "string" || !name || out.includes(name)) continue;
    if (tombMap[name]) continue;
    out.push(name);
  }
  return out;
}

function purgeTombstones(tombstones) {
  const now = Date.now();
  const cutoff = now - TOMBSTONE_TTL_MS;
  for (const kind of Object.keys(tombstones)) {
    for (const [key, at] of Object.entries(tombstones[kind])) {
      const t = Date.parse(at);
      if (!Number.isFinite(t) || t < cutoff) delete tombstones[kind][key];
      // A device with a fast clock must not write a future-dated delete
      // marker that swallows other devices' genuine edits for hours.
      else if (t > now) tombstones[kind][key] = new Date(now).toISOString();
    }
  }
}

/* Physically delete R2 objects (and their metadata rows) whose trash grace
   period has expired — so the bucket doesn't accumulate orphans forever. */
async function deleteFiles(env, keys) {
  if (!keys.length) return;
  for (const key of keys) {
    try {
      await env.FILES.delete(key);
    } catch {}
  }
  const placeholders = keys.map(() => "?").join(",");
  await env.DB.prepare(`DELETE FROM files WHERE key IN (${placeholders})`)
    .bind(...keys)
    .run();
}

/* Tool icons uploaded to R2 are stored as "/files/<key>" URLs on the tool —
   pull the key back out so icons ride the same trash/rescue lifecycle as
   file versions and tip images. */
function iconFileKey(t) {
  const icon = t && typeof t.icon === "string" ? t.icon : "";
  if (!icon.startsWith("/files/")) return "";
  try {
    return icon.slice("/files/".length).split("/").map(decodeURIComponent).join("/");
  } catch {
    return "";
  }
}

function collectFileKeys(tools, tips) {
  const set = new Set();
  for (const t of tools || []) {
    if (Array.isArray(t.files)) {
      for (const f of t.files) if (f && f.key) set.add(f.key);
    }
    const ik = iconFileKey(t);
    if (ik) set.add(ik);
  }
  for (const tip of tips || []) {
    if (Array.isArray(tip.images)) {
      for (const img of tip.images) if (img && img.key) set.add(img.key);
    }
  }
  return set;
}

async function uploadFile(request, env) {
  const toolId = request.headers.get("X-Tool-Id") || "misc";
  const filename = decodeMaybe(request.headers.get("X-Filename")) || "file";
  const uploadedBy = decodeMaybe(request.headers.get("X-Uploaded-By")) || "";
  const mime = request.headers.get("Content-Type") || "application/octet-stream";

  const buf = await request.arrayBuffer();
  if (buf.byteLength === 0) return jsonError("empty file", 400);
  if (buf.byteLength > MAX_UPLOAD_BYTES) {
    return jsonError(`file too large (max ${MAX_UPLOAD_BYTES} bytes)`, 413);
  }

  const key = `${sanitize(toolId)}/${Date.now()}-${randomId()}-${sanitize(filename)}`;
  await env.FILES.put(key, buf, { httpMetadata: { contentType: mime } });

  const uploadedAt = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO files (key, tool_id, name, size, mime, uploaded_at, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(key, toolId, filename, buf.byteLength, mime, uploadedAt, uploadedBy)
    .run();

  return json({ key, name: filename, size: buf.byteLength, uploadedAt, uploadedBy });
}

async function servePage(env, url) {
  // /p/<tool-id>            → serve latest HTML inline
  // /p/<tool-id>/?v=<idx>   → serve files[idx] (0 = latest, 1 = previous, ...)
  // /p/<tool-id>/<anything> → 404 (single-file pages only)
  const rest = url.pathname.slice("/p/".length).replace(/\/$/, "");
  if (!rest) return new Response("Not found", { status: 404 });
  const segments = rest.split("/");
  if (segments.length > 1) {
    return new Response("Sub-assets are not supported for single-file pages.", { status: 404 });
  }
  const toolId = decodeURIComponent(segments[0] || "");
  if (!toolId) return new Response("Not found", { status: 404 });

  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind("state").first();
  if (!row) return new Response("Not found", { status: 404 });
  let state;
  try { state = JSON.parse(row.v); } catch { return new Response("Not found", { status: 404 }); }
  const tool = (state.tools || []).find((t) => t && t.id === toolId);
  // 已搬家: the page moved to another site — forward old links there.
  // 302 (not 301) so clearing the field takes effect immediately.
  const moved = movedTarget(tool, url);
  if (moved) {
    return new Response(null, { status: 302, headers: { Location: moved, "Cache-Control": "no-store" } });
  }
  if (!tool || !Array.isArray(tool.files) || !tool.files.length) {
    return new Response("Not found", { status: 404 });
  }

  const versionParam = url.searchParams.get("v");
  let idx = 0;
  if (versionParam != null) {
    const n = parseInt(versionParam, 10);
    if (!Number.isFinite(n) || n < 0 || n >= tool.files.length) {
      return new Response("Version not found", { status: 404 });
    }
    idx = n;
  }
  const file = tool.files[idx];
  if (!file || !file.key) return new Response("Not found", { status: 404 });
  if (!isHtmlFile(file)) {
    return new Response("Not an HTML page", { status: 415 });
  }

  const obj = await env.FILES.get(file.key);
  if (!obj) return new Response("Not found", { status: 404 });

  const headers = new Headers();
  headers.set("Content-Type", "text/html; charset=utf-8");
  // Don't cache aggressively — uploading a new version should be visible immediately.
  headers.set("Cache-Control", "no-cache, must-revalidate");
  headers.set("X-Tool-Id", toolId);
  headers.set("X-Page-Version", String(idx));
  // Uploaded pages run in an opaque origin: scripts work, but they get no
  // cookies/storage and their writes to /api/* are rejected by the Origin
  // check (they send Origin: "null").
  headers.set(
    "Content-Security-Policy",
    "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads"
  );
  return new Response(obj.body, { headers });
}

function movedTarget(tool, url) {
  const raw = tool && typeof tool.movedTo === "string" ? tool.movedTo.trim() : "";
  if (!raw) return "";
  let target;
  try { target = new URL(raw); } catch { return ""; }
  if (target.protocol !== "https:" && target.protocol !== "http:") return "";
  // Never bounce back into this same /p/ page (loop).
  if (target.host === url.host && target.pathname.replace(/\/$/, "") === url.pathname.replace(/\/$/, "")) return "";
  return target.href;
}

function isHtmlFile(f) {
  if (!f) return false;
  const name = (f.name || "").toLowerCase();
  if (name.endsWith(".html") || name.endsWith(".htm")) return true;
  const mime = (f.mime || "").toLowerCase();
  return mime.startsWith("text/html");
}

async function downloadFile(env, key) {
  const obj = await env.FILES.get(key);
  if (!obj) return new Response("Not found", { status: 404, headers: CORS });
  const filename = key.split("/").pop().replace(/^\d+-[a-z0-9]+-/, "");
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set(
    "Content-Disposition",
    `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
  );
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(obj.body, { headers });
}

function sanitize(s) {
  return String(s || "")
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 80) || "file";
}
function randomId() {
  return Math.random().toString(36).slice(2, 10);
}
function decodeMaybe(s) {
  if (!s) return "";
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// Named exports for tests/merge.test.mjs — the Workers runtime ignores them.
export {
  normalizeState,
  mergeStates,
  mergeEntities,
  mergeNames,
  mergeTombstoneMap,
  unionAttachments,
  purgeTombstones,
  computeTrash,
  computeDeletedTools,
  appendActivity,
  writeOriginAllowed,
  monthKey,
  monthFloor,
};
