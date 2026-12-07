# Bedrock Addon Compatibility Audit / Incremental Fixes

Date: 2026-12-07  
Branch: `main` (incremental fixes committed directly; CI/deployment pending)

## Scope / honesty

This pass combines static engine evidence from the shipped binaries with JS-side importer hardening. It does **not** claim real in-game addon compatibility.

**Hard blocker:** this repo does not contain the Cronus/Minecraft engine source. The game engine is shipped as compiled binaries inside `cronus.pak` (notably `code/cronus_boot.wasm`, decompressed 39,473,499 bytes; `lib/libminecraftpe.so`, decompressed 342,231,392 bytes). `cronus_open_document` is exported by `cronus_boot.wasm`; the Bedrock addon/pack logic is in `libminecraftpe.so`. I can harden the JS bridge and document evidence, but I cannot safely modify compiled engine registration/activation/Molang/Script API behavior from this repo. No feature is marked "supported and verified" without in-game evidence.

## Phase 1: Engine architecture (evidence)

### Entry points / bridge

- JS UI/importer (`index.html`): accepts `.mcaddon/.mcpack/.mcworld/.mctemplate` (drag/drop + file picker), validates/scans archive, persists original archive to OPFS `cronus-imports`, writes archive to Emscripten MEMFS `/tmp/cronus-import/<unique-name>`, then calls:
  - `Module.ccall("cronus_open_document", null, ["string"], [path])`
- `cronus_open_document` is a WASM export of `code/cronus_boot.wasm` (export table contains `cronus_open_document`).
- `cronus_boot.wasm` strings show import queue/shell handling:
  - `[shell] importing %s`
  - `[shell] could not import %s`
  - `[shell] too many files are waiting to be imported, skipped %s`
  - `.mcaddon .mctemplate .mcworld` / `.mcpack` strings present.
- `libminecraftpe.so` (engine) contains real addon/pack/world import symbols/strings (evidence of engine-side capability):
  - `void ExternalContentManager::_importMCAddon(std::shared_ptr<ImportContext>, const Core::Path &, bool, const std::string &)`
  - `ExternalContentManager::_importMCPack(...)`
  - `ExternalContentManager::importContent(...)` (`auto` and `virtual` signatures present)
  - `FileArchiver::_importWorld(...)`
  - `Legacy::WorldImporter::importWorld(...)`
  - `OreUI::WorldTransferFacet::importWorld()`
  - `ContentTracker::_importPack()`
  - source path string: `D:\a\_work\1\s/handheld/src-client/common/client/resources/ExternalContentManager.cpp`
  - pack/world state files: `world_behavior_packs.json`, `world_resource_packs.json`, `world_behavior_pack_history.json`, `world_resource_pack_history.json`, `global_resource_pack_settings.json`
  - pack dirs/labels: `resource_packs/`, `behavior_packs/`, `development_resource_packs`, `resource_pack_download_cache`

### Architecture (actual observed / inferred)

```
File selection (drag/drop or file picker)
  -> JS reads ArrayBuffer (Uint8Array)
  -> JS ZIP scan (EOCD/CD/local header, unsafe paths, ZIP64 locator/record basic support, size caps)
  -> JS manifest.json detection + best-effort manifest parse (type/uuid/version/deps)
  -> JS saves original archive + metadata to OPFS (cronus-imports) [best effort]
  -> JS writes archive to MEMFS /tmp/cronus-import/<unique>.{mcaddon|mcpack|mcworld|mctemplate}
  -> JS calls Module.ccall("cronus_open_document", path)
  -> cronus_boot.wasm shell/import queue (observed strings)
  -> engine ExternalContentManager / FileArchiver / WorldImporter (symbols in libminecraftpe.so)
  -> engine extraction/pack registration/activation/world import (engine-owned, not observable from JS)
  -> gameplay result (NOT verified in this environment)
```

## Phase 2: Evidence-based compatibility matrix

