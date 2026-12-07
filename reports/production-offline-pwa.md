# Production Offline PWA + Cronus Boot (root) — implementation report

Date: 2026-12-07  
Branch: `main` (no commit/push made)

## Scope

Implemented root-level offline PWA support for the production Cronus launcher and integrated full extra-package caching into the existing loader. The isolated POC (`/offline-poc/`) was preserved unchanged.

This report is evidence-based. Chromebook gameplay/memory/install/persistence results are **NOT RUN** from this environment.

## Files changed / added

- Modified: `index.html`
- Added: `sw.js`
- Added: `manifest.webmanifest`
- Added: `icons/icon.svg`, `icons/icon-192.png`, `icons/icon-512.png`

Unchanged by design: `offline-poc/*`, `vercel.json`, `server.py`, package binaries.

## Architecture / cache ownership

No 222 MB package duplication was introduced.

| Cache / storage | Owner | Contents | Purpose |
|---|---|---|---|
| `eaglerock-app-<indexhash12>` (Cache Storage) | `sw.js` (root shell SW) | `index.html`, `manifest.webmanifest`, `icons/icon-192.png`, `icons/icon-512.png` | Offline app shell / navigation fallback. Small (~1.85 MB). |
| `cronus-package` (Cache Storage) | existing `index.html` loader | `/cronus.pak?cronus=f4baa76775b8b3d8` (142,947,990 B), `/cronus-extra.pak?cronus=f003498bdc08d0a6` (79,242,402 B) | Existing package cache; now holds both full packages. |
| `cronus-warm` (Cache Storage, legacy) | existing fallback path | partial warm data only when full-extra caching is unavailable | Deleted when full extra package is successfully cached. |
| `cronus-save` (OPFS) | existing runtime | saves/settings | Unchanged. |
| `eaglerock-poc-v1` / `eaglerock-poc-packages` | POC only | POC shell/packages | Unchanged regression baseline. |

## Implementation details

### Root PWA shell (`sw.js`, `manifest.webmanifest`, `index.html`)
- Added root manifest (`start_url: "./"`, `scope: "./"`, `display: "standalone"`, theme/background `#1e1e1f`, 192/512 icons).
- Added SW registration in `index.html` (`./sw.js`, scope `./`, `updateViaCache: "none"`). Registration errors are logged; no fake success.
- SW precaches shell only after size + SHA-256 verification of `index.html` and shell assets. Mismatch fails install (previous cache remains).
- SW cache name is derived from the embedded index SHA-256 so a new launcher build activates a new shell cache.
- Navigation is network-first. On successful network response, cached index is refreshed only when bytes match the expected build hash/size. On offline failure, cached index is served (or an explicit 503 if missing).
- Cached shell/navigation responses include `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`, correct `Content-Type`, and `Cache-Control: no-store`.
- SW handles only same-origin GETs. It does not cache arbitrary third-party requests.

### Storage persistence / diagnostics UI (`index.html`)
- Added “Offline storage” button/dialog.
- On open/check: reports `navigator.storage.persisted()`, `navigator.storage.estimate()` usage/quota, package presence/size sanity in `cronus-package`, and SW registration/controller state.
- `navigator.storage.persist()` is requested only by direct button click; status is rechecked after request.
- If denied/unavailable, UI states storage is best-effort and may be evicted; no claim of protection unless `persisted()` is true.
- No automatic persistence prompt loop.

### Package caching (existing loader integration)
- **Main package**: preserved existing streaming `cache.put()` download path, versioned key, exact-size verification, and blob-URL handoff. No full `response.arrayBuffer()` for the whole package. Old same-path main cache entries are cleaned up without deleting the extra package.
- **Extra package**: added `extraPackageUrl()` using the same `cronus-package` cache (no second cache).
  - Reuses existing cached full entry when size and leading version stamp match.
  - Deletes damaged/wrong-size/wrong-version cached entries.
  - Streams full download into Cache Storage (`cache.put()` over response stream), then verifies stored size/version before use.
  - Returns a blob URL for runtime reads (safe for sync/range-style access patterns used by loader/runtime).
  - On success, removes legacy `cronus-warm` cache to avoid duplicate extra data.
  - On failure, falls back to original extra URL + existing `checkExtra()`/warm behavior with explicit warning (no fake ready state).
- **Range semantics**: blob URLs provide native byte-range behavior (verified locally, including suffix ranges). SW also serves 206/416 for same-origin `.pak` Range requests when a cached package exists (safety path; 416 for invalid ranges).

## Offline boot dependency audit

Required after one-time online setup:
- Cached app shell (`index.html`, manifest, icons) served by SW.
- Cached full `cronus.pak` and `cronus-extra.pak` in `cronus-package`.
- COOP/COEP response context (`crossOriginIsolated=true`) and browser support for shared-memory WASM/workers.

