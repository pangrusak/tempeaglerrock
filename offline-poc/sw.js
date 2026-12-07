/* EaglerRock Chromebook Offline POC service worker.
 *
 * Isolated experiment. It does not touch the production game and does not
 * change the production launcher.
 *
 * The worker deliberately does not trust a cache until every resource in the
 * setup manifest has been fetched, size-checked, and SHA-256 verified. A new
 * cache is staged under a unique name. The previous working cache is deleted
 * only after the new cache is complete and its manifest has been written.
 */

const INDEX_SHA256 = "35ef938dafce0ce77f6fce1e5f8c4cd5b750fa27540484952045d00e56dd9172";
const CACHE_PREFIX = "eaglerock-offline-poc-";
const CACHE_MANIFEST = "./__manifest__";
const SCOPE = self.registration.scope;

const CORE_RESOURCES = [
  { path: "./index.html", type: "text/html; charset=utf-8", size: 48430, verifyHash: true, sha256: INDEX_SHA256 },
  { path: "./probe-worker.js", type: "text/javascript; charset=utf-8", size: 1660, verifyHash: true },
  { path: "./manifest.webmanifest", type: "application/manifest+json", size: 334, verifyHash: true }
];

// Optional real game packages. These are intentionally NOT committed to Git.
// They are only fetched when the POC page explicitly asks for them, and only
// when they are hosted at the repository root on this same origin.
const GAME_PACKAGES = [
  {
    path: "../cronus.pak",
    type: "application/octet-stream",
    size: 142947990,
    sha256: "f4baa76775b8b3d89313eb217530d49522227155e3cc674a9c16ef3cd4b430ce"
  },
  {
    path: "../cronus-extra.pak",
    type: "application/octet-stream",
    size: 79242402,
    sha256: "880faeedc6e56eaf9c4b7256099bba69a4b1bf6890b7e217df250dcdd6676482"
  }
];

const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin"
};

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    await self.clients.claim();
    await announce({ type: "SW_ACTIVATED" });
  })());
});

self.addEventListener("message", (event) => {
  const message = event.data || {};
  if (message.type === "SETUP") {
    event.waitUntil(runSetup(message));
  } else if (message.type === "SKIP_WAITING") {
    event.waitUntil(self.skipWaiting());
  } else if (message.type === "PING") {
    event.waitUntil(announce({ type: "PONG", at: new Date().toISOString() }));
  }
});

async function runSetup(message) {
  const includePackages = !!message.includePackages;
  const force = !!message.force;
  const expectedHashes = message.expectedHashes || {};
  const resources = CORE_RESOURCES.concat(includePackages ? GAME_PACKAGES : []);
  let cacheName = null;

  try {
    const persistence = typeof message.persistence === "string" && message.persistence
      ? message.persistence
      : await ensurePersistence();
    await announce({
      type: "SETUP_PROGRESS",
      phase: "persistent-storage",
      done: 0,
      total: resources.length,
      detail: `persistent storage: ${persistence}`
    });

    if (!force) {
      const existing = await findValidCache(resources, expectedHashes, includePackages);
      if (existing) {
        await announce({
          type: "SETUP_DONE",
          ok: true,
          reused: true,
          cacheName: existing.name,
          persistence,
          resources: existing.verified,
          detail: "existing verified cache reused; no download needed"
        });
        return;
      }
    }

    cacheName = `${CACHE_PREFIX}${Date.now()}`;
    const cache = await caches.open(cacheName);
    const verified = [];

    for (let i = 0; i < resources.length; i++) {
      const resource = resources[i];
      const url = cacheKey(resource.path);
      await announce({
        type: "SETUP_PROGRESS",
        phase: "downloading",
        done: i,
        total: resources.length,
        path: resource.path,
        detail: `downloading ${resource.path}`
      });

      const response = await fetch(url, { cache: "reload", credentials: "same-origin" });
      if (!response.ok) {
        throw new Error(`${resource.path}: HTTP ${response.status}`);
      }

      const declaredSize = Number(response.headers.get("Content-Length") || 0);
      const expectedSize = resource.size || 0;
      const bytes = new Uint8Array(await response.arrayBuffer());

      if (expectedSize && bytes.length !== expectedSize) {
        throw new Error(`${resource.path}: size ${bytes.length}, expected ${expectedSize}`);
      }
      if (declaredSize && bytes.length !== declaredSize) {
        throw new Error(`${resource.path}: body ${bytes.length}, Content-Length ${declaredSize}`);
      }

      const expectedHash = resource.verifyHash === false
        ? null
        : (expectedHashes[resource.path] || resource.sha256 || null);
      if (resource.verifyHash !== false && !expectedHash) {
        throw new Error(`${resource.path}: no expected SHA-256 supplied by the POC page`);
      }
      if (expectedHash) {
        const actual = hex(await crypto.subtle.digest("SHA-256", bytes));
        if (actual !== expectedHash) {
          throw new Error(`${resource.path}: SHA-256 ${actual}, expected ${expectedHash}`);
        }
      }

      // Build fresh headers. Never copy Content-Encoding: arrayBuffer() has
      // already decoded the body, so retaining it would cause double-decoding.
      const cachedHeaders = new Headers();
      cachedHeaders.set("Content-Type", resource.type);
      cachedHeaders.set("Content-Length", String(bytes.length));
      cachedHeaders.set("Accept-Ranges", "bytes");
      cachedHeaders.set("Cross-Origin-Resource-Policy", "same-origin");
      cachedHeaders.set("Cache-Control", "no-store");

      await cache.put(url, new Response(bytes, {
        status: 200,
        statusText: "OK",
        headers: cachedHeaders
      }));

      verified.push({
        path: resource.path,
        size: bytes.length,
        sha256: expectedHash || "not self-verifiable",
        hashVerified: !!expectedHash
      });

      await announce({
        type: "SETUP_PROGRESS",
        phase: "verified",
        done: i + 1,
        total: resources.length,
        path: resource.path,
        detail: `${resource.path}: ${bytes.length} bytes verified`
      });
    }

    await cache.put(
      cacheKey(CACHE_MANIFEST),
      new Response(JSON.stringify({
        created: new Date().toISOString(),
        cacheName,
        persistence,
        includePackages,
        resources: verified
      }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Cache-Control": "no-store"
        }
      })
    );

    // The new cache is complete and its manifest is written. Only now delete
    // the previous working cache.
    const names = await caches.keys();
    await Promise.all(names
      .filter((name) => name.startsWith(CACHE_PREFIX) && name !== cacheName)
      .map((name) => caches.delete(name)));

    await announce({
      type: "SETUP_DONE",
      ok: true,
      reused: false,
      cacheName,
      persistence,
      resources: verified
    });
  } catch (error) {
    if (cacheName) await caches.delete(cacheName);
    await announce({
      type: "SETUP_DONE",
      ok: false,
      error: String(error && error.message || error)
    });
  }
}

