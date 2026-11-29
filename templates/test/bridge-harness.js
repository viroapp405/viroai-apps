// Test harness for the per-app and universal __sabaBridge content scripts.
// Run: NODE_PATH=/workspace/work/bridgetest/node_modules node harness.js
"use strict";
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

// Works from this project (extension/ + universal/) and from the repo (templates/extension/ + templates/extension-universal/).
const ROOT = path.resolve(__dirname, "../..");
const inRepo = fs.existsSync(path.resolve(__dirname, "../extension-universal"));
const PER_DIR = process.env.PERAPP_DIR || (inRepo ? path.resolve(__dirname, "../extension") : path.join(ROOT, "extension"));
const UNI_DIR = process.env.UNI_DIR || (inRepo ? path.resolve(__dirname, "../extension-universal") : path.join(ROOT, "universal"));
const REPO = process.env.REPO_DIR || (inRepo ? path.resolve(__dirname, "../..") : "/workspace/viroai-apps");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) { pass++; console.log("  ✔ " + name); } else { fail++; console.log("  ✘ " + name); } };
const clone = (v) => (v === undefined ? undefined : structuredClone(v));

// ---------- chrome.storage.local mock (one per extension) ----------
function makeStorage() {
  const data = new Map();
  const listeners = [];
  const local = {
    data,
    async get(keys) {
      await sleep(1);
      const out = {};
      if (keys == null) { for (const [k, v] of data) out[k] = clone(v); return out; }
      const ks = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      for (const k of ks) if (data.has(k)) out[k] = clone(data.get(k));
      return out;
    },
    async set(obj) { await sleep(1); const ch = {}; for (const k of Object.keys(obj)) { ch[k] = { newValue: clone(obj[k]) }; data.set(k, clone(obj[k])); } listeners.forEach((f) => f(ch)); },
    async remove(keys) { await sleep(1); for (const k of [].concat(keys)) data.delete(k); },
    async getKeys() { await sleep(1); return [...data.keys()]; },
    async getBytesInUse(keys) { let n = 0; for (const k of [].concat(keys)) if (data.has(k)) n += k.length + JSON.stringify(data.get(k)).length; return n; }
  };
  return { local, onChanged: { addListener: (f) => listeners.push(f) } };
}

function fill(src, vars) { for (const [k, v] of Object.entries(vars)) src = src.split(k).join(v); return src; }
const PERAPP_SRC = fs.readFileSync(path.join(PER_DIR, "bridge.js"), "utf8");
const UNI_SRC = fs.readFileSync(path.join(UNI_DIR, "bridge.js"), "utf8");
const perApp = (appId, stores, name = "Test") => fill(PERAPP_SRC, { __APP_NAME__: name, __APP_ID__: appId, ...(stores ? { __STORES__: stores } : {}) });

