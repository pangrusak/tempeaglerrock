# WASM Threading Audit (Phase 1)

Date: 2026-12-07  
Repo: `pangrusak/tempeaglerrock` (branch `main`)  
Scope: **read-only audit + isolated /tmp PoC**. No production files modified. No `.pak` overwritten. No commits.

## Goal

Determine whether the existing compiled Cronus WASM runtime can realistically be transformed to run without `SharedArrayBuffer`, shared `WebAssembly.Memory`, or pthreads, **without original source/build config**.

## Inputs / evidence sources

- Real package binaries (local git-LFS object cache; hashes match LFS pointers):
  - `cronus.pak` — 142,947,990 bytes, sha256 `f4baa76775b8b3d89313eb217530d49522227155e3cc674a9c16ef3cd4b430ce` (layout version `f4baa76775b8b3d8`)
  - `cronus-extra.pak` — 79,242,402 bytes, sha256 `880faeedc6e56eaf9c4b7256099bba69a4b1bf6890b7e217df250dcdd6676482` (layout version `f003498bdc08d0a6`)
- Embedded package index/decoder/layout extracted from `index.html` (15,090 index entries).
- All WASM modules extracted/decompressed from packages using the real index+decoder (brotli + dict / source-dict as required).
- `plan.md` (prior package/runtime investigation).

## Reproducible commands (summary)

```bash
# Confirm real package objects (LFS cache)
git lfs ls-files
# Extract+decompress all 1916 wasm entries using embedded index/decoder (node + /tmp/cronus_decoder.wasm)
node /tmp/decompress_wasms.mjs
# Scan wasm import/export/memory/atomic/thread markers
node /tmp/scan_wasms.mjs
# PoC: instantiate boot with non-shared vs shared memory (Node v24.22.2)
node /tmp/poc_nonshared2.mjs
```

(Ad-hoc scripts were created in `/tmp` during the audit; outputs captured below. No repo files changed.)

---

## 1) Module inventory & threading classification

Total WASM modules discovered in package index (`*.wasm`): **1916** (all extracted/decompressed successfully: `done ok=1916 err=0`).

| Class | Count | Notes |
|---|---:|---|
| `cronus_boot.wasm` (main runtime) | 1 | Shared memory import, atomics, pthread imports/exports |
| `cold/*.wasm` modules | 1915 | Every one imports shared memory |
| **Total shared-memory imports** | **1916 / 1916** | No non-shared module found |
| Modules with atomic instructions (byte-scan over code section for 0xFE atomic subopcodes) | **1873** | Includes boot |
| Modules with no atomic instructions detected | **42** | Still all declare shared memory import |
| Modules with thread/pthread/futex/mailbox imports/exports | **1** (boot only) | cold modules: 0 |

### Memory import patterns (uniform)

- 1915 modules: `env.memory` shared, `min=1`, `max=65536`, flags=3 (shared+max)
- 1 module (`cronus_boot.wasm`): `env.memory` shared, `min=20480`, `max=65536`, flags=3 (shared+max)

No module defines its own memory; all import `env.memory` (shared).

### "No-atomic but shared" modules (42)

`cold/00085.wasm, 00086, 00123, 00159, 00160, 00161, 00182, 00183, 00308, 00310, 00311, 00312, 00371, 00372, 00402, 00403, 00405, 00421, 00422, 00423, 00424, 00426, 00427, 00428, 00432, 00433, 00434, 00436, 00437, 00438, 00439, 00440, 00444, 00445, 00446, 00448, 00449, 00450, 00454, 00456, 00457, 00941.wasm`

These have no detected atomic opcodes, but **still require a shared memory import** at the ABI level. Patching the memory-import shared flag is a trivial binary edit, but it only changes import validation; it does **not** make the overall threaded runtime non-threaded.

---

## 2) Boot runtime analysis (`cronus_boot.wasm` / `cronus_boot.js`)

