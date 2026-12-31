import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import http from "node:http";
import { createRequire } from "node:module";
import { buildHtml } from "../src/shared.js";
import { ROUTER_FILES, VIEWER_FILE, downloadFailure, startMirror } from "../test-support/viewer-mirror.js";
import { createRouteChoice } from "../../shared/route-choice.js";

// The routing pass (routing: "libavoid") routes twice, as before and with a
// connection point of its own for every open end, and keeps the second only
// where shared/route-choice.js finds it worse in nothing. Runs the app's HTML
// with the real viewer and router in a headless Chrome, Edge or Chromium: each
// diagram is routed with the choice and once more with the first routing only,
// and both are measured.
//
// Needs a browser and the network (the viewer comes from viewer.diagrams.net,
// through the local mirror of test-support/viewer-mirror.js):
// without a browser (CHROME_PATH, or the usual install paths) or with
// DRAWIO_TEST_BROWSER=off the test is skipped, and so it is when the viewer
// can't be loaded; an app that doesn't start in a loaded page fails it.
// DRAWIO_FUZZ_SEED and DRAWIO_FUZZ_RUNS try other generated
// diagrams.

const require = createRequire(import.meta.url);
const browserTools = require("../../plugins/claude-code/skills/drawio/scripts/mermaid-to-drawio.js");
const measure = createRouteChoice().measure;
const accepts = createRouteChoice().accepts;

const APP_STUB = "var App = function() { this.tools = {}; };" +
  "App.prototype.connect = function() { return Promise.resolve(); };" +
  "App.prototype.getHostContext = function() { return { displayMode: 'inline', containerDimensions: { maxHeight: 6000 } }; };" +
  "App.prototype.getHostCapabilities = function() { return { updateModelContext: { text: {} } }; };" +
  "App.prototype.getHostVersion = function() { return null; };" +
  "App.prototype.sendSizeChanged = function() { return Promise.resolve(); };" +
  "App.prototype.requestDisplayMode = function(p) { return Promise.resolve({ mode: p.mode }); };" +
  "App.prototype.registerTool = function(name, config, cb) { this.tools[name] = { config: config, cb: cb }; };" +
  "App.prototype.updateModelContext = function() { return Promise.resolve(); };";

const BOX = "rounded=1;whiteSpace=wrap;html=1;";
// Edges drawn for the rules there are today (shared/edge-version.js): with
// others the first routing stays (existing-diagrams-browser.test.js)
const EDGE = "edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;edgeVersion=v3;";

function xml(cells)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells.join("") + "</root></mxGraphModel>";
}

function shape(id, x, y, w, h, style, parent)
{
  return '<mxCell id="' + id + '" value="' + id + '" style="' + (style || BOX) + '" vertex="1" parent="' + (parent || "1") +
    '"><mxGeometry x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" as="geometry"/></mxCell>';
}

function edge(id, source, target, style, label)
{
  return '<mxCell id="' + id + '" value="' + (label || "") + '" style="' + EDGE + (style || "") + '" edge="1" parent="1"' +
    ((source != null) ? ' source="' + source + '"' : "") + ((target != null) ? ' target="' + target + '"' : "") +
    '><mxGeometry relative="1" as="geometry"/></mxCell>';
}

// A line down through boxes 30 apart: less than the straight pieces a
// floating line has at both of its ends
const SHORT = xml([shape("a", 0, 0, 160, 60), shape("b", 0, 90, 160, 60), shape("c", 0, 180, 160, 60),
  edge("ab", "a", "b"), edge("bc", "b", "c")]);

// One box with an edge to each of three on its right and two back, the ends
// of the three at the hub fixed by the author at one point
const AT = "exitX=1;exitY=0.25;exitDx=0;exitDy=0;";
const FIXED = xml([shape("hub", 0, 120, 120, 120), shape("r0", 320, 0, 120, 60), shape("r1", 320, 150, 120, 60),
  shape("r2", 320, 300, 120, 60), edge("e0", "hub", "r0", AT), edge("e1", "hub", "r1", AT), edge("e2", "hub", "r2", AT),
  edge("b0", "r0", "hub", "dashed=1;"), edge("b2", "r2", "hub", "dashed=1;")]);

const TABLE = xml([
  '<mxCell id="t" value="Order" style="shape=table;startSize=30;container=1;collapsible=0;childLayout=tableLayout;" vertex="1" ' +
    'parent="1"><mxGeometry x="0" y="0" width="180" height="90" as="geometry"/></mxCell>',
  ["id", "total"].map(function(name, i)
  {
    return shape("row" + i, 0, 30 + i * 30, 180, 30, "shape=tableRow;horizontal=0;startSize=0;collapsible=0;", "t") +
      shape("cell" + i, 0, 0, 180, 30, "shape=partialRectangle;html=1;", "row" + i);
  }).join(""),
  shape("x", 320, 0, 120, 60), shape("y", 320, 120, 120, 60), edge("e0", "row0", "x"), edge("e1", "row0", "y")]);