// A page with any number of extensions; each content script gets its own chrome object (isolated world).
function makePage(exts) {
  const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", { runScripts: "outside-only", url: "https://abc.usercontent.goog/" });
  const w = dom.window;
  // jsdom leaves e.source null; browsers set it to the posting window
  w.postMessage = (data) => setTimeout(() => w.dispatchEvent(new w.MessageEvent("message", { data: structuredClone(data), source: w, origin: "https://abc.usercontent.goog" })), 0);
  const log = [];
  w.addEventListener("message", (e) => { if (e.data && e.data.__sabaBridge === 1) log.push(e.data); });
  for (const x of exts) {
    // isolated world: own globals for flags (window proxy), shared DOM/events
    const iso = new Proxy(w, {
      get(t, k) { if (k in x.own) return x.own[k]; const v = t[k]; return typeof v === "function" ? v.bind(t) : v; },
      set(t, k, v) { if (k.startsWith && k.startsWith("__saba")) { x.own[k] = v; return true; } t[k] = v; return true; }
    });
    x.own = {};
    const fn = new Function("window", "document", "chrome", "MutationObserver", "setInterval", "clearInterval", "setTimeout", "clearTimeout", x.src);
    fn(w, w.document, { storage: x.storage }, w.MutationObserver, setInterval, clearInterval, setTimeout, clearTimeout);
  }
  // real postMessage from the page sets e.source === window
  const send = (m) => w.postMessage({ __sabaBridge: 1, dir: "req", ...m }, "*");
  let seq = 0;
  function call(app, op, o = {}, ms = 3000) {
    const id = "t" + (++seq);
    return new Promise((res, rej) => {
      const t0 = Date.now();
      const h = (e) => { const d = e.data; if (d && d.__sabaBridge === 1 && d.dir === "res" && d.id === id) { w.removeEventListener("message", h); clearTimeout(tm); res({ ...d, ms: Date.now() - t0 }); } };
      const tm = setTimeout(() => { w.removeEventListener("message", h); rej(Object.assign(new Error("timeout " + op), { timeout: true })); }, ms);
      w.addEventListener("message", h);
      send({ app, id, op, ...o });
    });
  }
  const repliesFor = (id) => log.filter((d) => d.dir === "res" && d.id === id).length;
  return { dom, w, log, call, send, repliesFor, close: () => w.close() };
}
const appKeys = (st, app) => [...st.local.data.keys()].filter((k) => k.startsWith("app:" + app + ":")).sort();
const dumpApp = (st, app) => Object.fromEntries(appKeys(st, app).map((k) => [k, st.local.data.get(k)]));
async function settle(ms = 300) { await sleep(ms); }

// The app adapter pings with a 200 ms timeout, up to 4 tries (see slides/index.html Bridge.init)
async function appPing(p, app) { for (let i = 0; i < 4; i++) { try { return await p.call(app, "ping", {}, 200); } catch (e) {} } return null; }

