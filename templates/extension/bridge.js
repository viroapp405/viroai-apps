// Storage bridge for «__APP_NAME__» (content script, all frames, document_start).
// The app inside the Gemini Canvas iframe cannot keep IndexedDB between sessions,
// so it mirrors its data here through window.postMessage. Data lives in
// chrome.storage.local (unlimitedStorage) under keys that start with "app:__APP_ID__:" (same keys as the Gemini Toolbox bridge
// and the universal Saba bridge, so an export from one imports into the other).
//
// Living together with the universal bridge (پل ذخیره‌سازی همه‌ی اپ‌های صبا):
// - this bridge announces itself with {__sabaBridge:1, dir:"claim", app} on load and whenever it is asked ({dir:"who"}),
//   and the universal bridge then stays quiet for this app, so the app never gets two replies;
// - when this bridge's own storage for the app is still empty, it asks the universal bridge for a copy first
//   ({dir:"seed"}), so switching from the universal extension to this one keeps the data.
(() => {
  "use strict";
  if (window.__sabaBridgeLoaded) return;
  window.__sabaBridgeLoaded = true;

  const NS = "__sabaBridge";
  const APP_ID = "__APP_ID__";
  const PREFIX = "app:__APP_ID__:";
  const META = "app-meta:__APP_ID__";
  const VERSION = "1.1.0";
  // Store names this app uses, comma-separated (e.g. "kv,decks,fonts,themes"), or "*" for any valid store name.
  // If the placeholder is left as is, any valid store name is accepted.
  const STORES_CFG = "__STORES__";
  const STORE_RE = /^[a-z0-9_-]{1,32}$/;
  const STORES = /^__[A-Z_]+__$/.test(STORES_CFG) || STORES_CFG.trim() === "*"
    ? null
    : STORES_CFG.split(",").map((s) => s.trim()).filter(Boolean);
  const local = chrome.storage && chrome.storage.local;
  let appSeen = false;
  let ready = null; // resolves once a possible seed from the universal bridge has finished
  let seedWait = null;

  const skey = (store, key) => PREFIX + JSON.stringify([store, key]);
  const parseKey = (k) => {
    try { const a = JSON.parse(k.slice(PREFIX.length)); return Array.isArray(a) && a.length === 2 ? a : null; } catch (e) { return null; }
  };
  const validStore = (s) => typeof s === "string" && STORE_RE.test(s) && (!STORES || STORES.includes(s));

  async function allKeys() {
    if (local.getKeys) {
      try { return (await local.getKeys()).filter((k) => k.startsWith(PREFIX)); } catch (e) { /* older Chrome */ }
    }
    return Object.keys(await local.get(null)).filter((k) => k.startsWith(PREFIX));
  }

  async function touchMeta(extra) {
    const m = (await local.get(META))[META] || {};
    const next = { ...m, ...extra, updated: Date.now(), bridge: VERSION };
    await local.set({ [META]: next });
    return next;
  }

  const post = (msg) => window.postMessage({ [NS]: 1, app: APP_ID, ...msg }, "*");
  const claim = () => post({ dir: "claim", bridge: "app", version: VERSION });

  // Ask the universal bridge (if installed) for its copy of this app's data. Only when our own store is empty.
  async function seed() {
    if ((await local.get(META))[META]) return;
    const id = "seed-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const got = await new Promise((done) => {
      let t = setTimeout(() => done(null), 400); // no answer = no universal bridge
      seedWait = {
        id,
        ack() { clearTimeout(t); t = setTimeout(() => done(null), 120000); },
        data(m) { clearTimeout(t); done(m); }
      };
      post({ dir: "seed", id });
    });
    seedWait = null;
    if (!got || !Array.isArray(got.items) || !got.items.length) return;
    if ((await local.get(META))[META]) return; // something wrote meanwhile
    const obj = {};
    for (const it of got.items) if (Array.isArray(it) && validStore(it[0])) obj[skey(it[0], it[1])] = it[2];
    if (Object.keys(obj).length) await local.set(obj);
    await touchMeta({ ...(got.meta && typeof got.meta === "object" ? got.meta : {}), seededFrom: "universal", seeded: Date.now() });
  }

  const ops = {
    async ping() {
      // kept light so the app's ping timeout is never hit by a large store
      const meta = (await local.get(META))[META] || null;
      return { version: VERSION, bridge: "app", meta };
    },
    async get(m) {
      if (Array.isArray(m.keys)) {
        const ks = m.keys.filter((p) => Array.isArray(p) && validStore(p[0])).map((p) => skey(p[0], p[1]));
        const r = await local.get(ks);
        return { items: m.keys.map((p) => [p[0], p[1], r[skey(p[0], p[1])]]).filter((x) => x[2] !== undefined) };
      }
      if (!validStore(m.store)) throw new Error("bad store");
      const k = skey(m.store, m.key);
      return { value: (await local.get(k))[k] };
    },
    async set(m) {
      if (!validStore(m.store)) throw new Error("bad store");
      await local.set({ [skey(m.store, m.key)]: m.value });
      return { meta: await touchMeta({}) };
    },
    async del(m) {
      if (!validStore(m.store)) throw new Error("bad store");
      await local.remove(skey(m.store, m.key));
      return { meta: await touchMeta({}) };
    },
    async list(m) {
      const out = [];
      for (const k of await allKeys()) {
        const p = parseKey(k);
        if (p && (!m.store || p[0] === m.store)) out.push(p);
      }
      return { keys: out };
    },
    async getAll(m) {
      const keys = (await allKeys()).filter((k) => { const p = parseKey(k); return p && (!m.store || p[0] === m.store); });
      const r = keys.length ? await local.get(keys) : {};
      const items = [];
      for (const k of keys) { const p = parseKey(k); if (p) items.push([p[0], p[1], r[k]]); }
      return { items };
    },
    async batch(m) {
      const sets = Array.isArray(m.sets) ? m.sets : [];
      const dels = Array.isArray(m.dels) ? m.dels : [];
      const obj = {};
      for (const it of sets) if (Array.isArray(it) && validStore(it[0])) obj[skey(it[0], it[1])] = it[2];
      if (Object.keys(obj).length) await local.set(obj);
      const rm = dels.filter((p) => Array.isArray(p) && validStore(p[0])).map((p) => skey(p[0], p[1]));
      if (rm.length) await local.remove(rm);
      const meta = await touchMeta(m.full ? { fullSync: Date.now() } : {});
      return { written: Object.keys(obj).length, removed: rm.length, meta };
    },
    async clear() {
      const keys = await allKeys();
      if (keys.length) await local.remove(keys);
      return { removed: keys.length, meta: await touchMeta({ cleared: Date.now() }) };
    }
  };

  function reply(id, payload) {
    window.postMessage({ [NS]: 1, dir: "res", app: APP_ID, id, ...payload }, "*");
  }

  function onMessage(e) {
    const m = e.data;
    if (e.source !== window || !m || typeof m !== "object" || m[NS] !== 1) return;
    if (m.app !== APP_ID) return; // only this app may use the bridge
    if (m.dir === "who") return claim();
    if (m.dir === "seedres") {
      if (seedWait && m.id === seedWait.id) m.stage === "ack" ? seedWait.ack() : seedWait.data(m);
      return;
    }
    if (m.dir !== "req") return;
    if (m.op === "ping") {
      if (!appSeen) claim();
      appSeen = true;
      if (!ready && local) ready = seed().catch(() => {});
    }
    if (!appSeen) return;
    const fn = ops[m.op];
    if (!fn) return reply(m.id, { ok: false, error: "unknown op" });
    if (!local) return reply(m.id, { ok: false, error: "storage unavailable" });
    Promise.resolve(m.op === "ping" ? null : ready)
      .then(() => fn(m))
      .then((r) => reply(m.id, { ok: true, ...r }))
      .catch((err) => {
        const msg = String((err && err.message) || err);
        reply(m.id, {
          ok: false,
          error: msg,
          quota: /quota/i.test(msg),
          invalidated: /context invalidated/i.test(msg)
        });
      });
  }

  // document.open()/document.write() (used by some sandbox shims) erases window listeners,
  // so re-attach: addEventListener with the same function is a no-op when it is still attached.
  const attach = () => window.addEventListener("message", onMessage);
  attach();
  claim();
  let n = 0;
  const iv = setInterval(() => { attach(); if (++n > 50) clearInterval(iv); }, 200);
  try { new MutationObserver(attach).observe(document, { childList: true }); } catch (e) { /* no document yet */ }
  document.addEventListener("DOMContentLoaded", attach);
})();