// Two edges between the same shapes, one each way: the first routing gives
// both the same two points and finds no route
const PAIR = xml([shape("a", 0, 0, 120, 60), shape("b", 240, 0, 120, 60), edge("ask", "a", "b"), edge("answer", "b", "a")]);

// The same between a diamond and an ellipse, whose outlines are not where the
// sides of their boxes are; far apart, as lines beside their middles are longer
const ROUND = xml([shape("a", 0, 0, 120, 120, "rhombus;whiteSpace=wrap;html=1;"),
  shape("b", 1600, 0, 120, 120, "ellipse;whiteSpace=wrap;html=1;"), edge("ask", "a", "b"), edge("answer", "b", "a")]);

// Three edges from one side, two of them on each other and crossing a third
const SHARED = xml([shape("a", 0, 100, 120, 60), shape("b", 240, 0, 120, 60), shape("c", 240, 100, 120, 60),
  shape("d", 480, 100, 120, 60), edge("ab", "a", "b"), edge("ac", "a", "c"), edge("ad", "a", "d"), edge("bd", "b", "d"),
  edge("cd", "c", "d")]);

// Ids that are names of an object's own, also of edges without a route, a
// loop, edges without an end, a shape without a size, one far away
const ODD = xml([shape("__proto__", 0, 0, 120, 60), shape("constructor", 200, 0, 120, 60), shape("toString", 200, 120, 120, 60),
  shape("flat", 0, 200, 120, 0), shape("far", 1e6, -1e6, 120, 60), edge("hasOwnProperty", "__proto__", "constructor"),
  edge("loop", "constructor", "constructor"), edge("open", "__proto__", null), edge("none", null, null),
  edge("thin", "flat", "toString"), edge("away", "toString", "far"), edge("valueOf", "constructor", "toString"),
  edge("isPrototypeOf", "toString", "constructor"), edge("parent", "__proto__", "toString")]);

// SHARED with its first shape turned by a quarter: drawn 60 wide and 120
// high, with its sides elsewhere than its points say
const TURNED = SHARED.replace(BOX, BOX + "rotation=90;");

// Generated diagrams: shapes on a loose grid, edges between any two of them
function generated(seed)
{
  var state = seed >>> 0;

  function next(n)
  {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * n);
  }

  const styles = [BOX, "rhombus;whiteSpace=wrap;html=1;", "ellipse;whiteSpace=wrap;html=1;"];
  const cells = [];
  const n = 5 + next(8);

  for (let i = 0; i < n; i++)
  {
    cells.push(shape("s" + i, (i % 4) * 200 + next(5) * 10, Math.floor(i / 4) * 130 + next(4) * 10, 100 + next(4) * 20,
      50 + next(3) * 10, styles[Math.max(0, next(6) - 3)]));
  }

  for (let i = 0; i < n + next(n); i++)
  {
    cells.push(edge("e" + i, "s" + next(n), "s" + next(n), next(8) == 0 ? "exitX=0.5;exitY=1;exitDx=0;exitDy=0;" : "",
      next(3) == 0 ? "label " + i : ""));
  }

  return xml(cells);
}

const seed = Number(process.env.DRAWIO_FUZZ_SEED) || 20261224;
const runs = Number(process.env.DRAWIO_FUZZ_RUNS) || 25;
const RANDOM = Array.from({ length: runs }, function(_, i) { return generated(seed + i); });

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

// Runs in the page: the diagram as a tool result with routing: "libavoid",
// drawn and routed by the app itself
function show(xml)
{
  return new Promise(function(resolve)
  {
    var start = Date.now();

    app.ontoolinput({ arguments: { xml: xml, routing: "libavoid" } });
    app.ontoolresult({ content: [{ type: "text", text: JSON.stringify({ xml: xml, routing: "libavoid" }) }] });

    (function poll()
    {
      if ((typeof routingApplied !== "undefined" && routingApplied) || Date.now() - start > 45000)
      {
        resolve((routingApplied) ? { scene: libavoidScene(streamGraph), xml: serializeGraphXml(streamGraph) } : null);
        return;
      }

      setTimeout(poll, 100);
    })();
  });
}

