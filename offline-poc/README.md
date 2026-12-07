# Chromebook Offline POC

This directory is an isolated experiment. It does not modify the production
`index.html`, `vercel.json`, package files, or game runtime.

Its only question is:

> On a normal HTTPS origin, can a same-origin service worker cache the POC,
> serve it after the tab is closed with Wi-Fi disabled, and still get
> `window.crossOriginIsolated === true` so that shared-memory WASM and worker
> Atomics work?

That is the remaining unproven question for the school-managed Chromebook
target. A normal `file://` page is not an option because it cannot obtain
cross-origin isolation.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Verification page. Shows 13 PASS/FAIL checks, setup controls, offline checkpoint, resource range tests, and report export. |
| `sw.js` | Service worker. Downloads and verifies resources, stages a new cache, requests persistent storage, serves cached resources, and tries to add COOP/COEP to navigation responses. |
| `probe-worker.js` | Small worker that proves worker startup and bidirectional SharedArrayBuffer/Atomics communication. |
| `manifest.webmanifest` | Optional web app manifest for the POC. |
| `README.md` | This file. |

The real `.pak` binaries are **not** in this directory and must not be committed.
If you want to test package caching, host them next to this POC and tick
"Include real game packages".

## Editing the POC

Sizes and SHA-256 values are enforced on purpose:

- Changing `index.html` requires updating `INDEX_SHA256` in `sw.js` and the
  `size` for `./index.html` in `CORE_RESOURCES`.
- Changing `probe-worker.js` or `manifest.webmanifest` requires updating the
  matching entry in `EXPECTED_HASHES` in `index.html` and the matching `size`
  in `sw.js`.

A mismatch makes setup fail and leaves the previous verified cache alone. That
is the intended behavior, not a bug.

## Hosting

The page must be a secure context:

- `http://localhost` works for local testing in Chrome.
- A real device test should use HTTPS on the same origin as `sw.js`.

Do not open `index.html` with `file://`.

Example local host:

```sh
cd /path/to/the/repository
python3 -m http.server 8123 --bind 127.0.0.1
```

Then open:

```text
http://127.0.0.1:8123/offline-poc/index.html
```

For a Chromebook test, deploy the `offline-poc/` directory under HTTPS. The
initial visit and the offline relaunch must use the **same URL and origin**.

## Test Procedure

1. Open the POC URL.
2. Press **Download + verify cache**.
   - The worker fetches each resource, checks its size, and checks its SHA-256.
   - It requests `navigator.storage.persist()` and reports the result.
   - It writes a new cache only after all resources pass. The old working cache
     is deleted only after the new cache is complete.
3. Press **Reload page** once.
   - Before this reload the document itself was not served by the service
     worker, so cross-origin isolation and the worker checks can be false.
4. Press **Run verification**.
   - Checks 1-10 should PASS while online.
   - Checks 11-13 should be NOT RUN until the offline relaunch.
5. Press **Prepare offline relaunch**.
6. Close the tab completely. Do not just reload it.
7. Disable Wi-Fi / network on the Chromebook.
8. Open a new tab and reopen the same bookmarked POC URL.
9. Press **Confirm this reload was offline** (or let the page detect it).
   - The page requires a network probe to fail.
   - The page also requires the tab-local arm marker to be gone. Reloading the
     armed tab is rejected; the offline check must happen in a fresh tab.
10. All 13 checks should PASS.
11. Press **Export JSON report** and keep the report with the test evidence.

## What the 13 Checks Prove

1. Service worker registration succeeds.
2. This page is controlled by the POC service worker.
3. The service-worker response contains `Cross-Origin-Opener-Policy: same-origin`.
4. The service-worker response contains `Cross-Origin-Embedder-Policy: require-corp`.
5. Chrome actually applied isolation: `window.crossOriginIsolated === true`.
6. `SharedArrayBuffer` exists.
7. `new WebAssembly.Memory({ shared: true, maximum: ... })` succeeds.
8. A worker starts from the cached worker script.
9. Page and worker exchange data through Atomics in both directions.
10. A tiny WASM module that imports shared `env.memory` and uses
    `i32.atomic.store` / `i32.atomic.load` instantiates and executes.
11. The page was reopened in a fresh tab after a full tab close while the
    network was down.
12. The worker still starts offline.
13. The shared-memory WASM still executes offline.

The page cannot rely on Chrome exposing navigation response headers through
`performance.getEntriesByType("navigation")`. Checks 3 and 4 inspect the
service-worker response for `index.html`; check 5 is the real proof that Chrome
honored COOP/COEP for the document. If check 5 fails, the POC is NO-GO.

## Service Worker Behavior

- GET only. Non-GET requests are not intercepted.
- Navigation responses for the POC scope return cached `index.html` with
  `Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Embedder-Policy: require-corp`, and
  `Cross-Origin-Resource-Policy: same-origin`.
- Cached resources are served cache-first and include the correct
  `Content-Type`, `Accept-Ranges: bytes`, and `Cross-Origin-Resource-Policy`.
- Range requests return `206 Partial Content` with `Content-Range`,
  `Content-Length`, and `Accept-Ranges`.
