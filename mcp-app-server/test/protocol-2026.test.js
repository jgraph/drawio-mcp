import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { spawn } from "node:child_process";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

// MCP 2026-07-28 beside the 2025-era protocol, on all three entries: the
// Worker (its own code, run here with the two modules only its build and
// runtime have replaced), the Node HTTP server and stdio. The new protocol has
// no initialize and no session: each request says what its client can do.

const INDEX_JS = fileURLToPath(new URL("../src/index.js", import.meta.url));
const VERSION = "2026-07-28";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const INFO_KEY = "io.modelcontextprotocol/clientInfo";
const APP_URI = "ui://drawio/mcp-app.html";
const UI = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] } } };

const XML = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  '<mxCell id="a" value="A" style="rounded=1;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell></root></mxGraphModel>';

// --- the Worker ---

const STUBS =
{
  "cloudflare:workers": "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
  "./generated-html.js": "export const html = \"<!DOCTYPE html><title>app</title>\", xmlReference = \"X\", mermaidReference = \"M\"," +
    " shapeIndex = [], faviconBase64 = \"\", buildId = \"test\", drawioBaseUrl = undefined," +
    " semanticTypes = [\"flowchart\"], convertFormats = [\"mermaid\"];",
};

register("data:text/javascript," + encodeURIComponent(
  "const stubs = " + JSON.stringify(STUBS) + ";" +
  "export async function resolve(specifier, context, next)" +
  "{ return Object.hasOwn(stubs, specifier) ?" +
  " { url: \"data:text/javascript,\" + encodeURIComponent(stubs[specifier]), shortCircuit: true } : next(specifier, context); }"));

const { default: worker } = await import("../src/worker.js");

/** The session flags' Durable Object, which only a 2025-era session may reach. */
function workerEnv()
{
  const calls = [];
  const flags = new Set();
  const namespace =
  {
    idFromName: function(name) { return name; },
    get: function(id)
    {
      return {
        markUiResourceRead: async function() { calls.push("mark " + id); flags.add(id); },
        uiResourceRead: async function() { calls.push("read " + id); return flags.has(id); },
      };
    },
  };

  return { calls: calls, env: new Proxy({ DRAWIO_ICON_SERVICE_URL: "off" },
  {
    // whatever the binding is called
    get: function(target, key) { return key in target ? target[key] : (/^MCP/.test(String(key)) ? namespace : undefined); },
  }) };
}

const ctx = { waitUntil: function() {}, passThroughOnException: function() {} };

function workerFetch(env)
{
  return async function(url, init)
  {
    return worker.fetch(new Request(url, init), env, ctx);
  };
}

async function connectWorker(info, capabilities, mode)
{
  const { env, calls } = workerEnv();
  const wire = [];
  const send = workerFetch(env);
  const client = new Client(info, { capabilities: capabilities, versionNegotiation: { mode: mode } });

  await client.connect(new StreamableHTTPClientTransport(new URL("https://worker.test/mcp"),
  {
    fetch: async function(url, init)
    {
      const response = await send(url, init);

      wire.push({ method: init && init.body ? JSON.parse(init.body).method : "", status: response.status,
        session: response.headers.get("mcp-session-id") });

      return response;
    },
  }));

  return { client: client, wire: wire, calls: calls };
}

/** What a client's create_diagram says besides the diagram. */
async function answerText(client)
{
  return (await client.callTool({ name: "create_diagram", arguments: { xml: XML } })).content
    .slice(1).map(function(c) { return c.text; }).join("\n");
}

function envelope(extra)
{
  return Object.assign({ [VERSION_KEY]: VERSION, [CAPABILITIES_KEY]: {}, [INFO_KEY]: { name: "t", version: "1" } }, extra);
}

/** One raw 2026-07-28 request to the Worker. */
async function raw(method, params, headers)
{
  const response = await workerFetch(workerEnv().env)("https://worker.test/mcp",
  {
    method: "POST",
    headers: Object.assign(
    {
      "content-type": "application/json",
      "accept": "application/json, text/event-stream",
      "mcp-protocol-version": VERSION,
      "mcp-method": method,
    }, headers),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: method, params: params }),
  });
  const text = await response.text();

  return { status: response.status, type: response.headers.get("content-type"), text: text,
    json: text.startsWith("{") ? JSON.parse(text) : null };
}

