# Chromebook Offline POC: Local Browser Evidence

**Date:** 2026-12-07
**POC:** `offline-poc/`
**Status:** Local Chromium mechanism PASS, including a full browser-process restart. Managed-Chromebook GO remains unproven.
**Production changes:** None. `git diff` for tracked files is empty; only the
new `offline-poc/` directory (and this report) are uncommitted.

## The Question

Can a same-origin service worker, on a normal HTTPS origin, cache the page and
serve it after the tab is closed and the network is unavailable, while still
getting Chrome to apply:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- `window.crossOriginIsolated === true`

so that `SharedArrayBuffer`, shared `WebAssembly.Memory`, worker Atomics, and
shared-memory WASM work offline?

The POC deliberately does **not** claim to run the real game. It isolates the
platform question with a tiny atomic WASM module and a worker handshake. Caching
the real `.pak` files and instantiating the full runtime is a separate step.

## Environment

| Item | Value |
| --- | --- |
| Browser | Chromium `140.0.7339.16` (Playwright `1.55.0`, headless) |
| Platform | Linux x86_64 |
| Origin | `http://127.0.0.1:8124/offline-poc/index.html` |
| Test server | `python3 -m http.server`, no COOP/COEP headers |
| Offline method | Killed the test server process; did not rely on `navigator.onLine` or Playwright's offline emulation |
| Tab-close run | New tab in the same browser process, port `8124` |
| Browser-restart run | Entire Chromium process closed and the same persistent profile relaunched, port `8128` |
| Cache scope | `http://127.0.0.1:8124/offline-poc/` (tab run) and `http://127.0.0.1:8128/offline-poc/` (restart run) |
| Cached resources | `index.html`, `probe-worker.js`, `manifest.webmanifest` |

`http://127.0.0.1` is a secure context, so service workers run there. The test
server intentionally sends **no** COOP/COEP. Any isolation after the first
reload must therefore come from the service-worker navigation response.
Localhost is a secure-context stand-in for the HTTPS deployment; the actual
managed-Chromebook run must use HTTPS on the real origin.

## Test Sequence

The automated run performed exactly this sequence:

1. Open the POC URL with the server online.
2. Press **Download + verify cache**.
3. Reload once so the service worker serves the document.
4. Run the 13 checks online.
5. Run the supplementary resource self-tests.
6. Press **Prepare offline relaunch**.
7. Kill the HTTP server process.
8. Close the page/tab.
9. Open a new tab at the same URL.
10. Run the 13 checks again with no server available.
11. Run the supplementary resource self-tests again.
12. Export the JSON evidence.

A second automated run repeated the same sequence but closed the **entire
browser process** instead of only the tab, then relaunched the same persistent
Chromium profile with the server still dead. It also passed 13/13 offline. The
service-worker registration and Cache Storage survived the full restart even
though `navigator.storage.persist()` was denied.

The page requires a fresh tab (a tab-local arm marker must be gone) and a
failed network probe before it records the offline checks. A same-tab reload is
rejected even if the network is down. `navigator.onLine` is not trusted: in
this test it still reported `true` after the server was killed.

## Result: All 13 Checks PASS Offline

The offline state recorded by the page:

- `href: http://127.0.0.1:8124/offline-poc/index.html`
- `crossOriginIsolated: true`
- `SharedArrayBuffer: function; Atomics.wait: function`
- `serviceWorker.controller: http://127.0.0.1:8124/offline-poc/sw.js`
- `POC caches: eaglerock-offline-poc-1796661351193`
- `cache manifest: resources=3; includePackages=false; persistence=denied`
- `last network probe: offline (network probe returned the service-worker offline sentinel (HTTP 504, X-POC-Offline: 1))`
- `external resource requests observed: none`