- Invalid or unsatisfiable single ranges return `416 Range Not Satisfiable` with
  `Content-Range: bytes */<size>`.
- Only a single `bytes=` range is honored. A multi-range or non-`bytes` Range is
  ignored and served as a full `200` response, which is valid HTTP behavior; it
  is not falsely reported as `416`.
- A missing cached resource while offline returns `504` with
  `X-POC-Offline: 1` instead of pretending it exists. The page treats only that
  explicit sentinel (or `navigator.onLine === false`) as offline evidence.
- Caches are staged under a unique name. A failed setup deletes only the
  failed staging cache. The previous verified cache remains usable.
- Before declaring `Offline-ready: yes`, the page re-reads the cached bytes and
  re-checks their SHA-256 values. A corrupted or replaced cached file fails the
  readiness check instead of being reported as usable.
- The page has a **Reset POC** button for an explicit clean reinstall. It
  deletes POC caches and unregisters the POC service worker only after a
  confirmation dialog.

## Package Caching

The optional `cronus.pak` and `cronus-extra.pak` entries are size- and
SHA-256-verified against the known local binaries:

- `cronus.pak`: `142947990` bytes, SHA-256
  `f4baa76775b8b3d89313eb217530d49522227155e3cc674a9c16ef3cd4b430ce`
- `cronus-extra.pak`: `79242402` bytes, SHA-256
  `880faeedc6e56eaf9c4b7256099bba69a4b1bf6890b7e217df250dcdd6676482`

The files are intentionally not included in Git. Host them next to the POC and
tick the package checkbox. The setup stages a new cache before deleting the old
one, so storage must temporarily hold roughly twice the package size.
Persistent storage is requested but may still be denied or evicted by a managed
device. The POC reads each resource into memory before writing it to Cache
Storage; that is acceptable for the small platform-test files but is not a
streaming implementation for the real packages.

## Local Verification (2026-12-07)

A Playwright-driven Chromium `140.0.7339.16` run on Linux passed the complete
sequence with the test server killed before the relaunch:

- 13/13 checks PASS after setup, reload, arm, tab close, server shutdown, and
  reopening the same URL in a new tab.
- A second run fully closed the browser process, killed the server, and
  relaunched the same persistent profile. The service worker and cache survived,
  and all 13 checks still passed offline.
- `window.crossOriginIsolated === true` and `SharedArrayBuffer` available while
  the server was down.
- Worker Atomics round-trip and tiny shared-memory WASM both ran offline.
- `206` range, `416` invalid range, MIME, cache-first, and offline-serving
  self-tests PASS.
- A deliberately bad setup hash failed without deleting the working cache.
- A forced update created a new cache and deleted the old one only after the
  new cache verified.

Persistent storage was **denied** in the throwaway headless browser profile.
The page reports that result rather than hiding it. A real Chromebook profile
may behave differently. See `reports/chromebook-offline-poc.md` for the raw
evidence, exact commands, and the remaining managed-Chromebook test.

## Known Limits

- No managed Chromebook test has been performed by this repository yet.
- A different Chrome/ChromeOS version or an enterprise policy could ignore
  COOP/COEP on a service-worker-generated navigation response. If check 5 fails,
  stop. That is the exact browser limitation. Chromium 140 on the local Linux
  test host did honor them; the managed Chromebook must still be tested.
- The first navigation after registration is not controlled by the service
  worker. The reload step is mandatory.
- A managed Chromebook policy can block service workers, Cache Storage,
  persistent storage, or the required storage quota.
- Cache Storage is not a guarantee against eviction. The page reports the
  result of `navigator.storage.persist()` and the storage estimate, but only
  grants what the browser allows.
- The POC does not cache or instantiate the real game. It only proves the
  platform pieces. The real packages have additional runtime dependencies
  documented in `reports/wasm-threading-audit.md`.
- `index.html` is SHA-256-verified by `sw.js`: its digest is embedded in the
  service worker as `INDEX_SHA256`. If you edit `index.html`, update that
  constant and re-deploy `sw.js`, or setup will correctly reject the new file.
- `sw.js` is the only POC file that is not content-verified by the page. A file
  cannot contain its own verified hash, and the browser's service-worker update
  check is what governs `sw.js` bytes. It is still fetched and cached by the
  browser as part of service-worker registration, not by the POC Cache Storage
  entry.
- `navigator.onLine` is not used as proof of offline. Chromium can report
  `true` even when the test server is unreachable, so the page uses a network
  probe that must hit the service worker's explicit offline sentinel
  (`504`) before the offline checks can pass.

## Interpreting the Result

- GO requires the offline relaunch plus all of: COI, SAB, shared WASM memory,
  worker Atomics, tiny shared-memory WASM, and no network needed.
- If checks 1-4 pass but check 5 fails, the service worker is emitting the
  headers but Chrome is not applying them to the document. That is a NO-GO for
  this path.
- If checks 1-10 pass online but the offline relaunch fails, the cache did not
  survive the close or the navigation was not served by the service worker.
- Anything less than a real managed-Chromebook offline relaunch is evidence,
  not a Chromebook compatibility claim.
