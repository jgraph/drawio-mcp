import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { buildHtml } from "../src/shared.js";
import { ROUTER_FILES, VIEWER_FILE, downloadFailure, startMirror } from "../test-support/viewer-mirror.js";
import { drawn } from "../../mcp-tool-server/test/fixtures/drawn.js";

// The viewer routes a diagram anew each time a chat is opened, so a chat from
// before a change to the routing shows it at once. This draws the recorded
// diagrams (mcp-tool-server/test/existing-diagrams.test.js says what they are
// and what to do when one of these tests fails) in the app's HTML with the
// real viewer and router in a headless Chrome, Edge or Chromium, and compares
// them with what the viewer of 12 December 2026 drew. The one with names
// outside its shapes is left out, as their size depends on the fonts.
//
// Needs a browser and the network (the viewer comes from viewer.diagrams.net,
// through the local mirror of test-support/viewer-mirror.js), and is skipped
// without them or with DRAWIO_TEST_BROWSER=off. The routing core is the
// one of the last draw.io release; LIBAVOID_PATH=<drawio-dev's
// src/main/webapp/js/libavoid-js> checks another before its release.

const require = createRequire(import.meta.url);
const browserTools = require("../../plugins/claude-code/skills/drawio/scripts/mermaid-to-drawio.js");
const fixture = JSON.parse(readFileSync(new URL("../../mcp-tool-server/test/fixtures/existing-diagrams.json", import.meta.url), "utf-8"));
const DIAGRAMS = fixture.diagrams.filter(function(d) { return d.viewer != null; });

const APP_STUB = "var App = function() { this.tools = {}; };" +
  "App.prototype.connect = function() { return Promise.resolve(); };" +
  "App.prototype.getHostContext = function() { return { displayMode: 'inline', containerDimensions: { maxHeight: 6000 } }; };" +
  "App.prototype.getHostCapabilities = function() { return { updateModelContext: { text: {} } }; };" +
  "App.prototype.getHostVersion = function() { return null; };" +
  "App.prototype.sendSizeChanged = function() { return Promise.resolve(); };" +
  "App.prototype.requestDisplayMode = function(p) { return Promise.resolve({ mode: p.mode }); };" +
  "App.prototype.registerTool = function(name, config, cb) { this.tools[name] = { config: config, cb: cb }; };" +
  "App.prototype.updateModelContext = function() { return Promise.resolve(); };";

// Runs in the page: whether it has what it loads from the network, the viewer
// and the router, and whether the app's own script has started
function state()
{
  return { complete: document.readyState === "complete",
    network: typeof Graph !== "undefined" && window.__libavoidReady != null,
    app: typeof routeWithLibavoid === "function" && window.app != null && typeof app.ontoolresult === "function" };
}

// What a page that didn't get ready in time means: without the network the
// tests are skipped, an app that doesn't start in a loaded page fails them.
function notReady(seen)
{
  if (seen != null && seen.complete && seen.network)
  {
    throw new Error("the app didn't start, though the viewer and the router are loaded");
  }

  return { skip: "the viewer could not be loaded" };
}

// Runs in the page: a diagram in a graph of its own, routed as the app does
function route(arg)
{
  var xml = (typeof arg === "string") ? arg : arg.xml;

  return window.__libavoidReady.then(function(Avoid)
  {
    var div = document.createElement("div");
    div.style.cssText = "position:absolute;left:-9999px;width:800px;height:600px;";
    document.body.appendChild(div);

    var graph = new Graph(div);
    var taken = createEdgeVersions().take(xml);
    var node = mxUtils.parseXml(taken.xml).documentElement;
    new mxCodec(node.ownerDocument).decode(node, graph.getModel());
    graph.view.validate();
    routeWithLibavoid(graph, Avoid, { versions: taken.versions, keep: arg.keep === true });
    div.parentNode.removeChild(div);

    return mxUtils.getXml(new mxCodec().encode(graph.getModel()));
  });
}