| # | Check | Result | Evidence |
| --- | --- | --- | --- |
| 1 | Service worker registered | PASS | scope `http://127.0.0.1:8124/offline-poc/`; active `.../sw.js` |
| 2 | Page controlled by service worker | PASS | controller `.../sw.js` |
| 3 | Service-worker response includes COOP | PASS | `COOP="same-origin"` from the SW response for `index.html` |
| 4 | Service-worker response includes COEP | PASS | `COEP="require-corp"` from the SW response for `index.html` |
| 5 | `window.crossOriginIsolated === true` | PASS | `crossOriginIsolated=true` with the server dead |
| 6 | `SharedArrayBuffer` exists | PASS | `typeof SharedArrayBuffer=function` |
| 7 | Shared `WebAssembly.Memory` creation | PASS | `shared=true; initial=1 page; maximum=2 pages` |
| 8 | Worker starts and responds | PASS | worker `crossOriginIsolated=true`; SAB and Atomics available in worker |
| 9 | Page/worker Atomics exchange | PASS | worker read `41`, wrote `42`/`0x1234`; page read both back |
| 10 | Tiny shared-memory WASM | PASS | `atomic_write_read` returned `0x12345678`; host read `0x12345678` |
| 11 | Reopened in a new tab while offline | PASS | offline at `2026-12-07T16:35:52.438Z`; probe returned the SW `504` sentinel with `X-POC-Offline: 1` |
| 12 | Worker starts offline | PASS | worker started and responded with no server |
| 13 | Shared-memory WASM executes offline | PASS | atomic WASM returned `0x12345678` with no server |

The tiny WASM module imports `env.memory` with `shared=true` and a declared
maximum of 2 pages, and uses `i32.atomic.store` / `i32.atomic.load`. It is
instantiated against the explicitly shared `WebAssembly.Memory`. A non-shared
memory substitute cannot satisfy that import.

## Supplementary Resource Tests

These are separate from the 13 isolation/offline checks. They also passed with
the server dead:

| Test | Result | Evidence |
| --- | --- | --- |
| `GET index.html` returns 200 | PASS | `status=200; content-type=text/html; charset=utf-8` |
| `index.html` MIME type | PASS | `text/html; charset=utf-8` |
| `index.html` served cache-first | PASS | `X-POC-Cache=hit` |
| Manifest MIME type | PASS | `application/manifest+json` |
| Worker MIME type | PASS | `text/javascript; charset=utf-8` |
| `Range: bytes=0-99` returns 206 | PASS | `Content-Range=bytes 0-99/48430; Content-Length=100; Accept-Ranges=bytes; body=100` |
| Invalid range returns 416 | PASS | `Content-Range=bytes */48430; Accept-Ranges=bytes` |
| Cache-first serving while offline | PASS | `status=200; X-POC-Cache=hit`; probe returned the SW `504` sentinel with `X-POC-Offline: 1` |

No external resource requests were observed. The only console errors were the
expected `504` offline sentinel and the expected `416` from the invalid-range
test.

## Cache Update Safety

A separate automated run checked the "do not delete a working cache prematurely"
requirement:

1. Create a valid cache.
2. Send a forced setup with a deliberately wrong SHA-256 for `probe-worker.js`.
3. The setup fails with:
   `./probe-worker.js: SHA-256 300f8b7..., expected 000000...`
4. The original verified cache is still present and intact; the failed staging
   cache is removed.
5. Send a forced setup with the correct hashes.
6. The new cache verifies and is installed; only then is the old cache deleted.
7. The new cache serves `index.html` with `X-POC-Cache: hit`.

This confirms staged replacement rather than in-place overwrite.

## Full Browser-Process Restart

The tab-close run proves the requested offline relaunch. A second run tested a
stronger case: the whole Chromium process was closed, the server was killed,
and the same persistent profile was relaunched.

| Item | Result |
| --- | --- |
| Cache before restart | `eaglerock-offline-poc-1796661357545`, 3 resources verified |
| `navigator.storage.persist()` | `false` (denied) |
| Browser process | Fully closed, then relaunched with the same profile |
| Server during relaunch | Dead |
| `window.crossOriginIsolated` | `true` |
| Service worker controller | `.../sw.js` |
| 13 checks | 13/13 PASS |
| Resource self-tests | 8/8 PASS |
| Offline confirmation | `2026-12-07T16:36:00.158Z`; SW `504` sentinel with `X-POC-Offline: 1` |
| Page errors | None |

This is the stronger form of the proof: the cache and service-worker
registration survived a full browser restart, not just a tab close, and still
produced cross-origin isolation with no network. It matches a Chromebook where
Chrome is fully closed before the offline launch.

## Key Finding: Service-Worker COOP/COEP Are Honored

On the first load the document is not yet served by the service worker and
`crossOriginIsolated` is `false`. After the reload, the navigation response is
generated by the service worker from Cache Storage and includes COOP/COEP. In
the offline relaunch, with the origin server process dead, the same
service-worker response produced:

- `COOP="same-origin"`
- `COEP="require-corp"`
- `window.crossOriginIsolated === true`
- working `SharedArrayBuffer`, shared memory, Atomics, and shared-memory WASM