| Area | Status | Evidence / limitation |
|---|---|---|
| File accepted by importer (drag/drop) | **Supported (JS)** | `index.html` import handler accepts `.mcaddon/.mcpack/.mcworld/.mctemplate`. |
| File accepted by importer (file picker) | **Supported (JS)** | `Import addon` button + hidden file input (`#import-file`). |
| Archive handed to engine (`cronus_open_document`) | **Supported (JS path), engine result unknown** | JS calls `ccall("cronus_open_document")`; no success return/status exposed. |
| `.mcaddon` / `.mcpack` / `.mcworld` / `.mctemplate` engine handling | **Supported but unverified (engine symbols present)** | `libminecraftpe.so` contains `ExternalContentManager::_importMCAddon/_importMCPack/importContent`, `FileArchiver::_importWorld`, `WorldImporter::importWorld`; no in-game test run. |
| ZIP safety (path traversal, corrupted CD/EOCD/local header mismatch) | **Partially supported (JS precheck)** | JS rejects unsafe paths, damaged EOCD/CD/local header/name mismatch, out-of-bounds entries. Not a full ZIP security audit. |
| ZIP64 | **Partially supported (JS precheck)** | JS detects ZIP64 locator/record and parses common 0xFFFFFFFF/0xFFFF cases; not exhaustively tested. |
| Decompression bomb / excessive size | **Partially supported (JS guard)** | JS enforces archive/entry size caps (512 MiB archive / 256 MiB entry). Does not control engine extraction memory. |
| Manifest presence detection | **Supported (JS)** | Central-directory scan finds `manifest.json` entries. |
| Manifest parse (UUID/version/type/dependencies) | **Partially supported (JS best-effort)** | JS reads/parses manifest entries (stored/deflate-raw via `DecompressionStream`) and logs UUID/version/module types/dependencies. No schema conformance/engine compatibility validation. |
| Dependency resolution / ordering / activation | **Unknown / engine-owned** | Symbols/state files exist; JS only reports detected dependencies. Not verified in-game. |
| Nested `.mcpack` inside `.mcaddon` | **Partially supported** | JS detects/reports nested package entries; engine `_importMCAddon` exists (likely engine handles). No JS double-extraction. |
| Resource packs (textures/sounds/models/UI) | **Unknown / engine-owned** | Engine has pack systems; no in-game demonstration in this environment. |
| Behavior packs (scripts/functions/loot/recipes/entities/components) | **Unknown / engine-owned** | Engine has pack systems/import symbols; no in-game demonstration. |
| Custom entities/items/blocks/components | **Unknown / engine-owned** | No engine source/hooks; no in-game test. |
| Animations / animation controllers / render controllers / Molang | **Unknown / engine-owned** | No engine source/hooks; no in-game test. |
| Script API | **Unknown / likely engine-dependent** | No Script API bridge in JS; engine internals compiled. Not tested. |
| World imports (`.mcworld`) with attached packs | **Unknown but engine symbols present** | `FileArchiver::_importWorld` / world importer symbols present. Not verified. |
| Templates (`.mctemplate`) | **Unknown but format recognized** | `.mctemplate` accepted by JS and present in engine strings. Not verified. |
| Multiple simultaneously enabled packs | **Unknown** | Engine strings indicate pack management UI/state; no runtime verification. |
| Persistence of original import archive across reload/restart | **Supported (JS/OPFS best-effort)** | Archives + metadata saved in OPFS `cronus-imports`; SHA-256 stored. |
| Re-send saved import after reload/offline | **Partially supported (manual, JS)** | Storage dialog and reimport path verify SHA-256 when available and hand file to engine. No auto-replay. Engine dedupe/activation unknown. |
| Avoid duplicate MEMFS filename collisions | **Supported (JS)** | Unique temp filename (`name-timestamp-rand.ext`) used per handoff. |

## Phase 3: Test addons / fixtures

### Existing / created in this pass (local fixtures)

