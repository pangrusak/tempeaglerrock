# Warm Startup Optimization (Instrumentation + Safe Cache)

Date: 2026-12-07  
Branch: `main` (no commit/push)

## Scope / honesty

This pass adds startup instrumentation and a best-effort persistent WASM compilation cache. It does **not** claim a measured Chromebook warm-start improvement. No Chromebook was available. Measurements below are from a local container/headless Playwright Chromium run and are labeled as such.

## Files changed

- `index.html` (only)
  - Added `bootMetrics` instrumentation (console + `self.__cronusBootMetrics`).
  - Added best-effort IndexedDB compiled-module cache in `cronusCompiler()` worker (`cronus-wasm-cache` / `modules` store), keyed by `version + "\0" + url`.
  - Added cache hit/miss counters and compile timing marks.
  - Kept existing package cache/offline/addon behavior intact.
- `reports/warmloading.md` (this report)

`/offline-poc/` untouched.

## Phase 1: Instrumentation added

Measured/recorded (when available):
- `script_start`, package lookup (`package_lookup_start/end`), package blob read (`package_blob_start/end`), package URL ready (`package_ready`).
- index/table build (`index_ready`, `index_build_ms`, packed entry count).
- WASM compile start/first result/idle marks.
- cache status: main package hit/miss/bypass.
- counts: `wasmCompiled`, `wasmCacheHit` (IDB), `wasmCacheMiss` (compiled), `wasmMemHit`.
- notes: `crossOriginIsolated`, `swControlled`, storage estimate (async).
- console summary: `[boot-metrics] {...}` at index ready and when compiler goes idle.

Not fully instrumented (limits):
- SW startup timing is not precisely measured (only SW controlled state logged/note; SW registration is in head).
- First rendered frame / main menu readiness mark is wired for menu log detection (`menu_ready`) but not observed in the cold container run.
- Native runtime init / Brotli decoder init are not separately timed (decoder is constructed inside existing loader path).
- Memory: only `performance.memory` sampled in test script where available (Chromium-only, non-standard).

## Phase 2: Persistent WASM compilation cache (implemented, best-effort)

Implemented in `cronusCompiler()`:
- In-memory Map cache per worker session (`version+url` key).
- IndexedDB persistence (`cronus-wasm-cache`, object store `modules`) for compiled `WebAssembly.Module` objects.
- Version included in key (`cronusHash`/build version string passed from main thread).
- Fallback: if IDB unavailable, blocked, or structured clone/store fails, compile normally (no fake cache hit).
- Duplicates avoided by key overwrite / in-memory dedupe.
- IDB writes are fire-and-forget after posting compiled module to main thread (do not block startup).

Not implemented / caveats:
- Key uses URL+version, not SHA-256 of bytes (would add hashing cost; version+URL is stable for packaged builds).
- No explicit cache eviction policy beyond browser storage eviction; corrupted/missing entries fall back to compile.
- No validation beyond version match + presence of module object.
- No measured hit-rate proof on Chromebook.

## Phase 3/4/5 (not fully optimized)

- Package warm-load path already used Cache Storage + blob URL; instrumentation added, no risky range/partial-memory redesign attempted.
- WASM compiler already used bounded concurrency (3). Did not blindly change concurrency without Chromebook measurements.
- No Brotli decompression cache changes (risk of memory growth on 4 GB device without measurements).

## Desktop/container measurement (headless Playwright Chromium, NOT Chromebook)

### Run A - cold context (new Playwright context, no package cache, no WASM IDB cache)
Source: `/tmp/boot-metrics.json` (local run via Playwright, COOP/COEP server `http://127.0.0.1:8000/`).

- crossOriginIsolated: `true`
- SW controlled: `false` (fresh context)
- Main package cache: `miss` (downloaded)
- Package lookup: 21.9 ms (`171.31 - 149.42`)
- Package blob read: 0.34 ms (`1282.44 - 1282.10`) after download/store path
- Package ready (end-to-end in this run): ~1133 ms from lookup start (`1282.73 - 149.42`) including download/store (`[single] downloaded the game package (143 MB) in 1109 ms`)
- Index build/unpack: 1902 ms (`index_build_ms`, 10023 entries)
- WASM compile: first result at 3037.5 ms (272 ms after compile start), 116 modules reported compiled in this window
- WASM cache: 0 IDB hits / 116 misses / 0 mem hits (expected for cold run)
- Menu ready: not captured in this run
- JS heap sample (`performance.memory`, Chromium only): used/total 10,000,000 B, limit 2,330,000,000 B (not representative of real game peak)

### Before/after comparison
- **NOT AVAILABLE.** No baseline-before-code-change measurement was captured on same device/profile, and no warm Chromebook run was performed. Do not infer warm-start improvement from Run A.

## Tests actually executed

- `node --check` on extracted inline scripts: PASS.
- POC offline regression (`node /tmp/er-browser/test-poc-offline.js`): PASS (13/13 POC tests, exit 0) after earlier index.html changes in this session.
- Local runtime smoke (Playwright headless, COOP/COEP): page booted, `crossOriginIsolated=true`, boot-metrics emitted (Run A).

## Remaining bottlenecks / next steps

- Capture real warm-launch baseline and after metrics on the same 4 GB Chromebook/profile (same network conditions, same cached state).
- Measure warm run with existing package cache and warmed IDB WASM cache (expect `wasmCacheHit` > 0).
- Add explicit menu-ready/first-frame markers in console summary for total warm startup time.
- Validate IndexedDB `WebAssembly.Module` structured-clone support/failure mode on target Chromebook Chrome version.
- Consider bounded compile concurrency tuning (2/3/4) only with device measurements.
- Consider package/index persistence only if profiling shows index build dominates warm startup (and memory remains safe).
