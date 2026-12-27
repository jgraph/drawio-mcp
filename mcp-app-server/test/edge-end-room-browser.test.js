import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { buildHtml } from "../src/shared.js";
import { makeRoomForArrows } from "../../shared/edge-end-room.js";

// Whether draw.io draws the room for the arrowhead that shared/edge-end-room.js
// asks for: its own router with the jettySize written into the style, and the
// viewer's libavoid pass. Runs the app's HTML with the real viewer and router
// in a headless Chrome, Edge or Chromium.
//
// Needs a browser and the network (the viewer comes from viewer.diagrams.net):
// without a browser (CHROME_PATH, or the usual install paths), with
// DRAWIO_TEST_BROWSER=off or when the viewer can't be loaded the tests are
// skipped.

const require = createRequire(import.meta.url);
const browserTools = require("../../plugins/claude-code/skills/drawio/scripts/mermaid-to-drawio.js");

const APP_STUB = "var App = function() { this.tools = {}; };" +
  "App.prototype.connect = function() { return Promise.resolve(); };" +
  "App.prototype.getHostContext = function() { return { displayMode: 'inline', containerDimensions: { maxHeight: 6000 } }; };" +
  "App.prototype.getHostCapabilities = function() { return {}; };" +
  "App.prototype.getHostVersion = function() { return null; };" +
  "App.prototype.sendSizeChanged = function() { return Promise.resolve(); };" +
  "App.prototype.requestDisplayMode = function(p) { return Promise.resolve({ mode: p.mode }); };" +
  "App.prototype.registerTool = function() {};" +
  "App.prototype.updateModelContext = function() { return Promise.resolve(); };";

const LEFT = "exitX=0;exitY=0.5;entryX=0;entryY=0.5;";
const RIGHT = "exitX=1;exitY=0.5;entryX=1;entryY=0.5;";
const TOP = "exitX=0.5;exitY=0;entryX=0.5;entryY=0;";
const BOTTOM = "exitX=0.5;exitY=1;entryX=0.5;entryY=1;";
const BIG = "endArrow=block;endSize=14;strokeWidth=2;";

function shape(id, x, y, w, h, style)
{
  return '<mxCell id="' + id + '" value="' + id + '" style="' + (style || "rounded=1;whiteSpace=wrap;html=1;") +
    '" vertex="1" parent="1"><mxGeometry x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" as="geometry"/></mxCell>';
}

function loop(shapes, source, target, style)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + shapes.join("") +
    '<mxCell id="e" value="No" style="edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;edgeVersion=1;' + style + '" edge="1" parent="1" source="' +
    source + '" target="' + target + '"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>';
}

// The column of a flowchart whose last decision goes back to the first step
const COLUMN = [shape("choose", 100, 120, 160, 60), shape("pick", 100, 260, 160, 60),
  shape("full", 100, 400, 160, 90, "rhombus;whiteSpace=wrap;html=1;")];
const WIDER = [shape("choose", 100, 120, 160, 60), shape("full", 80, 400, 200, 90, "rhombus;whiteSpace=wrap;html=1;")];
const ROW = [shape("choose", 0, 100, 160, 60), shape("full", 400, 100, 160, 60)];
// Their connection points 50 px apart: no more than two jetties of 25
const CLOSE = [shape("choose", 100, 100, 160, 40), shape("full", 100, 150, 160, 40)];

// [the shapes, the style, the least length of the first and of the last piece,
// the same for libavoid's route where it is less: its corners are square, so
// the radius of 10 doesn't count]
const CASES = {
  left: [COLUMN, LEFT, 24, 24],
  right: [COLUMN, RIGHT, 24, 24],
  "left, a large arrow": [COLUMN, LEFT + BIG, 42, 42, 32, 32],
  "right, a large arrow at the start": [COLUMN, RIGHT + "startArrow=block;startSize=14;endArrow=none;", 40, 40, 30, 30],
  "left, jettySize=auto": [COLUMN, LEFT + "jettySize=auto;", 24, 24],
  "left, shapes of different widths": [WIDER, LEFT, 24, 44],
  "right, shapes of different widths": [WIDER, RIGHT, 24, 44],
  top: [ROW, TOP, 24, 24],
  bottom: [ROW, BOTTOM + BIG, 42, 42, 32, 32],
  "left, shapes close to each other": [CLOSE, LEFT, 24, 24],
  "left, close to each other, a large arrow": [CLOSE, LEFT + BIG, 25, 25],
};

