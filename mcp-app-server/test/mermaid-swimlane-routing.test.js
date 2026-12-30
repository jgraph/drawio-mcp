import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { buildHtml, processMermaidBundle } from "../src/shared.js";
import { LIBAVOID_FILES } from "../src/libavoid-versions.js";
import { CDN, ELK_FILE, MERMAID_FILE, VIEWER_FILE, startMirror } from "../test-support/viewer-mirror.js";

// Swimlane edges routed around the shapes: drawio-mermaid routes the edges of
// a swimlane-beta diagram with libavoid when the page has it and not the
// editor's own router (globalThis.Avoid and AvoidRouting, draw.io's
// js/libavoid-js/libavoid.min.js and libavoid-routing.js). The plugins'
// scripts/mermaid-to-drawio.js loads both from the CDN, as the app server's
// viewer does. Converted through a local mirror of viewer.diagrams.net/js/
// (test-support/viewer-mirror.js), which logs what the script loads and can
// leave libavoid out or hold it back:
// then the diagram converts as before, its edges as the layout drew them, and
// a late libavoid never runs in the page.
//
// The routing needs a drawio-mermaid that has it (jgraph/drawio-mermaid#20).
// MERMAID_PATH=<built bundle> serves that one in place of the CDN's, as the
// Node server's MERMAID_PATH inlines it. With a build without the routing the
// routing checks are skipped and loading libavoid must change nothing.
//
// On a busy computer Chrome's network process can end while a page loads its
// scripts ("Network service crashed or was terminated"): the page then stays
// without them, for good. So a page that didn't get its files is opened again
// in a new browser (ATTEMPTS in all, the last one counts as it is), and what
// has to come too late is held back until the page gave up, not for a time.
//
// Needs a browser and the network, like test/mermaid-types.test.js: skipped
// without them or with DRAWIO_TEST_BROWSER=off. Run it through browser-slot
// where that is the rule.

const require = createRequire(import.meta.url);
const converter = require("../../plugins/claude-code/skills/drawio/scripts/mermaid-to-drawio.js");

// The files the app server's viewer loads, in its order
const ROUTER_FILES = LIBAVOID_FILES.map(function(file)
{
  return "libavoid-js/" + file;
});

// A font of the computer: the default one is a web font from Google, and where
// one of the compared conversions doesn't get it, its labels and shapes have
// other sizes
const LOCAL_FONT = "%%{init: {\"themeVariables\": {\"fontFamily\": \"Arial\"}}}%%\n";

// The swimlane example of Mermaid's documentation. As the layout draws it,
// the line from Pay to Raise invoice runs through Pick items.
const SWIMLANE = LOCAL_FONT + "swimlane-beta LR\n" +
  "  subgraph Customer\n" +
  "    Browse[Browse catalogue]\n" +
  "    Pay[Pay]\n" +
  "  end\n" +
  "  subgraph Warehouse\n" +
  "    Pick[Pick items]\n" +
  "    Ship[Ship order]\n" +
  "  end\n" +
  "  subgraph Finance\n" +
  "    Invoice[Raise invoice]\n" +
  "  end\n" +
  "  Browse --> Pay\n" +
  "  Pay --> Pick\n" +
  "  Pick --> Ship\n" +
  "  Pay --> Invoice";

// A diagram drawio-mermaid doesn't route: a run with it alone loads no libavoid
const FLOWCHART = LOCAL_FONT + "flowchart LR\n" +
  "  A[Order] --> B[Pay]\n" +
  "  B --> C[Ship]";

// The MCP Apps host isn't there: the viewer's App gets nothing from it
const APP_STUB = "var App = function() {};" +
  "App.prototype.connect = function() { return new Promise(function() {}); };" +
  "App.prototype.getHostContext = function() { return null; };" +
  "App.prototype.getHostCapabilities = function() { return {}; };" +
  "App.prototype.getHostVersion = function() { return null; };" +
  "App.prototype.sendSizeChanged = function() { return Promise.resolve(); };" +
  "App.prototype.updateModelContext = function() { return Promise.resolve(); };";

// Opens a page, retried without the sandbox where Chrome can't start it
async function openPage(browser, url)
{
  var cdp = converter.launch(browser);

  try
  {
    return { cdp: cdp, evaluate: await converter.openPage(cdp, url) };
  }
  catch (e)
  {
    await cdp.close();

    if (e.code !== "NO_SANDBOX")
    {
      throw e;
    }

    cdp = converter.launch(browser, ["--no-sandbox"]);

    return { cdp: cdp, evaluate: await converter.openPage(cdp, url) };
  }
}