// Runs in the page: a diagram in a graph of its own, routed with the choice
// and with the first routing only, as { scene, styles, points, ms }
function route(xml)
{
  function run(Avoid, choose)
  {
    var div = document.createElement("div");
    div.style.cssText = "position:absolute;left:-9999px;width:800px;height:600px;";
    document.body.appendChild(div);

    var graph = new Graph(div);
    var taken = createEdgeVersions().take(xml);
    var node = mxUtils.parseXml(taken.xml).documentElement;
    new mxCodec(node.ownerDocument).decode(node, graph.getModel());
    graph.view.validate();

    var own = window.createRouteChoice;
    var out = { styles: {}, points: {}, ms: 0 };

    try
    {
      if (!choose && own != null)
      {
        window.createRouteChoice = function()
        {
          return { choose: function(edges, draw) { return { pins: null, today: draw(null), chosen: null, solves: 1 }; } };
        };
      }

      var start = performance.now();
      out.applied = routeWithLibavoid(graph, Avoid, { versions: taken.versions });
      out.ms = performance.now() - start;
    }
    finally
    {
      window.createRouteChoice = own;
    }

    out.scene = libavoidScene(graph);
    var model = graph.getModel();

    out.scene.lines.forEach(function(line)
    {
      var cell = model.cells[line.id];
      out.styles[" " + line.id] = model.getStyle(cell);
      out.points[" " + line.id] = (model.getGeometry(cell).points || []).map(function(p) { return [p.x, p.y]; });
    });

    div.parentNode.removeChild(div);

    return out;
  }

  return window.__libavoidReady.then(function(Avoid)
  {
    return { choice: run(Avoid, true), first: run(Avoid, false) };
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

async function run()
{
  if (/^(off|0|false|none)$/i.test(process.env.DRAWIO_TEST_BROWSER || ""))
  {
    return { skip: "DRAWIO_TEST_BROWSER is off" };
  }

  const browser = browserTools.findBrowser();

  if (browser == null)
  {
    return { skip: "no Chrome, Edge or Chromium found (set CHROME_PATH)" };
  }

  const html = buildHtml(APP_STUB, "", null, {});
  const mirror = await startMirror();
  let viewer;

  try
  {
    viewer = await mirror.localize(html, [VIEWER_FILE, ROUTER_FILES]);
  }
  catch (e)
  {
    await mirror.close();

    return { skip: "the viewer could not be loaded: " + downloadFailure(e) };
  }

  const server = http.createServer(function(req, res)
  {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(viewer);
  });

  await new Promise(function(resolve) { server.listen(0, "127.0.0.1", resolve); });

  const url = "http://127.0.0.1:" + server.address().port + "/viewer.html";
  let cdp = browserTools.launch(browser);

  try
  {
    let evaluate;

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

    let seen = null;
    let loaded = false;

    for (let i = 0; i < 300 && !loaded; i++)
    {
      try
      {
        seen = await evaluate(state);
        loaded = seen.network && seen.app;
      }
      catch (e)
      {
        // The page navigated while it was asked
      }

      if (!loaded)
      {
        await new Promise(function(resolve) { setTimeout(resolve, 100); });
      }
    }

    if (!loaded)
    {
      return notReady(seen);
    }

    const out = { shown: await evaluate(show, SHORT), random: [] };

    for (const [name, text] of Object.entries({ short: SHORT, pair: PAIR, round: ROUND, shared: SHARED,
      fixed: FIXED, table: TABLE, turned: TURNED, odd: ODD }))
    {
      out[name] = await evaluate(route, text);
    }

    for (const text of RANDOM)
    {
      out.random.push(await evaluate(route, text));
    }

    return out;
  }
  finally
  {
    await cdp.close();
    server.close();
    await mirror.close();
  }
}

test("an app that doesn't start fails the tests here, a viewer that can't be loaded skips them", function()
{
  function stateWith(globals, readyState)
  {
    return vm.runInNewContext("var window = globalThis; (" + state + ")()",
      Object.assign({ document: { readyState: readyState || "complete" } }, globals));
  }

  const network = { Graph: function() {}, __libavoidReady: {} };
  const app = { routeWithLibavoid: function() {}, app: { ontoolresult: function() {} } };

  assert.throws(function() { notReady(stateWith(network)); }, /the app didn't start/);
  assert.throws(function() { notReady(stateWith({ ...network, ...app, app: {} })); }, /the app didn't start/);

  for (const seen of [null, stateWith({}), stateWith(app), stateWith({ Graph: network.Graph }), stateWith(network, "loading")])
  {
    assert.deepEqual(notReady(seen), { skip: "the viewer could not be loaded" });
  }

  const all = stateWith({ ...network, ...app });

  assert.ok(all.network && all.app);
});

const results = await run();
const skip = results.skip || false;

test("the app draws a short arrow between two shapes straight, not folded back on itself", { skip: skip }, function()
{
  assert.ok(results.shown != null, "the app routed the diagram");
  assert.equal(measure(results.shown.scene).bends, 0, JSON.stringify(results.shown.scene.lines));
  assert.match(results.shown.xml, /<mxPoint x="80" y="70"\s*\/><mxPoint x="80" y="80"\s*\/>/,
    "the XML the user opens in draw.io has two points on it");
  assert.ok(measure(results.short.first.scene).bends > 0, "with the first routing it is folded");
});

test("edges between the same two shapes get lines of their own", { skip: skip }, function()
{
  const m = measure(results.pair.choice.scene), first = measure(results.pair.first.scene);

  assert.equal(results.pair.first.applied, false, "no route with the first routing");
  assert.equal(first.trunks, 1);
  assert.equal(results.pair.choice.applied, true);
  assert.deepEqual([m.trunks, m.issues, m.bends], [0, 0, 0], JSON.stringify(results.pair.choice.scene.lines));
});

test("straight lines between shapes with other outlines than their boxes are not slanted", { skip: skip }, function()
{
  const lines = results.round.choice.scene.lines;

  assert.equal(measure(results.round.choice.scene).trunks, 0, JSON.stringify(lines));

  lines.forEach(function(line)
  {
    line.points.forEach(function(p) { assert.ok(Math.abs(p.y - line.points[0].y) < 0.1, JSON.stringify(line)); });
  });

  assert.ok(Math.abs(lines[0].points[0].y - lines[1].points[0].y) > 10, "each has a height of its own: " + JSON.stringify(lines));
});

test("edges that share a side of a shape leave from points of their own, uncrossed", { skip: skip }, function()
{
  const m = measure(results.shared.choice.scene), first = measure(results.shared.first.scene);

  assert.deepEqual([first.trunks, first.crossings], [1, 1]);
  assert.deepEqual([m.trunks, m.crossings, m.issues], [0, 0, 0]);
  assert.ok(accepts(m, first), JSON.stringify([first, m]));
});

function startOf(run, id)
{
  return run.scene.lines.find(function(line) { return line.id === id; }).points[0];
}

test("connection points of the author and the rows of a table stay as they are", { skip: skip }, function()
{
  ["e0", "e1", "e2"].forEach(function(id)
  {
    assert.match(results.fixed.choice.styles[" " + id], /exitX=1;exitY=0\.25;/);
    assert.deepEqual(startOf(results.fixed.choice, id), { x: 120, y: 150 });
  });

  ["e0", "e1"].forEach(function(id)
  {
    const at = startOf(results.table.choice, id);

    assert.deepEqual(at, startOf(results.table.first, id));
    assert.ok(at.x === 180 && at.y >= 30 && at.y <= 60, "at the side of its row: " + JSON.stringify(at));
  });
});

test("a turned shape is measured as drawn, and its ends get no connection points", { skip: skip }, function()
{
  const choice = results.turned.choice;
  const box = choice.scene.boxes.find(function(b) { return b.id == "a"; });

  assert.deepEqual([box.x, box.y, box.w, box.h].map(Math.round), [30, 70, 60, 120]);

  ["ab", "ac", "ad"].forEach(function(id)
  {
    assert.deepEqual(startOf(choice, id), startOf(results.turned.first, id), id);
  });
});

test("odd ids, loops, open ends and far shapes are routed or left as written", { skip: skip }, function()
{
  assert.deepEqual(results.odd.choice.scene.lines.map(function(l) { return l.id; }).sort(),
    results.odd.first.scene.lines.map(function(l) { return l.id; }).sort());
  assert.ok(results.odd.choice.ms < 5000, results.odd.choice.ms + " ms");

  results.odd.choice.scene.lines.forEach(function(l)
  {
    l.points.forEach(function(p) { assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), l.id); });
  });
});

test("generated diagrams: a routing with other points is worse in nothing, all others are as before", { skip: skip }, function()
{
  let taken = 0;

  results.random.forEach(function(r, i)
  {
    const m = measure(r.choice.scene), first = measure(r.first.scene);

    if (JSON.stringify([r.choice.points, r.choice.styles]) !== JSON.stringify([r.first.points, r.first.styles]))
    {
      taken++;
      assert.ok(accepts(m, first), "seed " + (seed + i) + ": " + JSON.stringify([first, m]));
    }
  });

  assert.ok(taken > 0, "at least one of " + runs + " is better with points of its own");
});