// Runs in the page: the length of the first and the last piece of the edge as
// the viewer draws it, and how many points it has
function draw(arg)
{
  return window.__libavoidReady.then(function(Avoid)
  {
    var div = document.createElement("div");
    div.style.cssText = "position:absolute;left:-9999px;width:800px;height:600px;";
    document.body.appendChild(div);

    var graph = new Graph(div);
    var taken = createEdgeVersions().take(arg.xml);
    var node = mxUtils.parseXml(taken.xml).documentElement;
    new mxCodec(node.ownerDocument).decode(node, graph.getModel());
    graph.view.validate();

    if (arg.libavoid)
    {
      routeWithLibavoid(graph, Avoid, { versions: taken.versions });
      graph.view.validate();
    }

    var p = graph.view.getState(graph.getModel().getCell("e")).absolutePoints;
    var n = p.length;
    var out = { first: Math.hypot(p[1].x - p[0].x, p[1].y - p[0].y), points: n,
      last: Math.hypot(p[n - 1].x - p[n - 2].x, p[n - 1].y - p[n - 2].y) };

    div.parentNode.removeChild(div);

    return out;
  });
}

function ready()
{
  return typeof Graph !== "undefined" && window.__libavoidReady != null && typeof routeWithLibavoid === "function";
}

async function openPage(cdp, url)
{
  const target = await cdp.send("Target.createTarget", { url: "about:blank" });
  const session = (await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;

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

  const viewer = buildHtml(APP_STUB, "", null, {});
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

    let loaded = false;

    for (let i = 0; i < 300 && !loaded; i++)
    {
      // The page may navigate while it is asked
      loaded = await evaluate(ready).catch(function() { return false; });

      if (!loaded)
      {
        await new Promise(function(resolve) { setTimeout(resolve, 100); });
      }
    }

    if (!loaded)
    {
      return { skip: "the viewer could not be loaded" };
    }

    const out = {};

    for (const [name, c] of Object.entries(CASES))
    {
      const xml = loop(c[0], "full", "choose", c[1]);

      out[name] = { written: await evaluate(draw, { xml: xml }),
        placed: await evaluate(draw, { xml: makeRoomForArrows(xml).xml }),
        routed: await evaluate(draw, { xml: xml, libavoid: true }) };
    }

    out.open = await evaluate(draw, { xml: loop(COLUMN, "full", "choose", ""), libavoid: true });

    return out;
  }
  finally
  {
    await cdp.close();
    server.close();
  }
}

const results = await run();
const skip = results.skip || false;

Object.keys(CASES).forEach(function(name)
{
  test("the arrowhead has its room in draw.io's router and in libavoid's routes: " + name, { skip: skip }, function()
  {
    ["placed", "routed"].forEach(function(how)
    {
      const least = (how === "routed" && CASES[name].length > 4) ? CASES[name].slice(4) : CASES[name].slice(2);
      const drawn = results[name][how];
      const seen = how + " " + JSON.stringify(results[name]);

      assert.equal(drawn.points, 4, seen);
      assert.ok(drawn.first >= least[0] - 0.1 && drawn.last >= least[1] - 0.1, seen);
    });

    assert.equal(results[name].written.points, 4, "the same route as without the room");
    assert.ok(results[name].written.last < CASES[name][3], "which was too short: " + JSON.stringify(results[name].written));
  });
});

test("an edge without connection points that libavoid leads around the column has the room too", { skip: skip }, function()
{
  assert.equal(results.open.points, 4, JSON.stringify(results.open));
  assert.ok(results.open.first >= 23.9 && results.open.last >= 23.9, JSON.stringify(results.open));
});