// Runs in the page: loads a script, true once it ran
function loadScript(src)
{
  return new Promise(function(resolve)
  {
    var script = document.createElement("script");
    script.src = src;
    script.onload = function() { resolve(true); };
    script.onerror = function() { resolve(false); };
    document.head.appendChild(script);
  });
}

const ATTEMPTS = 3;

// Runs step(n) for n = 1, 2, … until it doesn't throw and complete(result) is
// true, ATTEMPTS times at most; the last attempt's result or error stands
async function attempt(step, complete)
{
  for (var n = 1; ; n++)
  {
    try
    {
      var result = await step(n);

      if (n >= ATTEMPTS || complete(result))
      {
        return result;
      }
    }
    catch (e)
    {
      if (n >= ATTEMPTS)
      {
        throw e;
      }
    }
  }
}

// Holds libavoid back in the mirror; returns the function that lets it go. A
// page gets it HOLD_MS after it asked anyway, so one that never gives up on it
// fails the test.
const HOLD_MS = 20000;

function holdRouter(mirror)
{
  var release;
  var released = new Promise(function(resolve) { release = resolve; });

  mirror.routerGate = function()
  {
    return Promise.race([released, new Promise(function(resolve) { setTimeout(resolve, HOLD_MS).unref(); })]);
  };

  return function()
  {
    mirror.routerGate = null;
    release();
  };
}

// Waits up to 30 s for done()
async function until(done)
{
  var start = Date.now();

  while (!done() && Date.now() - start < 30000)
  {
    await new Promise(function(resolve) { setTimeout(resolve, 100); });
  }
}

// Runs in the page: whether libavoid is there
function hasRouter()
{
  return typeof Avoid !== "undefined" && typeof AvoidRouting !== "undefined";
}

// The plugins' loader of the optional scripts in a blank page: libavoid sent
// only after its timeout never runs, not even once it has arrived, and
// libavoid in time runs
async function loadRouter(browser, mirror)
{
  var page = await openPage(browser);
  var release = holdRouter(mirror);

  try
  {
    var files = converter.ROUTER_BUNDLES;
    var late = {};

    // Again with more time where the page gave up before it had asked for both
    for (var timeout = 300; timeout <= 3000; timeout *= 10)
    {
      mirror.log = [];
      late.loaded = await page.evaluate(converter.loadOptional, mirror.base, files, timeout);

      if (late.loaded || mirror.log.length >= files.length)
      {
        break;
      }
    }

    mirror.sent = [];
    release();
    await until(function() { return mirror.sent.length >= files.length && mirror.pending === 0; });

    late.sent = Array.from(new Set(mirror.sent));
    await new Promise(function(resolve) { setTimeout(resolve, 1000); });
    late.router = await page.evaluate(hasRouter);

    return { late: late, loaded: await page.evaluate(converter.loadOptional, mirror.base, files, 60000),
      router: await page.evaluate(hasRouter) };
  }
  finally
  {
    release();
    await page.cdp.close();
  }
}

// Runs in the app's page: whether it has loaded and, if so, all its files too
function appPageState()
{
  if (location.protocol !== "file:" || document.readyState !== "complete")
  {
    return "loading";
  }

  return (typeof Graph !== "undefined" && typeof convertMermaidToXml === "function" &&
    typeof mxMermaidToDrawio !== "undefined" && typeof Avoid !== "undefined" &&
    typeof AvoidRouting !== "undefined") ? "complete" : "incomplete";
}

// Opens the app's page and waits until it has loaded, at most timeout ms.
// complete says whether it got all its files.
async function openApp(browser, url, timeout)
{
  var page = await openPage(browser, url);
  var start = Date.now();
  var state;

  try
  {
    while ((state = await page.evaluate(appPageState).catch(function() { return "loading"; })) === "loading")
    {
      if (Date.now() - start > timeout)
      {
        throw new Error("The app's page did not load");
      }

      await new Promise(function(resolve) { setTimeout(resolve, 100); });
    }
  }
  catch (e)
  {
    await page.cdp.close();
    throw e;
  }

  return { cdp: page.cdp, evaluate: page.evaluate, complete: state === "complete" };
}

