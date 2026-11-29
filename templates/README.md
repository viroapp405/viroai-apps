# Templates for Saba's Gemini Canvas apps

## extension/ — per-app MV3 extension + storage bridge (bridge 1.1.0)
Copy this folder for each new app and replace the placeholders everywhere:
- `__APP_NAME__` Persian app name (e.g. کاروسل‌ساز صبا)
- `__SHORT_NAME__` short English name
- `__DESCRIPTION__` one-line Persian description
- `__APP_ID__` app id, e.g. `saba-carousel` (must match the app's bridge adapter `app` field)
- `__STORES__` the app's store names, comma-separated (its `SS`, e.g. `kv,quizzes,profiles`), or `*`; left unreplaced = any valid store name
- `__APP_URL__` the Canvas share link (share.gemini.google/...) Saba sends
- `__SHORTCUT__` e.g. `Alt+K` (each app its own)
Bump `version` in manifest.json for every new link, then zip the folder.

bridge.js answers only messages `{__sabaBridge:1, dir:"req", app:__APP_ID__, id, op}` (ops ping/get/set/del/list/getAll/batch/clear) and stores under `app:__APP_ID__:` + JSON([store,key]) and `app-meta:__APP_ID__` in chrome.storage.local (unlimitedStorage). It announces itself with `{dir:"claim", app}` (also in reply to `{dir:"who"}`), and when its own store is empty it first asks the universal bridge for a copy (`{dir:"seed"}` → `{dir:"seedres", stage:"ack"|"data"}`, 400 ms to ack). Options page = optional proxy for Google domains + stored data (size, JSON export, delete, import) for this app.

## extension-universal/ — one extension for every Saba app (bridge 1.0.0)
Ready to install, no placeholders. Same protocol and the same keys, for any app id matching `^saba-[a-z0-9-]+$` and any store matching `^[a-z0-9_-]{1,32}$`. Before answering an app's first ping it posts `{dir:"who"}` and waits 60 ms; if a per-app bridge claims the app it stays silent for it (no duplicate replies) and only mirrors that bridge's successful writes, pulling a full copy with getAll once when its mirror is behind (toggle `uMirror` in options). The toolbar button opens the options page: proxy + every stored app with item count, size, last change, Export/Delete, and Import from file. Cover: `extension-universal-cover.png` (1280×800).

Switching: per-app → universal copies automatically on the first app load with both installed; universal → per-app seeds the empty per-app store; the export file (`{format:"saba-bridge-export", version:1, app, meta, items}`) works in both.

## test/bridge-harness.js
`npm i jsdom && node test/bridge-harness.js` — mocks chrome.storage.local and postMessage; tests per-app alone, universal alone, both installed in either load order, switching both ways, the real Bridge adapters from slides/ and story-quiz/ unchanged, and the options data panel.

## App side
The app-side bridge adapter (the `Bridge` object: ping on load, bridge is source of truth, debounced mirror writes) is in `slides/index.html` — copy it from there with the app id changed.

## Canvas loader
Copy `slides/canvas-loader.html`; change title, the two URLs and `CACHE_KEY`.
