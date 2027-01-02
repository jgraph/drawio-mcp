import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appServerSections, coreSections } from "../lib/sections.js";
import { judge } from "../lib/report.js";
import { appServer, workerServer } from "../lib/server.js";
import { ready, withCore, withoutHost } from "../lib/viewer.js";

// The app server's part of the check, with stand-ins for the servers and the
// browser that a test can make wrong

// A stand-in for the app server that a test can make wrong: CHANGE is code
// that gets the result of a diagram and the tool's arguments
const SERVER = `
import { createInterface } from "node:readline";

const change = function(payload, args) { CHANGE };

createInterface({ input: process.stdin }).on("line", function(line)
{
  const message = JSON.parse(line);
  const answer = function(result) { console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: result })); };

  if (message.method === "initialize")
  {
    answer({ protocolVersion: message.params.protocolVersion, capabilities: {}, serverInfo: { name: "stand-in", version: "0" } });
  }
  else if (message.method === "tools/call")
  {
    const args = message.params.arguments;
    const from = args.mermaid;
    // As the real one: some text is converted here, the rest by the viewer
    const payload = (from === "gantt") ? { mermaid: from } : { xml: (from != null) ? args.mermaid.replace("flowchart", CONVERTED) : args.xml.replace("edgeVersion=1;", "marked=1;edgeVersion=1;") };

    if (args.routing != null || args.postLayout != null)
    {
      payload.xml = payload.xml.replace("a=1", (args.routing != null) ? "a=1;routed=1" : "a=1;elk=1");
      Object.assign(payload, (args.routing != null) ? { routing: args.routing } : { postLayout: args.postLayout });
    }

    answer({ content: [{ type: "text", text: JSON.stringify(change(payload, args)) }] });
  }
});
`;

// As many as the check needs to open some of them in each of its ways
const CHATS = Array.from({ length: 40 }, function(_, i)
{
  return { name: "recorded:" + i, xml: '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="s" vertex="1" parent="1">' +
    '<mxGeometry x="10" y="' + i + '" width="80" height="40" as="geometry"/></mxCell><mxCell id="e" style="a=1;" edge="1" parent="1" source="s">' +
    '<mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>' };
}).concat({ name: "text:0", source: { mermaid: "flowchart" } });

const EDGE_VERSION = readFileSync(new URL("../../shared/edge-version.js", import.meta.url), "utf-8");

// That of a release which says what is written for each version, the third not as a number
const WITH_V3 = `const marks = ["1", "2", "v3"];

export function createEdgeVersions()
{
  return { marks: marks, versionOf: function(style) { return marks.indexOf(style.slice("edgeVersion=".length)) + 1; },
    take: function(xml) { return { xml: xml.replace(/edgeVersion=[^;"]*;/g, ""), versions: {} }; } };
}
`;

function page(style)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="e" style="' + style + '" edge="1" parent="1">' +
    '<mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>';
}

// Enough for the part of the set that is opened with ELK
const DIAGRAMS = Array.from({ length: 12 }, function(_, i) { return i + 1; }).map(function(i) { return { name: "written:" + i, xml: page("a=1;n=" + i) }; }).concat([
  { name: "text:flowchart", source: { mermaid: "flowchart" } }, { name: "text:gantt", source: { mermaid: "gantt" } }]);