This is the exact browser behavior that was previously unproven. In Chromium
140 on this Linux test host, Chrome does apply COOP/COEP from a same-origin
service-worker navigation response strongly enough to enable cross-origin
isolation. No network was available at that point.

Chrome does not expose navigation response headers through
`performance.getEntriesByType("navigation")`; checks 3 and 4 read the
service-worker response directly, and check 5 is the authoritative proof that
Chrome honored those headers.

## Persistence

`navigator.storage.persist()` returned **denied** in this throwaway headless
profile:

- `storage.persisted(): false`
- `storage.estimate(): usage=67.7 KiB quota=481.6 MiB`

The POC reports the result and does not pretend persistence was granted. The
cache still worked for this short test. A managed Chromebook may grant or deny
persistent storage differently, and a denied result means the cache is more
vulnerable to eviction. This is a real deployment risk, not a POC bug.

## What This Proves

- A same-origin service worker can serve the POC document offline and preserve
  cross-origin isolation in local Chromium.
- The isolation enables `SharedArrayBuffer`, shared `WebAssembly.Memory`,
  worker Atomics, and a tiny shared-memory WASM module with no network.
- The service worker handles GET, MIME types, cache-first serving, HTTP Range
  `206`, invalid-range `416`, and verified cache replacement.
- A failed cache update does not destroy the last working cache.
- Before showing `Offline-ready: yes`, the page re-reads the cached bytes and
  re-checks their SHA-256 values, so a corrupted cached resource is not
  reported as offline-ready.
- The service worker and verified cache survived a full browser-process
  restart in a persistent profile, and all 13 checks still passed offline.

## What This Does Not Prove

- **No managed Chromebook test has been run.** Chromium on Linux is not
  ChromeOS with school policy. A managed device can block service workers,
  Cache Storage, persistent storage, or the required quota.
- The real game packages are not cached in this run. The optional `.pak`
  entries are size- and SHA-256-verified by the service worker but were not
  fetched because the binaries are not committed.
- The POC buffers each resource in memory before caching it. That is fine for
  the small test files, but the real `.pak` files would need a streaming or
  chunked strategy to avoid excessive memory use on a Chromebook.
- The real game runtime is not instantiated. Passing the platform POC does not
  prove that the full EaglerRock runtime, its package loader, and all worker
  paths behave correctly offline.
- Cache persistence across a real Chromebook power cycle or long idle period
  is not tested. The full browser restart used a local persistent profile, not
  a ChromeOS power cycle.
- A browser/OS update, profile cleanup, or enterprise policy change can evict
  the cache.

## Chromebook Test Next Steps

1. Deploy `offline-poc/` under HTTPS on the same origin that will be used for
   the real test. Do not use `file://`.
2. On the managed Chromebook, confirm at least one free gigabyte of storage and
   that service workers are not blocked by policy.
3. Follow `offline-poc/README.md` exactly: setup, reload, online verification,
   arm, close the tab, disable Wi-Fi, reopen the bookmark in a new tab.
4. Keep the exported JSON report. The page must show 13/13 PASS, including
   `crossOriginIsolated=true` while the network probe fails.
5. Only after that passes, add the real `.pak` files next to the POC (not in
   Git), tick the package option, and repeat the offline close/reopen test.
6. Then attempt the full game runtime with the same service-worker strategy.

## Reproduction

Local server:

```sh
cd /path/to/the/repository
python3 -m http.server 8124 --bind 127.0.0.1
```

Full online-to-offline run with a tab close (requires Playwright and Chromium):

```sh
cd /tmp/er-browser
node test-poc-offline.js
# writes /tmp/poc-offline-result.json
```

Full browser-process restart run:

```sh
cd /tmp/er-browser
node test-browser-restart.js
# writes /tmp/poc-browser-restart-result.json
```

Cache-replacement safety run:

```sh
cd /tmp/er-browser
node test-cache-safety.js
# writes /tmp/poc-cache-safety-result.json
```

The test harness is intentionally outside the POC directory and is not part of
the deployed page. The deployed POC is `offline-poc/index.html`, `sw.js`,
`probe-worker.js`, `manifest.webmanifest`, and `README.md`.

## Verdict

- **Local Chromium mechanism:** PASS, including a full browser-process restart.
- **Service-worker-generated COOP/COEP:** honored; the previous blocker is
  disproved for this Chrome version and origin shape.
- **Managed Chromebook:** still **UNPROVEN**. Do not claim Chromebook
  compatibility until the on-device offline relaunch passes.
- **Full game offline:** not attempted; separate integration work remains.
