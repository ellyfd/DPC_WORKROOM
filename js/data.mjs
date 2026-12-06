// DPC Hub — 資料層:工具/分類/製作人/品牌的維護與遷移
import { escapeAttr, escapeHTML, slugify, uniq } from "./helpers.mjs?v=20260804e";
import { syncCustomSelectLabel } from "./popovers.mjs?v=20260804e";
import { NUM_COLORS, clearTombstone, state } from "./state.mjs?v=20260804e";
import { saveBrands, saveCats, saveCreators, saveTools } from "./sync.mjs?v=20260804e";

/* ===== data helpers ===== */

function allTools() {
  return state.localTools;
}

function ensureCategoriesFromTools() {
  const used = uniq(allTools().map((t) => t.category).filter(Boolean));
  let changed = false;
  for (const name of used) {
    if (!state.categories.find((c) => c.name === name)) {
      state.categories.push({
        name,
        color: state.categories.length % NUM_COLORS,
        updated: new Date().toISOString(),
      });
      clearTombstone("categories", name);
      changed = true;
    }
  }
  if (changed) saveCats();
}


function ensureBrandsFromTools() {
  const used = uniq(allTools().map((t) => t.brand).filter(Boolean));
  let changed = false;
  for (const name of used) {
    if (!state.brands.includes(name)) {
      state.brands.push(name);
      clearTombstone("brands", name);
      changed = true;
    }
  }
  if (changed) saveBrands();
}


function ensureBrand(name) {
  if (!name) return;
  if (!state.brands.includes(name)) {
    state.brands.push(name);
    clearTombstone("brands", name);
    saveBrands();
  }
}


function listAllBrands() {
  const fromTools = uniq(allTools().map((t) => t.brand).filter(Boolean));
  return uniq([...state.brands, ...fromTools])
    .sort((a, b) => a.localeCompare(b, "zh-Hant"));
}


function renderBrandSelect(keepValue) {
  const sel = document.getElementById("brand-select");
  if (!sel) return;
  const all = listAllBrands();
  const want = keepValue != null ? keepValue : sel.value;
  sel.innerHTML = `
    <option value="">— 沒有指定 —</option>
    ${all.map((b) => `<option value="${escapeAttr(b)}">${escapeHTML(b)}</option>`).join("")}
    <option value="__new__">＋ 新增品牌…</option>
  `;
  if (want && all.includes(want)) sel.value = want;
  else sel.value = "";
  syncCustomSelectLabel?.("brand");
}


function ensureCreatorsFromTools() {
  const used = uniq(allTools().map((t) => t.creator).filter(Boolean));
  let changed = false;
  for (const name of used) {
    if (!state.creators.includes(name)) {
      state.creators.push(name);
      clearTombstone("creators", name);
      changed = true;
    }
  }
  if (changed) saveCreators();
}


function ensureCreator(name) {
  if (!name) return;
  if (!state.creators.includes(name)) {
    state.creators.push(name);
    clearTombstone("creators", name);
    saveCreators();
  }
}


function listAllCreators() {
  const fromTools = uniq(allTools().map((t) => t.creator).filter(Boolean));
  return uniq([...state.creators, ...fromTools])
    .sort((a, b) => a.localeCompare(b, "zh-Hant"));
}


function renderCreatorSelect(keepValue) {
  const sel = document.getElementById("creator-select");
  if (!sel) return;
  const all = listAllCreators();
  const want = keepValue != null ? keepValue : sel.value;
  sel.innerHTML = `
    <option value="" disabled${want ? "" : " selected"}>— 選擇製作人 —</option>
    ${all.map((c) => `<option value="${escapeAttr(c)}">${escapeHTML(c)}</option>`).join("")}
    <option value="__new__">＋ 新增製作人…</option>
  `;
  if (want && all.includes(want)) sel.value = want;
  else sel.value = "";
  syncCustomSelectLabel?.("creator");
}


function ensureCategory(name, color) {
  if (!name) return;
  const existing = state.categories.find((c) => c.name === name);
  if (existing) {
    if (typeof color === "number") {
      existing.color = color;
      existing.updated = new Date().toISOString();
      saveCats();
    }
    return existing;
  }
  const next = {
    name,
    color: typeof color === "number" ? color : state.categories.length % NUM_COLORS,
    updated: new Date().toISOString(),
  };
  state.categories.push(next);
  clearTombstone("categories", name);
  saveCats();
  return next;
}


function groupedTools() {
  const tools = allTools();
  const result = state.categories.map((c) => ({
    name: c.name,
    color: c.color,
    tools: sortToolsByOrder(tools.filter((t) => t.category === c.name)),
    system: false,
  }));
  const uncat = tools.filter((t) => !t.category || !state.categories.find((c) => c.name === t.category));
  if (uncat.length) {
    result.push({ name: "未分類", color: NUM_COLORS, tools: sortToolsByOrder(uncat), system: true });
  }
  return result;
}


function sortToolsByOrder(arr) {
  return arr.slice().sort((a, b) => {
    const ai = (typeof a.sortIndex === "number") ? a.sortIndex : Number.MAX_SAFE_INTEGER;
    const bi = (typeof b.sortIndex === "number") ? b.sortIndex : Number.MAX_SAFE_INTEGER;
    return ai - bi;
  });
}


function uniqueSlug(name) {
  const base = slugify(name);
  const taken = new Set(allTools().map((t) => t.id));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

export { allTools, ensureBrand, ensureBrandsFromTools, ensureCategoriesFromTools, ensureCategory, ensureCreator, ensureCreatorsFromTools, groupedTools, listAllBrands, listAllCreators, renderBrandSelect, renderCreatorSelect, sortToolsByOrder, uniqueSlug };
