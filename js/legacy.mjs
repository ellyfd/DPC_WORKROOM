// DPC Hub — 舊版相容(全部集中在這裡,刪之前先確認沒人還在用)
//
//   1. redirectIfLegacyHost — 舊的 GitHub Pages 網址 → 轉到正式站,
//      順便把那台電腦 localStorage 裡的舊資料打包進 #data=…
//   2. maybeImportFromHash  — 正式站收到 #data=… 時,問要不要匯入(只新增不刪除)
//   3. migrateToolsSchema   — 舊資料格式(type url/iframe/python、file 單數、
//      asIframe)每次載入時轉成新格式;新資料跑過去不會有任何變化
//
// board.mjs 的 TYPE_META 也還留著 url / python / iframe 三個舊類型,
// 讓還沒被轉換的舊卡片不會顯示壞掉。
import { isHtmlFile } from "./files.mjs?v=20260804e";
import { state } from "./state.mjs?v=20260804e";
import { saveBrands, saveCats, saveCreators, saveTools } from "./sync.mjs?v=20260804e";

const CANONICAL_HOST = "dpcwork.ellyfd.workers.dev";


/* ===== legacy redirect (old GitHub Pages → Worker) =====
   The old deployment kept everything in localStorage. We pull whatever
   we find under the legacy keys, pack it into a URL hash and forward
   the visitor to the canonical Worker URL — where the existing
   maybeImportFromHash() flow asks them to confirm the import. */

function redirectIfLegacyHost() {
  const host = location.hostname;
  if (host === CANONICAL_HOST || host === "localhost" || host.startsWith("127.")) return false;
  redirectToCanonical();
  return true;
}


function redirectToCanonical() {
  let hash = "";
  try {
    const tools = JSON.parse(localStorage.getItem("dpcHub.tools.v1") || "null");
    const cats = JSON.parse(localStorage.getItem("dpcHub.categories.v1") || "null");
    const creators = JSON.parse(localStorage.getItem("dpcHub.creators.v1") || "null");
    const brands = JSON.parse(localStorage.getItem("dpcHub.brands.v1") || "null");
    const hasAny =
      (Array.isArray(tools) && tools.length) ||
      (Array.isArray(cats) && cats.length) ||
      (Array.isArray(creators) && creators.length) ||
      (Array.isArray(brands) && brands.length);
    if (hasAny) {
      const slimTools = (Array.isArray(tools) ? tools : []).map((t) => {
        if (t && t.type === "file" && Array.isArray(t.files)) {
          // Strip file content; URL hashes have practical length limits and
          // file bytes now belong in R2 anyway.
          return {
            ...t,
            files: t.files.map((f) => ({
              name: f.name, size: f.size,
              uploadedAt: f.uploadedAt, uploadedBy: f.uploadedBy,
            })),
          };
        }
        return t;
      });
      const data = {
        app: "dpcHub",
        v: 2,
        tools: slimTools,
        categories: Array.isArray(cats) ? cats : [],
        creators: Array.isArray(creators) ? creators : [],
        brands: Array.isArray(brands) ? brands : [],
      };
      const json = JSON.stringify(data);
      hash = "#data=" + btoa(unescape(encodeURIComponent(json)));
    }
  } catch {}
  location.replace("https://" + CANONICAL_HOST + "/" + hash);
}


/* ===== schema migration =====
   Old: type ∈ {"url", "iframe", "python"}; python tools used `file` (singular);
   link tools carried an `asIframe` boolean.
   New: type ∈ {"link", "file"}; files[] array for file tools; all link
   tools open in a new tab (no embedded iframe view).
*/

function migrateToolsSchema() {
  let changed = false;
  for (const t of state.localTools) {
    if (t.type === "url" || t.type === "iframe") {
      t.type = "link";
      changed = true;
    } else if (t.type === "python") {
      t.type = "file";
      changed = true;
    }
    if ("asIframe" in t) { delete t.asIframe; changed = true; }
    if (t.type === "file" || t.type === "page") {
      if (!Array.isArray(t.files)) {
        t.files = [];
        delete t.file;
        changed = true;
      }
    }
    // Reclassify legacy file-type HTML tools as the new "page" type.
    if (t.type === "file" && Array.isArray(t.files) && t.files.length && isHtmlFile(t.files[0])) {
      t.type = "page";
      changed = true;
    }
    // Pages keep only the latest file — drop any historical versions.
    if (t.type === "page" && Array.isArray(t.files) && t.files.length > 1) {
      t.files = t.files.slice(0, 1);
      changed = true;
    }
  }
  if (changed) saveTools();
}


async function maybeImportFromHash() {
  const hash = window.location.hash || "";
  if (!hash.startsWith("#data=")) return;
  const encoded = hash.slice("#data=".length);
  if (!encoded) return;
  try {
    const json = decodeURIComponent(escape(atob(encoded)));
    const data = JSON.parse(json);
    if (!data || data.app !== "dpcHub") return;
    const counts = [
      Array.isArray(data.tools) ? `${data.tools.length} 個工具` : null,
      Array.isArray(data.categories) ? `${data.categories.length} 個分類` : null,
      Array.isArray(data.creators) ? `${data.creators.length} 位製作人` : null,
      Array.isArray(data.brands) ? `${data.brands.length} 個品牌` : null,
    ].filter(Boolean).join("、");
    const ok = confirm(`從網址讀到一份分享資料(${counts})。要匯入嗎?\n(只會新增缺少的項目,不會刪除現有資料)`);
    if (ok) {
      // Additive merge — never replace/remove what's already on the server.
      // A wholesale replace here would delete every tool missing from the
      // legacy blob (with no tombstones, and their uploaded files with them).
      if (Array.isArray(data.tools)) {
        for (const t of data.tools) {
          if (t && t.id && !state.localTools.some((x) => x.id === t.id)) {
            state.localTools.push(t);
          }
        }
      }
      if (Array.isArray(data.categories)) {
        for (const c of data.categories) {
          if (c && c.name && !state.categories.some((x) => x.name === c.name)) {
            state.categories.push({ ...c, updated: new Date().toISOString() });
          }
        }
      }
      if (Array.isArray(data.creators)) {
        for (const n of data.creators) {
          if (n && !state.creators.includes(n)) state.creators.push(n);
        }
      }
      if (Array.isArray(data.brands)) {
        for (const n of data.brands) {
          if (n && !state.brands.includes(n)) state.brands.push(n);
        }
      }
      migrateToolsSchema();
      saveTools();
      saveCats();
      saveCreators();
      saveBrands();
    }
    history.replaceState(null, "", window.location.pathname + window.location.search);
  } catch (err) {
    console.warn("Hash import failed:", err);
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }
}

export { maybeImportFromHash, migrateToolsSchema, redirectIfLegacyHost };