async function verdictOf(t, change, { diagrams = DIAGRAMS, before = "return payload;", converts = true, version = "1.16.3", edgeVersion = EDGE_VERSION } = {})
{
  const root = mkdtempSync(join(tmpdir(), "release-check-test-"));
  const opened = [];

  t.after(function() { rmSync(root, { recursive: true, force: true }); });

  function make(name, code)
  {
    const dir = join(root, name, "mcp-app-server");

    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(root, name, "shared"));
    writeFileSync(join(root, name, "package.json"), '{ "type": "module" }');
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@drawio/mcp-app", version: version, type: "module" }));
    writeFileSync(join(root, name, "shared/edge-version.js"), edgeVersion);

    if (converts)
    {
      mkdirSync(join(root, name, "shared/convert"));
      writeFileSync(join(root, name, "shared/convert/index.js"), "");
    }

    writeFileSync(join(dir, "src/index.js"), SERVER.replace("CONVERTED", function() { return JSON.stringify(page("converted=1")); }).replace("CHANGE", function() { return code; }));

    return dir;
  }

  // A viewer that finishes each diagram: its lines look like no result's
  const finished = function(xml) { return (xml ?? page("")).replace(/ style="[^"]*"/g, ' style="finished=1"'); };
  const viewer = function(run)
  {
    return function() { return { open: async function() { return { close: async function() {} }; }, run: run }; };
  };
  const shown = async function()
  {
    return { close: async function() {},
      routes: viewer(async function(_, job) { return { note: "routed: true", xml: finished(job.xml), drawn: [] }; }),
      chats: viewer(async function(_, job)
      {
        opened.push(job);

        return { note: "laid out: " + (job.payload.postLayout === "elk"), xml: finished(job.payload.xml).replace("finished=1", "finished=1;opened=1"), drawn: [] };
      }) };
  };

  const sideOf = function(dir) { return { ...appServer(dir), page: async function() { return "page"; } }; };
  const dirs = { before: make("before", before), after: make("after", change) };
  const verdict = judge(await appServerSections(root, dirs, diagrams, 4, { before: sideOf(dirs.before), after: sideOf(dirs.after) }, shown));

  return { ...verdict, opened: opened };
}

function folder(t)
{
  const root = mkdtempSync(join(tmpdir(), "release-check-app-"));

  t.after(function() { rmSync(root, { recursive: true, force: true }); });

  for (const dir of ["app/src", "shared/convert"])
  {
    mkdirSync(join(root, dir), { recursive: true });
  }

  writeFileSync(join(root, "app/package.json"), '{ "name": "@drawio/mcp-app", "version": "1.16.3", "type": "module" }');
  writeFileSync(join(root, "shared/package.json"), '{ "type": "module" }');
  writeFileSync(join(root, "shared/edge-version.js"), EDGE_VERSION);
  writeFileSync(join(root, "shared/convert/index.js"), "");

  return root;
}

// create_diagram as the real one answers: a routed diagram says keepRoutes
function server(change = function(payload) { return payload; })
{
  return {
    page: async function() { return "page"; },
    open: async function() { return { close: async function() {} }; },
    run: async function(opened, job)
    {
      return change({ xml: job.xml ?? "<mxGraphModel/>", ...job.options, ...(/libavoidRouting/.test(job.xml) ? { keepRoutes: true } : {}) });
    }
  };
}

// Draws an edge that has routes to keep elsewhere when it isn't told to
function viewers({ elk = true, core = function() { return ""; } } = {})
{
  const drawn = function(side, xml, note, keep) { return { note: note, xml: xml, drawn: [["s", "10,1,80,40", "", core(side, xml, keep === true)]] }; };

  return {
    routes: function(side)
    {
      return { open: async function() { return { close: async function() {} }; }, run: async function(page, job)
      {
        const xml = job.xml.replace('style="', 'style="libavoidRouting=1;');

        return drawn(side, job.keep || !/libavoidRouting/.test(job.xml) ? xml : xml.replace("a=1", "a=2"), "routed: true", job.keep);
      } };
    },
    chats: function(side)
    {
      return { open: async function() { return { close: async function() {} }; }, run: async function(page, job)
      {
        return drawn(side, job.payload.xml, "routed: false, laid out: " + (elk && job.payload.postLayout === "elk"));
      } };
    },
    close: async function() {}
  };
}

async function verdictWith(t, servers, shown)
{
  const app = join(folder(t), "app");

  return judge(await appServerSections(".", { before: app, after: app }, CHATS, 4, servers, async function() { return shown; }));
}

function failing(verdict)
{
  return verdict.sections.filter(function(s)
  {
    return s.different.length + s.failed.length > 0 || s.problem != null;
  }).map(function(s) { return s.title; });
}

test("an app server that leaves the results of the last release passes, whatever it generates itself", async function(t)
{
  assert.deepEqual(failing(await verdictOf(t, "return payload;")), []);
  assert.deepEqual(failing(await verdictOf(t, `return (args.mermaid != null || args.routing != null || args.postLayout != null) ?
    { ...payload, xml: payload.xml?.replace("1", "2") } : payload;`)), []);
});

