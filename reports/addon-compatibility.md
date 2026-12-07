# Bedrock Addon Compatibility Audit / Incremental Fixes

Date: 2026-12-07  
Branch: `main` (no commit/push made)

## Scope / honesty

This pass audited the existing addon import path and implemented the highest-impact JS-side hardening/persistence improvements that are technically achievable in this repository.

**Important constraint (blocking):** this repo does not contain the Cronus/Minecraft engine source. The game engine is compiled into package-delivered WASM/native binaries (`cronus_boot.wasm`, `libminecraftpe.so`, etc. inside `cronus.pak`/`cronus-extra.pak`). The JS side only hands files to the engine via `Module.ccall("cronus_open_document", ...)`. I cannot modify engine-level manifest parsing, pack registration, entity/block/item registries, Molang, render/animation controllers, Script API runtime, or world-pack activation semantics from this repo. No engine-level feature is labeled compatible without in-game evidence.

## Phase 1 audit (existing implementation)

### Import pipeline (traced)

1. **UI entry point**: drag/drop only (`window` `dragover`/`drop`) plus a drop overlay (`#drop`). Accepted extensions: `.mcaddon`, `.mcpack`, `.mcworld`, `.mctemplate`.
2. **Queueing**: dropped files before runtime ready were queued; after `onRuntimeInitialized` the importer is activated (`imports()` called).
3. **JS handoff**: for each file, JS read full `ArrayBuffer` -> `Uint8Array`, created `/tmp/cronus-import` in Emscripten MEMFS, wrote file as `/tmp/cronus-import/<file.name>`, then called native:
   - `Module.ccall("cronus_open_document", null, ["string"], ["/tmp/cronus-import/<name>"])`
4. **Native side**: compiled engine (black box in this repo). No source, no JS shim for manifest/dependency/pack registration visible.
5. **Persistence**: original import archives were written to `/tmp` (MEMFS, ephemeral). Existing OPFS save sync persists `/data/internal` and `/data/external` game data (including packcache handling) but not `/tmp/cronus-import`.
6. **Errors/validation**: JS caught only local FS/ccall exceptions; no ZIP validation, no manifest validation, no unsafe-path checks, no dependency checks, no native success/failure signal, no user-visible progress beyond console notice.

### Code paths (exact)

- `index.html` ~1828-1888 (before this pass): import queue/drop/send implementation.
- `index.html` ~2344: `imports()` activation on runtime init.
- `index.html` ~1500+: OPFS persistence (`persist`) for `/data/internal`, `/data/external` only; no import-archive store.
- `cronus_open_document`: only reference in repo is JS `ccall` in `index.html`; implementation is inside compiled WASM engine.

### Existing engine/content observations (static)

- Packaged game assets/manifests exist inside `cronus.pak` (vanilla/chemistry/experimental behavior/resource pack manifests and content visible in package index), confirming the engine understands Bedrock pack structures internally.
- No repo-side code for Script API runtime, Molang evaluator, entity/block/item registration, or archive extraction was found (expected: compiled engine).

## Feature-by-feature compatibility matrix (honest)

| Area | Status | Evidence / limitation |
|---|---|---|
| Drag/drop import of `.mcaddon/.mcpack/.mcworld/.mctemplate` | **Partially supported (JS handoff)** | JS accepts extensions and calls native `cronus_open_document`. Actual engine acceptance/behavior not verified in-game in this pass. |
| File-picker import (non drag/drop) | **Supported (JS UI)** | Added `Import addon` button + hidden file input (this pass). |
| ZIP safety scan (path traversal / corrupted central dir) | **Supported (JS precheck, basic)** | Added central-directory scan; rejects unsafe paths (`..`, absolute, drive paths) and damaged/missing ZIP directory. Not a full ZIP extractor/virus scanner. |
| Manifest presence detection | **Partially supported (JS detection only)** | Detects `manifest.json` entries in archive central directory and warns if none found; does not parse/validate full manifest schema or engine compatibility. |
| Manifest schema/dependency/UUID/version validation | **Unsupported / not implemented** | No engine schema validator in repo; JS only checks archive structure + manifest presence. Engine behavior unknown. |
| Import archive persistence (original file) | **Supported (JS/OPFS best-effort)** | Original archive bytes + metadata saved to OPFS `cronus-imports` (name, size, sha256, timestamp, scan summary). Storage failures reported; import still attempted. |
| Manual re-send of saved imports after reload | **Partially supported (JS/manual)** | Storage dialog can re-send saved archives to `cronus_open_document` when runtime is ready. No automatic replay (to avoid duplicate engine side effects). Engine-side dedupe/activation unknown. |
| Resource/behavior pack extraction & registration | **Unknown / engine-owned** | Performed by compiled engine after `cronus_open_document`. No source to audit/modify. |
| Pack dependency resolution / ordering / activation | **Unknown / engine-owned** | Not observable/modifiable in repo. |
| Custom entities/items/blocks/components | **Unknown / engine-owned** | Engine internals compiled; no test harness proving in-game registration in this environment. |
| Animations / animation controllers / render controllers / Molang | **Unknown / engine-owned** | Compiled engine; not testable here. |
| Script API runtime/modules/events | **Unknown / likely engine-limited** | No JS runtime bridge or engine source in repo. Cannot implement against unknown engine APIs safely. |
| World/template import with attached packs | **Unknown / engine-owned** | JS hands `.mcworld/.mctemplate` to engine; actual load/pack association not verified. |
| Offline import after files already imported | **Partially supported** | Saved original archives can be re-sent offline (JS side). Engine must already be available offline (root PWA/package cache work from previous pass). Engine extraction/activation persistence still engine-owned. |
| Corrupted/unsafe archive rejection | **Supported (JS precheck)** | Unsafe paths/corrupted ZIP directory rejected before native handoff. |
| Duplicate UUID / missing dependency detection | **Unsupported** | Requires manifest parsing + engine pack index knowledge; not implemented. |

