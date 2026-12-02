import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { buildHtml } from "../src/shared.js";

// The user selects cells in the finished inline diagram with the mouse, and
// the model gets them: with the next message (ui/update-model-context, after
// the diagram's own update) and from the app's tool get_selection. Runs the
// app's HTML in a headless Chrome, Edge or Chromium with a stand-in for the
// MCP Apps host, and clicks with the browser's own mouse events.
//
// Needs a browser and the network (the viewer comes from viewer.diagrams.net):
// without a browser (CHROME_PATH, or the usual install paths) or with
// DRAWIO_TEST_BROWSER=off the test is skipped, and so it is when the viewer
// can't be loaded.

const require = createRequire(import.meta.url);
const browserTools = require("../../plugins/claude-code/skills/drawio/scripts/mermaid-to-drawio.js");

// A host that takes text context, keeps every update in window.__ctx and
// keeps the tools the app declares
const APP_STUB = "var App = function() { this.tools = {}; };" +
  "App.prototype.connect = function() { return Promise.resolve(); };" +
  "App.prototype.getHostContext = function() { return null; };" +
  "App.prototype.getHostCapabilities = function() { return { updateModelContext: { text: {} } }; };" +
  "App.prototype.getHostVersion = function() { return null; };" +
  "App.prototype.sendSizeChanged = function() { return Promise.resolve(); };" +
  "App.prototype.requestDisplayMode = function() { return Promise.resolve(); };" +
  "App.prototype.registerTool = function(name, config, cb) { this.tools[name] = { config: config, cb: cb }; };" +
  "App.prototype.updateModelContext = function(params) { (window.__ctx = window.__ctx || []).push(params);" +
  " return Promise.resolve(); };";

// Cart -> Payment -> Receipt in a row, and a lane with a task under them
const XML = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  '<mxCell id="a" value="Cart" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="b" value="Payment" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;" vertex="1" parent="1">' +
  '<mxGeometry x="260" y="40" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="c" value="Receipt" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="480" y="40" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="e1" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="a" target="b">' +
  '<mxGeometry relative="1" as="geometry"/></mxCell>' +
  '<mxCell id="e2" value="ok" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="b" target="c">' +
  '<mxGeometry relative="1" as="geometry"/></mxCell>' +
  '<mxCell id="lane" value="Support" style="swimlane;startSize=30;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="160" width="560" height="140" as="geometry"/></mxCell>' +
  '<mxCell id="t" value="Triage" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="lane">' +
  '<mxGeometry x="220" y="55" width="120" height="60" as="geometry"/></mxCell>' +
  '</root></mxGraphModel>';

async function openPage(cdp, url)
{
  var target = await cdp.send("Target.createTarget", { url: url });
  var attached = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  var session = attached.sessionId;

  async function evaluate(fn)
  {
    var args = Array.prototype.slice.call(arguments, 1);
    var res = await cdp.send("Runtime.evaluate", {
      expression: "(" + fn.toString() + ").apply(null, " + JSON.stringify(args) + ")",
      awaitPromise: true,
      returnByValue: true
    }, session);

    if (res.exceptionDetails != null)
    {
      var ex = res.exceptionDetails.exception;
      throw new Error((ex != null && ex.description) || res.exceptionDetails.text);
    }

    return res.result.value;
  }

  // A click as the mouse makes it; modifiers: 8 is Shift
  async function click(x, y, modifiers)
  {
    var base = { x: x, y: y, button: "left", modifiers: modifiers || 0 };

    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseMoved", button: "none" }, base), session);
    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mousePressed", clickCount: 1 }, base), session);
    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseReleased", clickCount: 1 }, base), session);
    // Past the double-click time, past the debounce of the update
    await new Promise(function(resolve) { setTimeout(resolve, 600); });
  }

  async function key(name)
  {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name, windowsVirtualKeyCode: 27 }, session);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: 27 }, session);
    await new Promise(function(resolve) { setTimeout(resolve, 600); });
  }

  async function screenshot(file)
  {
    var shot = await cdp.send("Page.captureScreenshot", { format: "png" }, session);

    fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
  }

  // Until the file has loaded: an evaluate during the navigation fails
  var start = Date.now();

  for (;;)
  {
    try
    {
      if (await evaluate(function() { return location.protocol === "file:" && document.readyState === "complete"; }))
      {
        break;
      }
    }
    catch (e)
    {
      // The page navigated while it was asked
    }

    if (Date.now() - start > 60000)
    {
      throw new Error("The app's page did not load");
    }

    await new Promise(function(resolve) { setTimeout(resolve, 100); });
  }

  return { evaluate: evaluate, click: click, key: key, screenshot: screenshot };
}