Created under `/tmp` for JS-side validation:
- `valid.mcpack` - valid ZIP, one `manifest.json` (resource pack) + texture path.
- `unsafe.mcpack` - ZIP containing `../evil.txt` (path traversal).
- `nomanifest.mcaddon` - valid ZIP, no `manifest.json`.
- `corrupt.mcpack` - not a ZIP.
- `dupe.mcaddon` - ZIP containing two manifests with duplicate header UUID (detection/parse case).

### JS scan/parse results (Node)

| Fixture | Result | Notes |
|---|---|---|
| `valid.mcpack` | PASS | Accepted; manifest detected (`manifest.json`); manifest parsed (stored entry) with UUID/version/type. |
| `unsafe.mcpack` | PASS | Rejected: unsafe path `../evil.txt`. |
| `nomanifest.mcaddon` | PASS | Accepted as ZIP; no manifest detected (warning path). |
| `corrupt.mcpack` | PASS | Rejected: missing ZIP directory / too small. |
| `dupe.mcaddon` | PASS | Accepted as ZIP; 2 manifests detected. Duplicate UUID is reported via parsed metadata but not blocked (engine semantics unknown). |

**Not created/run (blocked):** real in-game resource-pack texture change, behavior-pack gameplay change, custom entity/item/block, Molang/animation controller, Script API addon, `.mcworld` with attached packs, multiple enabled packs. These require a running Cronus engine session and in-game observation.

## Phase 4: Importer fixes actually implemented (this pass)

In `index.html` (JS importer):
- Added manifest parsing for `manifest.json` entries (stored or deflate-raw via `DecompressionStream` when available): logs pack name, UUID, version, module types, dependencies.
- Added ZIP64 EOCD locator/record handling for common cases.
- Added local-header validation (signature/name match/bounds checks).
- Added size guards (archive/entry caps) for obvious bomb/oversize cases.
- Added nested package detection (`.mcpack/.mcworld/.mctemplate` inside archives) and reporting.
- Added unique MEMFS handoff filename to avoid collisions.
- Preserved handed-off MEMFS files for the lifetime of the page session. The engine import queue is asynchronous and exposes no completion callback, so deleting an earlier handoff before a later import could race engine pickup. MEMFS is recreated on page reload.
- Added SHA-256 verification when re-sending saved imports (storage dialog and `reimportSaved()` path).
- Made SHA-256 computation tolerant when `crypto.subtle` is unavailable.
- Improved status/log wording to distinguish: scanned/saved/handed to engine vs engine acceptance/activation (unknown).
- **Temp-file lifetime fix (evidence-based):** no longer unlink MEMFS import files after `cronus_open_document`, and no longer clear the import directory before subsequent imports or batch re-send. Boot-wasm strings show queued async import (`[shell] too many files are waiting to be imported, skipped %s`), so a later handoff could otherwise delete an earlier file before the engine consumes it. MEMFS is recreated on page reload. This trades bounded-by-session memory retention for safe async handoff; the engine's actual consumption/completion signal remains unknown.

Still not implemented (engine-owned or needs runtime hooks):
- Actual pack registration/activation result reporting from engine.
- Dependency validation/enforcement beyond reporting detected dependencies.
- Automatic replay of saved imports (intentionally avoided to prevent duplicate side effects).
- Full manifest schema validation.
- Engine extraction/memory behavior changes.

## Phase 5: Engine integration (attempted/possible)

- **Implemented:** no JS double-extraction; JS now provides better diagnostics and safer handoff to existing engine API (`cronus_open_document`).
- **Not possible in this repo:** modify `ExternalContentManager`/world import/pack activation/Script API/Molang/entity registration internals (compiled in `libminecraftpe.so` / wasm package binaries, no source).
- **Risk note:** patching shipped WASM/native engine binaries blindly is high-risk for save corruption/runtime crashes and was not attempted.

## Runtime smoke (local headless Playwright, not Chromebook)

A real local runtime test was attempted with Playwright Chromium (headless) against `http://127.0.0.1:8000/` (COOP/COEP server), importing a minimal valid resource pack (`test-rp.mcpack`, 734 bytes, dirt texture replacement manifest).