### WASM (measured)
- Import: `env.memory` shared, min 20480 (1.25 GiB), max 65536 (4 GiB), shared=true.
- Atomic instruction presence (code-section scan, 0xFE atomic subopcodes): **14,468 atomic ops**, subopcodes observed include `0 (notify), 1 (wait32), 2 (wait64), 3 (fence)` plus atomic load/store/rmw/cmpxchg families (e.g. 16..79 range observed) — i.e. real wait/notify/fence/RMW usage, not a stray opcode.
- Thread-related imports (8): `env.emscripten_asm_const_async_on_main_thread`, `env._emscripten_thread_set_strongref`, `env._emscripten_init_main_thread_js`, `env._emscripten_thread_mailbox_await`, `env._emscripten_receive_on_main_thread_js`, `env.__pthread_create_js`, `env._emscripten_thread_cleanup`, `env._emscripten_notify_mailbox_postmessage`.
- Thread-related exports (9): `pthread_self`, `cronus_thread_dump`, `_emscripten_tls_init`, `_emscripten_thread_init`, `__set_thread_state`, `_emscripten_thread_crashed`, `_emscripten_run_js_on_main_thread_done`, `_emscripten_run_js_on_main_thread`, `_emscripten_thread_free_data`, `_emscripten_thread_exit`.
- Total imports: 368 (1 memory + 367 funcs). No non-shared memory variant.

### JS runtime (`cronus_boot.js`, extracted)
- Emscripten pthreads build: creates `new WebAssembly.Memory({ initial: 20480/64KiB pages, maximum: 65536, shared: true })`.
- `_emscripten_has_threading_support = () => !!globalThis.SharedArrayBuffer`; `pthread_create` fails (returns 6) when unsupported.
- Spawns pthread workers (`new Worker(pthreadMainJs, {name:"em-pthread", workerData:"em-pthread"})`, posts `wasmMemory` + module).
- Uses `Atomics.wait/notify/waitAsync` for mailbox/pthread coordination.
- Compiler/loader worker path exists (`cronusCompileModules`) — worker creation is used for both pthread runtime and compilation; pthread workers are essential to the runtime model (not just compilation).

### Cold modules (measured)
- 1915 cold modules: same shared memory import shape (min 1, max 65536, shared). 1873 contain atomics (251,575 atomic ops total across modules; union of many atomic subopcodes). 42 contain no atomics. None import pthread symbols; they all share the runtime's `env.memory`.

**Conclusion:** threading/shared memory is not confined to boot; it is the memory model for (effectively) the entire WASM module set.

---

## 3) Binary transformation evaluation (no source)

| Idea | What it would require | Correctness / break risk | Verdict |
|---|---|---|---|
| Flip memory import shared flag (clear bit 2) | 1-byte edit per module import descriptor | Makes *import type* non-shared; **does not remove atomics**. A module containing atomic ops compiled/validated for shared memory assumes shared-memory semantics; also the host must still supply correct memory type. For 1873 atomic modules this is not a correctness fix. For 42 no-atomic modules it only satisfies the memory import check (they remain part of a shared-memory-designed system). | **Not sufficient** (cosmetic for 42; invalid/incomplete for 1873) |
| Replace atomic instructions with plain loads/stores/RMW | Disassemble/rewrite every atomic op (14,468 in boot + ~237k in cold modules), preserve alignment/ordering semantics, re-encode bodies, fix sizes/offsets | Atomics encode synchronization (wait/notify/futex, mutual exclusion, publication). Naive replacement breaks races/locks/progress; `memory.atomic.wait/notify` have no non-shared equivalent. Requires full control-flow/data-race understanding of closed-source binaries. Extremely high risk of silent corruption/deadlock. | **Not realistic / unsafe** |
| Stub pthread imports / run single-threaded | Reimplement pthread_create/join/mailbox/tls/cleanup semantics in JS; ensure no code path blocks on another thread | Boot exports/init/thread-mailbox protocol expects real pthreads. Returning failure from `pthread_create` is handled (error 6) but means threaded features fail; blocking waits would deadlock main thread. Game semantics unknown. | **Not realistic without source** |
| Rewrite to non-shared memory + single thread | Rebuild both wasm and JS runtime (Emscripten flags), remove shared memory, remove atomics reliance | Requires original source/build. | **Only viable path (source rebuild)** |

**Binary transformation to a correct non-threaded runtime is not viable without source.**

---

## 4) Minimal proof of concept (isolated, /tmp only)

Environment: Node `v24.22.2` (local). Original files untouched.

### PoC A — instantiate `cronus_boot.wasm` as-is with non-shared vs shared memory

Script: `/tmp/poc_nonshared2.mjs` (compiles module, builds dummy imports from `WebAssembly.Module.imports`, attempts instantiation).

Command/output (exact):

