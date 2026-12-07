# EaglerRock: True Single-File Offline HTML (`file://`) — Feasibility & Implementation Plan

## Scope / what was inspected (no code changes made)

Inspected in-repo (branch `main`, `pangrusak/tempeaglerrock`):
- `index.html` (launcher/bootstrap/runtime glue; ~1.82 MB)
- `server.py` (local COOP/COEP + byte-range server)
- `README.md`, `.gitattributes`, git-LFS pointers for both packages

Inspected the **actual package binaries** (not the LFS pointer stubs) from the local LFS object cache present in this workspace (hashes match the pointers exactly):
- `cronus.pak` (main) — 142,947,990 bytes, sha256 `f4baa76775b8b3d89313eb217530d49522227155e3cc674a9c16ef3cd4b430ce` (layout version `f4baa76775b8b3d8`)
- `cronus-extra.pak` — 79,242,402 bytes, sha256 `880faeedc6e56eaf9c4b7256099bba69a4b1bf6890b7e217df250dcdd6676482` (layout version `f003498bdc08d0a6`)

Also extracted and inspected `cronus_boot.js` and `cronus_boot.wasm` from inside `cronus.pak` (by following the embedded index/layout) to confirm the runtime's real requirements.

**Not tested:** a live Chrome `file://` run (no Chrome/Chromium binary available in this container). Browser-behavior conclusions below are based on known Chrome platform restrictions plus the code/runtime evidence; they should be confirmed with the proof-of-concept steps in §8.

---

## 1) Actual package format / layout (confirmed)

**Not a ZIP.** The `.pak` files are custom Cronus package blobs read by byte range using the embedded index.

### Embedded metadata (in `index.html`)
- `cronus-package` layout:
  - main (`cronus.pak`, ver `f4baa76775b8b3d8`, size 142,947,990): groups `code [0, 74590920]`, `lib [74590920, 14312075]`, `assets [88902995, 54044995]`
  - extra (`cronus-extra.pak`, ver `f003498bdc08d0a6`, size 79,242,402): group `extra [16, 79242386]`, `warm [16, 17890220]`
- `cronus-index` (embedded JSON map, 15,090 entries) maps virtual path -> `[group, offset, storedLen, kind, unpackedSize, (sourceRow?)]`.
  - kinds observed: `0` = stored/raw (7,582), `1` = brotli-compressed (5,270), `2` = brotli w/ shared dictionary (1,915), `3` = brotli w/ per-entry dictionary/source (323).
  - groups: assets 5,317, extra 3,630, music 5,067 (music entries point at an external zip, not inside the paks), code 1,069, lib 7.
- `cronus-decoder` (embedded, 170,098-byte wasm, non-shared memory min 2 / max 128 pages) is a brotli decoder used by the JS loader; it can be replaced by the native/wasm-side decoder once runtime is up.

### On-disk markers
- `cronus-extra.pak` begins with its version string (`f003498bdc08d0a6...`) — matches `checkExtra()` reading the first bytes to verify version.
- `cronus.pak` is raw data (no readable magic).

### Contents (from index)
Includes `cronus_boot.js` (code, kind 1, 347,562 bytes unpacked) and `cronus_boot.wasm` (code, kind 1, 39,473,499 bytes unpacked) plus 1,916 `cold/*.wasm` modules, assets/lang/nbt/json/etc., and 7 `lib` entries. No separate JS/WASM assets are required beyond what's indexed (plus optional music zip).

### How reads work (`cronusFiles` in `index.html`)
- Builds a hash table over the index; resolves a virtual path -> (group url, base+offset, len).
- Reads bytes via **HTTP Range** (`bytes=a-b`) using sync XHR (`readSync`, for `XMLHttpRequest` interception / sync paths) and async `fetch` Range (`span`/`readBytes` for `fetch` interception).
- Decompresses brotli (kinds 1/2/3; kind 2 uses `cold/dictionary`).
- Supports a "held" in-memory span and a "warm" cached extra range (published into wasm memory).
- Intercepts global `fetch` and `XMLHttpRequest` to serve packed files; passes through non-matching URLs.

### Redirectability to embedded bytes / Blob
Yes in principle. The loader already accepts `blob:` URLs (`packageUrl` returns early for blob:) and all reads go through the intercepted `fetch`/XHR range logic against a group URL. For a true single-file build, replace the Range-fetch layer with reads against an in-memory `Uint8Array`/`ArrayBuffer` (slicing) rather than HTTP Range. (Sync XHR cannot Range-read a `blob:` the same way in all cases; but since the data would be in-memory you can serve synchronously from a buffer.)