describe("the Worker", function()
{
  test("serves a 2026-07-28 client without initialize, a session or the Durable Object", async function()
  {
    const { client, wire, calls } = await connectWorker({ name: "x", version: "1" }, UI, "auto");

    assert.equal(client.getProtocolEra(), "modern");

    const { tools } = await client.listTools();

    assert.ok(tools.some(function(tool) { return tool.name === "create_diagram"; }));
    assert.equal((await client.callTool({ name: "create_diagram", arguments: { xml: XML } })).isError, undefined);
    assert.match((await client.readResource({ uri: APP_URI })).contents[0].text, /^<!DOCTYPE html>/);
    await client.close();

    assert.deepEqual(wire.map(function(w) { return w.method + " " + w.status + " " + w.session; }),
      ["server/discover 200 null", "tools/list 200 null", "tools/call 200 null", "resources/read 200 null"]);
    assert.deepEqual(calls, []);
  });

  test("still serves a 2025-era client with a session, and lists it the same tools", async function()
  {
    const old = await connectWorker({ name: "x", version: "1" }, UI, "legacy");

    assert.equal(old.client.getProtocolEra(), "legacy");
    assert.equal(old.wire[0].method, "initialize");
    assert.match(old.wire[0].session, /^ui-/);

    const now = await connectWorker({ name: "x", version: "1" }, UI, "auto");

    assert.deepEqual((await old.client.listTools()).tools, (await now.client.listTools()).tools);
    await old.client.close();
    await now.client.close();
  });

  test("reads whether the client shows diagrams", async function()
  {
    const notes = {};

    for (const [name, info, capabilities, era] of [
      ["renders", { name: "claude", version: "1" }, UI, "modern"],
      ["none", { name: "x", version: "1" }, {}, "legacy"],
      ["hidden", { name: "codex-mcp-client", version: "0.0.0" }, UI, "modern"]])
    {
      const { client } = await connectWorker(info, capabilities, "auto");

      assert.equal(client.getProtocolEra(), era, name);
      notes[name] = await answerText(client);
      await client.close();
    }

    assert.doesNotMatch(notes.renders, /app\.diagrams\.net/);
    assert.match(notes.none, /If this client doesn't show the diagram inline[\s\S]*app\.diagrams\.net/);
    assert.match(notes.hidden, /This client doesn't show draw\.io diagrams[\s\S]*app\.diagrams\.net/);
  });

  test("keeps a client that declares no UI on a session, where fetching the app counts", async function()
  {
    const { client, wire, calls } = await connectWorker({ name: "claude-ai", version: "0.1.0" }, {}, "auto");

    assert.deepEqual(wire.slice(0, 2).map(function(w) { return w.method + " " + w.status; }),
      ["server/discover 400", "initialize 200"]);
    assert.match(wire[1].session, /^noui-/);
    assert.match(await answerText(client), /app\.diagrams\.net/);
    await client.readResource({ uri: APP_URI });
    assert.doesNotMatch(await answerText(client), /app\.diagrams\.net/);
    assert.deepEqual(calls.map(function(call) { return call.split(" ")[0]; }), ["read", "mark", "read"]);
    await client.close();
  });

  test("sends only a well-formed server/discover without a UI to a session", async function()
  {
    const discover = async function(params, headers)
    {
      const answer = await raw("server/discover", params, headers);

      return answer.status + " " + (answer.json.error != null ? answer.json.error.message : "discovered");
    };

    for (const capabilities of [{}, { extensions: null }, { extensions: [] }, { extensions: { "io.modelcontextprotocol/ui": "yes" } },
      { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html"] } } }, JSON.parse("{\"__proto__\":" + JSON.stringify(UI) + "}")])
    {
      const answer = await raw("server/discover", { _meta: envelope({ [CAPABILITIES_KEY]: capabilities }) });

      assert.equal(answer.status, 400, JSON.stringify(capabilities));
      assert.match(answer.json.error.message, /not initialized/, JSON.stringify(capabilities));
    }

    assert.equal(await discover({ _meta: envelope({ [CAPABILITIES_KEY]: UI }) }), "200 discovered");

    // The new protocol says what is wrong with these
    for (const meta of [null, "x", {}, { [VERSION_KEY]: VERSION }, envelope({ [CAPABILITIES_KEY]: "ui" }), envelope({ [CAPABILITIES_KEY]: [] })])
    {
      const answer = await discover({ _meta: meta });

      assert.match(answer, /^400 /, JSON.stringify(meta));
      assert.doesNotMatch(answer, /not initialized/, JSON.stringify(meta));
    }
  });

  test("says how long a client may keep the lists and the app", async function()
  {
    const list = (await raw("tools/list", { _meta: envelope() })).json.result;
    const app = (await raw("resources/read", { uri: APP_URI, _meta: envelope() }, { "mcp-name": APP_URI })).json.result;

    assert.deepEqual([list.ttlMs, list.cacheScope], [60 * 60 * 1000, "public"]);
    assert.deepEqual([app.ttlMs, app.cacheScope], [5 * 60 * 1000, "public"]);
  });

  test("ends a subscription at once, since it never announces a change", { timeout: 10000 }, async function()
  {
    const answer = await raw("subscriptions/listen",
      { notifications: { toolsListChanged: true, resourcesListChanged: true }, _meta: envelope() });

    assert.equal(answer.status, 200);
    assert.match(answer.text, /"notifications":\{\}/);
    assert.match(answer.text, /"resultType":"complete"/);
  });

  test("answers a client that accepts only JSON or only an event stream", async function()
  {
    for (const accept of ["application/json", "text/event-stream"])
    {
      assert.equal((await raw("tools/list", { _meta: envelope() }, { accept: accept })).status, 200, accept);
    }
  });

  test("takes a diagram of more than the SDK's 4 MiB, as the 2025-era path does", async function()
  {
    const big = XML.replace('value="A"', 'value="' + "x".repeat(5 * 1024 * 1024) + '"');
    const answer = await raw("tools/call", { name: "create_diagram", arguments: { xml: big }, _meta: envelope() },
      { "mcp-name": "create_diagram" });

    assert.equal(answer.status, 200);
    assert.equal(answer.json.result.isError, undefined);
  });

  test("rejects a malformed envelope with a JSON-RPC error, never a 500", async function()
  {
    const cases =
    [
      ["no envelope", {}],
      ["no params", undefined],
      ["a version it doesn't speak", { _meta: envelope({ [VERSION_KEY]: "2030-01-01" }) }, { "mcp-protocol-version": "2030-01-01" }],
      ["a version that is an object", { _meta: envelope({ [VERSION_KEY]: {} }) }],
      ["no capabilities", { _meta: { [VERSION_KEY]: VERSION, [INFO_KEY]: { name: "t", version: "1" } } }],
      ["capabilities as text", { _meta: envelope({ [CAPABILITIES_KEY]: "ui" }) }],
      ["capabilities as a list", { _meta: envelope({ [CAPABILITIES_KEY]: ["ui"] }) }],
      ["a client name that is an object", { _meta: envelope({ [INFO_KEY]: { name: {}, version: 1 } }) }],
      ["a header naming another method", { _meta: envelope() }, { "mcp-method": "ping" }],
      ["a header naming an older protocol", { _meta: envelope() }, { "mcp-protocol-version": "2025-06-18" }],
    ];

    for (const [name, params, headers] of cases)
    {
      const answer = await raw("tools/list", params, headers);

      assert.equal(answer.status, 400, name + ": " + answer.text.slice(0, 200));
      assert.equal(typeof answer.json.error.code, "number", name);
      assert.ok(answer.json.error.message, name);
    }
  });

  test("reads odd but valid capabilities as a client that shows nothing", async function()
  {
    for (const capabilities of [{ extensions: {} }, { extensions: { "io.modelcontextprotocol/ui": {} } },
      { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [] } } }, JSON.parse("{\"__proto__\":{\"extensions\":{\"io.modelcontextprotocol/ui\":{\"mimeTypes\":[\"" + RESOURCE_MIME_TYPE + "\"]}}}}")])
    {
      const answer = await raw("tools/call",
        { name: "create_diagram", arguments: { xml: XML }, _meta: envelope({ [CAPABILITIES_KEY]: capabilities }) },
        { "mcp-name": "create_diagram" });

      assert.equal(answer.status, 200, answer.text.slice(0, 200));
      assert.match(answer.json.result.content.map(function(c) { return c.text; }).join("\n"), /app\.diagrams\.net/);
    }
  });

  test("lets a browser page send the new protocol's headers", async function()
  {
    const response = await workerFetch(workerEnv().env)("https://worker.test/mcp", { method: "OPTIONS" });

    assert.match(response.headers.get("access-control-allow-headers"), /mcp-method, mcp-name/);
  });
});

// --- src/index.js, started for real ---

function startHttp(env)
{
  return new Promise(function(resolve, reject)
  {
    const child = spawn(process.execPath, [INDEX_JS],
    {
      env: Object.assign({}, process.env, { PORT: "0", LISTEN: "127.0.0.1", AUTH_TOKEN: undefined, AUTH_TOKEN_FILE: undefined,
        ALLOWED_HOSTS: undefined, ALLOWED_ORIGINS: undefined, DRAWIO_ICON_SERVICE_URL: "off" }, env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const timer = setTimeout(function() { child.kill(); reject(new Error("server did not start:\n" + output)); }, 30000);

    function read(chunk)
    {
      output += chunk;
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)/.exec(output);

      if (match != null)
      {
        clearTimeout(timer);
        resolve({ url: match[1], stop: function()
        {
          return new Promise(function(done) { child.once("exit", done); child.kill(); });
        } });
      }
    }

    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", function(code) { clearTimeout(timer); reject(new Error("server exited with " + code + ":\n" + output)); });
  });
}

/** One POST written by hand, since fetch sets the Host header itself. */
function rawPost(url, host, token, message)
{
  const body = JSON.stringify(message);

  return new Promise(function(resolve, reject)
  {
    let answer = "";
    const socket = connect(Number(new URL(url).port), "127.0.0.1", function()
    {
      socket.write(["POST /mcp HTTP/1.1", "Host: " + host, "Authorization: Bearer " + token, "Content-Type: application/json",
        "Accept: application/json, text/event-stream", "Content-Length: " + Buffer.byteLength(body), "Connection: close", "", body].join("\r\n"));
    });

    socket.on("data", function(chunk) { answer += chunk; });
    socket.on("close", function() { resolve(answer); });
    socket.on("error", reject);
  });
}

describe("the Node server", function()
{
  const TOKEN = "protocol-2026-test-0123456789abcdef";
  let server;

  before(async function() { server = await startHttp({ AUTH_TOKEN: TOKEN }); });
  after(async function() { await server.stop(); });

  for (const [mode, era] of [["auto", "modern"], ["legacy", "legacy"]])
  {
    test("serves a " + era + " client that shows diagrams, behind a token", async function()
    {
      const client = new Client({ name: "claude", version: "1" }, { capabilities: UI, versionNegotiation: { mode: mode } });

      await client.connect(new StreamableHTTPClientTransport(new URL(server.url),
        { requestInit: { headers: { Authorization: "Bearer " + TOKEN } } }));
      assert.equal(client.getProtocolEra(), era);

      const result = await client.callTool({ name: "create_diagram", arguments: { xml: XML } });

      assert.doesNotMatch(result.content.map(function(c) { return c.text; }).join("\n"), /app\.diagrams\.net/);

      if (era === "modern")
      {
        // not for a cache shared with callers who don't have the token
        assert.equal((await client.listTools()).cacheScope, "private");
      }

      await client.close();
    });
  }

  test("keeps a client that declares no UI on a session, where fetching the app counts", async function()
  {
    const client = new Client({ name: "claude-ai", version: "0.1.0" }, { capabilities: {}, versionNegotiation: { mode: "auto" } });

    await client.connect(new StreamableHTTPClientTransport(new URL(server.url),
      { requestInit: { headers: { Authorization: "Bearer " + TOKEN } } }));
    assert.equal(client.getProtocolEra(), "legacy");
    assert.match(await answerText(client), /app\.diagrams\.net/);
    await client.readResource({ uri: APP_URI });
    assert.doesNotMatch(await answerText(client), /app\.diagrams\.net/);
    await client.close();
  });

  test("answers a request whose Host header can't be read, and keeps running", { timeout: 60000 }, async function()
  {
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: envelope() } };

    for (const host of ["[", "a b", "x:99999", "%", "user@h", "h/../x", ""])
    {
      for (const message of [initialize, list])
      {
        assert.match(await rawPost(server.url, host, TOKEN, message), /^HTTP\/1\.1 400 /, JSON.stringify(host) + " " + message.method);
      }
    }

    assert.equal((await fetch(new URL("/health", server.url))).status, 200);
  });

  test("asks a 2026-07-28 client for the token too", async function()
  {
    const response = await fetch(server.url,
    {
      method: "POST",
      headers: { "content-type": "application/json", "accept": "application/json, text/event-stream",
        "mcp-protocol-version": VERSION, "mcp-method": "tools/list" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: envelope() } }),
    });

    assert.equal(response.status, 401);
  });
});

describe("stdio", function()
{
  for (const [mode, era] of [["auto", "modern"], ["legacy", "legacy"]])
  {
    test("serves a " + era + " client and reads whether it shows diagrams", async function()
    {
      for (const [capabilities, linked] of [[UI, false], [{}, true]])
      {
        const client = new Client({ name: "claude", version: "1" }, { capabilities: capabilities, versionNegotiation: { mode: mode } });

        await client.connect(new StdioClientTransport({ command: process.execPath, args: [INDEX_JS, "--stdio"],
          env: Object.assign({}, process.env, { DRAWIO_ICON_SERVICE_URL: "off" }), stderr: "ignore" }));
        assert.equal(client.getProtocolEra(), era);

        const result = await client.callTool({ name: "create_diagram", arguments: { xml: XML } });

        assert.equal(/app\.diagrams\.net/.test(result.content.map(function(c) { return c.text; }).join("\n")), linked);
        await client.close();
      }
    });
  }
});