async function findValidCache(resources, expectedHashes, includePackages) {
  const names = (await caches.keys())
    .filter((name) => name.startsWith(CACHE_PREFIX))
    .sort()
    .reverse();

  for (const name of names) {
    const cache = await caches.open(name);
    const manifestResponse = await cache.match(cacheKey(CACHE_MANIFEST));
    if (!manifestResponse) continue;

    let manifest;
    try {
      manifest = await manifestResponse.json();
    } catch {
      continue;
    }
    if (!!manifest.includePackages !== includePackages) continue;
    if (!Array.isArray(manifest.resources)) continue;

    const byPath = new Map(manifest.resources.map((entry) => [entry.path, entry]));
    const verified = [];
    let valid = true;

    for (const resource of resources) {
      const entry = byPath.get(resource.path);
      if (!entry) { valid = false; break; }

      const expectedHash = resource.verifyHash === false
        ? null
        : (expectedHashes[resource.path] || resource.sha256 || null);
      if (resource.verifyHash !== false && !expectedHash) { valid = false; break; }
      if (resource.size && entry.size !== resource.size) { valid = false; break; }
      if (expectedHash && entry.sha256 !== expectedHash) { valid = false; break; }

      const cached = await cache.match(cacheKey(resource.path));
      if (!cached) { valid = false; break; }

      const bytes = new Uint8Array(await cached.arrayBuffer());
      if (resource.size && bytes.length !== resource.size) { valid = false; break; }
      if (expectedHash) {
        const actual = hex(await crypto.subtle.digest("SHA-256", bytes));
        if (actual !== expectedHash) { valid = false; break; }
      }

      verified.push({
        path: resource.path,
        size: bytes.length,
        sha256: expectedHash || "not self-verifiable",
        hashVerified: !!expectedHash
      });
    }

    if (valid) return { name, manifest, verified };
  }

  return null;
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (event.request.mode === "navigate") {
    if (isPocNavigation(url)) event.respondWith(serveNavigation(event.request));
    return;
  }

  event.respondWith(serveResource(event.request));
});

function isPocNavigation(url) {
  const scopeUrl = new URL(SCOPE);
  return url.pathname === scopeUrl.pathname ||
    url.pathname === new URL("index.html", SCOPE).pathname;
}

async function serveNavigation(request) {
  const cached = await findCachedResponse(cacheKey("./index.html"));
  let body;
  let status = 200;
  let cacheState = "hit";
  const headers = new Headers();

  if (cached) {
    body = await cached.arrayBuffer();
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Content-Length", String(body.byteLength));
  } else {
    try {
      const response = await fetch(request, { cache: "no-store" });
      body = await response.arrayBuffer();
      status = response.status;
      cacheState = "miss";
      headers.set("Content-Type", response.headers.get("Content-Type") || "text/html; charset=utf-8");
      headers.set("Content-Length", String(body.byteLength));
    } catch (error) {
      const message = `Offline and no verified index.html is cached.\n${String(error && error.message || error)}`;
      return new Response(message, {
        status: 504,
        statusText: "Offline",
        headers: isolationHeaders({
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Length": String(message.length),
          "Cache-Control": "no-store",
          "X-POC-Offline": "1"
        })
      });
    }
  }

  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) {
    headers.set(name, value);
  }
  headers.set("X-POC-Navigation", "hit");
  headers.set("X-POC-Cache", cacheState);
  headers.set("Cache-Control", "no-store");

  return new Response(body, {
    status,
    statusText: status === 200 ? "OK" : "",
    headers
  });
}