### Extra package mandatory?
The loader treats extra as "rarely used, read when needed" (`checkExtra` only warns on failure; it logs and continues: "game reads it again when it needs a file in it"). The base game can *start* without it, but functionality that touches those 3,630 `extra`-group entries will fail without it. The stated requirement includes both packages internally — so it **must be embedded**.

---

## 2) Shared memory / threading / isolation (core blocker analysis)

### Boot/runtime (from extracted `cronus_boot.js` / `cronus_boot.wasm`)

- `cronus_boot.wasm` **imports shared memory**: `(env, memory, limits flags=3, min=20480, max=65536, shared=True)` — i.e. 20,480 pages * 64 KiB = **1,280 MB initial**, max 4 GiB, **shared**.
- It **exports** pthread/threading symbols (`pthread_self`, …) and the Emscripten pthread runtime is fully present.
- `cronus_boot.js` is an Emscripten pthreads build:
  - creates memory as `new WebAssembly.Memory({ initial: 20480 /*pages*/, maximum: 65536, shared: true })` (`initMemory()`).
  - `_emscripten_has_threading_support = () => !!globalThis.SharedArrayBuffer` and `pthread_create` returns error (6) if unsupported.
  - spawns pthread workers: `new Worker(pthreadMainJs, { workerData: "em-pthread", name: "em-pthread" })` (and posts `{cmd:LOAD, wasmMemory, wasmModule}` to them).
  - uses `Atomics.wait/notify/waitAsync` for the mailbox/pthread coordination.
  - preloads/compiles modules via a worker (`self.cronusCompileModules`) or `WebAssembly.compileStreaming(fetch(...))` fallback.

**Conclusion:** shared WebAssembly memory + pthreads are **fundamentally required by this built WASM**. You cannot instantiate this `cronus_boot.wasm` without a `shared` `WebAssembly.Memory` of that initial size, and the runtime actively creates pthread workers. There is no "single-threaded mode" switch in this JS; it is baked into the Emscripten build and the wasm import.

### index.html (launcher) uses of the same primitives

- Explicit hard gate (bootstrap): `if (!crossOriginIsolated) throw new Error("this page needs to be served with cross-origin isolation (COOP and COEP)");`
- Sync retry backoff in `cronusFiles.readSync`: `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);` (catches and falls through if unavailable) — used when a sync Range read fails and it retries.
- Audio worklet (inline `WORKLET` string): creates ring over a `SharedArrayBuffer` (`Uint32Array` indices + `Float32Array` data), uses `Atomics.load/store/add` for producer/consumer; `audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET])))` and passes `{buffer, ring, data, frames, channels}` (the shared buffer) as processorOptions.
- Compiler worker: `new Worker(compilerBlobUrl, { name: "cronus-compiler" })` (blob:). Posts held-span messages and compile URL lists; receives compiled `WebAssembly.Module`.
- `fetch`/XHR interception is used extensively (expected). `getSync` uses synchronous XHR (`RealXHR.open(..., false)`) for table/decoder and for sync packed reads.
- `warmExtra`/Cache Storage: uses `caches.open` for package/warm caching (and `URL.createObjectURL(blob)`); on `file://` Cache Storage is origin-less/opaque and unreliable — but for a single-file build this would be removed anyway.

### Every SharedArrayBuffer / Atomics / crossOriginIsolated / Worker use (by role)

| Use | Location/role | Removable in JS alone? |
|---|---|---|
| `crossOriginIsolated` gate | `index.html` bootstrap | Yes (but meaningless unless runtime requirement satisfied) |
| `Atomics.wait` + temp `SharedArrayBuffer(4)` | sync retry sleep in `cronusFiles.readSync` | Yes (replace with non-SAB stall/busy-wait or restructured retry) |
| SAB + Atomics audio ring | worklet + main-thread audio bridge | Partly (worklet side redesignable) but likely requires wasm/JS audio ABI change |
| Shared `WebAssembly.Memory` + Atomics mailbox + pthread workers | `cronus_boot.js` + `cronus_boot.wasm` | **No** — baked into Emscripten build and wasm import |
| `new Worker(...)` compiler | `index.html` (blob URL) | Keep (blob worker) |
| `new Worker(...)` pthreads | `cronus_boot.js` (`em-pthread`) | **No** (required by build) |

---

## 3) Browser `file://` restrictions (Chrome)

These are browser security/runtime restrictions (not bugs in our code), for stock Chrome:

1. **`crossOriginIsolated` on `file://` is false.** A `file://` document cannot send COOP/COEP response headers (there is no HTTP response). Therefore `window.crossOriginIsolated` is not true.
2. **`SharedArrayBuffer` / shared `WebAssembly.Memory` require cross-origin isolation in modern Chrome.** Without it, `SharedArrayBuffer` is unavailable (and `new WebAssembly.Memory({shared:true})` is rejected). This is the hard platform gate for this build.
3. **WASM instantiation from bytes/blob is otherwise fine** on `file://` (WASM compile/instantiate itself is not the blocker); the blocker is the *shared* memory import/flag.
4. **Workers from `blob:` URLs** created by a `file://` page: blob workers are generally workable in Chrome, but brittle; the pthread workers are created by Emscripten as `new Worker(_scriptName, {name:"em-pthread"})` (URL/string path) — under `file://`/blob-bootstrapped modules this is a common failure point. The compiler worker already uses a blob URL (better).
5. **`fetch()`/XHR to `file://` / package files** is restricted/inconsistent from `file://` pages (and Range requests are an HTTP concept; local file fetch doesn't behave like the server's 206 responses). This is exactly why the current design relies on `server.py` (which adds COOP/COEP + byte ranges).
6. **`CacheStorage`** (`caches.open`) is not reliably available/meaningful on opaque `file://` origins; storage partitioning is odd. (Removable.)
7. **AudioWorklet `addModule()`** works from `blob:`/data URLs when the page is allowed to run worklets; on `file://` the worklet module loading is subject to origin rules but blob modules are generally allowed. The real audio blocker here is the SharedArrayBuffer ring, not module loading.
8. **`--allow-file-access-from-files`** does not make a page cross-origin isolated and does not enable SharedArrayBuffer.

**Net:** for this exact build, (1) + (2) are absolute blockers on `file://` in stock Chrome, independent of our code.

---

## 4) Package-embedding design (memory/size)

Combined payload = 222,190,392 bytes (221.99 MB). Raw base64 = ~296.3 MB (+33%) *as text*, plus HTML/JS overhead => ~300+ MB HTML. Large but physically possible as a single file; the real problems are parse/memory.