(async () => {
  // ---------------- 1. per-app alone ----------------
  console.log("1. per-app bridge alone (slides, stores kv,decks,fonts,themes)");
  {
    const st = makeStorage();
    const p = makePage([{ src: perApp("saba-slides", "kv,decks,fonts,themes"), storage: st }]);
    await sleep(20);
    let early = await p.call("saba-slides", "getAll", {}, 300).catch((e) => e);
    ok(early && early.timeout, "ignores requests before the first ping");
    const r = await appPing(p, "saba-slides");
    ok(r && r.ok && r.bridge === "app" && r.version === "1.1.0", "ping answered by per-app bridge");
    ok(r.ms < 200 + 450, "ping fast enough (" + r.ms + " ms)");
    ok((await p.call("saba-slides", "set", { store: "decks", key: "d1", value: { id: "d1", t: "سلام" } })).ok, "set decks");
    ok((await p.call("saba-slides", "batch", { sets: [["kv", "theme", "neon"], ["fonts", "f1", { id: "f1" }]], dels: [] })).written === 2, "batch writes 2");
    ok((await p.call("saba-slides", "get", { store: "decks", key: "d1" })).value.t === "سلام", "get value");
    ok((await p.call("saba-slides", "getAll")).items.length === 3, "getAll 3 items");
    ok((await p.call("saba-slides", "list", { store: "kv" })).keys.length === 1, "list by store");
    const bad = await p.call("saba-slides", "set", { store: "quizzes", key: "q", value: 1 });
    ok(!bad.ok && bad.error === "bad store", "store outside __STORES__ refused");
    const other = await p.call("saba-story-quiz", "ping", {}, 300).catch((e) => e);
    ok(other.timeout, "other app ignored");
    ok(appKeys(st, "saba-slides").includes('app:saba-slides:["decks","d1"]'), "key format app:<id>:[store,key]");
    ok(st.local.data.get("app-meta:saba-slides").bridge === "1.1.0", "meta written");
    ok((await p.call("saba-slides", "del", { store: "kv", key: "theme" })).ok && appKeys(st, "saba-slides").length === 2, "del");
    ok((await p.call("saba-slides", "clear")).removed === 2 && appKeys(st, "saba-slides").length === 0, "clear");
    p.close();
  }
  console.log("1b. per-app bridge for story-quiz (kv,quizzes,profiles) and with __STORES__ left unreplaced");
  {
    const st = makeStorage();
    const p = makePage([{ src: perApp("saba-story-quiz", "kv,quizzes,profiles"), storage: st }]);
    await appPing(p, "saba-story-quiz");
    ok((await p.call("saba-story-quiz", "batch", { sets: [["quizzes", "q1", { id: "q1" }], ["profiles", "p1", { id: "p1" }]], dels: [] })).written === 2, "story-quiz stores accepted");
    ok((await p.call("saba-story-quiz", "set", { store: "decks", key: "x", value: 1 })).error === "bad store", "slides store refused for story-quiz");
    p.close();
    const st2 = makeStorage();
    const p2 = makePage([{ src: perApp("saba-story-quiz", null), storage: st2 }]);
    await appPing(p2, "saba-story-quiz");
    ok((await p2.call("saba-story-quiz", "set", { store: "anything_1", key: "x", value: 1 })).ok, "unreplaced __STORES__ = any valid store");
    ok((await p2.call("saba-story-quiz", "set", { store: "Bad Store!", key: "x", value: 1 })).error === "bad store", "invalid store name still refused");
    p2.close();
  }

  // ---------------- 2. universal alone ----------------
  console.log("2. universal bridge alone");
  const uniSt = makeStorage();
  {
    const p = makePage([{ src: UNI_SRC, storage: uniSt }]);
    await sleep(20);
    const r = await appPing(p, "saba-slides");
    ok(r && r.bridge === "universal", "ping answered by universal (" + (r && r.ms) + " ms, < 200)");
    ok(r.ms < 200, "first ping inside the app's 200 ms timeout");
    await appPing(p, "saba-story-quiz");
    await p.call("saba-slides", "batch", { sets: [["decks", "d1", { id: "d1" }], ["kv", "k", 1]], dels: [] });
    await p.call("saba-story-quiz", "batch", { sets: [["quizzes", "q1", { id: "q1" }], ["profiles", "p1", { id: "p1" }], ["kv", "k", 2]], dels: [] });
    ok((await p.call("saba-slides", "getAll")).items.length === 2, "slides sees only its 2 items");
    ok((await p.call("saba-story-quiz", "getAll")).items.length === 3, "story-quiz sees only its 3 items");
    ok((await p.call("saba-slides", "get", { store: "kv", key: "k" })).value === 1 && (await p.call("saba-story-quiz", "get", { store: "kv", key: "k" })).value === 2, "same key, separate per app");
    const bad = await p.call("saba-slides", "set", { store: "../x", key: "k", value: 1 });
    ok(bad.error === "bad store", "invalid store name refused");
    ok((await p.call("saba-slides", "set", { store: "a".repeat(33), key: "k", value: 1 })).error === "bad store", "store name > 32 chars refused");
    const evil = await p.call("evil-app", "ping", {}, 300).catch((e) => e);
    ok(evil.timeout, "app id outside ^saba-[a-z0-9-]+$ ignored");
    const evil2 = await p.call("saba-Slides", "ping", {}, 300).catch((e) => e);
    ok(evil2.timeout, "upper-case app id ignored");
    const nop = await p.call("saba-carousel", "getAll", {}, 300).catch((e) => e);
    ok(nop.timeout, "no answer before the app's ping");
    ok(uniSt.local.data.get("app-meta:saba-slides").universal === true, "meta app-meta:<id>");
    ok((await p.call("saba-story-quiz", "clear")).removed === 3 && appKeys(uniSt, "saba-slides").length === 2, "clear only touches its own app");
    ok((await p.call("saba-slides", "frob")).error === "unknown op", "unknown op");
    await p.call("saba-story-quiz", "batch", { sets: [["quizzes", "q1", { id: "q1", t: "کوییز" }]], dels: [] });
    p.close();
  }

  // ---------------- 3. both installed ----------------
  for (const order of ["per-app first", "universal first"]) {
    console.log("3. both installed (" + order + ")");
    const sA = makeStorage(), sU = makeStorage();
    const exts = [{ src: perApp("saba-slides", "kv,decks,fonts,themes"), storage: sA }, { src: UNI_SRC, storage: sU }];
    if (order === "universal first") exts.reverse();
    const p = makePage(exts);
    await sleep(20);
    const r = await appPing(p, "saba-slides");
    ok(r && r.bridge === "app", "slides ping answered by the per-app bridge");
    const ids = [];
    const before = p.log.length;
    for (let i = 0; i < 5; i++) {
      const res = await p.call("saba-slides", "batch", { sets: [["decks", "d" + i, { id: "d" + i, n: i }]], dels: [] });
      ids.push(res.id);
    }
    await p.call("saba-slides", "set", { store: "kv", key: "theme", value: "neon" });
    await p.call("saba-slides", "del", { store: "decks", key: "d0" });
    await p.call("saba-slides", "getAll");
    await settle();
    const resIds = p.log.slice(before).filter((d) => d.dir === "res" && d.app === "saba-slides" && /^t/.test(d.id)).map((d) => d.id);
    ok(resIds.length === new Set(resIds).size, "every request got exactly one reply (" + resIds.length + " replies)");
    const pings = p.log.filter((d) => d.dir === "res" && d.op === undefined && d.bridge);
    ok(pings.every((d) => d.bridge === "app"), "universal never answered slides");
    ok(JSON.stringify(dumpApp(sU, "saba-slides")) === JSON.stringify(dumpApp(sA, "saba-slides")), "universal keeps an identical mirror copy");
    ok(sU.local.data.get("app-meta:saba-slides").mirrorOf === "app", "mirror marked in meta");
    // another app with no per-app extension is answered by universal alone
    const q = await appPing(p, "saba-story-quiz");
    ok(q && q.bridge === "universal", "story-quiz (no per-app ext) answered by universal");
    const qs = await p.call("saba-story-quiz", "set", { store: "quizzes", key: "q", value: 1 });
    await settle(100);
    ok(p.repliesFor(qs.id) === 1, "story-quiz single reply");
    ok(sA.local.data.size === 0 || appKeys(sA, "saba-story-quiz").length === 0, "per-app storage untouched by story-quiz");
    p.close();
  }

  // ---------------- 4. switching ----------------
  console.log("4. switching per-app → universal (per-app has data, universal is new)");
  {
    const sA = makeStorage(), sU = makeStorage();
    let p = makePage([{ src: perApp("saba-slides", "kv,decks,fonts,themes"), storage: sA }]);
    await appPing(p, "saba-slides");
    await p.call("saba-slides", "batch", { sets: [["decks", "a", { id: "a" }], ["decks", "b", { id: "b" }], ["kv", "x", 1]], dels: [] });
    p.close();
    // universal installed next to it: first page load copies everything
    p = makePage([{ src: perApp("saba-slides", "kv,decks,fonts,themes"), storage: sA }, { src: UNI_SRC, storage: sU }]);
    await appPing(p, "saba-slides");
    const all = await p.call("saba-slides", "getAll");
    await settle();
    ok(all.items.length === 3, "app still gets its 3 items");
    ok(JSON.stringify(dumpApp(sU, "saba-slides")) === JSON.stringify(dumpApp(sA, "saba-slides")), "universal pulled a full copy");
    const pulls = p.log.filter((d) => d.dir === "req" && /^u-pull/.test(d.id || "")).length;
    p.close();
    ok(pulls === 1, "one pull on first load");
    // next load with both: already in sync → no pull
    p = makePage([{ src: perApp("saba-slides", "kv,decks,fonts,themes"), storage: sA }, { src: UNI_SRC, storage: sU }]);
    await appPing(p, "saba-slides");
    await settle();
    ok(p.log.filter((d) => /^u-pull/.test(d.id || "")).length === 0, "no pull when the mirror is current");
    p.close();
    // per-app removed
    p = makePage([{ src: UNI_SRC, storage: sU }]);
    const r = await appPing(p, "saba-slides");
    const all2 = await p.call("saba-slides", "getAll");
    ok(r.bridge === "universal" && all2.items.length === 3, "after removing the per-app extension, universal serves all 3 items");
    p.close();
  }
  console.log("4b. switching universal → per-app (universal has data, per-app is new)");
  {
    const sA = makeStorage();
    const p = makePage([{ src: perApp("saba-story-quiz", "kv,quizzes,profiles"), storage: sA }, { src: UNI_SRC, storage: uniSt }]);
    const r = await appPing(p, "saba-story-quiz");
    ok(r && r.bridge === "app", "per-app answers once installed");
    const all = await p.call("saba-story-quiz", "getAll");
    ok(all.items.length === 1 && all.items[0][2].t === "کوییز", "per-app was seeded from universal before getAll");
    ok(sA.local.data.get("app-meta:saba-story-quiz").seededFrom === "universal", "seed marked in meta");
    const w = await p.call("saba-story-quiz", "set", { store: "profiles", key: "p9", value: { id: "p9" } });
    await settle();
    ok(p.repliesFor(w.id) === 1, "single reply after seed");
    ok(JSON.stringify(dumpApp(uniSt, "saba-story-quiz")) === JSON.stringify(dumpApp(sA, "saba-story-quiz")), "universal mirrors new writes after the seed");
    p.close();
  }
  console.log("4c. per-app alone with empty store waits only 400 ms for a seed");
  {
    const p = makePage([{ src: perApp("saba-slides", "kv,decks,fonts,themes"), storage: makeStorage() }]);
    await appPing(p, "saba-slides");
    const t = await p.call("saba-slides", "getAll");
    ok(t.ok && t.ms < 700, "getAll answered in " + t.ms + " ms");
    p.close();
  }

  // ---------------- 5. the real app adapter (slides/index.html Bridge), unchanged ----------------
  console.log("5. real Bridge adapter from slides/index.html and story-quiz/index.html");
  for (const [dir, appId, stores] of [["slides", "saba-slides", "kv,decks,fonts,themes"], ["story-quiz", "saba-story-quiz", "kv,quizzes,profiles"]]) {
    const html = fs.readFileSync(path.join(REPO, dir, "index.html"), "utf8");
    const a = html.indexOf("const Bridge=(()=>{");
    const b = html.indexOf("return{st,init,flush,full,call,enc,dec}})();", a);
    const adapter = html.slice(a, b + "return{st,init,flush,full,call,enc,dec}})();".length);
    for (const mode of ["per-app", "universal", "both"]) {
      const sA = makeStorage(), sU = makeStorage();
      const exts = [];
      if (mode !== "universal") exts.push({ src: perApp(appId, stores), storage: sA });
      if (mode !== "per-app") exts.push({ src: UNI_SRC, storage: sU });
      const p = makePage(exts);
      const w = p.w;
      const SS = stores.split(",");
      const mem = Object.fromEntries(SS.map((s) => [s, new Map()]));
      const Store = {
        SS,
        async get(s, k) { const v = mem[s].get(k); return s === "kv" ? v : v; },
        async set(s, v, k) { mem[s].set(s === "kv" ? k : v.id, v); },
        async delete(s, k) { mem[s].delete(k); },
        async clear() { for (const s of SS) mem[s].clear(); },
        async list(s) { return [...mem[s].entries()].map(([k, v]) => (s === "kv" ? { k, v } : v)); }
      };
      const ctx = { window: w, document: w.document, Store, toast: () => {}, UI: { status() {} }, fa: String, blobToB64: async () => "", b64ToBlob: () => null, Blob: w.Blob, atob: w.atob, setTimeout, clearTimeout };
      const Bridge = new Function(...Object.keys(ctx), adapter + "; return Bridge;")(...Object.values(ctx));
      const on = await Bridge.init();
      await Store.set(SS[1], { id: "x1", title: "تست" });
      await Store.set("kv", "dark", "theme");
      await Bridge.flush();
      await settle();
      const store = mode === "universal" ? sU : sA;
      const keys = appKeys(store, appId);
      const res = p.log.filter((d) => d.dir === "res" && /^b\d/.test(d.id));
      const dup = res.length !== new Set(res.map((d) => d.id)).size;
      ok(on && keys.length === 2 && !dup && !Bridge.st.err, `${dir} adapter + ${mode}: on, 2 keys stored, no duplicate replies`);
      if (mode === "both") ok(JSON.stringify(dumpApp(sU, appId)) === JSON.stringify(dumpApp(sA, appId)), `${dir} adapter + both: universal mirror identical`);
      p.close();
    }
  }

  // ---------------- 6. options page data panel ----------------
  console.log("6. options page: list, export, delete, import");
  for (const [folder, only] of [[UNI_DIR, null], [PER_DIR, "saba-slides"]]) {
    let html = fs.readFileSync(path.join(folder, "options.html"), "utf8");
    html = fill(html, { __APP_ID__: "saba-slides", __APP_NAME__: "اسلایدساز" }).replace(/<script[^>]*><\/script>/g, "");
    const st = makeStorage();
    st.local.data.set('app:saba-slides:["decks","d1"]', { id: "d1", big: "x".repeat(5000) });
    st.local.data.set('app:saba-slides:["kv","k"]', 1);
    st.local.data.set("app-meta:saba-slides", { updated: Date.now() });
    st.local.data.set('app:saba-story-quiz:["quizzes","q"]', { id: "q" });
    st.local.data.set("app-meta:saba-story-quiz", { updated: Date.now() });
    st.local.data.set("enabled", false);
    const dom = new JSDOM(html, { runScripts: "outside-only", url: "chrome-extension://x/options.html" });
    const w = dom.window;
    let downloaded = null;
    w.URL.createObjectURL = (b) => { downloaded = b; return "blob:x"; };
    w.URL.revokeObjectURL = () => {};
    w.confirm = () => true;
    w.HTMLAnchorElement.prototype.click = function () {};
    const chrome = { storage: st };
    w.chrome = chrome;
    w.eval(fs.readFileSync(path.join(folder, "options.js"), "utf8"));
    w.eval(fs.readFileSync(path.join(folder, "data.js"), "utf8"));
    await settle(150);
    const rows = [...w.document.querySelectorAll(".app")].map((r) => r.dataset.id);
    const label = path.basename(folder);
    ok(only ? rows.join() === "saba-slides" : rows.join() === "saba-slides,saba-story-quiz", label + ": lists " + rows.join(" + ") + " (largest first)");
    ok(/کیلوبایت/.test(w.document.querySelector(".app .info").textContent), label + ": shows size");
    const file = await w.SabaData.exportApp("saba-slides");
    ok(file.items.length === 2 && downloaded, label + ": export 2 items");
    await w.SabaData.deleteApp("saba-slides");
    ok(appKeys(st, "saba-slides").length === 0 && !st.local.data.has("app-meta:saba-slides") && appKeys(st, "saba-story-quiz").length === (only ? 1 : 1), label + ": delete removes only that app");
    ok(st.local.data.has("enabled"), label + ": proxy settings kept");
    await w.SabaData.importText(JSON.stringify(file));
    ok(appKeys(st, "saba-slides").length === 2, label + ": import restores 2 items");
    if (only) {
      const r = await w.SabaData.importText(JSON.stringify({ ...file, app: "saba-story-quiz" }));
      ok(r === false, label + ": refuses another app's file");
    }
    w.close();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