Confirmed by code inspection and local boot:
- `cronus_boot.js` and `cronus_boot.wasm` are indexed inside the package and loaded through the loader’s overridden fetch from package data (not separate network files to cache).
- Cold WASM modules/assets/fonts/runtime files are package-backed through the same loader/index mechanism.
- Worker/compiler/generated blob workers continue to use blob URLs; shared-memory WASM/pthreads were not removed/converted.

Optional / not required for offline boot:
- Music (`cronus-music.zip`, default `music=0`).
- Network proxy/websocket backend (`proxy=` default/offline-style behavior).

Local offline boot showed expected offline-only network errors for proxy/websocket (`ERR_INTERNET_DISCONNECTED`) but still reached menu.

## Test results

### Local automated/headless (Playwright Chromium 140.0.7339.16, Linux container) — not Chromebook

| Test | Result | Evidence |
|---|---|---|
| JS syntax (`index.html` inline scripts, `sw.js`) | PASS | `node --check` on extracted scripts and `sw.js` |
| Root SW registration/control + offline shell reload | PASS | `test-prod-shell.js`: SW installed, controlled reload, offline reload served shell |
| COOP/COEP/CORP + `crossOriginIsolated` (root shell) | PASS | Cached responses had COOP/COEP/CORP; online controlled and offline reload both `crossOriginIsolated=true` |
| Manifest/icon available offline | PASS | Offline manifest fetch 200; SHA-256 matched cached entry |
| SW package Range safety path | PASS | 206 exact/open/suffix; 416 invalid and malformed range (`Content-Range: bytes */1000`) |
| Main+extra package cache integrity (existing `cronus-package`) | PASS | main 142,947,990 (`f4baa76775b8b3d8`), extra 79,242,402 (`f003498bdc08d0a6`) present after online load |
| Partial/corrupted package cleanup/recovery | PASS | truncated 1000-byte seeded entries rejected; damaged main entry removed; reload re-downloaded/cached exact-size packages |
| Storage UI behavior (no auto prompt, deny/grant, recheck) | PASS | no `persist()` call before click; denied state shown with usage/quota; button click called `persist()` once and rechecked to granted |
| Real Cronus initialization while offline (local) | PASS | offline reload used SW-controlled shell + cached packages; reached first picture and menu (`menu ready after 49150 ms`, loading hidden) |
| Main menu reached (local offline boot) | PASS | observed "Built the menu / Drew the menu / menu ready" |
| POC regression (`/offline-poc/`, unchanged) | PASS | `node /tmp/er-browser/test-poc-offline.js` exit 0; result JSON `/tmp/poc-offline-final-verify.json` shows 13/13 offline test entries `ok=true` and offline resource tests completed |

### NOT RUN (must be validated on target Chromebook)

| Test | Result | Reason |
|---|---|---|
| Managed 4 GB Chromebook real-device setup/offline relaunch | NOT RUN | No target device access in this environment |
| Chrome PWA install flow on Chromebook | NOT RUN | Requires real ChromeOS install UX/user gesture |
| `navigator.storage.persist()` real grant/deny on Chromebook | NOT RUN | Policy-dependent; only mocked API UI behavior tested locally |
| Production root full browser-process restart while offline | NOT RUN | Dedicated prod restart test not executed in this run (POC restart baseline previously passed; POC unchanged) |
| World loaded and playable offline | NOT RUN | Local run only reached menu |
| Actual gameplay/input/audio/save across offline relaunch on Chromebook | NOT RUN | Requires manual device testing |
| Memory/CPU/OOM measurements on 4 GB Chromebook | NOT RUN | Requires target hardware observation |

## Blockers / risks

- Real Chromebook acceptance is unverified here (gameplay, memory pressure/OOM, install prompt, persistence grant policy).
- `persist()` may remain denied on Chromebook (previously observed false). App now reports this honestly and uses best-effort Cache Storage, but eviction risk remains.
- First setup requires downloading ~222 MB packages; failures/partial downloads are detected and require retry online.
- Local offline boot logs included expected disconnected proxy/websocket errors; no required package fetch failures were observed, but Chromebook runtime behavior still needs confirmation.
- SW install/update safety is hash-gated: if `index.html` changes, `sw.js` embedded hash/size constants must be updated (intentional safety check).

## Local reproduction commands (PowerShell, repo root)

```powershell
# Syntax checks (requires Node.js)
$files = @(); $i=0
Select-String -Path .\index.html -Pattern '<script(?![^>]*application/json)([^>]*)>(.*?)</script>' -AllMatches |
  ForEach-Object { $_.Matches } | ForEach-Object { $i++; $p="tmp-script-$i.js"; Set-Content $p $_.Groups[2].Value; $files += $p }
$files | ForEach-Object { node --check $_ }
node --check .\sw.js

# Local server with COOP/COEP (Python)
python .\server.py 8000
# Open http://127.0.0.1:8000/ in Chrome

# DevTools quick checks after first online load + reload
# navigator.serviceWorker.controller && crossOriginIsolated
# await caches.keys()
# await navigator.storage.persisted()  # request only via "Offline storage" button

# Confirm POC unchanged
git status --short -- offline-poc
```