// Runs in the page: draws the diagram as a tool call does and waits until it
// can be clicked and has stopped moving
function render(xml)
{
  return new Promise(function(resolve)
  {
    var start = Date.now();
    var sent = false;
    var last = null;
    var still = 0;

    (function poll()
    {
      if (Date.now() - start > 45000)
      {
        resolve(null);
        return;
      }

      if (!sent && typeof Graph !== "undefined" && document.readyState === "complete" &&
          typeof app.ontoolresult === "function")
      {
        sent = true;
        app.ontoolinput({ arguments: { xml: xml } });
        app.ontoolresult({ content: [{ type: "text", text: JSON.stringify({ xml: xml }) }] });
      }

      var state = (sent && customViewerInteractive && streamGraph != null) ?
        streamGraph.view.getState(streamGraph.getModel().getCell("b")) : null;

      if (state != null && state.shape != null && state.shape.node != null)
      {
        var r = state.shape.node.getBoundingClientRect();
        var key = [r.left, r.top, r.width].map(Math.round).join(",");

        still = (key === last) ? still + 1 : 0;
        last = key;

        if (still >= 5)
        {
          resolve(true);
          return;
        }
      }

      setTimeout(poll, 100);
    })();
  });
}

// Runs in the page: where to click each cell, in the page's coordinates
function targets()
{
  function rectOf(id)
  {
    var state = streamGraph.view.getState(streamGraph.getModel().getCell(id));

    return state.shape.node.getBoundingClientRect();
  }

  function center(id)
  {
    var r = rectOf(id);

    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  var lane = rectOf("lane");
  var e1 = rectOf("e1");
  var a = rectOf("a");
  var b = rectOf("b");

  return {
    a: center("a"),
    b: center("b"),
    c: center("c"),
    // on the line between Cart and Payment
    e1: { x: (a.right + b.left) / 2, y: e1.top + e1.height / 2 },
    // the lane's title band
    lane: { x: lane.left + 30, y: lane.top + 8 },
    // the empty page between the boxes and the lane
    background: { x: lane.left + lane.width / 2, y: (b.bottom + lane.top) / 2 }
  };
}

// Runs in the page: what the viewer holds and what the host got
function snapshot()
{
  var ctx = window.__ctx || [];
  var last = ctx.length > 0 ? ctx[ctx.length - 1].content : null;
  var tool = app.tools != null ? app.tools.get_selection : null;
  var badge = document.querySelector("#diagram-container .selection-badge");

  return {
    ids: typeof selectedCellIds !== "undefined" ? selectedCellIds.slice() : null,
    highlights: typeof selectionHighlights !== "undefined" ? selectionHighlights.length : null,
    badge: (badge != null && badge.style.display !== "none") ? badge.textContent : null,
    updates: ctx.length,
    lastText: last != null ? last.map(function(c) { return c.text; }) : null,
    tool: tool != null ? { config: tool.config, result: tool.cb({}) } : null
  };
}

function selectionOf(text)
{
  return JSON.parse(text.substring(text.indexOf("\n\n") + 2));
}

async function run()
{
  if (/^(off|0|false|none)$/i.test(process.env.DRAWIO_TEST_BROWSER || ""))
  {
    return { skip: "DRAWIO_TEST_BROWSER is off" };
  }

  var browser = browserTools.findBrowser();

  if (browser == null)
  {
    return { skip: "no Chrome, Edge or Chromium found (set CHROME_PATH)" };
  }

  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "selection-"));
  var htmlFile = path.join(dir, "viewer.html");
  // SELECTION_SCREENSHOTS=<dir> keeps a picture of each step
  var shots = process.env.SELECTION_SCREENSHOTS || null;

  fs.writeFileSync(htmlFile, buildHtml(APP_STUB, "", null, {}));

  var cdp = browserTools.launch(browser);

  try
  {
    var page;

    try
    {
      page = await openPage(cdp, pathToFileURL(htmlFile).href);
    }
    catch (e)
    {
      if (e.code !== "NO_SANDBOX")
      {
        throw e;
      }

      await cdp.close();
      cdp = browserTools.launch(browser, ["--no-sandbox"]);
      page = await openPage(cdp, pathToFileURL(htmlFile).href);
    }

    if (await page.evaluate(render, XML) !== true)
    {
      return { skip: "the viewer could not be loaded" };
    }

    var steps = {};
    var at = await page.evaluate(targets);

    async function step(name)
    {
      steps[name] = await page.evaluate(snapshot);

      if (shots != null)
      {
        await page.screenshot(path.join(shots, name + ".png"));
      }
    }

    await step("shown");
    await page.click(at.b.x, at.b.y);
    await step("payment");
    await page.click(at.e1.x, at.e1.y, 8);
    await step("payment-and-line");
    await page.click(at.lane.x, at.lane.y);
    await step("lane");
    await page.click(at.a.x, at.a.y, 8);
    await page.click(at.a.x, at.a.y, 8);
    await step("lane-again");
    await page.click(at.background.x, at.background.y);
    await step("background");
    await page.click(at.c.x, at.c.y);
    await page.key("Escape");
    await step("escape");

    return { steps: steps };
  }
  finally
  {
    await cdp.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const results = await run();
const skip = results.skip || false;

test("a click selects a shape, highlights it and tells the model", { skip: skip }, function()
{
  const shown = results.steps.shown;
  const payment = results.steps.payment;

  assert.deepEqual(shown.ids, [], "nothing is selected before a click");
  assert.equal(shown.badge, null);
  assert.deepEqual(payment.ids, ["b"]);
  assert.equal(payment.highlights, 1);
  assert.equal(payment.badge, "1 selected");
  assert.ok(payment.updates > shown.updates, "no update for the model after the click");

  const text = payment.lastText[payment.lastText.length - 1];

  assert.match(text, /^The user has selected one cell in the draw\.io diagram shown in the chat\./);

  const sent = selectionOf(text);

  assert.equal(sent.status, "ok");
  assert.equal(sent.selection.length, 1);
  assert.equal(sent.selection[0].id, "b");
  assert.equal(sent.selection[0].type, "node");
  assert.equal(sent.selection[0].label, "Payment");
  assert.equal(sent.selection[0].selected, true);
  assert.match(sent.selection[0].style, /fillColor=#dae8fc/);
  assert.match(sent.selection[0].xml, /^<mxCell id="b" /);
  assert.match(sent.selection[0].xml, / value="Payment" /);
  assert.match(sent.selection[0].xml, /<mxGeometry [^>]*x="260"/);
});

test("Shift adds a connector, with its ends", { skip: skip }, function()
{
  const step = results.steps["payment-and-line"];

  assert.deepEqual(step.ids, ["b", "e1"]);
  assert.equal(step.highlights, 2);
  assert.equal(step.badge, "2 selected");

  const sent = selectionOf(step.lastText[step.lastText.length - 1]);
  const edge = sent.selection[1];

  assert.deepEqual([edge.id, edge.type, edge.source, edge.target],
    ["e1", "edge", { id: "a", label: "Cart" }, { id: "b", label: "Payment" }]);
});

test("a lane comes with what is inside it; Shift twice adds and removes", { skip: skip }, function()
{
  const lane = results.steps.lane;
  const again = results.steps["lane-again"];

  assert.deepEqual(lane.ids, ["lane"]);
  assert.deepEqual(lane.tool.result.structuredContent.selection.map(function(e) { return [e.id, e.selected]; }),
    [["lane", true], ["t", false]]);
  assert.deepEqual(again.ids, ["lane"]);
});

test("a click on the background and Escape clear the selection, and the model is told", { skip: skip }, function()
{
  const background = results.steps.background;
  const escape = results.steps.escape;

  assert.deepEqual(background.ids, []);
  assert.equal(background.highlights, 0);
  assert.equal(background.badge, null);
  assert.match(background.lastText[background.lastText.length - 1], /^The user has nothing selected/);
  assert.deepEqual(escape.ids, []);
  assert.match(escape.lastText[escape.lastText.length - 1], /^The user has nothing selected/);
});

test("get_selection answers with what the model context has", { skip: skip }, function()
{
  const payment = results.steps.payment;
  const tool = payment.tool;

  assert.ok(tool != null, "get_selection is not registered");
  assert.equal(tool.config.annotations.readOnlyHint, true);
  assert.deepEqual(tool.result.structuredContent, selectionOf(payment.lastText[payment.lastText.length - 1]));
  assert.deepEqual(JSON.parse(tool.result.content[0].text), tool.result.structuredContent);
  assert.deepEqual(results.steps.shown.tool.result.structuredContent.selection, []);
});
