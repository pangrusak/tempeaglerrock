# Phase 2A — Service-Worker Offline + Cross-Origin Isolation POC

Date: 2026-12-07  
Repo: `pangrusak/tempeaglerrock` (`main`)  
Scope: isolated `offline-poc/` experiment. **No production files modified. No commits. No `.pak` binaries added to Git.**

## Question

Can a same-origin service worker on a normal HTTPS origin cache the POC, serve it after the tab is closed with Wi-Fi disabled, and still get `window.crossOriginIsolated === true` so that shared-memory WASM and worker Atomics work?

This is the remaining path after Phase 1 established that the compiled runtime requires shared memory and cannot be safely transformed to non-shared WASM without source.

## Deliverables

- `offline-poc/index.html` — 13 PASS/FAIL checks, resource self-tests, offline checkpoint, JSON evidence export.
- `offline-poc/sw.js` — staged verified cache, COOP/COEP navigation responses, cache-first serving, `206`/`416` Range handling, persistence request, explicit `504` offline sentinel.
- `offline-poc/probe-worker.js` — worker startup and bidirectional SharedArrayBuffer/Atomics handshake.
- `offline-poc/manifest.webmanifest` — PWA manifest.
- `offline-poc/README.md` — hosting, Chromebook test procedure, editing rules, known limits.
- `reports/chromebook-offline-poc.md` — full local evidence and verdict.

All POC files are untracked and uncommitted.

## Local environment

| Item | Value |
| --- | --- |
| Browser | Chromium `140.0.7339.16` (Playwright `1.55.0`, headless) |
| Platform | Linux x86_64 |
| Test origin | `http://127.0.0.1:8124/offline-poc/index.html` (tab-close run) |
| Browser-restart origin | `http://127.0.0.1:8128/offline-poc/index.html` |
| Test server | `python3 -m http.server`, intentionally sends no COOP/COEP |
| Offline method | Killed the server process; did not trust `navigator.onLine` or Playwright offline emulation |

`http://127.0.0.1` is a secure context and a local stand-in for HTTPS. The managed-Chromebook run must use HTTPS on the real origin.

## Results

### Principal checks

All 13 checks passed offline after setup, reload, arm, tab close or full browser restart, and server shutdown:

| # | Check | Result | Evidence |
| --- | --- | --- | --- |
| 1 | Service worker registered | PASS | scope `.../offline-poc/`; active `.../sw.js` |
| 2 | Page controlled by service worker | PASS | controller `.../sw.js` |
| 3 | Service-worker response includes COOP | PASS | `COOP="same-origin"` from the SW response for `index.html` |
| 4 | Service-worker response includes COEP | PASS | `COEP="require-corp"` from the SW response for `index.html` |
| 5 | `window.crossOriginIsolated === true` | PASS | `crossOriginIsolated=true` with the server dead |
| 6 | `SharedArrayBuffer` exists | PASS | `typeof SharedArrayBuffer=function`; `Atomics.wait` available |
| 7 | Shared `WebAssembly.Memory` creation | PASS | `shared=true; initial=1 page; maximum=2 pages` |
| 8 | Worker starts and responds | PASS | worker `crossOriginIsolated=true`; SAB and Atomics available in worker |
| 9 | Page/worker Atomics exchange | PASS | worker read `41`, wrote `42`/`0x1234`; page read both back |
| 10 | Tiny shared-memory WASM | PASS | `atomic_write_read` returned `0x12345678`; host read `0x12345678` |
| 11 | Reopened in a fresh tab while offline | PASS | offline at `2026-12-07T16:35:52.438Z`; probe returned SW `504` with `X-POC-Offline: 1` |
| 12 | Worker starts offline | PASS | worker started and responded with no server |
| 13 | Shared-memory WASM executes offline | PASS | atomic WASM returned `0x12345678` with no server |

The tiny WASM module imports `env.memory` with `shared=true` and a declared maximum of 2 pages, and uses `i32.atomic.store` / `i32.atomic.load`. It is instantiated against the explicitly shared `WebAssembly.Memory`. A non-shared memory cannot satisfy the import.

### Supplementary resource tests

Also passed with the server dead:

| Test | Result | Evidence |
| --- | --- | --- |
| `GET index.html` returns 200 | PASS | `status=200; content-type=text/html; charset=utf-8` |
| `index.html` MIME type | PASS | `text/html; charset=utf-8` |
| `index.html` served cache-first | PASS | `X-POC-Cache=hit` |
| Manifest MIME type | PASS | `application/manifest+json` |
| Worker MIME type | PASS | `text/javascript; charset=utf-8` |
| `Range: bytes=0-99` returns 206 | PASS | `Content-Range=bytes 0-99/48430; Content-Length=100; Accept-Ranges=bytes; body=100` |
| Invalid range returns 416 | PASS | `Content-Range=bytes */48430; Accept-Ranges=bytes` |
| Cache-first serving while offline | PASS | `status=200; X-POC-Cache=hit`; probe returned SW `504` with `X-POC-Offline: 1` |