test("each kind of result is sent to create_diagram again, not only the plain ones", async function(t)
{
  for (const [style, title, count] of [["routed=1", "a routed result, sent again", 12], ["elk=1", "a result laid out with ELK, sent again", 12],
    ["converted=1", "a result converted from text, sent again", 1], ["marked=1", "a result drawn with edgeVersion=1, sent again", 12]])
  {
    const verdict = await verdictOf(t, `return { ...payload, xml: payload.xml?.replace(args.xml?.includes("${style}") ? "${style}" : "none", "moved=1") };`);

    assert.deepEqual(failing(verdict), [title]);
    assert.equal(verdict.different, count, title);
  }
});

test("a result drawn with a version that isn't written as a number is compared too", async function(t)
{
  const verdict = await verdictOf(t, `return { ...payload, xml: payload.xml?.replace(args.xml?.includes("third=1") ? "third=1" : "none", "moved=1") };`,
    { before: `return { ...payload, xml: payload.xml?.replace("edgeVersion=v3;", "third=1;edgeVersion=v3;") };`, edgeVersion: WITH_V3 });

  assert.deepEqual(failing(verdict), ["a result drawn with edgeVersion=v3, sent again"]);
});

test("a result is sent again without edgeVersion, as the viewer hands it on", async function(t)
{
  assert.deepEqual(failing(await verdictOf(t, `return { ...payload, xml: payload.xml?.replace(args.xml?.includes("marked=1;edgeVersion") ? "marked=1" : "none", "moved=1") };`)), []);
});

test("a key that only such a result gets now is opened in the viewer", async function(t)
{
  const verdict = await verdictOf(t, `return args.xml?.includes("converted=1") ? { ...payload, turned: true } : payload;`);

  assert.ok(verdict.opened.some(function(job) { return job.name.startsWith("text:flowchart") && job.payload.turned === true; }));
});

test("a result that the last release can't make is a failure, with ELK too, not left out", async function(t)
{
  const verdict = await verdictOf(t, "return payload;", { before: `if (args.postLayout != null && args.xml.includes("n=3")) { throw new Error("no"); } return payload;` });

  assert.deepEqual(failing(verdict), ["a result laid out with ELK, sent again", "an old chat, opened",
    "an old chat, laid out and opened (ELK)", "a result as its opened chat has it, sent again"]);
});

test("an app server that answers as the last one passes", async function(t)
{
  assert.deepEqual(failing(await verdictWith(t, { before: server(), after: server() }, viewers())), []);
});

test("a layout that runs on neither side doesn't pass, though both draw alike", async function(t)
{
  assert.deepEqual(failing(await verdictWith(t, { before: server(), after: server() }, viewers({ elk: false }))), ["an old chat, laid out and opened (ELK)"]);
});

test("a result that was asked for with ELK and doesn't say so is one that no layout ran for", async function(t)
{
  // one of them, which the others can't stand in for: in the part that is opened (recorded:10) and outside it
  for (const number of [10, 11])
  {
    const forgets = function({ postLayout, ...payload })
    {
      return (postLayout == null || payload.xml.includes(' y="' + number + '"')) ? payload : { ...payload, postLayout: postLayout };
    };
    const verdict = await verdictWith(t, { before: server(forgets), after: server() }, viewers());

    assert.deepEqual(failing(verdict), ["an old chat, laid out and opened (ELK)", "a result as its opened chat has it, sent again"], "recorded:" + number);
    assert.equal(verdict.sections.find(function(s) { return s.title === "an old chat, laid out and opened (ELK)"; }).failed.length, 1, "recorded:" + number);
  }
});

test("whether a routed diagram keeps its routes is what the server says of it", async function(t)
{
  const forgets = function({ keepRoutes, ...payload }) { return payload; };

  assert.deepEqual(failing(await verdictWith(t, { before: server(), after: server(forgets) }, viewers())),
    ["the result for an old diagram with routes", "an old diagram with routes sent again, routed", "a result as its opened chat has it, sent again"]);
  // A key the last release didn't have passes for a result, not for what it does
  assert.deepEqual(failing(await verdictWith(t, { before: server(forgets), after: server() }, viewers())).slice(0, 1),
    ["an old diagram with routes sent again, routed"]);
});