Observed:
- Page reached runtime-ready state (`Module.FS`/`Module.ccall` available), `crossOriginIsolated=true`.
- JS importer parsed manifest (`EaglerRock Test RP [resources] uuid=... version=1.0.0`) and saved archive metadata to OPFS.
- Engine shell logged `[shell] importing test-rp-...mcpack` after `cronus_open_document` handoff (confirms engine received/began processing).
- MEMFS temp dir was empty at later probe (engine may have consumed/moved file).

Not proven by this smoke:
- pack extraction, registration, world activation, or visible in-game texture change (no world loaded / no in-game verification).

Fixtures created locally (`/tmp`): `test-rp.mcpack` (dirt texture override RP), `test-bp.mcpack` (data pack with function), `test-bp-simple.mcpack`, `test-combined.mcaddon` (nested RP+BP). Not in-game verified.

## Phase 6: Persistence / offline

- Original import archives are saved to OPFS `cronus-imports` with metadata (`name`, `size`, `sha256`, timestamp, scan summary). Best-effort; failures reported.
- Manual re-send verifies SHA-256 before handing to engine (when hash available).
- No auto-import on startup (avoids duplicate side effects / unknown engine idempotency).
- `/offline-poc/` not modified.
- Real offline/restart/eviction behavior for imported addons on Chromebook: **NOT RUN**.

## Phase 7: Chromebook performance

**NOT RUN on target 4 GB Chromebook.**

Known memory risks (current architecture):
- JS reads selected archive into `ArrayBuffer`/`Uint8Array`.
- Archive is scanned in JS and may be parsed for manifest JSON.
- Archive is written to OPFS (best-effort) and then written to MEMFS for engine handoff.
- Engine extraction/import memory use is unknown (compiled).

Mitigations added: size caps, unique temp file cleanup, no duplicate package-cache work. No in-game memory measurement was possible here.

## Exact blocker for "real addon support" claim

1. No engine source for `ExternalContentManager` / import pipeline internals; only compiled binaries.
2. No in-game automation/observable success signal from `cronus_open_document` (void call, no JS callback/status).
3. No real Chromebook/runtime test session in this environment to prove pack registration/activation/gameplay.

## Reproducible checks (local)

```powershell
# JS syntax checks
$files = @(); $i=0
Select-String -Path .\index.html -Pattern '<script(?![^>]*application/json)([^>]*)>(.*?)</script>' -AllMatches |
  ForEach-Object { $_.Matches } | ForEach-Object { $i++; $p="tmp-script-$i.js"; Set-Content $p $_.Groups[2].Value; $files += $p }
$files | ForEach-Object { node --check $_ }

# POC regression (after offline/PWA changes in this repo)
node /tmp/er-browser/test-poc-offline.js

# Static engine evidence (examples)
python -c "b=open('cronus.pak','rb').read(); print(b'cronus_open_document' in b)" # may be false (symbol is in wasm inside pak)
# Decompress cronus_boot.wasm/libminecraftpe.so with project decoder format, then:
strings -n 6 /tmp/cronus_boot.wasm | grep cronus_open_document
strings -n 6 /tmp/libminecraftpe.so.wasm | grep -E 'ExternalContentManager|_importMCAddon|_importMCPack|importContent|_importWorld'
```

## Result summary (by required success levels)

- **Files accepted by importer:** YES for valid `.mcaddon/.mcpack/.mcworld/.mctemplate` passing JS checks (local syntax/scan fixtures pass).
- **Files successfully extracted:** UNKNOWN (engine-owned).
- **Packs registered by the engine:** UNKNOWN (engine-owned, no status API).
- **Packs activated in a world:** UNKNOWN.
- **Features actually working during gameplay:** NOT DEMONSTRATED.

**This is not complete addon support.**


## Follow-up finding: asynchronous handoff race (2026-12-07)

A code review found that the importer kept the current MEMFS file after calling
`cronus_open_document`, but then deleted every file in `/tmp/cronus-import`
before the *next* import. The boot-wasm queue strings establish that import
processing can be asynchronous. Therefore, importing two files in quick
succession could remove the first file before the engine consumed it. The
saved-import batch path had the same risk if invoked while another handoff was
pending.

