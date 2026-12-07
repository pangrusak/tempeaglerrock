# Phase 1 Findings — Compiled WASM Threading Audit

Date: 2026-12-07  
Repo: `pangrusak/tempeaglerrock` (`main`)  
Scope: read-only audit + isolated `/tmp` proof-of-concept. **No production files modified. No `.pak` overwritten. No commits.**

## Deliverables

- `reports/wasm-threading-audit.md` — full audit report (methods, evidence, verdict)
- `reports/wasm-module-inventory.json` — per-module inventory (1916 modules): path, size, memory import/limits/shared, atomic presence/subopcodes, thread-related imports/exports, import/export counts, non-shared instantiation verdict/blocker
- `phase1.md` — this summary

## What was done (reproducible)

1. Confirmed real package binaries from local git-LFS object cache (hashes match LFS pointers):
   - `cronus.pak` (142,947,990 B, sha256 `f4baa767…d4b430ce`, ver `f4baa76775b8b3d8`)
   - `cronus-extra.pak` (79,242,402 B, sha256 `880faeed…d6676482`, ver `f003498bdc08d0a6`)
2. Extracted the embedded `cronus-index` / `cronus-decoder` / layout from `index.html` and decompressed **all 1916 `*.wasm` entries** from both packages (brotli kinds 0/1/2/3 handled, including shared dict + source dict). (`done ok=1916 err=0`)
3. Scanned every module for memory import/def (shared flag/min/max), atomic instructions (0xFE atomic subopcode scan over code sections), and thread/pthread/mailbox/tls-related imports/exports.
4. Ran isolated Node (v24.22.2) instantiation PoCs on copies in `/tmp` (no original files touched).

## Key findings

### 1) Module inventory (all WASM modules)

- **1916 / 1916** modules import shared memory (`env.memory`, shared=true, max=65536). None define non-shared memory.
  - 1915 cold modules: `min=1, max=65536, shared`.
  - `cronus_boot.wasm`: `min=20480 (1.25 GiB), max=65536 (4 GiB), shared`.
- **1873 / 1916** modules contain atomic instructions (including boot). **42 / 1916** contain no atomics but still declare a shared memory import.
- Thread-related imports/exports are concentrated in **boot only** (8 pthread/mailbox/thread imports, 9 thread-related exports incl. `pthread_self`, `_emscripten_thread_*`). Cold modules: 0 pthread/thread imports.
- Atomic evidence (corrected 0xFE subopcode scan): boot has **14,468 atomic ops** (wait/notify/fence + atomic load/store/RMW/CAS families). Cold modules total **~251,575 atomic ops** across 1873 modules. The 42 no-atomic modules are real (no atomic subopcodes detected).

### 2) Boot runtime (`cronus_boot.wasm` / `cronus_boot.js`)

- `cronus_boot.wasm`: shared memory import (1.25 GiB initial, shared), atomics present, pthread/mailbox imports & exports, 368 total imports.
- `cronus_boot.js`: Emscripten pthreads runtime; creates `WebAssembly.Memory({initial:20480 pages, maximum:65536, shared:true})`; gates on `SharedArrayBuffer`; spawns `em-pthread` workers; uses Atomics wait/notify/waitAsync mailbox; `pthread_create` fails when threading unsupported. Pthread worker model is runtime-essential (not just compilation).
- Conclusion: shared memory + atomics + pthread runtime are baked into the compiled boot and pervasive across cold modules.

### 3) Binary transformation viability (no source)

- **Memory-flag patch (shared->unshared) alone:** NOT sufficient. It only changes the import descriptor. 1873 modules (incl. boot) contain atomic instructions whose semantics depend on shared memory/synchronization; 42 no-atomic modules would pass the descriptor check but remain part of a shared-memory/pthread runtime design.
- **Atomic->non-atomic rewrite:** NOT realistic/safe without source. Would require re-encoding ~266k atomic ops (incl. wait/notify/fence/RMW) with correct synchronization semantics; `wait/notify` have no non-shared equivalent. High risk of deadlock/silent corruption.
- **Stub pthreads / force single-thread:** NOT realistic without source. Mailbox/tls/thread lifecycle/blocked waits are runtime semantics; stubbing breaks correctness.
- **Only credible path:** rebuild from original source as single-threaded (non-shared memory, no pthreads) and adapt JS/audio ABI.

### 4) Minimal PoC (isolated, /tmp copies only)

`node /tmp/poc_nonshared2.mjs` (boot, exact result):

```text
ERR nonshared_20480_65536
LinkError: WebAssembly.instantiate(): Import #0 "env" "memory": mismatch in shared state of memory, declared = 1, imported = 0
    at run (file:///tmp/poc_nonshared2.mjs:31:36)
OK shared_20480_65536
ERR nonshared_20480_nomax
LinkError: WebAssembly.instantiate(): Import #0 "env" "memory": memory import has no maximum limit, expected at most 4294967295
```

- **First incompatibility (non-shared):** immediate WebAssembly import-type validation failure (`declared=1, imported=0`) — before any initializer runs.
- With a correctly-typed **shared** memory, instantiation succeeds (import validation passes).
- Same first mismatch confirmed on sampled cold module (`cold/00085.wasm`). All 1916 modules declare shared memory import, so all fail non-shared instantiation at the same import-validation barrier.

## Verdict

**NO-GO** — transforming the existing compiled WASM to run correctly without SharedArrayBuffer/shared memory/pthreads is **not realistic or correctness-preserving** without source. The build is pervasively thread/shared-memory dependent (1916/1916 shared-memory imports; 1873/1916 atomic; boot pthread runtime).

## Smallest next honest experiment (if pursued)

- With source: rebuild `cronus_boot` single-threaded (no pthreads, non-shared growable memory), then validate boot + cold-module loading with the existing package/index loader.
- Without source: only JS-side single-file packaging/embedded-slice POC (validates packaging) — **cannot** make this pthread+shared-memory WASM run on `file://` in stock Chrome.

## Rules respected

No `crossOriginIsolated` faking, no exception suppression, no initializer skipping, no check removal, no stubs replacing game functionality, no Vercel/server build changes, no `.pak` overwrite, no commits, integrity checks preserved.