// Runs in the page: a tool result as the host hands it over when its chat is
// opened, drawn and routed by the app itself
function show(result)
{
  return new Promise(function(resolve)
  {
    var start = Date.now();

    app.ontoolinput({ arguments: { xml: result.xml, routing: result.routing } });
    app.ontoolresult({ content: [{ type: "text", text: JSON.stringify(result) }] });

    (function poll()
    {
      if (routingApplied || Date.now() - start > 45000)
      {
        resolve((routingApplied) ? serializeGraphXml(streamGraph) : null);
        return;
      }

      setTimeout(poll, 100);
    })();
  });
}

async function openPage(cdp, url)
{
  const target = await cdp.send("Target.createTarget", { url: "about:blank" });
  const session = (await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 900, height: 900, deviceScaleFactor: 1, mobile: false }, session);
  await cdp.send("Page.navigate", { url: url }, session);

  return async function(fn, arg)
  {
    const res = await cdp.send("Runtime.evaluate", { expression: "(" + fn.toString() + ")(" + JSON.stringify(arg) + ")",
      awaitPromise: true, returnByValue: true }, session);

    if (res.exceptionDetails != null)
    {
      const ex = res.exceptionDetails.exception;
      throw new Error((ex != null && ex.description) || res.exceptionDetails.text);
    }

    return res.result.value;
  };
}

let evaluate = null;
let url = null;
let skip = null;
let cdp = null;
let server = null;
let mirror = null;

// Waits for the app in a page: null, or why the tests are skipped
async function loaded(page)
{
  let seen = null;

  for (let i = 0; i < 300; i++)
  {
    try
    {
      seen = await page(state);

      if (seen.network && seen.app)
      {
        return null;
      }
    }
    catch (e)
    {
      // The page navigated while it was asked
    }

    await new Promise(function(resolve) { setTimeout(resolve, 100); });
  }

  return notReady(seen).skip;
}

// Each chat in a page of its own, as the app keeps drawing into its diagram
async function open(result)
{
  const page = await openPage(cdp, url);

  assert.equal(await loaded(page), null);

  return page(show, result);
}

before(async function()
{
  if (/^(off|0|false|none)$/i.test(process.env.DRAWIO_TEST_BROWSER || ""))
  {
    skip = "DRAWIO_TEST_BROWSER is off";
    return;
  }

  const browser = browserTools.findBrowser();

  if (browser == null)
  {
    skip = "no Chrome, Edge or Chromium found (set CHROME_PATH)";
    return;
  }

  const core = process.env.LIBAVOID_PATH;
  const html = buildHtml(APP_STUB, "", null, (core == null) ? {} : { libavoidJs: readFileSync(join(core, "libavoid.min.js"), "utf-8") +
    "\n" + readFileSync(join(core, "libavoid-routing.js"), "utf-8") });
  mirror = await startMirror();
  let viewer;

  try
  {
    viewer = await mirror.localize(html, (core == null) ? [VIEWER_FILE, ROUTER_FILES] : [VIEWER_FILE]);
  }
  catch (e)
  {
    skip = "the viewer could not be loaded: " + downloadFailure(e);
    return;
  }

  server = http.createServer(function(req, res)
  {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(viewer);
  });

  await new Promise(function(resolve) { server.listen(0, "127.0.0.1", resolve); });

  url = "http://127.0.0.1:" + server.address().port + "/viewer.html";
  cdp = browserTools.launch(browser);

  try
  {
    evaluate = await openPage(cdp, url);
  }
  catch (e)
  {
    if (e.code !== "NO_SANDBOX")
    {
      throw e;
    }

    await cdp.close();
    cdp = browserTools.launch(browser, ["--no-sandbox"]);
    evaluate = await openPage(cdp, url);
  }

  skip = await loaded(evaluate);
});

after(async function()
{
  if (cdp != null)
  {
    await cdp.close();
  }

  if (server != null)
  {
    server.close();
  }

  if (mirror != null)
  {
    await mirror.close();
  }
});

// A test in the browser, skipped where there is none
function inBrowser(name, fn)
{
  test(name, async function(t)
  {
    if (skip != null)
    {
      t.skip(skip);
      return;
    }

    await fn();
  });
}

function named(name)
{
  return DIAGRAMS.find(function(d) { return d.name === name; });
}

// Edges as a model writes them today, or wrote them with an earlier version
function marked(xml, version)
{
  return xml.replace(/edgeStyle=orthogonalEdgeStyle;/g, "edgeStyle=orthogonalEdgeStyle;edgeVersion=" + (version || "v3") + ";");
}