test("a key that only a routed diagram gets when it is sent again is opened in the viewer", async function(t)
{
  const laysOut = function(payload) { return (payload.keepRoutes && payload.postLayout == null) ? { ...payload, postLayout: "elk" } : payload; };

  assert.deepEqual(failing(await verdictWith(t, { before: server(), after: server(laysOut) }, viewers())), ["a result sent again, both opened"]);
});

// Runs src/worker.js of the folder it is started in, as wrangler dev does
const WRANGLER = `import http from "node:http";
import { pathToFileURL } from "node:url";
if (process.argv[2] !== "dev" || process.env.WRANGLER_COMMAND != null) { process.exit(1); }
const worker = (await import(pathToFileURL(process.cwd() + "/src/worker.js").href)).default;
const server = http.createServer(async function(req, res)
{
  let body = "";
  for await (const chunk of req) { body += chunk; }
  const message = JSON.parse(body);
  const session = req.headers["mcp-session-id"];
  if (message.method !== "initialize" && session !== "s1") { res.writeHead(400); res.end("Server not initialized"); return; }
  res.writeHead(message.id == null ? 202 : 200, { "content-type": "text/event-stream", "mcp-session-id": "s1" });
  res.end(message.id == null ? "" : "event: message\\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: message.id, result: worker(message) }) + "\\n\\n");
}).listen(0, "127.0.0.1", function() { console.log("[wrangler:info] Ready on http://127.0.0.1:" + server.address().port); });`;
const WORKER = `export default function(message)
{
  const { method, params } = message;
  if (method === "initialize") { return { protocolVersion: params.protocolVersion }; }
  if (method === "tools/list") { return { tools: [{ name: "other", _meta: { ui: { resourceUri: "ui://b" } } }, { name: "create_diagram", _meta: TOOL }] }; }
  if (method === "resources/list") { return { resources: [{ uri: "https://a/" }, { uri: "ui://a" }] }; }
  if (method === "resources/read") { return { contents: (params.uri === "ui://a") ? [{ uri: params.uri, text: "the page of " + params.uri }] : [] }; }
  const xml = params.arguments.xml ?? "<mxGraphModel/>";
  return { content: [{ type: "text", text: JSON.stringify({ xml: CHANGE, ...(params.arguments.postLayout ? { postLayout: "elk" } : {}),
    ...(/libavoidRouting/.test(xml) ? { keepRoutes: true } : {}), _buildId: String(Math.random()) }) }] };
}`;

test("the hosted server is its Worker: one that answers differently there alone doesn't pass", async function(t)
{
  const root = folder(t);
  const wrangler = join(root, "wrangler.mjs");
  const servers = {};

  writeFileSync(wrangler, WRANGLER);

  for (const [side, change] of [["before", "xml"], ["after", "xml"], ["other", `xml.replace('x="10"', 'x="11"')`]])
  {
    const src = join(root, side, "src");

    mkdirSync(src, { recursive: true });
    writeFileSync(join(root, side, "package.json"), '{ "type": "module" }');
    writeFileSync(join(src, "worker.js"), WORKER.replace("CHANGE", change).replace("TOOL", '{ ui: { resourceUri: "ui://a" } }'));
    servers[side] = await workerServer(join(root, side), wrangler, join(root, "state-" + side));
    t.after(servers[side].close);
  }

  assert.equal(await servers.after.page(), "the page of ui://a");
  assert.deepEqual(failing(await verdictWith(t, { before: servers.before, after: servers.after }, viewers())), []);
  assert.ok(failing(await verdictWith(t, { before: servers.before, after: servers.other }, viewers())).includes("a result, sent again"));
});

test("the page is the one that create_diagram names, where a host looks for it", async function(t)
{
  const root = folder(t);
  const wrangler = join(root, "wrangler.mjs");

  writeFileSync(wrangler, WRANGLER);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), '{ "type": "module" }');

  const pageWith = async function(meta, i)
  {
    writeFileSync(join(root, "src/worker.js"), WORKER.replace("CHANGE", "xml").replace("TOOL", JSON.stringify(meta)));

    const server = await workerServer(root, wrangler, join(root, "state-" + i));

    try
    {
      return await server.page();
    }
    finally
    {
      await server.close();
    }
  };

  // The second name is the one of older hosts
  assert.equal(await pageWith({ ui: { resourceUri: "ui://a" }, "ui/resourceUri": "ui://a" }, 0), "the page of ui://a");

  // ui://a is served and listed all the same
  for (const [i, meta] of [{ ui: { resourceUri: "ui://gone" } }, {}, { ui: { resourceUri: 1 } }, { ui: { resourceUri: "https://a/" } },
    { ui: { resourceUri: "ui://a" }, "ui/resourceUri": "ui://gone" }].entries())
  {
    await assert.rejects(pageWith(meta, i + 1), /page of its viewer/, JSON.stringify(meta));
  }
});