### Memory-efficient approach (to avoid multiple full copies)
- **Do NOT embed as one giant JS string literal.** Store payload as **many fixed-size base64 chunks** in one or more `<script type="application/octet-stream" id="cronus-pak-...">...</script>` tags (or split into N chunks) so the browser parses HTML but you don't evaluate a 300 MB JS expression.
- Read `textContent` in slices and decode chunk-by-chunk with `Uint8Array.fromBase64()` (or a small decoder) into a **pre-allocated `ArrayBuffer`/`Uint8Array` of known size** (`layout.size`). Then drop references to the text nodes (`remove()` / null). This yields ~1 copy (the ArrayBuffer) + transient chunk text during decode, not 3-4 copies.
- Binary-in-script (latin1) is not safe; base64 (or hex/base85) is the portable text encoding. Base64 is simplest.
- After decode, back the "group URL" with a `Blob([arrayBuffer])` (or keep the ArrayBuffer and serve slices directly). Serving slices directly from the ArrayBuffer is best (no Blob copy) — which means reworking `cronusFiles` to read from an in-memory buffer instead of Range/XHR/fetch.
- **Lazy decode** per package is possible (decode extra only when/if first needed) — but for a single offline file you still have to carry the bytes inside the HTML; lazy decode saves RAM/time at startup, not disk size.
- **Integrity:** keep `layout.version`/size checks. Verify decoded byte length === `layout.size` and verify the version stamp (extra's leading bytes == version) before use. (Main pak has no embedded version string — size + authoritative index offsets are the current integrity; can also re-hash against known version prefix/hash if desired.)

### Expected overhead
- Final HTML: ~300-320 MB (222 MB payload * 1.33 base64 + ~1.8 MB current HTML/scripts/decoder/index).
- Peak decode RAM: ~520-600 MB transient (HTML DOM/text + decoded ArrayBuffer overlapping briefly); settling to ~222 MB for payload + runtime heaps.
- The WASM alone reserves **1.25 GB shared memory initially** (current build) — this dominates memory regardless of packaging. A non-threaded rebuild could use smaller/growable memory.

**This solves packaging, but not the `file://` + shared-memory blocker.**

---

## 5) Audio without shared memory (secondary blocker)

Current: main thread creates a `SharedArrayBuffer` ring, passes it to an `AudioWorkletProcessor` which reads with `Atomics.load/store/add`; wasm/runtime writes into it (shared). This requires SAB.

A correct non-SAB alternative (preserves functionality, no busy-wait on main thread):
- Use a **MessagePort** (the worklet's `port`) with **transferable ArrayBuffers** (or small Float32Array chunks) queued from the producer side; the worklet buffers a modest number of blocks and pulls from a JS-side queue. Or use a SAB-free ring implemented as posted chunks.
- Keep the worklet real-time safe: pre-queue a small jitter buffer, fill with silence on underflow (as now), cap queue length to avoid unbounded growth.

**Important caveat:** the wasm side currently expects the SAB ring layout (it writes samples/indexes). That means an audio SAB replacement is **not just an HTML change** if the producer is inside wasm — you must also change how samples cross the wasm/JS boundary. `cronus_audio` symbols were not found in the boot JS text (audio glue may be compiled-in/indirect), so this needs tracing into the wasm imports/exports/runtime audio path before claiming it's JS-only.

So: audio is *conceptually* replaceable, but likely touches the wasm/JS audio ABI, not just the inline worklet snippet.

---

## 6) Concrete feasibility report

### Exact blockers preventing `file://` execution
1. **(Hard, platform)** `crossOriginIsolated` is false on `file://` (no COOP/COEP headers possible) — `index.html` throws on this.
2. **(Hard, platform + build)** `cronus_boot.wasm` imports a **shared** memory (1.25 GB initial, shared) and the Emscripten runtime requires `SharedArrayBuffer` + pthread workers. Chrome will not provide shared WASM memory without cross-origin isolation. This cannot be bypassed in JS.
3. **(Hard, build)** Pthreads are required by this build (`pthread_create` path, worker pool, `em-pthread` workers). No single-threaded fallback exists in this build.
4. **(Medium, JS-fixable)** Sync retry uses `Atomics.wait(new SharedArrayBuffer(4))` (would throw where SAB missing) — easily replaced with a non-SAB delay/busy-wait.
5. **(Medium, JS/runtime-ABI)** Audio ring buffer uses SharedArrayBuffer+Atomics — redesign needed (and likely wasm audio ABI change).
6. **(Medium, JS-fixable)** Package loading uses HTTP Range/XHR/fetch against URLs and Cache Storage — must be replaced with in-memory slice reads for an embedded single file.
7. **(Medium, content)** `cronus-music.zip` is not present/offline-optional (already defaulted off); extra pak is optional-at-boot but needed for full content (requirement states it must be embedded).
8. **(Low/uncertain)** Blob worker / `addModule(blob:)` behavior from `file://` and Emscripten pthread worker URL resolution under a blob-booted main script — needs live Chrome testing.

### Which blockers are fixable in JavaScript alone
- Removing/conditioning the `crossOriginIsolated` throw (but meaningless unless #2 solved).
- Replacing the `Atomics.wait` sync-retry sleep with a non-SAB stall.
- Reworking package reads to serve from embedded in-memory ArrayBuffers (and dropping Range/fetch/CacheStorage dependency).
- Embedding both pak payloads into the HTML (chunked base64 -> preallocated ArrayBuffer) with size/version verification.
- Compiler worker already blob-based; can keep.
- Possibly reworking the audio *worklet side* to MessagePort — but see runtime-ABI caveat.

### Which blockers require changes to the WASM runtime (or a rebuild)
- **Shared memory import + pthreads:** eliminating this requires rebuilding `cronus_boot.wasm`/`cronus_boot.js` from source as a **non-pthreads (single-threaded)** build (different Emscripten flags, different memory model) and ensuring the game logic is safe without threads. This is a build-system/source change, not a JS patch. (No nothread variant found in the package/index.)
- Audio producer/consumer ABI if it is wasm-driven against the SAB ring.
- Any runtime assumption that `crossOriginIsolated`/SAB exists.

### Which blockers are impossible under browser security restrictions (for this build)
- Making `crossOriginIsolated === true` for a `file://` page in stock Chrome.
- Using shared `WebAssembly.Memory` / `SharedArrayBuffer` on a non-crossOriginIsolated `file://` page.
- **Therefore: running this exact pthreads+shared-memory WASM build from a double-clicked `file://` HTML in stock Chrome is not feasible.** This is a platform restriction, not a code bug.

### Realistic alternatives (preserving offline/no-server as much as possible)
1. **(Closest to requirement, needs source/rebuild)** Rebuild the runtime as single-threaded (no pthreads, non-shared memory, growable non-shared) and replace SAB-audio with MessagePort/queue. Then a true single-file offline HTML is feasible (embed paks as chunked base64 -> in-memory slices; no COOP/COEP needed). *Requires original build/source and a successful non-threaded build.*
2. **(Offline, no internet, but not a single HTML)** Keep current build and ship a tiny local launcher (the existing `server.py`/`.bat`/`.command`, or a packaged minimal static server exe) that serves with COOP/COEP. One-click, offline, no internet — but a folder, not one HTML. (This is what exists now.)
3. **(Single double-click, offline, not a browser HTML)** Package into a desktop wrapper (Electron/Tauri/WebView2) that can set COOP/COEP and load local content. Single executable/app, offline — but not "an HTML file opened in Chrome".
4. **(Not recommended / not reliable)** Asking users to launch Chrome with special flags. Flags cannot make a `file://` page crossOriginIsolated; relaxed-SAB experiments are non-standard/fragile. Do not claim this works.

---

## 7) Recommended architecture (contingent on a non-threaded rebuild)

> Only implement this path if/until a non-threaded (non-shared-memory) runtime build is available. Do not fake `file://` support for the current pthreads build.

- Keep the existing server/Vercel path intact (feature-detect / separate build output).
- Add a generator that produces `index-offline-single.html`: embeds `cronus-index`, `cronus-decoder`, `cronus-package` (as now) PLUS two chunked base64 payload blocks (main, extra) with manifest (size, version, chunk size).
- At boot: decode chunks -> preallocated `ArrayBuffer`s (verify sizes + extra version stamp); install a `cronusFiles` variant that serves reads by slicing ArrayBuffers (no XHR/fetch Range, no CacheStorage). Sync read path becomes a direct slice (no retry/Atomics.sleep needed).
- Replace audio SAB ring with MessagePort+transferable chunk queue (and matching producer side).
- Remove/condition the crossOriginIsolated gate.
- Keep compiler worker (blob) and wasm compilation from bytes.
- Preserve all package integrity checks and version/hash validation.

### Files that would need modification (for that path)
- `index.html` (or a generated `index.single.html`): loader bootstrap, package embedding/decoding, `cronusFiles` read path (slice not Range), remove CacheStorage/warmExtra network logic, remove/condition COI gate, audio ring -> MessagePort, conditionalize server-specific assumptions.
- `server.py` / `README.md` / start scripts: unchanged for existing path; add a note/generator entrypoint for the single-file build.
- New: a small build/generator script (e.g. `build_single.py`) to assemble the chunked HTML from the real `.pak` files.
- **Not in this repo (blocker):** Emscripten build of `cronus_boot` (and any cold modules expectations) to non-threaded/non-shared memory.

---

## 8) Minimal proof-of-concept test plan (honest)

1. **Confirm the platform blocker (no code change):** serve current build locally (`python3 server.py`), open in Chrome, confirm `crossOriginIsolated===true` and game boots (baseline). Then open the same `index.html` via `file://` and confirm it fails at the COI gate / `SharedArrayBuffer` unavailable (document the exact console error). This establishes the blocker is environmental.
2. **JS-only POC (proves embedding/read path, not full boot):** build a test HTML that embeds a *small* synthetic package/index and verifies the slice-based `cronusFiles` serves bytes correctly (hash/version/size checks pass) under `file://` with no network. This validates the packaging architecture without needing the full 222 MB.
3. **Audio POC (under http, COI on):** swap the SAB ring for MessagePort queue behind a flag; confirm sound plays and no unbounded buffering.
4. **Only if a non-threaded wasm build is obtained:** produce the real single-file HTML, then test by (a) disconnecting network, (b) double-clicking the HTML in Chrome (`file://`), (c) confirm boot to menu/gameplay, (d) DevTools Network shows no external requests, (e) verify size/version checks passed in console, (f) confirm audio + basic gameplay, (g) confirm no security/initializer checks were bypassed.

## Bottom line

- **Packaging/embedding** is solvable (chunked base64 -> preallocated ArrayBuffer + slice-based reader, with size/version integrity preserved).
- **The fundamental blocker** is that this is a pthreads + shared-WebAssembly-memory build (1.25 GB shared import, `WebAssembly.Memory({shared:true})`, Emscripten pthread workers) which stock Chrome will not run on a non-crossOriginIsolated `file://` page.
- A working single-file `file://` result for **this exact build** cannot be honestly claimed without a non-threaded rebuild of the runtime. The closest no-server/offline solution that works today is the existing local COOP/COEP launcher (or a packaged desktop wrapper); the closest true single-HTML solution requires rebuilding the wasm runtime single-threaded.