DIAGRAMS.forEach(function(d)
{
  inBrowser("the viewer gives an existing diagram the routes it had: " + d.name, async function()
  {
    assert.deepEqual(drawn(await evaluate(route, d.xml)), d.viewer);
    assert.deepEqual(drawn(await evaluate(route, marked(d.xml, 1))), d.version1.viewer, "with edgeVersion=1");
    assert.deepEqual(drawn(await evaluate(route, marked(d.xml, 2))), d.version2.viewer, "with edgeVersion=2");
    assert.deepEqual(drawn(await evaluate(route, marked(d.xml))), d.version2.viewer, "version 3 is only for the servers");
  });
});

inBrowser("the same diagrams drawn today get the new rules", async function()
{
  let changed = 0;

  for (const d of DIAGRAMS)
  {
    changed += (drawn(await evaluate(route, marked(d.xml))).join() !== d.viewer.join()) ? 1 : 0;
  }

  assert.ok(changed >= 10, changed + " differ");
});

// The app servers of 23 and 26 December 2026 (1.16.1 and 1.16.2). 1.16.2 was
// live for a few days only and chose between two routings for every diagram.
const BUILDS = ["5ecb807@2026-12-23T12:00:00.000Z", "8b2ee2c@2026-12-26T12:00:00.000Z"];

inBrowser("a chat from before looks as it did when it is opened again", async function()
{
  for (const name of ["hub", "loop without connection points"])
  {
    const d = named(name);

    for (const build of BUILDS)
    {
      assert.deepEqual(drawn(await open({ xml: d.xml, routing: "libavoid", _buildId: build })), d.viewer, name + ", " + build);
    }
  }
});

inBrowser("a chat of 1.16.2 is drawn as one of 1.16.1, and a new diagram doesn't show its mark", async function()
{
  const d = named("lanes");
  const [first, second] = [await open({ xml: d.xml, routing: "libavoid", _buildId: BUILDS[0] }),
    await open({ xml: d.xml, routing: "libavoid", _buildId: BUILDS[1] })];
  const today = await open({ xml: marked(d.xml), routing: "libavoid", _buildId: "1234567@2027-01-15T12:00:00.000Z" });

  assert.deepEqual(drawn(second), drawn(first));
  assert.notDeepEqual(drawn(today), drawn(first), "the two differ, or this shows nothing");
  assert.doesNotMatch(today, /edgeVersion/);
});

// A line of a drawn diagram, whatever the order of the keys in its style
function lines(xml)
{
  return drawn(xml.replace(/style="([^"]*)"/g, function(all, style)
  {
    return 'style="' + style.split(";").filter(Boolean).sort().join(";") + '"';
  }));
}

inBrowser("a diagram the viewer has routed keeps its lines when it is routed again", async function()
{
  const moved = [];

  for (const d of DIAGRAMS)
  {
    for (const xml of [d.xml, marked(d.xml)])
    {
      const once = await evaluate(route, { xml: xml });
      const again = await evaluate(route, { xml: once, keep: true });

      if (lines(again).join("\n") !== lines(once).join("\n"))
      {
        moved.push(d.name + ((xml === d.xml) ? "" : " (drawn today)"));
      }
    }
  }

  assert.deepEqual(moved, []);
});

inBrowser("a routed diagram sent again is shown as it was, in a chat from before as that chat showed it", async function()
{
  const d = named("lanes");
  const xml = await open({ xml: marked(d.xml), routing: "libavoid", _buildId: "1234567@2027-01-15T12:00:00.000Z" });
  const today = await open({ xml: xml, routing: "libavoid", keepRoutes: true, _buildId: "1234567@2027-01-15T12:00:00.000Z" });
  const before = await open({ xml: xml, routing: "libavoid", _buildId: "8b465de@2026-12-12T12:00:00.000Z" });

  assert.deepEqual(lines(today), lines(xml));
  assert.deepEqual(lines(before), lines(await evaluate(route, { xml: xml })));
  assert.notDeepEqual(lines(before), lines(xml), "the two differ, or this shows nothing");
});