test("a Worker that doesn't start ends the check", async function(t)
{
  const root = folder(t);

  writeFileSync(join(root, "wrangler.mjs"), 'console.error("no such binding"); process.exit(3);');
  await assert.rejects(workerServer(root, join(root, "wrangler.mjs"), join(root, "state")), /ended with 3: no such binding/);
});

test("the port of a Worker is read also where a lot of its log comes at once after it", async function(t)
{
  const root = folder(t);

  writeFileSync(join(root, "wrangler.mjs"), `import http from "node:http";
    const server = http.createServer(function(req, res) { res.end("{}"); });
    server.listen(0, "127.0.0.1", function()
    {
      process.stdout.write("Ready on http://127.0.0.1:" + server.address().port + "\\n" + "a line of the log\\n".repeat(500));
      setTimeout(function() { process.exit(4); }, 1000);
    });`);

  const worker = await workerServer(root, join(root, "wrangler.mjs"), join(root, "state"));

  await worker.close();
});

test("the port of a Worker is read once its line is complete, whatever comes between", async function(t)
{
  const root = folder(t);

  // the line in two parts, with a word of the other stream in between
  writeFileSync(join(root, "wrangler.mjs"), `import http from "node:http";
    const server = http.createServer(function(req, res) { res.setHeader("content-type", "application/json"); req.on("data", function(data)
    {
      const { id, method } = JSON.parse(data);
      res.end(JSON.stringify({ jsonrpc: "2.0", id: id, result: (method === "tools/call") ? { content: [{ type: "text", text: '{"xml":"<a/>"}' }] } : {} }));
    }); });
    server.listen(0, "127.0.0.1", function()
    {
      const port = String(server.address().port);
      process.stdout.write("Ready on http://127.0.0.1:" + port.slice(0, 2));
      setTimeout(function() { process.stderr.write("a warning\\n"); }, 200);
      setTimeout(function() { process.stdout.write(port.slice(2) + "\\n"); }, 400);
    });`);

  const worker = await workerServer(root, join(root, "wrangler.mjs"), join(root, "state"));

  try
  {
    const session = await worker.open();

    assert.match(JSON.stringify(await session.call("create_diagram", {})), /<a\/>/);
  }
  finally
  {
    await worker.close();
  }
});

test("the page that is opened is the served one, without its host and with the core it is given", async function(t)
{
  const app = join(folder(t), "app");
  const sdk = join(app, "node_modules/@modelcontextprotocol/ext-apps");

  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(sdk, "package.json"), '{ "exports": { "./app-with-deps": "./sdk.js" } }');
  writeFileSync(join(sdk, "sdk.js"), "SDK");
  writeFileSync(join(app, "src/shared.js"), 'export function processAppBundle(raw) { return raw + " $& of the app"; }');

  const page = '<script>SDK $& of the app</script><script src="http://127.0.0.1:1/libavoid-js/libavoid-routing.js?v=1"></script>what only the Worker adds';

  assert.match(await withoutHost(page, app), /^<script>var App = .*<\/script>.*what only the Worker adds$/);
  await assert.rejects(withoutHost("<script>another SDK</script>", app), /SDK/);
  assert.match(withCore(page, "/after.js"), /<script src="\/after\.js"><\/script>/);
  assert.throws(function() { withCore("<script></script>", "/after.js"); }, /libavoid-routing/);
});