// Runs in the app's page: the viewer's conversion, as a chat shows it
function viewerConvert(text)
{
  var start = Date.now();

  return new Promise(function waitForViewer(resolve)
  {
    if ((typeof convertMermaidToXml === "function" && typeof mxMermaidToDrawio !== "undefined" &&
      typeof Graph !== "undefined") || Date.now() - start > 60000)
    {
      resolve();
    }
    else
    {
      setTimeout(function() { waitForViewer(resolve); }, 50);
    }
  }).then(function()
  {
    if (typeof Graph === "undefined")
    {
      throw new Error("The draw.io viewer did not load in the app's page");
    }

    if (typeof convertMermaidToXml !== "function" || typeof mxMermaidToDrawio === "undefined")
    {
      return { error: "the viewer's converter did not load" };
    }

    return convertMermaidToXml(text).then(function(xml)
    {
      return { xml: xml, router: typeof Avoid !== "undefined" && typeof AvoidRouting !== "undefined" };
    }, function(e)
    {
      return { error: e.message };
    });
  });
}

// Runs in a page with the viewer: draws the diagram and returns where draw.io
// draws its shapes and connectors, in diagram units
function measureInPage(xml)
{
  var container = document.createElement("div");
  container.style.cssText = "position:absolute;left:0;top:0;width:2000px;height:2000px;";
  document.body.appendChild(container);

  var graph = new Graph(container);
  var model = graph.getModel();
  var doc = mxUtils.parseXml(xml);
  new mxCodec(doc).decode(doc.documentElement, model);

  var view = graph.view;
  var s = view.scale;
  var t = view.translate;
  var out = { vertices: [], edges: [] };

  function ancestors(cell)
  {
    var ids = [];

    for (var p = model.getParent(cell); p != null; p = model.getParent(p))
    {
      ids.push(p.id);
    }

    return ids;
  }

  function label(cell)
  {
    var v = cell.value;

    return String((v != null && typeof v === "object") ? v.getAttribute("label") : (v || ""));
  }

  Object.keys(model.cells).forEach(function(id)
  {
    var cell = model.cells[id];
    var state = view.getState(cell);
    var style = cell.style || "";

    if (state == null)
    {
      return;
    }

    if (model.isVertex(cell))
    {
      out.vertices.push({ id: id, label: label(cell), ancestors: ancestors(cell),
        lane: /(^|;)(shape=)?swimlane(;|$)/.test(style), text: /^text;/.test(style),
        x: state.x / s - t.x, y: state.y / s - t.y, w: state.width / s, h: state.height / s });
    }
    else if (model.isEdge(cell))
    {
      var src = model.getTerminal(cell, true);
      var trg = model.getTerminal(cell, false);
      var geo = model.getGeometry(cell);

      out.edges.push({ id: id, source: src && src.id, target: trg && trg.id,
        waypoints: (geo != null && geo.points != null) ? geo.points.length : 0,
        points: (state.absolutePoints || []).map(function(p)
        {
          return { x: p.x / s - t.x, y: p.y / s - t.y };
        }) });
    }
  });

  graph.destroy();
  container.parentNode.removeChild(container);

  return out;
}

// The connectors that run through a shape that is not one of their ends nor
// around one (lanes and text don't count), as "edge through label"
function crossings(drawn)
{
  var byId = Object.create(null);
  var out = [];

  drawn.vertices.forEach(function(v) { byId[v.id] = v; });

  var nodes = drawn.vertices.filter(function(v) { return !v.lane && !v.text; });

  drawn.edges.forEach(function(e)
  {
    var src = byId[e.source];
    var trg = byId[e.target];

    if (src == null || trg == null)
    {
      return;
    }

    nodes.forEach(function(v)
    {
      if (v.id === src.id || v.id === trg.id || src.ancestors.indexOf(v.id) >= 0 ||
        trg.ancestors.indexOf(v.id) >= 0)
      {
        return;
      }

      for (var i = 1; i < e.points.length; i++)
      {
        var p = e.points[i - 1];
        var q = e.points[i];

        // The segment's box against the shape's, shrunk by 2
        if (Math.max(p.x, q.x) > v.x + 2 && Math.min(p.x, q.x) < v.x + v.w - 2 &&
          Math.max(p.y, q.y) > v.y + 2 && Math.min(p.y, q.y) < v.y + v.h - 2)
        {
          out.push(e.id + " through \"" + v.label + "\"");
          break;
        }
      }
    });
  });

  return out;
}

// The shapes by label with their boxes, and the connectors by their ends
function outline(drawn)
{
  var byId = Object.create(null);

  drawn.vertices.forEach(function(v) { byId[v.id] = v; });

  return {
    vertices: drawn.vertices.map(function(v)
    {
      return [v.label, Math.round(v.x), Math.round(v.y), Math.round(v.w), Math.round(v.h)].join(" ");
    }).sort(),
    edges: drawn.edges.map(function(e)
    {
      return (byId[e.source] || {}).label + " -> " + (byId[e.target] || {}).label;
    }).sort()
  };
}

function always()
{
  return true;
}

