# cloudflare.sdr

Unofficial [Sidra](https://github.com/sidra-lang/sidra.sdr) bindings and runtime adapters for Cloudflare services.

> **Disclaimer**: This is an unofficial community package and is not affiliated with, sponsored by, or endorsed by Cloudflare, Inc.

## Modules

- `cloudflare.worker` (re-exported by `cloudflare`): HTTP `Method`, `Request`, `Response`, response builders (`text`, `ok`, `json`, `html`, `redirect`, `notFound`, `noContent`, `withHeader`, `withSetCookie`), `urlEncode`/`urlDecode`, `reqQueryParam`, `reqHeader` (case-insensitive, supports object and ordered pair array JSON), `reqCookie`, `reqBearerToken`, `jsonStr`, `encodeWireResponse`, `encodeAsyncWireResponse`, and `dispatchFetch` for `--target wasm-gc` and `--target js`.
- `cloudflare.host` (re-exported by `cloudflare`): Layer-3 algebraic effect `HostIo` coroutine bridge (`startAsyncFetch`, `resumeAsyncFetch`, `cancelAsyncFetch`) providing direct-style `envGet`, `nowMs`/`nowSec`, `randomBytesB64Url`, D1 SQL (`d1First`, `d1All`, `d1Run`, `d1Batch`, `dbFirst`, `dbAll`, `dbRun`), outbound `httpFetch`, and WebCrypto (`cryptoSha256B64Url`, `cryptoSha256BytesB64Url`, `cryptoHmacSha256B64Url`, `cryptoHmacSha256VerifyB64Url`, `cryptoEd25519VerifyB64Url`, `cryptoEd25519SignB64Url`, `cryptoB64UrlEncodeUtf8`), plus pure-Sidra `constantTimeStrEq`.
- `js/worker.mjs`: Thin Cloudflare Workers ESM adapter exporting `createFetchHandler(wasmMod, glue)` (sync) and `createAsyncFetchHandler(wasmMod, glue, options)` (async `HostIo` runtime with D1, `fetch`, `env`, CSPRNG, WebCrypto, lossless multi-`Set-Cookie` headers, and `204`/`205`/`304`/`HEAD` null bodies).

## Quick Start (`--target wasm-gc`)

1. Add `cloudflare` to `sidra.toml`:

```toml
name = "my_worker"
version = "0.1.0"

[deps]
cloudflare = { git = "https://github.com/sidra-lang/cloudflare.sdr", version = "0.1.0" }

[target.wasm-gc]
exports = ["cf_fetch"]
owns_main = true
```

2. Write your handler in `src/main.sdr`:

```sidra
use cloudflare.worker.{Request, Response, Get, ok, notFound, dispatchFetch}

def handle(req: Request): Response = match (req.reqMethod, req.reqPath) {
    (Get, "/") -> ok("Hello from Sidra WasmGC!"),
    _ -> notFound("Not found"),
}

pub def cf_fetch(method: String, path: String, query: String, headersJson: String, body: String): String =
    dispatchFetch(method, path, query, headersJson, body, handle)
```

3. Wire the Cloudflare Workers entrypoint in `src/worker.mjs`:

```js
import wasmMod from "../build/my_worker.wasm";
import * as glue from "../build/my_worker.mjs";
import { createFetchHandler } from "./cf_worker_adapter.mjs"; // copy or import js/worker.mjs

export default createFetchHandler(wasmMod, glue);
```

4. Build and deploy:

```sh
sidra build --target wasm-gc
npx wrangler deploy
```

See [`examples/hello-worker`](examples/hello-worker) for a complete runnable project.

## Verification

```sh
sidra check
sidra doc cloudflare
sidra test
```
