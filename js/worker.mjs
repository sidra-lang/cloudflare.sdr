// Thin Cloudflare Workers ESM adapter for Sidra `--target wasm-gc` (and `--target js`).
//
// Exports:
// - `createFetchHandler`: synchronous request/response bridge (backwards compatible)
// - `createAsyncFetchHandler`: algebraic-effect (`cloudflare.host.HostIo`) async runtime
//   supporting D1, outbound `fetch`, Worker `env`/secrets, clock, CSPRNG, and WebCrypto.

const enc = new TextEncoder();
const BODYLESS_STATUSES = new Set([204, 205, 304]);
const FORBIDDEN_ENV_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

function bytesToBase64Url(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64UrlToBytes(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) {
    throw new Error("invalid base64url string");
  }
  const rem = s.length % 4;
  if (rem === 1) throw new Error("invalid base64url length");
  const padded = s.replaceAll("-", "+").replaceAll("_", "/") + (rem === 0 ? "" : "=".repeat(4 - rem));
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function ed25519SeedToPkcs8(seed32) {
  const out = new Uint8Array(ED25519_PKCS8_PREFIX.length + seed32.length);
  out.set(ED25519_PKCS8_PREFIX, 0);
  out.set(seed32, ED25519_PKCS8_PREFIX.length);
  return out;
}

function initGlue(wasmModuleOrGlue, maybeGlue) {
  let glue = maybeGlue;
  if (maybeGlue && typeof maybeGlue.instantiateSync === "function") {
    maybeGlue.instantiateSync(wasmModuleOrGlue);
  } else {
    glue = wasmModuleOrGlue;
  }
  return glue;
}

export function createFetchHandler(wasmModuleOrGlue, maybeGlue, handlerName = "cf_fetch") {
  const glue = initGlue(wasmModuleOrGlue, maybeGlue);
  const fn = glue[handlerName];
  if (typeof fn !== "function") {
    throw new Error(`Sidra CF Worker handler '${handlerName}' is not exported`);
  }

  return {
    async fetch(request, _env, _ctx) {
      const url = new URL(request.url);
      const headersObj = Object.fromEntries(request.headers.entries());
      const body =
        request.method === "GET" || request.method === "HEAD"
          ? ""
          : await request.text();
      const wire = fn(
        request.method,
        url.pathname,
        url.search,
        JSON.stringify(headersObj),
        body,
      );
      const res = JSON.parse(wire);
      return new Response(res.body ?? "", {
        status: res.status ?? 200,
        headers: res.headers ?? {},
      });
    },
  };
}

function d1Meta(res) {
  const meta = res && typeof res === "object" && res.meta ? res.meta : {};
  return {
    changes: Number.isFinite(meta.changes) ? Math.trunc(meta.changes) : 0,
    lastRowId: Number.isFinite(meta.last_row_id) ? Math.trunc(meta.last_row_id) : 0,
  };
}

function prepareD1Stmt(db, sql, params) {
  const stmt = db.prepare(sql);
  if (Array.isArray(params) && params.length > 0) {
    return stmt.bind(...params);
  }
  return stmt;
}

async function execHostOp(op, env, fetchImpl) {
  const kind = op && op.op;
  try {
    if (kind === "env_get") {
      const name = String(op.name ?? "");
      if (!env || FORBIDDEN_ENV_KEYS.has(name)) return { ok: true, value: null };
      const val = env[name];
      return { ok: true, value: typeof val === "string" ? val : null };
    }
    if (kind === "now_ms") {
      return { ok: true, value: Date.now() };
    }
    if (kind === "random_bytes") {
      const len = Math.max(0, Math.min(4096, Math.trunc(Number(op.len ?? 16))));
      const buf = new Uint8Array(len);
      crypto.getRandomValues(buf);
      return { ok: true, value: bytesToBase64Url(buf) };
    }
    if (kind === "b64url_encode_utf8") {
      return { ok: true, value: bytesToBase64Url(enc.encode(String(op.data ?? ""))) };
    }
    if (kind === "d1_first" || kind === "d1_all" || kind === "d1_run" || kind === "d1_batch") {
      const binding = String(op.binding ?? "DB");
      if (!env || FORBIDDEN_ENV_KEYS.has(binding)) {
        return { ok: false, error: `D1 binding '${binding}' not found` };
      }
      const db = env[binding];
      if (!db || typeof db.prepare !== "function") {
        return { ok: false, error: `D1 binding '${binding}' is not a D1Database` };
      }
      if (kind === "d1_first") {
        const stmt = prepareD1Stmt(db, String(op.sql ?? ""), op.params);
        const row = await stmt.first();
        return { ok: true, value: row === undefined ? null : row };
      }
      if (kind === "d1_all") {
        const stmt = prepareD1Stmt(db, String(op.sql ?? ""), op.params);
        const res = await stmt.all();
        return { ok: true, value: Array.isArray(res?.results) ? res.results : [] };
      }
      if (kind === "d1_run") {
        const stmt = prepareD1Stmt(db, String(op.sql ?? ""), op.params);
        const res = await stmt.run();
        return { ok: true, value: d1Meta(res) };
      }
      const stmts = Array.isArray(op.stmts)
        ? op.stmts.map((s) => prepareD1Stmt(db, String(s.sql ?? ""), s.params))
        : [];
      const results = await db.batch(stmts);
      return { ok: true, value: results.map(d1Meta) };
    }
    if (kind === "fetch") {
      const url = String(op.url ?? "");
      if (!url.startsWith("https://") && !url.startsWith("http://")) {
        return { ok: false, error: "unsupported fetch URL scheme" };
      }
      const method = String(op.method ?? "GET").toUpperCase();
      const headers = new Headers();
      if (Array.isArray(op.headers)) {
        for (const pair of op.headers) {
          if (Array.isArray(pair) && pair.length >= 2) {
            headers.append(String(pair[0]), String(pair[1]));
          }
        }
      }
      const init = { method, headers };
      if (method !== "GET" && method !== "HEAD" && typeof op.body === "string" && op.body.length > 0) {
        init.body = op.body;
      }
      const resp = await fetchImpl(url, init);
      const text = await resp.text();
      return {
        ok: true,
        value: {
          status: resp.status,
          headers: Array.from(resp.headers.entries()),
          body: text,
        },
      };
    }
    if (kind === "crypto_sha256") {
      const digest = await crypto.subtle.digest("SHA-256", enc.encode(String(op.data ?? "")));
      return { ok: true, value: bytesToBase64Url(digest) };
    }
    if (kind === "crypto_sha256_bytes") {
      const raw = base64UrlToBytes(String(op.dataB64 ?? ""));
      const digest = await crypto.subtle.digest("SHA-256", raw);
      return { ok: true, value: bytesToBase64Url(digest) };
    }
    if (kind === "crypto_hmac_sign") {
      const key = await crypto.subtle.importKey(
        "raw",
        enc.encode(String(op.secret ?? "")),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sig = await crypto.subtle.sign("HMAC", key, enc.encode(String(op.data ?? "")));
      return { ok: true, value: bytesToBase64Url(sig) };
    }
    if (kind === "crypto_hmac_verify") {
      const sigBytes = base64UrlToBytes(String(op.sigB64 ?? ""));
      const key = await crypto.subtle.importKey(
        "raw",
        enc.encode(String(op.secret ?? "")),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
      );
      const valid = await crypto.subtle.verify("HMAC", key, sigBytes, enc.encode(String(op.data ?? "")));
      return { ok: true, value: valid };
    }
    if (kind === "crypto_ed25519_verify") {
      const pk = base64UrlToBytes(String(op.pubKeyB64 ?? ""));
      const sig = base64UrlToBytes(String(op.sigB64 ?? ""));
      if (pk.length !== 32 || sig.length !== 64) {
        return { ok: true, value: false };
      }
      const key = await crypto.subtle.importKey("raw", pk, "Ed25519", false, ["verify"]);
      const valid = await crypto.subtle.verify("Ed25519", key, sig, enc.encode(String(op.data ?? "")));
      return { ok: true, value: valid };
    }
    if (kind === "crypto_ed25519_sign") {
      const seed = base64UrlToBytes(String(op.seedB64 ?? ""));
      if (seed.length !== 32) {
        return { ok: false, error: "Ed25519 seed must be 32 bytes" };
      }
      const key = await crypto.subtle.importKey("pkcs8", ed25519SeedToPkcs8(seed), "Ed25519", false, ["sign"]);
      const sig = await crypto.subtle.sign("Ed25519", key, enc.encode(String(op.data ?? "")));
      return { ok: true, value: bytesToBase64Url(sig) };
    }
    return { ok: false, error: `unknown host op: ${String(kind)}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function createAsyncFetchHandler(wasmModuleOrGlue, maybeGlue, options = {}) {
  const glue = initGlue(wasmModuleOrGlue, maybeGlue);
  const startName = options.startName ?? "cf_start";
  const resumeName = options.resumeName ?? "cf_resume";
  const cancelName = options.cancelName ?? "cf_cancel";
  const stepLimit = options.stepLimit ?? 1000;
  const fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));

  const startFn = glue[startName];
  const resumeFn = glue[resumeName];
  const cancelFn = typeof glue[cancelName] === "function" ? glue[cancelName] : null;
  if (typeof startFn !== "function" || typeof resumeFn !== "function") {
    throw new Error(`Sidra async CF Worker exports '${startName}' / '${resumeName}' are missing`);
  }

  return {
    async fetch(request, env, _ctx) {
      const url = new URL(request.url);
      const headersObj = Object.fromEntries(request.headers.entries());
      const body =
        request.method === "GET" || request.method === "HEAD"
          ? ""
          : await request.text();

      let step = JSON.parse(
        startFn(request.method, url.pathname, url.search, JSON.stringify(headersObj), body),
      );
      let activeStepId = step.done ? null : BigInt(step.stepId);
      let steps = 0;

      try {
        while (!step.done) {
          if (++steps > stepLimit) {
            throw new Error(`Sidra async CF Worker exceeded stepLimit (${stepLimit})`);
          }
          const result = await execHostOp(step.op, env, fetchImpl);
          const next = JSON.parse(resumeFn(activeStepId, JSON.stringify(result)));
          activeStepId = next.done ? null : BigInt(next.stepId);
          step = next;
        }
      } catch (err) {
        if (activeStepId !== null && cancelFn) {
          try {
            cancelFn(activeStepId);
          } catch {}
        }
        throw err;
      }

      if (step.error) {
        throw new Error(`Sidra async CF Worker runtime error: ${step.error}`);
      }
      const res = step.response ?? {};
      const status = res.status ?? 200;
      const headers = new Headers();
      if (Array.isArray(res.headers)) {
        for (const pair of res.headers) {
          if (Array.isArray(pair) && pair.length >= 2) {
            headers.append(String(pair[0]), String(pair[1]));
          }
        }
      } else if (res.headers && typeof res.headers === "object") {
        for (const [k, v] of Object.entries(res.headers)) {
          headers.append(k, String(v));
        }
      }
      if (BODYLESS_STATUSES.has(status) || request.method === "HEAD") {
        return new Response(null, { status, headers });
      }
      return new Response(res.body ?? "", { status, headers });
    },
  };
}