test("a core that changes only the edges of one released edgeVersion doesn't pass", async function(t)
{
  const root = folder(t);
  const dir = join(root, "tool");
  const shown = function(wrong)
  {
    return { edgeVersions: [1], routes: viewers({ core: function(side, xml, keep) { return (side === "after" && wrong?.(xml, keep)) ? "moved" : ""; } }).routes };
  };

  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{ "name": "@drawio/mcp", "version": "1.15.5", "type": "module" }');
  writeFileSync(join(dir, "src/edge-version.js"), EDGE_VERSION);
  writeFileSync(join(dir, "src/cdn-cache.js"), 'export const ROUTING_CORE = { url: "" }; export const ELK_BUNDLE = { url: "" };');
  // Its core is only a name here, which decides what it saves
  writeFileSync(join(dir, "src/index.js"), `import { writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    import { ROUTING_CORE } from "./cdn-cache.js";
    createInterface({ input: process.stdin }).on("line", function(line)
    {
      const m = JSON.parse(line);
      const args = m.params?.arguments;
      if (args != null)
      {
        const xml = (args.routing != null) ? args.content.replace("a=1", "a=1;libavoidRouting=1") : args.content;
        writeFileSync(args.path, ROUTING_CORE.url === "/wrong.js" ? xml.replace("edgeVersion=1", "edgeVersion=1;b=1") : xml);
      }
      if (m.id != null) { console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "Saved" }] } })); }
    });`);

  const run = async function(core, wrongInViewer)
  {
    return failing(judge(await coreSections(dir, { routing: "/now.js", elk: "/elk.js" }, core, CHATS, 4, join(root, "cache"), shown(wrongInViewer))));
  };

  assert.deepEqual(await run("/next.js"), []);
  assert.deepEqual(await run("/wrong.js"), ["new edges (edgeVersion=1), routed"]);
  assert.deepEqual(await run("/next.js", function(xml, keep) { return !keep && /edgeVersion=1/.test(xml); }), ["a chat with edgeVersion=1, routed by the viewer"]);
  // Routes that a chat already has, which its result says to keep
  assert.deepEqual(await run("/next.js", function(xml, keep) { return keep; }), ["a chat with routes, kept by the viewer", "a chat with routes of edgeVersion=1, kept by the viewer"]);
});

test("what is painted counts to the last digit, and its colors too", function()
{
  const names = ["window", "document", "location", "getComputedStyle"];
  const element = function(html) { return { outerHTML: html, querySelectorAll: function() { return []; }, parentElement: null }; };
  const defs = { "gap-1": "<path d='M 0 0'/>", "gap-7": "<path d='M 0 0'/>", "gap-8": "<path d='M 1 0'/>" };
  const real = names.map(function(name) { return Object.getOwnPropertyDescriptor(globalThis, name); });

  try
  {
    names.forEach(function(name, i)
    {
      Object.defineProperty(globalThis, name, { configurable: true, writable: true,
        value: [globalThis, { readyState: "loading", getElementById: function(id)
        {
          return defs[id] && element('<clipPath id="' + id + '">' + defs[id] + "</clipPath>");
        } }, { href: "http://127.0.0.1:1/after.html#a" },
          function() { return { getPropertyValue: function() { return ""; } }; }][i] });
    });
    ready();

    const drawn = function({ x = 120, end = 7, label = 3, html = '<rect fill="#fff"/>' })
    {
      const state = { cell: { id: "a" }, x: x, y: 0, width: 10, height: 10, absolutePoints: [{ x: end, y: 1 }, null], shape: { node: element(html) },
        text: { boundingBox: { x: label, y: 0, width: 1, height: 1 }, node: element("<text/>") } };

      return JSON.stringify(globalThis.releaseCheckDrawn({ view: { states: { visit: function(visit) { visit("a", state); } } } }));
    };

    assert.equal(drawn({}), drawn({}));

    for (const other of [{ x: 120.004 }, { end: 7.004 }, { label: 3.004 }, { html: '<rect fill="#ffe"/>' }])
    {
      assert.notEqual(drawn(other), drawn({}), JSON.stringify(other));
    }

    // The two sides have pages of their own, whose address is in such a reference
    const gradient = function(page) { return drawn({ html: '<rect fill="url(http://127.0.0.1:1/' + page + '.html#g)"/>' }); };
    const after = gradient("after");

    globalThis.location.href = "http://127.0.0.1:1/before.html";
    assert.equal(gradient("before"), after);

    // An id is only a number that the page counts up; what it stands for counts
    const clip = function(id) { return drawn({ html: '<g clip-path="url(#' + id + ')"/>' }); };

    assert.equal(clip("gap-1"), clip("gap-7"));
    assert.notEqual(clip("gap-1"), clip("gap-8"));
    assert.notEqual(clip("gap-1"), clip("gone"));
  }
  finally
  {
    delete globalThis.releaseCheckDrawn;
    names.forEach(function(name, i) { (real[i] != null) ? Object.defineProperty(globalThis, name, real[i]) : delete globalThis[name]; });
  }
});