## Phase 2 test fixtures / tests

### Created local fixtures (temporary, `/tmp`) for JS scan validation

- `valid.mcpack` (manifest + texture path)
- `unsafe.mcpack` (contains `../evil.txt`)
- `nomanifest.mcaddon` (valid zip, no manifest)
- `corrupt.mcpack` (not a zip)
- `dupe.mcaddon` (two manifests with duplicate header UUID)

### JS-side test result (Node)

Command: `node /tmp/test-scan.mjs` (same scan logic as `index.html`)

| Fixture | Result |
|---|---|
| `valid.mcpack` | PASS - accepted, detected `manifest.json` |
| `unsafe.mcpack` | PASS - rejected (`archive contains an unsafe path: ../evil.txt`) |
| `nomanifest.mcaddon` | PASS - accepted as ZIP, `manifests=[]` (warning path) |
| `corrupt.mcpack` | PASS - rejected (missing ZIP directory / too small) |
| `dupe.mcaddon` | PASS - accepted as ZIP, detected 2 manifests (duplicate UUID not diagnosed; reported as limitation) |

### Repo regression/sanity checks

| Check | Result |
|---|---|
| `index.html` inline scripts + `sw.js` syntax (`node --check`) | PASS |
| POC regression after changes (`/tmp/er-browser/test-poc-offline.js`) | PASS (exit 0, offline result JSON includes 13/13 offline tests `ok=true`) |

## Phase 3 implementation (completed in this pass)

Implemented (JS/launcher side only):
- Added file-picker import UI (`Import addon` button + hidden multi-file input).
- Hardened import names (sanitization, no path separators).
- Added ZIP central-directory safety scan before engine handoff (unsafe paths / corrupted ZIP structure / out-of-bounds directory).
- Added manifest presence detection (`manifest.json`) and user-visible warning when absent.
- Persisted original import archives to OPFS `cronus-imports` with metadata (`name`, `size`, `sha256`, timestamp, scan summary); storage failures are surfaced in logs and do not claim success.
- Added storage dialog “Saved addon imports” count and manual “Re-send saved imports” action (only when runtime ready; no auto-replay).
- Kept drag/drop behavior and existing runtime activation queue.

Not implemented (blocked by compiled engine / no source):
- Native archive extraction/manifest/dependency/UUID/activation fixes.
- Engine content registration (entities, blocks, items, recipes, components, loot/functions/scripts) beyond existing engine behavior.
- Script API compatibility layer inside engine/runtime.
- In-game verification of addon behavior.

## Phases 4-7 status (blocked / not run)

- **Phase 4 Script API**: BLOCKED. No engine Script API source/bindings in repo; cannot safely implement/claim versioned API support without engine hooks.
- **Phase 5 Persistence/offline activation**: PARTIALLY IMPLEMENTED. Original archives are persisted in OPFS and can be manually re-sent offline; engine-side extraction/activation persistence remains engine-owned and UNVERIFIED.
- **Phase 6 Performance/memory**: NOT MEASURED on target Chromebook. JS still reads selected archive into memory for MEMFS handoff (same fundamental constraint as before); no extra package-cache duplication added.
- **Phase 7 Verification**: NOT RUN for in-game addon functionality. No real Bedrock addon gameplay tests were executed on Chromebook or in a full engine test harness here.

## Remaining blockers (precise)

1. **No engine source in repo** for `cronus_open_document` / pack loader / content registries / Script API. This blocks real compatibility work beyond JS bridge hardening.
2. **No automated in-game addon test harness** in this environment (would need runnable game session + scripted UI/input + observable engine state/log hooks).
3. **Manifest/dependency/UUID semantics** cannot be validated fully in JS without reimplementing engine rules and risking false rejects; current JS scan is intentionally conservative/safety-focused.
4. **Chromebook memory/performance and real addon behavior** untested.

## Reproducible local checks

```powershell
# Syntax checks
$files = @(); $i=0
Select-String -Path .\index.html -Pattern '<script(?![^>]*application/json)([^>]*)>(.*?)</script>' -AllMatches |
  ForEach-Object { $_.Matches } | ForEach-Object { $i++; $p="tmp-script-$i.js"; Set-Content $p $_.Groups[2].Value; $files += $p }
$files | ForEach-Object { node --check $_ }
node --check .\sw.js

# POC regression (Node + Playwright test environment used in this repo session)
/tmp/er-browser/node_modules/.bin/playwright --version  # if present
node /tmp/er-browser/test-poc-offline.js
```

## Actual result

- Real JS-side import hardening/persistence/UI improvements: **implemented**.
- Broad Bedrock addon engine compatibility (entities/blocks/items/scripts/Molang/in-game activation): **not claimed**; blocked by compiled engine/no source and no in-game verification in this environment.