// Stored-apps panel for the options page (same file in the per-app and the universal extension).
// <body data-app="saba-xyz"> limits it to one app (per-app extension); no data-app = every Saba app (universal).
// Export file format: {format:"saba-bridge-export", version:1, app, exported, meta, items:[[store,key,value],...]}
// — the same keys as the bridges, so a file exported from one extension imports into the other.
(() => {
  "use strict";
  const local = chrome.storage.local;
  const ONLY = (document.body.dataset.app || "").trim();
  const APP_RE = /^saba-[a-z0-9-]+$/;
  const STORE_RE = /^[a-z0-9_-]{1,32}$/;
  const NAMES = {
    "saba-slides": "اسلایدساز صبا",
    "saba-carousel": "کاروسل‌ساز صبا",
    "saba-story-quiz": "کوییزساز استوری صبا",
    "saba-storybook": "کتاب‌ساز کودک صبا",
    "saba-product-article": "مقاله‌نویس محصول صبا",
    "saba-product-info": "اینفوگرافیک محصول صبا",
    "saba-product-podcast": "پادکست‌ساز محصول صبا",
    "saba-bulk-image": "استودیو تولید انبوه تصویر صبا",
    "saba-image-studio": "Studio Viro Art"
  };
  const $ = (id) => document.getElementById(id);
  const fa = (n) => Number(n).toLocaleString("fa-IR");
  const size = (b) => b < 1024 ? fa(b) + " بایت" : b < 1048576 ? fa(+(b / 1024).toFixed(1)) + " کیلوبایت" : fa(+(b / 1048576).toFixed(1)) + " مگابایت";
  const when = (t) => t ? new Date(t).toLocaleString("fa-IR", { dateStyle: "medium", timeStyle: "short" }) : "—";
  const prefixOf = (app) => "app:" + app + ":";
  const metaOf = (app) => "app-meta:" + app;
  const ok = (app) => APP_RE.test(app) && (!ONLY || app === ONLY);

  async function allKeys() {
    if (local.getKeys) { try { return await local.getKeys(); } catch (e) { /* older Chrome */ } }
    return Object.keys(await local.get(null));
  }

  async function scan() {
    const apps = new Map();
    for (const k of await allKeys()) {
      let id = null;
      if (k.startsWith("app-meta:")) id = k.slice(9);
      else if (k.startsWith("app:")) { const i = k.indexOf(":", 4); if (i > 4) id = k.slice(4, i); }
      if (!id || !ok(id)) continue;
      if (!apps.has(id)) apps.set(id, { id, keys: [], items: 0, bytes: 0, meta: null });
      const a = apps.get(id);
      a.keys.push(k);
      if (k.startsWith("app:")) a.items++;
    }
    for (const a of apps.values()) {
      const metaKey = metaOf(a.id);
      a.meta = (await local.get(metaKey))[metaKey] || null;
      if (local.getBytesInUse) {
        try { a.bytes = await local.getBytesInUse(a.keys); continue; } catch (e) { /* fall back */ }
      }
      const r = await local.get(a.keys);
      a.bytes = a.keys.reduce((s, k) => s + k.length + JSON.stringify(r[k] === undefined ? null : r[k]).length, 0);
    }
    return [...apps.values()].sort((x, y) => y.bytes - x.bytes);
  }

  function say(t, bad) {
    const s = $("dataStatus");
    s.textContent = t;
    s.style.color = bad ? "#c0392b" : "#1a8f3a";
    clearTimeout(say.t);
    say.t = setTimeout(() => (s.textContent = ""), 6000);
  }

  async function exportApp(id) {
    const P = prefixOf(id);
    const keys = (await allKeys()).filter((k) => k.startsWith(P));
    const r = keys.length ? await local.get(keys) : {};
    const items = [];
    for (const k of keys) {
      try { const p = JSON.parse(k.slice(P.length)); if (Array.isArray(p) && p.length === 2) items.push([p[0], p[1], r[k]]); } catch (e) { /* skip */ }
    }
    const meta = (await local.get(metaOf(id)))[metaOf(id)] || null;
    const file = { format: "saba-bridge-export", version: 1, app: id, exported: new Date().toISOString(), meta, items };
    const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = id + "-" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    say("خروجی " + (NAMES[id] || id) + " گرفته شد (" + fa(items.length) + " مورد)");
    return file;
  }

  async function deleteApp(id, ask = true) {
    if (ask && !confirm("همه‌ی داده‌های «" + (NAMES[id] || id) + "» از این اکستنشن پاک شود؟ این کار برگشت ندارد؛ اول خروجی بگیر.")) return false;
    const P = prefixOf(id);
    const keys = (await allKeys()).filter((k) => k.startsWith(P));
    keys.push(metaOf(id));
    await local.remove(keys);
    say("داده‌های " + (NAMES[id] || id) + " پاک شد");
    await render();
    return true;
  }

  async function importText(text, ask = true) {
    let f;
    try { f = JSON.parse(text); } catch (e) { say("فایل خوانده نشد (JSON نیست)", true); return false; }
    if (!f || f.format !== "saba-bridge-export" || !APP_RE.test(f.app) || !Array.isArray(f.items)) { say("این فایل خروجی پل ذخیره‌سازی صبا نیست", true); return false; }
    if (!ok(f.app)) { say("این فایل مال اپ دیگری است (" + f.app + ")", true); return false; }
    if (ask && !confirm("داده‌های فعلی «" + (NAMES[f.app] || f.app) + "» در این اکستنشن با " + fa(f.items.length) + " مورد از فایل جایگزین شود؟")) return false;
    const P = prefixOf(f.app);
    const old = (await allKeys()).filter((k) => k.startsWith(P));
    if (old.length) await local.remove(old);
    let obj = {}, n = 0, bytes = 0;
    for (const it of f.items) {
      if (!Array.isArray(it) || !STORE_RE.test(it[0])) continue;
      obj[P + JSON.stringify([it[0], it[1]])] = it[2];
      n++;
      bytes += JSON.stringify(it[2] === undefined ? null : it[2]).length;
      if (bytes > 8e6) { await local.set(obj); obj = {}; bytes = 0; }
    }
    if (Object.keys(obj).length) await local.set(obj);
    const meta = { ...(f.meta && typeof f.meta === "object" ? f.meta : {}), imported: Date.now(), updated: Date.now() };
    delete meta.mirrorOf;
    delete meta.srcUpdated;
    await local.set({ [metaOf(f.app)]: meta });
    say(fa(n) + " مورد برای " + (NAMES[f.app] || f.app) + " وارد شد");
    await render();
    return true;
  }

  async function render() {
    const list = $("apps");
    const apps = await scan();
    list.textContent = "";
    if (!apps.length) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = "هنوز داده‌ای در این اکستنشن ذخیره نشده. اپ را یک بار از Gemini باز کن تا داده‌هایش اینجا ذخیره شود.";
      list.append(p);
    }
    let total = 0;
    for (const a of apps) {
      total += a.bytes;
      const row = document.createElement("div");
      row.className = "app";
      row.dataset.id = a.id;
      const info = document.createElement("div");
      info.className = "info";
      const name = document.createElement("b");
      name.textContent = NAMES[a.id] || a.id;
      const sub = document.createElement("small");
      const via = a.meta && a.meta.mirrorOf === "app" ? " · نسخه‌ی پشتیبان از اکستنشن خود اپ" : "";
      sub.textContent = fa(a.items) + " مورد · " + size(a.bytes) + " · آخرین تغییر: " + when(a.meta && a.meta.updated) + via;
      const idEl = document.createElement("small");
      const bdi = document.createElement("bdi");
      bdi.textContent = a.id;
      idEl.append(bdi);
      info.append(name, idEl, sub);
      const ex = document.createElement("button");
      ex.textContent = "خروجی";
      ex.className = "export";
      ex.onclick = () => exportApp(a.id).catch((e) => say("خطا: " + e.message, true));
      const del = document.createElement("button");
      del.textContent = "حذف";
      del.className = "danger delete";
      del.onclick = () => deleteApp(a.id).catch((e) => say("خطا: " + e.message, true));
      row.append(info, ex, del);
      list.append(row);
    }
    if ($("total")) $("total").textContent = apps.length ? "جمع: " + size(total) : "";
  }

  $("importBtn").onclick = () => $("importFile").click();
  $("importFile").onchange = async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (file) await importText(await file.text()).catch((err) => say("خطا: " + err.message, true));
  };
  if ($("mirror")) {
    local.get("uMirror").then((s) => { $("mirror").checked = s.uMirror !== false; });
    $("mirror").onchange = () => local.set({ uMirror: $("mirror").checked });
  }
  window.SabaData = { scan, render, exportApp, deleteApp, importText };
  render();
})();