No external resource requests were observed.

### Cache update safety

1. Create a valid cache.
2. Force setup with a deliberately wrong SHA-256 for `probe-worker.js`.
3. Setup fails and removes only the failed staging cache; the original verified cache remains intact and usable.
4. Force setup with the correct hashes.
5. The new cache verifies and is installed; only then is the old cache deleted.
6. The new cache serves `index.html` with `X-POC-Cache: hit`.

The page also re-reads and re-hashes every cached core resource before declaring `Offline-ready: yes`, so corrupted cached bytes are not reported as usable.

### Full browser-process restart

A stronger run closed the entire Chromium process, killed the server, and relaunched the same persistent profile:

| Item | Result |
| --- | --- |
| Cache before restart | `eaglerock-offline-poc-1796661357545`, 3 resources verified |
| `navigator.storage.persist()` | `false` (denied) |
| Server during relaunch | Dead |
| `window.crossOriginIsolated` | `true` |
| Service worker controller | `.../sw.js` |
| 13 checks | 13/13 PASS |
| Resource self-tests | 8/8 PASS |
| Offline confirmation | `2026-12-07T16:36:00.158Z`; SW `504` with `X-POC-Offline: 1` |
| Page errors | None |

The registration and Cache Storage survived the full restart even though persistent storage was denied.

## Key finding

Chromium 140 does apply COOP/COEP from a same-origin service-worker navigation response strongly enough to enable cross-origin isolation. The offline navigation was served from Cache Storage with the origin server process dead and still produced:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- `window.crossOriginIsolated === true`
- working `SharedArrayBuffer`, shared `WebAssembly.Memory`, worker Atomics, and shared-memory WASM

Chrome does not expose navigation response headers through `performance.getEntriesByType("navigation")`; checks 3 and 4 inspect the service-worker response directly, and check 5 is the authoritative proof that Chrome honored them.

## Persistence

`navigator.storage.persist()` returned **denied** in the throwaway headless profile:

- `storage.persisted(): false`
- `storage.estimate(): usage=67.7 KiB quota=481.6 MiB`

The POC reports the result and does not pretend persistence was granted. The cache still worked for these short tests, but a managed Chromebook may grant or deny persistent storage differently, and denial makes the cache more vulnerable to eviction.

## What this proves

- A same-origin service worker can serve the POC document offline and preserve cross-origin isolation in local Chromium.
- The isolation enables `SharedArrayBuffer`, shared `WebAssembly.Memory`, worker Atomics, and a tiny shared-memory WASM module with no network.
- The service worker handles GET, MIME types, cache-first serving, HTTP Range `206`, invalid-range `416`, and verified cache replacement.
- A failed cache update does not destroy the last working cache.
- The service worker and verified cache survived a full browser-process restart, and all 13 checks still passed offline.

## What this does not prove

- **No managed Chromebook test has been run.** Chromium on Linux is not ChromeOS with school policy. A managed device can block service workers, Cache Storage, persistent storage, or the required quota.
- The real game packages were not cached. The optional `.pak` entries are size- and SHA-256-verified by the service worker, but the binaries were not fetched.
- The POC buffers each resource in memory before caching it. That is fine for the small test files; the real `.pak` files would need a streaming or chunked strategy on a Chromebook.
- The real game runtime was not instantiated. Passing the platform POC does not prove the full runtime, package loader, and worker paths behave correctly offline.
- Cache persistence across a real Chromebook power cycle or long idle period is not tested.
- A browser/OS update, profile cleanup, or enterprise policy change can evict the cache.

## Next step

1. Deploy `offline-poc/` under HTTPS on the intended Chromebook origin. Do not use `file://`.
2. Confirm the managed device has free storage and that service workers are not blocked by policy.
3. Follow `offline-poc/README.md`: setup, reload, online verification, arm, close the tab, disable Wi-Fi, reopen the bookmark in a fresh tab.
4. Confirm 13/13 PASS with `crossOriginIsolated=true` while the network probe fails, and export the JSON report.
5. Only after that passes, host the real `.pak` files next to the POC (not in Git), tick the package option, and repeat the offline relaunch.
6. Then attempt the full game runtime with the same service-worker strategy.

## Verdict

- **Local Chromium mechanism:** PASS, including a full browser-process restart.
- **Service-worker-generated COOP/COEP:** honored; the previous blocker is disproved for this Chrome version and origin shape.
- **Managed Chromebook:** still **UNPROVEN**. Do not claim Chromebook compatibility until the on-device offline relaunch passes.
- **Full game offline:** not attempted; separate integration work remains.

## Rules respected

No production `index.html`, `vercel.json`, package, or runtime changes. No security or runtime checks weakened, removed, faked, or bypassed. No non-shared WASM substitute. No `.pak` binaries added to Git. No commits.