Fixed in commit `779e4205403448989aad52518ced060c816bc2b2`: all handed-off files
are retained for the page/runtime session; MEMFS is recreated on page reload.
This fixes the JS-side lifetime race but does not prove extraction, registration,
or activation. Session memory use can grow with the total size of imported
archives, and there is still no engine completion callback exposed to JS.


## Follow-up: ZIP central-directory validation hardening (2026-12-07)

Static review found the scanner trusted several ZIP directory fields too loosely:
- central-directory entries were bounded by the whole archive rather than the declared central-directory region;
- the parser did not verify EOCD comment length or reject multi-disk archives;
- entry counts were unbounded, allowing excessive parsing work;
- ZIP64 per-entry extra fields could be truncated without a clear rejection;
- local-file payloads were not required to end before the central directory.

Fixed in commits:
- `76695db3b63e11bc24142755bc1461bd49a8e552`: enforce EOCD/ZIP64 layout, disk/count consistency, 100,000-entry cap, central-directory bounds, ZIP64 extra-field lengths, and local-data boundaries.
- `147816981e91c1d161f9298ad4e71808b3252944`: explicitly verify ZIP64 entries-on-disk equals total entries.

These are defensive parser checks, not proof that all valid Bedrock archives are accepted. In particular, multi-disk ZIP is intentionally rejected. Browser/Node regression fixtures and real-device import tests still need to run after this change.


## Follow-up: bound retained handoff memory (2026-12-07)

Because the engine import queue is asynchronous and JS has no consumption callback,
the previous race fix retains handed-off MEMFS files until the page reloads. That
avoids deleting files too early, but without a limit repeated imports could grow
the game's MEMFS usage without bound.

Added a 256 MiB cumulative handoff budget per runtime session in
`index.html`:
- The selected File.size is checked before allocating its ArrayBuffer.
- Accepted handoffs reserve their byte count before calling
  `cronus_open_document`.
- Further imports are rejected with a reload instruction after the budget is
  exhausted. Saved archives remain in OPFS and can be re-sent in a fresh session.

Commits:
- `21fa626ae8d693d17bcd390e5629b2b37cbf46cc`
- `d7408116468803865ff5aa673f64ffe7ae4573b4`

This is a safety bound, not a measured optimal memory budget. It intentionally
favors protecting the 4 GiB Chromebook from unbounded MEMFS growth over allowing
unlimited queued imports. The budget is conservative and may need adjustment
after testing representative large worlds/addons on the target device.


## Follow-up: cap manifest decompression while streaming (2026-12-07)

The manifest inspection path previously called `Response(stream).arrayBuffer()`
and checked the 2 MiB manifest limit only *after* full decompression. A malicious
ZIP could lie about its uncompressed size and force a much larger allocation
before the check.

Changed `inflateEntry` to read the decompression stream incrementally, stop and
cancel as soon as the configured output limit is exceeded, and assemble the
result only after it has stayed within the limit. Manifest inspection now passes
a 2 MiB hard output limit. Stored manifests are checked against the same limit.

Commit: `6c97e2d7e9731ef9f06b829c70e304059b97b3e8`.

This only bounds JS-side manifest inspection. It does not constrain the
engine's own archive extraction path, which remains compiled and engine-owned.


## Post-hardening scanner smoke tests (2026-12-07)

Executed the current `scanZipBytes` function extracted from `index.html` in a
JavaScript V8 isolate against synthetic ZIP byte fixtures:

| Fixture | Result |
|---|---|
| Valid one-entry ZIP | Accepted |
| `../evil.txt` path traversal | Rejected |
| Truncated declared central directory | Rejected |
| EOCD comment-length mismatch | Rejected |
| Multi-disk archive | Rejected as unsupported |

All five expected outcomes matched. This is a focused scanner smoke test, not
a comprehensive ZIP conformance suite, browser integration test, decompression
test, or in-game addon test. No Chromebook behavior is claimed.