test("the diagram that the viewer made of a result is sent again too", async function(t)
{
  const titles = ["the result for an old diagram with routes", "a result as its opened chat has it, sent again"];
  const changed = await verdictOf(t, `return { ...payload, xml: payload.xml?.replace("finished=1", "moved=1") };`);

  assert.deepEqual(failing(changed), titles);
  assert.equal(changed.sections.find(function(s) { return s.title === titles[0]; }).compared, 12);
  assert.equal(changed.sections.find(function(s) { return s.title === titles[1]; }).compared, 5, "one of each way, the one with ELK too, and the two texts");

  // Routed lines stay only while the result says keepRoutes
  const before = `return payload.xml?.includes("finished=1") ? { ...payload, keepRoutes: true } : payload;`;

  assert.deepEqual(failing(await verdictOf(t, before, { before: before })), []);
  assert.deepEqual(failing(await verdictOf(t, "return payload;", { before: before })), titles);
});

test("a diagram as its opened chat has it is opened again where its result has a new key", async function(t)
{
  // The same XML, which only the viewer then lays out
  const verdict = await verdictOf(t, `return args.xml?.includes("opened=1") ? { ...payload, postLayout: "elk" } : payload;`);

  assert.deepEqual(failing(verdict), ["a result sent again, both opened"]);
  assert.equal(verdict.different, 5, "each of those opened chats");
});

test("a label that looks like edgeVersion is sent again as it is", async function(t)
{
  const diagrams = DIAGRAMS.map(function(d) { return (d.xml == null) ? d : { ...d, xml: d.xml.replace(' style="', ' value="edgeVersion=7;" style="') }; });
  const verdict = await verdictOf(t, `return { ...payload, xml: payload.xml?.replace(' value="edgeVersion=7;"', ' value="gone"') };`, { diagrams: diagrams });

  for (const title of ["a result, sent again", "a routed result, sent again", "a result laid out with ELK, sent again", "a result drawn with edgeVersion=1, sent again"])
  {
    assert.ok(failing(verdict).includes(title), title);
  }
});

// Every text is left to the viewer
const LEFT = `return (args.mermaid != null) ? { mermaid: args.mermaid } : payload;`;
const FROM_TEXT = "a result converted from text, sent again";

test("texts are no section of their own where the last release has no converters", async function(t)
{
  const verdict = await verdictOf(t, LEFT, { before: LEFT, converts: false, version: "1.10.0" });

  assert.deepEqual(failing(verdict), []);
  assert.ok(!verdict.sections.some(function(s) { return s.title === FROM_TEXT; }));
  assert.ok(verdict.opened.some(function(job) { return job.name.startsWith("text:flowchart"); }), "the viewer still opens them");
});

test("a last release that can convert texts and converted none fails, as nothing was compared", async function(t)
{
  // As with DRAWIO_CONVERT=off, or when its converters give up on every text
  const verdict = await verdictOf(t, LEFT, { before: LEFT });

  assert.deepEqual(failing(verdict), [FROM_TEXT]);
  assert.equal(verdict.passed, false);
  assert.equal(verdict.sections.find(function(s) { return s.title === FROM_TEXT; }).problem, "nothing was compared");
});

test("a release with converters that lie elsewhere stops the check", async function(t)
{
  for (const version of ["1.11.0", "2.0.0", "next"])
  {
    await assert.rejects(verdictOf(t, LEFT, { before: LEFT, converts: false, version: version }), /does @drawio\/mcp-app .* convert texts\?/);
  }
});

test("a text that the last release can't convert fails", async function(t)
{
  const broken = `if (args.mermaid === "flowchart") { throw new Error("no conversion"); } return payload;`;

  assert.ok(failing(await verdictOf(t, "return payload;", { before: broken })).includes(FROM_TEXT));
});