async function convertAll()
{
  if (/^(off|0|false|none)$/i.test(process.env.DRAWIO_TEST_BROWSER || ""))
  {
    return { skip: "DRAWIO_TEST_BROWSER is off" };
  }

  var browser = converter.findBrowser();

  if (browser == null)
  {
    return { skip: "no Chrome, Edge or Chromium found (set CHROME_PATH)" };
  }

  var mermaidJs = process.env.MERMAID_PATH ?
    processMermaidBundle(fs.readFileSync(path.resolve(process.env.MERMAID_PATH), "utf-8")) : null;
  var html = buildHtml(APP_STUB, "", mermaidJs, {});
  var mirror = await startMirror({ mermaidJs: mermaidJs });
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "mermaid-swimlane-"));

  try
  {
    // The plugins' converter, with libavoid and without it
    var routed;
    var unrouted;
    var routedLog;
    var routedStatus;
    var plain;
    var plainLog;
    var late;
    var loader;

    // All files are there before a page asks for them
    try
    {
      html = await mirror.localize(html, mermaidJs ? [VIEWER_FILE, ELK_FILE] : [VIEWER_FILE, ELK_FILE, MERMAID_FILE]);
    }
    catch (e)
    {
      return { skip: "draw.io's files could not be loaded: " + e.message };
    }

    try
    {
      mirror.withoutRouter = true;
      unrouted = (await attempt(function()
      {
        return converter.convertMermaid([SWIMLANE], { browser: browser, bundleBase: mirror.base });
      }, always))[0];
      mirror.withoutRouter = false;

      // The swimlane diagram after one that doesn't use libavoid: the run
      // loads it all the same. The same result as without libavoid means that
      // the page didn't get it.
      routed = (await attempt(function()
      {
        mirror.log = [];

        return converter.convertMermaid([FLOWCHART, SWIMLANE], { browser: browser, bundleBase: mirror.base });
      }, function(result) { return result[1].xml !== unrouted.xml; }))[1];
      routedLog = mirror.log.slice();
      routedStatus = Object.assign({}, mirror.status);

      // The CDN busy or out of order, also after the mirror's attempts; a file
      // that is gone (404) fails the test
      ROUTER_FILES.forEach(function(file)
      {
        if (routedStatus[file] >= 500 || routedStatus[file] === 429)
        {
          throw new Error(CDN + file + " was answered with " + routedStatus[file]);
        }
      });

      // A run without a swimlane diagram
      plain = (await attempt(function()
      {
        mirror.log = [];

        return converter.convertMermaid([FLOWCHART], { browser: browser, bundleBase: mirror.base });
      }, always))[0];
      plainLog = mirror.log.slice();

      // libavoid later than the converter waits for it
      var release = holdRouter(mirror);

      try
      {
        late = (await attempt(function()
        {
          return converter.convertMermaid([SWIMLANE], { browser: browser, bundleBase: mirror.base,
            routerTimeout: 500 });
        }, always))[0];
      }
      finally
      {
        release();
      }

      // Once what that conversion asked for has been answered
      await until(function() { return mirror.pending === 0; });
      loader = await attempt(function() { return loadRouter(browser, mirror); },
        function(result) { return result.loaded; });
    }
    catch (e)
    {
      return { skip: "the converter could not be loaded: " + e.message };
    }

    // The app server's viewer, from the HTML the server serves, with the
    // same drawio-mermaid; then where draw.io draws the three results
    fs.writeFileSync(path.join(dir, "viewer.html"), html);

    // Each attempt waits longer, for a page that is slow and not stuck
    var url = pathToFileURL(path.join(dir, "viewer.html")).href;
    var page = await attempt(async function(n)
    {
      var opened = await openApp(browser, url, 30000 * n);

      if (!opened.complete && n < ATTEMPTS)
      {
        await opened.cdp.close();
      }

      return opened;
    }, function(opened) { return opened.complete; });

    try
    {
      var viewer = await page.evaluate(viewerConvert, SWIMLANE);
      var drawn = {};
      var converted = { routed: routed, unrouted: unrouted, viewer: viewer };

      for (var key in converted)
      {
        drawn[key] = (converted[key].xml != null) ? await page.evaluate(measureInPage, converted[key].xml) : null;
      }

      return { routed: routed, unrouted: unrouted, late: late, loader: loader, viewer: viewer, drawn: drawn,
        routedLog: routedLog, routedStatus: routedStatus, plain: plain, plainLog: plainLog,
        routingBuild: /AvoidRouting/.test(mirror.mermaidJs || "") };
    }
    finally
    {
      await page.cdp.close();
    }
  }
  finally
  {
    await mirror.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const results = await convertAll();
const skip = results.skip || false;
const noRouting = skip || (!results.routingBuild &&
  "the drawio-mermaid in use doesn't route swimlanes (set MERMAID_PATH to a build that does)");

test("the plugins' converter loads libavoid after its bundles, from the CDN as draw.io does", { skip: skip }, function()
{
  var log = results.routedLog;
  var mermaidAt = log.indexOf(MERMAID_FILE);

  assert.ok(log.indexOf(VIEWER_FILE) >= 0 && mermaidAt > log.indexOf(VIEWER_FILE), log.join(", "));
  assert.deepEqual(converter.ROUTER_BUNDLES, ROUTER_FILES, "the router, then its routing core");

  // Fetched together, so they may arrive in either order; they run in this one
  assert.deepEqual(log.filter(function(f) { return f.indexOf("libavoid-js/") === 0; }).sort(),
    ROUTER_FILES.slice().sort(), log.join(", "));
  ROUTER_FILES.forEach(function(file)
  {
    assert.ok(log.indexOf(file) > mermaidAt, log.join(", "));
  });

  ROUTER_FILES.forEach(function(file)
  {
    assert.equal(results.routedStatus[file], 200, CDN + file);
  });
});

test("the plugins' converter loads no libavoid for a run without a swimlane diagram", { skip: skip }, function()
{
  assert.deepEqual(converter.ROUTED_TYPES, ["swimlane-beta"]);
  assert.equal(results.plain.error, undefined, results.plain.error);
  assert.equal(results.plain.type, "flowchart");
  assert.ok(results.plainLog.indexOf(MERMAID_FILE) >= 0, results.plainLog.join(", "));
  assert.deepEqual(results.plainLog.filter(function(f) { return f.indexOf("libavoid-js/") === 0; }), [],
    results.plainLog.join(", "));
});

test("without libavoid the plugins' converter converts a swimlane diagram as before", { skip: skip }, function()
{
  assert.equal(results.unrouted.error, undefined, results.unrouted.error);
  assert.ok(results.drawn.unrouted.edges.length >= 4, "connectors");
  assert.ok(results.drawn.unrouted.edges.every(function(e) { return e.waypoints === 0; }),
    "the edges as the layout drew them");

  // The same shapes in the same places, and the same connectors
  assert.deepEqual(outline(results.drawn.unrouted), outline(results.drawn.routed));

  if (!results.routingBuild)
  {
    // A drawio-mermaid without the routing doesn't use libavoid
    assert.equal(results.routed.xml, results.unrouted.xml);
  }
});

test("libavoid in time runs in the page, and libavoid sent too late never runs", { skip: skip }, function()
{
  var loader = results.loader;

  assert.equal(loader.late.loaded, false, "the loader gave up on libavoid");
  assert.deepEqual(loader.late.sent.slice().sort(), ROUTER_FILES.slice().sort(), "the mirror sent it later");
  assert.equal(loader.late.router, false, "libavoid that arrived late is not in the page");
  assert.equal(loader.loaded, true, "the loader ran libavoid");
  assert.equal(loader.router, true, "globalThis.Avoid and AvoidRouting in the page");
});

test("with libavoid too late the plugins' converter converts a swimlane diagram as without it", { skip: skip }, function()
{
  assert.equal(results.late.error, undefined, results.late.error);
  assert.equal(results.late.xml, results.unrouted.xml);
});

test("the plugins' converter routes swimlane edges around the shapes with libavoid", { skip: noRouting }, function()
{
  var before = crossings(results.drawn.unrouted);
  var after = crossings(results.drawn.routed);

  assert.equal(results.routed.error, undefined, results.routed.error);
  assert.ok(before.length > 0, "the layout's lines run through a shape, so the routing has something to do");
  assert.deepEqual(after, [], "connectors through shapes after routing");
  assert.ok(results.drawn.routed.edges.some(function(e) { return e.waypoints > 0; }),
    "the rerouted edge has waypoints");
  assert.ok(results.drawn.routed.edges.every(function(e) { return e.source != null && e.target != null; }),
    "every edge connected");
});

test("the app server's viewer routes swimlane edges around the shapes with libavoid", { skip: noRouting }, function()
{
  assert.equal(results.viewer.error, undefined, results.viewer.error);
  assert.equal(results.viewer.router, true, "libavoid in the viewer's page");
  assert.deepEqual(crossings(results.drawn.viewer), [], "connectors through shapes after routing");
  assert.ok(results.drawn.viewer.edges.some(function(e) { return e.waypoints > 0; }),
    "the rerouted edge has waypoints");
});
