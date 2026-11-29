// Universal storage bridge for all Saba apps (پل ذخیره‌سازی همه‌ی اپ‌های صبا).
// Content script, all frames, document_start. Same protocol as the per-app bridge:
//   {__sabaBridge:1, dir:"req", app, id, op}  →  {__sabaBridge:1, dir:"res", app, id, ok, ...}
// with ops ping/get/set/del/list/getAll/batch/clear, for any app id matching ^saba-[a-z0-9-]+$
// and any store name matching ^[a-z0-9_-]{1,32}$. Data lives in chrome.storage.local (unlimitedStorage)
// under "app:<id>:" + JSON([store,key]) and "app-meta:<id>", exactly like the per-app bridge.
//
// When a per-app bridge for the same app is installed too, it claims the app ({dir:"claim"}) and answers alone;
// this bridge then stays silent for that app and only keeps a mirror copy of what the per-app bridge stores
// (so removing the per-app extension later loses nothing). It also hands its copy to an empty per-app bridge
// on request ({dir:"seed"}), so switching the other way keeps the data too.
(() => {
  "use strict";
  if (window.__sabaUniversalBridgeLoaded) return;
  window.__sabaUniversalBridgeLoaded = true;

  const NS = "__sabaBridge";
  const VERSION = "1.0.0";
  const APP_RE = /^saba-[a-z0-9-]+$/;
  const STORE_RE = /^[a-z0-9_-]{1,32}$/;
  const OWN = "u-"; // id prefix of this bridge's own requests to a per-app bridge
  const WHO_WAIT = 60; // ms to wait for a per-app bridge to claim an app (the app's ping timeout is 200 ms)
  const local = chrome.storage && chrome.storage.local;

  const claimed = new Set();   // apps a per-app bridge answers
  const seen = new Set();      // apps this bridge answers (after their ping)
  const deciding = new Map();  // app → promise while waiting for a claim
  const pendingMirror = new Map(); // request id → request, for writes made through a per-app bridge
  const pulls = new Map();     // app → {id, queue} while copying a per-app bridge's store
  let mirrorOn = true;
  let chain = Promise.resolve(); // serialises mirror writes so they land in order
  let seq = 0;

  if (local) {
    local.get("uMirror").then((s) => { mirrorOn = s.uMirror !== false; }).catch(() => {});
    try { chrome.storage.onChanged.addListener((c) => { if (c.uMirror) mirrorOn = c.uMirror.newValue !== false; }); } catch (e) { /* not in tests */ }
  }

  const prefixOf = (app) => "app:" + app + ":";
  const metaOf = (app) => "app-meta:" + app;
  const skey = (app, store, key) => prefixOf(app) + JSON.stringify([store, key]);
  const parseKey = (app, k) => {
    try { const a = JSON.parse(k.slice(prefixOf(app).length)); return Array.isArray(a) && a.length === 2 ? a : null; } catch (e) { return null; }
  };
  const validStore = (s) => typeof s === "string" && STORE_RE.test(s);

  async function allKeys(app) {
    const P = prefixOf(app);
    if (local.getKeys) {
      try { return (await local.getKeys()).filter((k) => k.startsWith(P)); } catch (e) { /* older Chrome */ }
    }
    return Object.keys(await local.get(null)).filter((k) => k.startsWith(P));
  }

  async function touchMeta(app, extra) {
    const M = metaOf(app);
    const m = (await local.get(M))[M] || {};
    const next = { ...m, ...extra, updated: Date.now(), bridge: VERSION, universal: true };
    await local.set({ [M]: next });
    return next;
  }

  const ops = {
    async ping(app) {
      const M = metaOf(app);
      const meta = (await local.get(M))[M] || null;
      return { version: VERSION, bridge: "universal", meta };
    },
    async get(app, m) {
      if (Array.isArray(m.keys)) {
        const ks = m.keys.filter((p) => Array.isArray(p) && validStore(p[0])).map((p) => skey(app, p[0], p[1]));
        const r = await local.get(ks);
        return { items: m.keys.map((p) => [p[0], p[1], r[skey(app, p[0], p[1])]]).filter((x) => x[2] !== undefined) };
      }
      if (!validStore(m.store)) throw new Error("bad store");
      const k = skey(app, m.store, m.key);
      return { value: (await local.get(k))[k] };
    },
    async set(app, m, extra) {
      if (!validStore(m.store)) throw new Error("bad store");
      await local.set({ [skey(app, m.store, m.key)]: m.value });
      return { meta: await touchMeta(app, extra || {}) };
    },
    async del(app, m, extra) {
      if (!validStore(m.store)) throw new Error("bad store");
      await local.remove(skey(app, m.store, m.key));
      return { meta: await touchMeta(app, extra || {}) };
    },
    async list(app, m) {
      const out = [];
      for (const k of await allKeys(app)) {
        const p = parseKey(app, k);
        if (p && (!m.store || p[0] === m.store)) out.push(p);
      }
      return { keys: out };
    },
    async getAll(app, m) {
      const keys = (await allKeys(app)).filter((k) => { const p = parseKey(app, k); return p && (!m.store || p[0] === m.store); });
      const r = keys.length ? await local.get(keys) : {};
      const items = [];
      for (const k of keys) { const p = parseKey(app, k); if (p) items.push([p[0], p[1], r[k]]); }
      return { items };
    },
    async batch(app, m, extra) {
      const sets = Array.isArray(m.sets) ? m.sets : [];
      const dels = Array.isArray(m.dels) ? m.dels : [];
      const obj = {};
      for (const it of sets) if (Array.isArray(it) && validStore(it[0])) obj[skey(app, it[0], it[1])] = it[2];
      if (Object.keys(obj).length) await local.set(obj);
      const rm = dels.filter((p) => Array.isArray(p) && validStore(p[0])).map((p) => skey(app, p[0], p[1]));
      if (rm.length) await local.remove(rm);
      const meta = await touchMeta(app, { ...(m.full ? { fullSync: Date.now() } : {}), ...(extra || {}) });
      return { written: Object.keys(obj).length, removed: rm.length, meta };
    },
    async clear(app, m, extra) {
      const keys = await allKeys(app);
      if (keys.length) await local.remove(keys);
      return { removed: keys.length, meta: await touchMeta(app, { cleared: Date.now(), ...(extra || {}) }) };
    }
  };
  const WRITES = new Set(["set", "del", "batch", "clear"]);

  const post = (msg) => window.postMessage({ [NS]: 1, ...msg }, "*");
  const reply = (app, id, payload) => post({ dir: "res", app, id, ...payload });

  // ---------- mirror of apps that a per-app bridge answers ----------
  const enqueue = (fn) => (chain = chain.then(fn).catch(() => {}));
  const srcMeta = (meta) => ({ mirrorOf: "app", srcUpdated: meta && meta.updated || Date.now() });

  function applyMirror(app, req, res) {
    const p = pulls.get(app);
    if (p) { p.queue.push([req, res]); return; } // replayed after the full copy lands
    enqueue(() => ops[req.op](app, req, srcMeta(res.meta)));
  }

  function startPull(app, meta) {
    if (pulls.has(app) || !mirrorOn) return;
    const id = OWN + "pull-" + (++seq) + "-" + Date.now().toString(36);
    pulls.set(app, { id, meta, queue: [] });
    post({ dir: "req", app, id, op: "getAll" });
  }

  function finishPull(app, res) {
    const p = pulls.get(app);
    pulls.delete(app);
    if (!p) return;
    if (res.ok && Array.isArray(res.items)) {
      enqueue(async () => {
        const old = await allKeys(app);
        const obj = {};
        for (const it of res.items) if (Array.isArray(it) && validStore(it[0])) obj[skey(app, it[0], it[1])] = it[2];
        const rm = old.filter((k) => !(k in obj));
        if (rm.length) await local.remove(rm);
        if (Object.keys(obj).length) await local.set(obj);
        await touchMeta(app, { ...(p.meta || {}), ...srcMeta(p.meta), pulled: Date.now() });
      });
    }
    for (const [req, r] of p.queue) enqueue(() => ops[req.op](app, req, srcMeta(r.meta)));
  }

  async function maybePull(app, perAppMeta) {
    if (!mirrorOn || !perAppMeta) return; // the per-app store is empty: it will ask us for a seed instead
    const mine = (await local.get(metaOf(app)))[metaOf(app)];
    if (!mine || mine.mirrorOf !== "app" || !(mine.srcUpdated >= perAppMeta.updated)) startPull(app, perAppMeta);
  }

  function onResponse(m) {
    if (!claimed.has(m.app)) return;
    const p = pulls.get(m.app);
    if (p && m.id === p.id) return finishPull(m.app, m);
    const req = pendingMirror.get(m.id);
    if (!req) return;
    pendingMirror.delete(m.id);
    if (!m.ok) return;
    if (req.op === "ping") maybePull(m.app, m.meta).catch(() => {});
    else if (WRITES.has(req.op) && mirrorOn) applyMirror(m.app, req, m);
  }

  // A per-app bridge with an empty store asks for our copy.
  async function onSeed(m) {
    post({ dir: "seedres", app: m.app, id: m.id, stage: "ack" });
    let items = [], meta = null;
    try {
      items = (await ops.getAll(m.app, {})).items;
      meta = (await local.get(metaOf(m.app)))[metaOf(m.app)] || null;
    } catch (e) { items = []; }
    post({ dir: "seedres", app: m.app, id: m.id, stage: "data", items, meta });
    // from now on keep mirroring what the per-app bridge writes
    if (items.length) enqueue(() => touchMeta(m.app, { mirrorOf: "app", srcUpdated: Date.now() }));
  }

  // ---------- answering apps nobody else claimed ----------
  function decide(app) {
    if (claimed.has(app)) return Promise.resolve(false);
    if (seen.has(app)) return Promise.resolve(true);
    if (!deciding.has(app)) {
      post({ dir: "who", app });
      deciding.set(app, new Promise((done) => setTimeout(() => {
        deciding.delete(app);
        if (claimed.has(app)) return done(false);
        seen.add(app);
        done(true);
      }, WHO_WAIT)));
    }
    return deciding.get(app);
  }

  function run(app, m) {
    const fn = ops[m.op];
    if (!fn) return reply(app, m.id, { ok: false, error: "unknown op" });
    if (!local) return reply(app, m.id, { ok: false, error: "storage unavailable" });
    Promise.resolve()
      .then(() => fn(app, m))
      .then((r) => reply(app, m.id, { ok: true, ...r }))
      .catch((err) => {
        const msg = String((err && err.message) || err);
        reply(app, m.id, { ok: false, error: msg, quota: /quota/i.test(msg), invalidated: /context invalidated/i.test(msg) });
      });
  }

  function onMessage(e) {
    const m = e.data;
    if (e.source !== window || !m || typeof m !== "object" || m[NS] !== 1) return;
    const app = m.app;
    if (typeof app !== "string" || !APP_RE.test(app)) return;
    switch (m.dir) {
      case "claim":
        if (m.bridge === "universal") return;
        claimed.add(app);
        seen.delete(app);
        return;
      case "res":
        return onResponse(m);
      case "seed":
        if (local && claimed.has(app)) onSeed(m).catch(() => {});
        return;
      case "req":
        break;
      default:
        return;
    }
    if (typeof m.id === "string" && m.id.startsWith(OWN)) return; // our own pull request
    if (claimed.has(app)) {
      // another bridge answers; remember writes (and the ping) so the mirror follows its successful ones
      if (local && (m.op === "ping" || WRITES.has(m.op))) {
        pendingMirror.set(m.id, m);
        if (pendingMirror.size > 2000) pendingMirror.delete(pendingMirror.keys().next().value);
      }
      return;
    }
    if (seen.has(app)) return run(app, m);
    if (m.op !== "ping") return; // the app always pings first
    if (local) pendingMirror.set(m.id, m); // in case a per-app bridge claims the app and answers this ping
    decide(app).then((mine) => {
      if (!mine) return;
      pendingMirror.delete(m.id);
      run(app, m);
    });
  }

  const attach = () => window.addEventListener("message", onMessage);
  attach();
  let n = 0;
  const iv = setInterval(() => { attach(); if (++n > 50) clearInterval(iv); }, 200);
  try { new MutationObserver(attach).observe(document, { childList: true }); } catch (e) { /* no document yet */ }
  document.addEventListener("DOMContentLoaded", attach);
})();