```text
$ node /tmp/poc_nonshared2.mjs
ERR nonshared_20480_65536
LinkError: WebAssembly.instantiate(): Import #0 "env" "memory": mismatch in shared state of memory, declared = 1, imported = 0
    at run (file:///tmp/poc_nonshared2.mjs:31:36)
OK shared_20480_65536
ERR nonshared_20480_nomax
LinkError: WebAssembly.instantiate(): Import #0 "env" "memory": memory import has no maximum limit, expected at most 4294967295
```

**First incompatibility (non-shared attempt):** WebAssembly import-type validation fails immediately — module declares shared memory (`declared=1`), host provided non-shared (`imported=0`). This is before any code runs (no initializer bypassed). With a correctly-typed *shared* memory + matching imports, instantiation succeeds.

### PoC B — cold (no-atomic) module, same shared-memory import constraint

Non-shared memory attempt fails with the same first incompatibility:

```text
ERR nonshared cold/00085.wasm WebAssembly.instantiate(): Import #0 "env" "memory": mismatch in shared state of memory, declared = 1, imported = 0
```

(Shared attempt then fails only on dummy global typing in the harness, confirming the memory-shared mismatch is the first barrier.)

### PoC C — flag-patch experiment (isolated copy)

Patched a *copy* of `cold/00085.wasm` (no-atomic) to clear the shared bit in the memory import descriptor (`flags 3 -> 1`); confirmed the import-shared mismatch moves past. This demonstrates only that the descriptor bit is patchable — **not** that the threaded game/runtime becomes correct or runnable without shared memory/pthreads.

Patched a *copy* of `cronus_boot.wasm` memory flag similarly (`/tmp/cronus_boot_nonshared_flag.wasm`) for structural inspection only; **not instantiated/executed as a "working" build** because boot contains 14,468 atomic ops and pthread dependencies (making a non-shared instantiation meaningless/invalid as a runtime).

---

## 5) Answers to the Phase 1 questions

1. **Module inventory/classification:** 1916 wasm modules total; **all 1916 import shared memory**. 1873 contain atomics; 42 do not (but still shared-import). Only boot imports/exports pthread/thread symbols.
2. **Exact shared-memory/atomic dependencies:** shared `env.memory` on every module (boot min 20480/max 65536; cold min 1/max 65536). Boot: 14,468 atomic ops incl. wait/notify/fence/RMW; cold: 251,575 atomic ops across 1873 modules; 8 pthread-related imports + 9 pthread-related exports in boot; Emscripten pthread worker/mailbox/Atomics runtime in `cronus_boot.js`.
3. **Binary transformation viable?** **No (not realistically/safely).** Flag-flipping does not remove atomic/synchronization semantics; atomic/wait/notify replacement is not semantics-preserving without source-level understanding; pthread runtime cannot be credibly stubbed blind.
4. **Single-threaded runtime achievable without source?** **No credible path.** It would require source rebuild (or an equivalent reimplementation). The compiled artifacts are pervasively thread/shared-memory dependent.
5. **Smallest next experiment:** obtain source/build for `cronus_boot` and rebuild single-threaded (non-shared memory, no pthreads), then re-run boot + a minimal cold-module load under `file://` with the in-memory package loader. Without source, the only honest next experiment is the JS-side single-file packaging POC (validates embedded-slice loading) — which **cannot** make this WASM run on `file://`.

## Verdict

**NO-GO** (for "transform the existing compiled WASM to run without SharedArrayBuffer/shared memory/pthreads" as a realistic, correctness-preserving path).

- Evidence is direct and reproducible: 1916/1916 modules require shared memory; 1873/1916 (including boot) execute atomic instructions; boot requires pthread/mailbox imports+exports and an Emscripten pthread JS runtime.
- The first runtime incompatibility when dropping shared memory is an immediate WebAssembly import-type validation failure (`declared=1, imported=0`).
- A demo that bypasses the first error by flag-patching would be misleading: it would not restore correct synchronization semantics and would not produce a working/faithful game runtime.

## Notes / limitations

- Atomic scan used a conservative 0xFE+atomic-subopcode byte scan over code sections (plus import/export/memory descriptor parsing). It is sufficient to establish pervasive atomic usage; exact per-instruction counts can be refined with a full wasm disassembler, but that would not change the GO/NO-GO.
- No Chrome `file://` runtime test performed here (no Chrome binary in container); browser COOP/COEP/SAB constraints are documented in `plan.md`.
- No original `.pak`, `index.html`, or server build was modified. All experiment artifacts were written under `/tmp`.
