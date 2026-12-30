# libavoid Vendor (tool server)

Obstacle-avoiding orthogonal **edge routing** for the `routing: "libavoid"`
option on `open_drawio_xml`. Vendored from [`libavoid-js`](https://github.com/Aksem/libavoid-js).

Unlike the app server (which loads the pure-JS *browser* bundle from the
viewer.diagrams.net CDN into a sandboxed iframe), the tool server runs in
plain Node, so we vendor the **node build** and let it read the wasm from
disk — no patching, no base64.

Artifacts:

- `libavoid-node.mjs` — the Node ESM build (`libavoid-js` `dist/index-node.mjs`).
  Exposes `AvoidLib.load(wasmPath)` / `AvoidLib.getInstance()`. It reads the
  wasm via `fs.readFileSync` (no fetch).
- `libavoid.wasm` — the Emscripten binary (~492 KB). Loaded by path:
  `await AvoidLib.load(join(__dirname, "vendor/libavoid/libavoid.wasm"))`.
- `libavoid-routing.js` — the shared routing core (`globalThis.AvoidRouting`:
  `computeRoutes` incl. fixed-connection-point pins, jetty checkpoints, and
  dangling-end free-point routing, plus the pure geometry helpers).
  **Verbatim copy** — the
  canonical source is `drawio-dev src/main/webapp/js/libavoid-js/
  libavoid-routing.js` (the same artifact the draw.io editor bundles and the
  app server loads from the CDN); copy it over when it changes there. At
  runtime `libavoid-pass.js` loads the CURRENT core through an
  ETag-revalidated per-user disk cache (`src/cdn-cache.js`, primed
  by npm postinstall, revalidated against
  `https://viewer.diagrams.net/js/libavoid-js/libavoid-routing.js` once per
  process — a 304 unless a draw.io release changed it), so routing fixes
  ship here automatically. This copy is the last fallback — CDN unreachable
  with a cold cache, path not yet in a release, or the source failing the
  sanity check.
- `libavoid.d.ts` — TypeScript typings.
- `LICENSE` — libavoid-js is LGPL-2.1-or-later.

## Usage

```js
import { AvoidLib } from "./vendor/libavoid/libavoid-node.mjs";
// Plain browser script that assigns globalThis.AvoidRouting — a script
// without import/export is valid ESM, so import it for its side effect:
await import("./vendor/libavoid/libavoid-routing.js");
await AvoidLib.load(join(__dirname, "vendor", "libavoid", "libavoid.wasm"));
const Avoid = AvoidLib.getInstance();
const routes = globalThis.AvoidRouting.computeRoutes(Avoid, vertices, edges); // edgeId -> waypoints
```

## Versioning

Vendored from `libavoid-js@0.5.0-beta.5`.

## Refreshing

```sh
npm pack libavoid-js && tar -xzf libavoid-js-*.tgz
cp package/dist/index-node.mjs  vendor/libavoid/libavoid-node.mjs
cp package/dist/libavoid.wasm   vendor/libavoid/libavoid.wasm
cp package/dist/index-node.d.ts vendor/libavoid/libavoid.d.ts
cp package/LICENSE              vendor/libavoid/LICENSE
```

`libavoid-routing.js` is NOT part of the upstream package — refresh it from
drawio-dev (`cp ../drawio-dev/src/main/webapp/js/libavoid-js/libavoid-routing.js
vendor/libavoid/`).

**An update never changes a diagram that was output** (the repository's
`AGENTS.md`, "Diagrams that were output keep their drawing"): the app server's
viewer routes old chats with this core each time they are opened. What is new in the core has to be
behind an option of `computeRoutes` that is off by default; the passes here
switch it on only for edges with a new number of `edgeVersion`. So before the
copy is committed, run with the new core:

```sh
# in mcp-tool-server/, with the new libavoid-routing.js copied over
node --test test/existing-diagrams.test.js test/libavoid-pass.test.js
# in mcp-app-server/, needs Chrome, Edge or Chromium and the network
LIBAVOID_PATH=<drawio-dev>/src/main/webapp/js/libavoid-js \
  node --test test/existing-diagrams-browser.test.js
```

The recorded diagrams are few, so also compare the core that is on the CDN now
with the new one over the 1,299 diagrams of the fixed set, 579 of them real:

```sh
# in the repository's root, after npm ci in mcp-app-server/, with the whole git
# history and Chrome; exits with 0 only without a difference in either server,
# for edges without an edgeVersion and with each released one
node release-check/check.mjs core <drawio-dev>/src/main/webapp/js/libavoid-js/libavoid-routing.js
```

If one differs, don't take the core over and don't record the fixture again: the change needs an option
in drawio-dev first, before the draw.io release that ships it, since both
servers load the released core from the CDN without a release here. Without
`LIBAVOID_PATH` the browser test checks the core that is on the CDN.

This copy is the one `@drawio/mcp` 1.15.3 shipped. The core of drawio-dev
`c2ea522660` (23 December 2026) is not taken over: it routes a page with more
than 50 lines in another way (`maxUnifyingEdges`), which moved lines in 17 of
1,299 diagrams compared, all of them draw.io templates and examples. Generated
diagrams don't show it unless they are that large, so compare real ones too; the
recorded "more than 50 lines" is one of them, reduced to plain boxes. The core
on the CDN has that change, so this holds for where the CDN can't be reached.

The checks for numbers that aren't finite or are out of range are in
`src/libavoid-pass.js`, the time limit in `src/libavoid-time-limit.js`, so that
this copy stays verbatim.