async function serveResource(request) {
  const cached = await findCachedResponse(request.url);
  const range = request.headers.get("Range");

  if (cached && range) {
    const size = await cachedSize(cached);
    const parsed = parseSingleRange(range, size);
    if (parsed.ok) {
      return serveRange(cached, parsed);
    }
    if (!parsed.unsupported) {
      const message = `invalid range ${JSON.stringify(range)}`;
      return new Response(message, {
        status: 416,
        statusText: "Range Not Satisfiable",
        headers: isolationHeaders({
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Range": `bytes */${size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(message.length),
          "X-POC-Cache": "hit",
          "X-POC-Range": "416",
          "Cache-Control": "no-store"
        })
      });
    }
    // A multi-range or non-bytes Range is ignored and the full body is
    // returned below. Returning 416 for a syntactically valid multi-range
    // would be wrong; the POC only needs single-range support for the game
    // package loader.
  }

  if (cached) {
    const blob = await cached.blob();
    const headers = new Headers();
    headers.set("Content-Type", cached.headers.get("Content-Type") || "application/octet-stream");
    headers.set("Content-Length", String(blob.size));
    headers.set("Accept-Ranges", "bytes");
    headers.set("X-POC-Cache", "hit");
    headers.set("Cache-Control", "no-store");

    return new Response(blob, {
      status: 200,
      statusText: "OK",
      headers: isolationHeaders(headers)
    });
  }

  try {
    // Return the network response directly. Cloning its body would retain a
    // Content-Encoding header after the body was decoded.
    return await fetch(request);
  } catch (error) {
    const message = `Offline and not in the verified cache: ${request.url}\n${String(error && error.message || error)}`;
    return new Response(message, {
      status: 504,
      statusText: "Offline",
      headers: isolationHeaders({
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": String(message.length),
        "X-POC-Cache": "miss",
        "Cache-Control": "no-store",
        "X-POC-Offline": "1"
      })
    });
  }
}

async function serveRange(cachedResponse, range) {
  const blob = await cachedResponse.clone().blob();
  const size = blob.size;

  const headers = new Headers();
  headers.set("Content-Type", cachedResponse.headers.get("Content-Type") || "application/octet-stream");
  headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  headers.set("Content-Length", String(range.end - range.start + 1));
  headers.set("Accept-Ranges", "bytes");
  headers.set("X-POC-Cache", "hit");
  headers.set("X-POC-Range", "206");
  headers.set("Cache-Control", "no-store");

  return new Response(blob.slice(range.start, range.end + 1), {
    status: 206,
    statusText: "Partial Content",
    headers: isolationHeaders(headers)
  });
}

function parseSingleRange(header, size) {
  const text = String(header).trim();
  if (!/^bytes=/.test(text)) return { ok: false, unsupported: true };

  const match = /^bytes=(\d*)-(\d*)$/.exec(text);
  if (!match) return { ok: false, unsupported: true };
  if (!match[1] && !match[2]) return { ok: false };

  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return { ok: false };
    if (start >= size || start > end) return { ok: false };
    end = Math.min(end, size - 1);
  }
  if (size <= 0 || start < 0 || end >= size || start > end) return { ok: false };
  return { ok: true, start, end };
}

async function findCachedResponse(url) {
  const names = (await caches.keys())
    .filter((name) => name.startsWith(CACHE_PREFIX))
    .sort()
    .reverse();
  for (const name of names) {
    const cache = await caches.open(name);
    const response = await cache.match(url);
    if (response) return response;
  }
  return null;
}

async function cachedSize(response) {
  try {
    return (await response.clone().blob()).size;
  } catch {
    return 0;
  }
}

function isolationHeaders(base) {
  const headers = base instanceof Headers ? base : new Headers(base);
  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) {
    headers.set(name, value);
  }
  return headers;
}

async function ensurePersistence() {
  const storage = navigator.storage;
  if (!storage) return "navigator.storage unavailable in service worker";
  try {
    if (typeof storage.persisted === "function" && await storage.persisted()) {
      return "already granted";
    }
  } catch (error) {
    return `persisted() error: ${String(error && error.message || error)}`;
  }
  if (typeof storage.persist !== "function") {
    return "persist() unavailable in service worker; page should request it";
  }
  try {
    return (await storage.persist()) ? "granted" : "denied";
  } catch (error) {
    return `persist() error: ${String(error && error.message || error)}`;
  }
}

function cacheKey(path) {
  return new URL(path, SCOPE).href;
}

async function announce(message) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
  for (const client of clients) client.postMessage(message);
}

function hex(buffer) {
  return [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
