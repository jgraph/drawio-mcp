import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import pako from "pako";
import { buildHtml } from "../src/shared.js";
import { downloadFailure, startMirror } from "../test-support/viewer-mirror.js";
import { openViewer } from "../test-support/open-viewer.js";

// The user switches the finished inline diagram from the hand tool (pan, the
// default) to the cursor tool and selects cells with the mouse: a click
// toggles a cell, a click on the background clears, a drag draws a rubberband
// that adds every cell it touches. The model gets them: with the next message
// (ui/update-model-context, after the diagram's own update) and from the
// app's tool get_selection. Runs the app's HTML in a headless Chrome, Edge or
// Chromium with a stand-in for the MCP Apps host, and clicks and drags with
// the browser's own mouse, touch and pen events.
//
// Needs a browser and the network (the viewer comes from viewer.diagrams.net,
// through the local mirror of test-support/viewer-mirror.js):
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

// A host that also saves files (ui/download-file, kept in window.__downloads),
// for Copy and Export, and whose copies are kept in window.__copied, with what
// the browser's execCommand answered in window.__copyResults
const EXPORT_STUB = APP_STUB.replace("{ updateModelContext: { text: {} } }",
  "{ updateModelContext: { text: {} }, downloadFile: {} }") +
  "App.prototype.downloadFile = function(request) { (window.__downloads = window.__downloads || []).push(request);" +
  " return Promise.resolve({ isError: false }); };" +
  "(function() { var exec = document.execCommand.bind(document);" +
  " document.execCommand = function(command) { if (command === 'copy') { var all = document.querySelectorAll('textarea');" +
  " (window.__copied = window.__copied || []).push(all[all.length - 1].value); }" +
  " var ok = exec.apply(null, arguments); if (command === 'copy') { (window.__copyResults = window.__copyResults || []).push(ok); }" +
  " return ok; }; })();";

// A host that saves files and grants the clipboard (clipboardWrite): Share
// has every entry
const FULL_STUB = EXPORT_STUB.replace("downloadFile: {} }",
  "downloadFile: {}, sandbox: { permissions: { clipboardWrite: {} } } }");

// A host that also takes messages from the app (ui/message), for the
// questions about the selection: each message is kept in window.__messages
// with the number of context updates sent and done before it. An update
// takes window.__contextDelay ms; window.__refuseMessage refuses messages.
const ASK_STUB = APP_STUB.replace("{ updateModelContext: { text: {} } }",
  "{ updateModelContext: { text: {} }, message: { text: {} } }") +
  "App.prototype.updateModelContext = function(params) { (window.__ctx = window.__ctx || []).push(params);" +
  " return new Promise(function(resolve) { setTimeout(function() { window.__ctxDone = (window.__ctxDone || 0) + 1;" +
  " resolve(); }, window.__contextDelay || 0); }); };" +
  "App.prototype.sendMessage = function(params) { (window.__messages = window.__messages || []).push({ params: params," +
  " contexts: (window.__ctx || []).length, done: window.__ctxDone || 0 });" +
  " return Promise.resolve({ isError: window.__refuseMessage === true }); };";

// ChatGPT: no ui/message, but window.openai.sendFollowUpMessage, whose
// prompts are kept in window.__followUps; window.__throwFollowUp makes it
// throw
const CHATGPT_STUB = APP_STUB +
  "window.openai = { setWidgetState: function() {}, setOpenInAppUrl: function() {}," +
  " sendFollowUpMessage: function(request) { if (window.__throwFollowUp) { throw new Error('bridge'); }" +
  " (window.__followUps = window.__followUps || []).push(request); return Promise.resolve(); } };";

// Cart -> Payment -> Receipt in a row, a lane with a task under them and an
// empty lane under that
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
  '<mxCell id="q" value="Later" style="swimlane;startSize=30;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="340" width="560" height="80" as="geometry"/></mxCell>' +
  '</root></mxGraphModel>';

// The same with a line back from Payment to Cart over the top, as a loop
// back to a decision: Share's Copy and Export (runExports) mark both boxes and the
// line from Cart to Payment, but not this one
const EXPORT_XML = XML.replace("</root>",
  '<mxCell id="e3" value="retry" style="edgeStyle=orthogonalEdgeStyle;html=1;exitX=0.5;exitY=0;entryX=0.5;entryY=0;" edge="1" parent="1" source="b" target="a">' +
  '<mxGeometry relative="1" as="geometry"/></mxCell></root>');

// An image whose style holds a data URI longer than the 20,000 characters
// the selection may take
const BIG_IMAGE = "data:image/svg+xml," + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60">' +
  '<rect width="60" height="60" fill="#f08705"/><!--' + "x".repeat(24000) + "--></svg>").toString("base64");

// Cart -> Payment and the big image in a row, a box turned by 45 degrees
// under them, and a curved line under that from one box to another, bent by
// a point far below them (runFindings)
const FIX_XML = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  '<mxCell id="a" value="Cart" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="b" value="Payment" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="260" y="40" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="e1" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="a" target="b">' +
  '<mxGeometry relative="1" as="geometry"/></mxCell>' +
  '<mxCell id="img" style="shape=image;html=1;image=' + BIG_IMAGE + ';" vertex="1" parent="1">' +
  '<mxGeometry x="480" y="40" width="60" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="rot" value="Turned" style="whiteSpace=wrap;html=1;rotation=45;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="160" width="200" height="40" as="geometry"/></mxCell>' +
  '<mxCell id="p" value="From" style="whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="300" width="80" height="40" as="geometry"/></mxCell>' +
  '<mxCell id="r" value="To" style="whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="520" y="300" width="80" height="40" as="geometry"/></mxCell>' +
  '<mxCell id="cv" style="curved=1;html=1;endArrow=none;" edge="1" parent="1" source="p" target="r">' +
  '<mxGeometry relative="1" as="geometry"><Array as="points"><mxPoint x="320" y="480"/></Array></mxGeometry></mxCell>' +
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

  // A drag with the left button, in steps as a hand moves the mouse
  async function drag(x1, y1, x2, y2)
  {
    var base = { button: "left", modifiers: 0 };

    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseMoved", x: x1, y: y1 }, base, { button: "none" }), session);
    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mousePressed", x: x1, y: y1, clickCount: 1, buttons: 1 }, base), session);

    for (var i = 1; i <= 10; i++)
    {
      await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseMoved",
        x: x1 + (x2 - x1) * i / 10, y: y1 + (y2 - y1) * i / 10, buttons: 1 }, base), session);
    }

    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseReleased", x: x2, y: y2, clickCount: 1, buttons: 0 }, base), session);
    await new Promise(function(resolve) { setTimeout(resolve, 600); });
  }

  // A tap with a finger ("touch") or a pen ("pen"), which moves drift px to
  // the right before it lifts, as a hand does
  async function tap(type, x, y, drift)
  {
    var x2 = x + (drift || 0);

    if (type === "touch")
    {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x, y: y }] }, session);

      if (x2 !== x)
      {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x2, y: y }] }, session);
      }

      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, session);
    }
    else
    {
      var base = { button: "left", modifiers: 0, pointerType: type };

      await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseMoved", x: x, y: y }, base, { button: "none" }), session);
      await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mousePressed", x: x, y: y, clickCount: 1, buttons: 1 }, base), session);

      if (x2 !== x)
      {
        await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseMoved", x: x2, y: y, buttons: 1 }, base), session);
      }

      await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseReleased", x: x2, y: y, clickCount: 1, buttons: 0 }, base), session);
    }

    await new Promise(function(resolve) { setTimeout(resolve, 600); });
  }

  // A drag with one finger, or two side by side 40 px apart, in steps
  async function swipe(fingers, x1, y1, x2, y2)
  {
    function points(x, y)
    {
      return (fingers === 2) ? [{ x: x, y: y, id: 0 }, { x: x + 40, y: y, id: 1 }] : [{ x: x, y: y, id: 0 }];
    }

    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(x1, y1) }, session);

    for (var i = 1; i <= 10; i++)
    {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove",
        touchPoints: points(x1 + (x2 - x1) * i / 10, y1 + (y2 - y1) * i / 10) }, session);
    }

    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, session);
    await new Promise(function(resolve) { setTimeout(resolve, 600); });
  }

  // From now on the page gets touch events, as on a phone or a tablet
  async function enableTouch()
  {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, session);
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

  // The mouse comes to rest at x, y, with no button down, for ms
  async function hover(x, y, ms)
  {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x, y: y, button: "none" }, session);
    await new Promise(function(resolve) { setTimeout(resolve, ms); });
  }

  // The page as wide as a narrow chat or a phone
  async function resize(width, height)
  {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: width, height: height, deviceScaleFactor: 1, mobile: false }, session);
    await new Promise(function(resolve) { setTimeout(resolve, 600); });
  }

  // One event of the mouse ("mouse") or a pen ("pen"), with no wait after
  // it: type is mouseMoved, mousePressed or mouseReleased; buttons 1 while
  // the button or the pen's tip is down
  async function pointer(kind, type, x, y, buttons)
  {
    await cdp.send("Input.dispatchMouseEvent", { type: type, x: x, y: y, pointerType: kind,
      button: (type === "mouseMoved" && !buttons) ? "none" : "left", buttons: buttons || 0,
      clickCount: (type === "mouseMoved") ? 0 : 1, modifiers: 0 }, session);
  }

  // A key as the keyboard sends it, with the character Enter types, so a
  // focused button is pressed by it
  async function press(name, held)
  {
    var codes = { Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38 };
    var key = { key: name, code: name, windowsVirtualKeyCode: codes[name] };
    var down = Object.assign({ type: "keyDown" }, key);

    if (name === "Enter")
    {
      down.text = "\r";
    }

    await cdp.send("Input.dispatchKeyEvent", down, session);

    // held: the keyboard repeats the key once before it is let go
    if (held)
    {
      await cdp.send("Input.dispatchKeyEvent", Object.assign({}, down, { autoRepeat: true }), session);
    }

    await cdp.send("Input.dispatchKeyEvent", Object.assign({ type: "keyUp" }, key), session);
    await new Promise(function(resolve) { setTimeout(resolve, 300); });
  }

  // The page in the dark color scheme, or back in the light one
  async function dark(on)
  {
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: on ? "dark" : "light" }] }, session);
    await new Promise(function(resolve) { setTimeout(resolve, 600); });
  }

  return { evaluate: evaluate, click: click, drag: drag, tap: tap, swipe: swipe, enableTouch: enableTouch, key: key,
    screenshot: screenshot, resize: resize, hover: hover, pointer: pointer, press: press, dark: dark };
}

// Runs in the page: draws the diagram as a tool call does and waits until it
// can be clicked and has stopped moving; inputOnly: from the tool's input
// alone, before its result
function render(xml, inputOnly, explore)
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
        // explore as the model sends it and the server passes it on: Share
        // has Explore only with true
        app.ontoolinput({ arguments: { xml: xml, explore: explore } });

        if (!inputOnly)
        {
          app.ontoolresult({ content: [{ type: "text", text: JSON.stringify({ xml: xml,
            explore: (explore === true) ? true : undefined }) }] });
        }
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

  function button(id)
  {
    var el = document.getElementById(id);
    var r = (el != null && el.offsetParent != null) ? el.getBoundingClientRect() : null;

    return (r != null) ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  }

  var lane = rectOf("lane");
  var q = rectOf("q");
  var e1 = rectOf("e1");
  var a = rectOf("a");
  var b = rectOf("b");
  var t = rectOf("t");

  return {
    a: center("a"),
    b: center("b"),
    c: center("c"),
    t: center("t"),
    // on the line between Cart and Payment
    e1: { x: (a.right + b.left) / 2, y: e1.top + e1.height / 2 },
    // the lane's title band
    lane: { x: lane.left + 30, y: lane.top + 8 },
    // the empty page between the boxes and the lane
    background: { x: lane.left + lane.width / 2, y: (b.bottom + lane.top) / 2 },
    // a band from the page below Cart to the middle of Payment, across the
    // line: it has half of each box and the line, none of them whole
    band: { x1: a.left + a.width / 2, y1: (a.bottom + lane.top) / 2, x2: b.left + b.width / 2, y2: a.top + a.height * 0.4 },
    // a band inside the lane, over the left half of Triage
    laneBand: { x1: lane.left + 20, y1: t.top + t.height / 2, x2: t.left + t.width / 2, y2: (t.bottom + lane.bottom) / 2 },
    // a band from the page above the lane across its top into Triage: the
    // lane is only partly inside it
    laneEdgeBand: { x1: lane.left + 20, y1: (b.bottom + lane.top) / 2, x2: t.left + t.width / 2, y2: t.top + t.height / 2 },
    // a band inside the empty lane, and one across its bottom edge
    emptyLaneBand: { x1: q.left + 20, y1: q.top + 40, x2: q.left + 140, y2: q.bottom - 10 },
    emptyLaneEdgeBand: { x1: q.left + 160, y1: q.top + 40, x2: q.left + 260, y2: q.bottom + 10 },
    // a band around the whole lane, from the gap above it to the gap under it
    wholeLaneBand: { x1: lane.left - 10, y1: (b.bottom + lane.top) / 2, x2: lane.right + 10, y2: (lane.bottom + q.top) / 2 },
    hand: button("hand-tool-btn"),
    cursor: button("select-tool-btn"),
    zoomFit: button("zoom-fit-btn"),
    help: button("help-btn")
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
    badgeTitle: (badge != null && badge.style.display !== "none") ? badge.title : null,
    badgeRole: (badge != null) ? badge.getAttribute("role") : null,
    // The questions about the selection, where they are open
    suggestions: document.getElementById("toolbar-menu").classList.contains("shown") ?
      document.getElementById("toolbar-menu").textContent : null,
    // The badge's width and half the diagram's, the most it takes
    badgeFit: (badge != null && badge.style.display !== "none") ? [badge.offsetWidth,
      (document.getElementById("diagram-container").clientWidth - 16) / 2] : null,
    // The toolbar's groups as shown: their buttons, whether each is a pill
    // (a rounded frame around its buttons), whether a line sets them apart,
    // where they are and on which row
    toolbar: (function()
    {
      var bar = document.getElementById("toolbar");
      var groups = Array.prototype.filter.call(bar.querySelectorAll(".group"), function(g)
      {
        return getComputedStyle(g).display !== "none";
      });

      return {
        compact: bar.classList.contains("compact"),
        overflow: bar.scrollWidth > bar.clientWidth,
        labels: Array.prototype.filter.call(bar.querySelectorAll("button span"), function(el)
        {
          return el.offsetWidth > 0;
        }).map(function(el) { return el.textContent; }),
        groups: groups.map(function(g)
        {
          var css = getComputedStyle(g);
          var box = g.getBoundingClientRect();
          var buttons = Array.prototype.filter.call(g.querySelectorAll("button"), function(el)
          {
            return el.offsetParent != null;
          });

          return {
            id: g.id,
            top: g.offsetTop,
            left: box.left,
            right: box.right,
            line: getComputedStyle(g, "::before").content !== "none",
            pill: css.borderTopStyle === "solid" && parseFloat(css.borderTopWidth) >= 1 &&
              parseFloat(css.borderTopLeftRadius) >= 6,
            // Every button inside the pill, without a frame of its own
            inside: buttons.every(function(el)
            {
              var r = el.getBoundingClientRect();

              return r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom;
            }),
            framed: buttons.filter(function(el)
            {
              return parseFloat(getComputedStyle(el).borderTopWidth) > 0;
            }).map(function(el) { return el.id; }),
            buttons: buttons.map(function(el) { return el.id; })
          };
        })
      };
    })(),
    updates: ctx.length,
    lastText: last != null ? last.map(function(c) { return c.text; }) : null,
    tool: tool != null ? { config: tool.config, result: tool.cb({}) } : null,
    mode: typeof viewerTool !== "undefined" ? viewerTool : null,
    pressed: Array.prototype.map.call(document.querySelectorAll("#tool-group button[aria-pressed=true]"),
      function(el) { return el.id; }),
    band: document.querySelector("#diagram-container .rubberband:not([hidden])") != null,
    // The help button's tooltip as a mouse over it shows it, and its menu
    // after a tap with a finger
    help: (function()
    {
      var btn = document.getElementById("help-btn");

      btn.dispatchEvent(new PointerEvent("pointerenter"));

      return btn.title;
    })(),
    menu: document.querySelector("#toolbar-menu.shown") != null ? Array.prototype.map.call(
      document.querySelectorAll("#toolbar-menu button, #toolbar-menu .menu-info"),
      function(el) { return el.textContent; }) : null,
    view: [viewTransform.scale, viewTransform.tx, viewTransform.ty].map(function(v) { return Math.round(v * 100) / 100; })
  };
}

// Runs in the page: the tooltip drawn in the page, where it is against the
// element with that id, and that element's title (which the browser would
// show as its own tooltip as well)
function tipOf(id)
{
  var tip = document.getElementById("viewer-tip");
  var el = document.getElementById(id) || document.querySelector("#diagram-container ." + id);
  var shown = tip != null && tip.classList.contains("shown") && getComputedStyle(tip).visibility === "visible";
  var t = (tip != null) ? tip.getBoundingClientRect() : null;
  var r = el.getBoundingClientRect();

  return {
    shown: shown,
    text: shown ? tip.textContent : null,
    title: el.getAttribute("title"),
    above: shown ? t.bottom <= r.top : null,
    below: shown ? t.top >= r.bottom : null,
    inView: shown ? t.left >= 0 && t.top >= 0 && t.right <= innerWidth && t.bottom <= innerHeight : null,
    // Centred on it, unless that would take it past the frame's edge
    centered: shown ? Math.abs((t.left + t.right) / 2 - (r.left + r.right) / 2) <= 2 : null,
    overlaps: shown ? t.left < r.right && t.right > r.left : null
  };
}

function selectionOf(text)
{
  return JSON.parse(text.substring(text.indexOf("\n\n") + 2));
}

// Runs in the page: what Share says it takes, what its menu lists (# a
// caption, - a disabled entry) and what it took
function exportState()
{
  function button(id)
  {
    var el = document.getElementById(id);

    return { title: el.getAttribute("title") || el.getAttribute("data-viewer-tip"), label: el.getAttribute("aria-label"),
      color: getComputedStyle(el).color, shown: el.offsetParent != null };
  }

  var shown = document.querySelector("#toolbar-menu.shown") != null;

  return {
    ids: selectedCellIds.slice(),
    share: button("share-btn"),
    open: button("open-drawio"),
    forSelection: document.getElementById("share-btn").classList.contains("for-selection"),
    menu: shown ? Array.prototype.map.call(document.querySelectorAll("#toolbar-menu .menu-caption, #toolbar-menu button"),
      function(el)
      {
        if (el.classList.contains("menu-caption"))
        {
          return "# " + el.textContent;
        }

        var label = el.querySelector(".menu-label");

        return ((el.getAttribute("aria-disabled") === "true") ? "- " : "") +
          ((label != null) ? label.textContent : el.textContent);
      }) : null,
    hints: shown ? Array.prototype.map.call(document.querySelectorAll("#toolbar-menu button"), function(el)
    {
      var hint = el.querySelector(".menu-hint");

      return (hint != null) ? hint.textContent : null;
    }) : null,
    copied: (window.__copied || []).slice(),
    copyResults: (window.__copyResults || []).slice(),
    downloads: (window.__downloads || []).map(function(request)
    {
      var r = request.contents[0].resource;

      return { uri: r.uri, mimeType: r.mimeType, text: r.text, blob: r.blob };
    }),
    currentXml: currentXml
  };
}

// Runs in the page: draw.io's explorer over the diagram, which shape it
// shows in its center, and where the keyboard focus is
function exploreState()
{
  var active = (typeof ForceExplorer === "function") ? ForceExplorer.active : null;
  var r = (active != null && active.container != null) ? active.container.getBoundingClientRect() : null;

  return {
    open: active != null,
    focus: (active != null && active.focus != null && active.focus.source != null) ? active.focus.source.id : null,
    covers: r != null && r.left <= 0 && r.top <= 0 && r.right >= window.innerWidth && r.bottom >= window.innerHeight,
    label: (active != null && active.container != null) ? active.container.getAttribute("aria-label") : null,
    dialogs: document.querySelectorAll('[role="dialog"]').length,
    activeId: (document.activeElement != null) ? document.activeElement.id : null,
    menuShown: document.querySelector("#toolbar-menu.shown") != null,
    ids: selectedCellIds.slice()
  };
}

// Runs in the page: the open menu of Share as the keyboard and a screen
// reader find it, and where it lies in the frame
function shareMenuState()
{
  var menu = document.getElementById("toolbar-menu");
  var r = menu.getBoundingClientRect();
  var items = Array.prototype.slice.call(menu.querySelectorAll("button"));
  var focused = document.activeElement;

  function labelOf(el)
  {
    var label = (el != null) ? el.querySelector(".menu-label") : null;

    return (label != null) ? label.textContent : ((el != null) ? el.id || el.textContent : null);
  }

  return {
    shown: menu.classList.contains("shown"),
    expanded: document.getElementById("share-btn").getAttribute("aria-expanded"),
    entries: items.map(function(el)
    {
      return ((el.getAttribute("aria-disabled") === "true") ? "- " : "") + labelOf(el);
    }),
    hints: items.map(function(el)
    {
      var hint = document.getElementById(el.getAttribute("aria-describedby"));

      return (hint != null && el.contains(hint)) ? hint.textContent : null;
    }),
    shownHints: items.map(function(el)
    {
      var hint = document.getElementById(el.getAttribute("aria-describedby"));

      return (hint != null && el.contains(hint) && hint.offsetHeight > 0) ? hint.textContent : null;
    }).filter(function(hint) { return hint != null; }),
    scrolls: menu.scrollHeight > menu.clientHeight,
    glyphs: items.map(function(el)
    {
      return el.querySelector(".menu-glyph svg") != null;
    }),
    groups: Array.prototype.map.call(menu.querySelectorAll('[role="group"]'), function(group)
    {
      var caption = document.getElementById(group.getAttribute("aria-labelledby"));

      return [(caption != null) ? caption.textContent : null, group.querySelectorAll('[role="menuitem"]').length];
    }),
    active: (items.indexOf(focused) >= 0) ? labelOf(focused) : ((focused != null) ? focused.id : null),
    rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
    width: window.innerWidth,
    height: window.innerHeight,
    background: getComputedStyle(menu).backgroundColor,
    explorer: typeof ForceExplorer === "function" && ForceExplorer.active != null
  };
}

// Clicks the entry of the open menu with the given label, as the mouse does
async function chooseEntry(page, label)
{
  var at = await page.evaluate(function(label)
  {
    var items = document.querySelectorAll("#toolbar-menu button");

    for (var i = 0; i < items.length; i++)
    {
      var text = items[i].querySelector(".menu-label") || items[i];

      if (text.textContent === label)
      {
        var r = items[i].getBoundingClientRect();

        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
    }

    return null;
  }, label);

  if (at == null)
  {
    throw new Error("the open menu has no entry " + label);
  }

  await page.click(at.x, at.y);
}

// The diagram a Share link holds after its #R, as draw.io reads it
function linkXml(link)
{
  var hash = link.substring(link.indexOf("#R") + 2);

  return decodeURIComponent(pako.inflateRaw(Buffer.from(decodeURIComponent(hash), "base64"), { to: "string" }));
}

// Runs in the page: the cells of a diagram's XML (an mxGraphModel or an
// mxfile with one), in their order
function cellsOf(xml)
{
  var doc = new DOMParser().parseFromString(xml, "text/xml");
  var model = doc.getElementsByTagName("mxGraphModel")[0];

  return Array.prototype.map.call(model.getElementsByTagName("mxCell"), function(cell)
  {
    var geo = cell.getElementsByTagName("mxGeometry")[0];
    var point = function(as)
    {
      var pt = (geo != null) ? geo.querySelector('mxPoint[as="' + as + '"]') : null;

      return (pt != null) ? [Number(pt.getAttribute("x") || 0), Number(pt.getAttribute("y") || 0)] : null;
    };

    return {
      id: cell.getAttribute("id"),
      value: cell.getAttribute("value"),
      parent: cell.getAttribute("parent"),
      source: cell.getAttribute("source"),
      target: cell.getAttribute("target"),
      x: (geo != null && geo.getAttribute("relative") != "1") ? Number(geo.getAttribute("x") || 0) : null,
      y: (geo != null && geo.getAttribute("relative") != "1") ? Number(geo.getAttribute("y") || 0) : null,
      sourcePoint: point("sourcePoint"),
      targetPoint: point("targetPoint")
    };
  });
}

// Runs in the page: the PNG and the SVG the Export menu saves, once they
// are made
function exportImages()
{
  var before = (window.__downloads || []).length;

  MENU_ACTIONS.export.svg();
  MENU_ACTIONS.export.png();

  return new Promise(function(resolve)
  {
    var start = Date.now();

    (function poll()
    {
      if ((window.__downloads || []).length >= before + 2 || Date.now() - start > 30000)
      {
        resolve((window.__downloads || []).length - before);
      }
      else
      {
        setTimeout(poll, 100);
      }
    })();
  });
}

// The width and height of a PNG, from its base64, and the .drawio file in
// its mxfile tEXt chunk
function pngOf(base64)
{
  var bytes = Buffer.from(base64, "base64");
  var file = null;

  for (var at = 8; at + 8 <= bytes.length;)
  {
    var length = bytes.readUInt32BE(at);
    var data = bytes.subarray(at + 8, at + 8 + length);

    if (bytes.toString("latin1", at + 4, at + 8) === "tEXt" && data.toString("latin1", 0, 7) === "mxfile\0")
    {
      file = decodeURIComponent(data.toString("latin1", 7));
    }

    at += 12 + length;
  }

  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), file: file };
}

// The size of an SVG and the .drawio file in its content attribute
function svgOf(markup)
{
  var tag = markup.match(/<svg[^>]*>/)[0];
  var attr = function(name)
  {
    var m = tag.match(new RegExp(" " + name + '="([^"]*)"'));

    return (m != null) ? m[1] : null;
  };
  var content = attr("content");

  return {
    width: parseFloat(attr("width")),
    height: parseFloat(attr("height")),
    file: (content != null) ? content.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&#10;/g, "\n").replace(/&amp;/g, "&") : null
  };
}

// Draws the diagram in an opened page; throws where the viewer doesn't
async function shown(page)
{
  if (await page.evaluate(render, XML) !== true)
  {
    throw new Error("the viewer didn't draw the diagram");
  }
}

// Share on a page of its own, whose host saves files: with nothing marked,
// then a link too long, then with Cart, Payment and the line from Cart to
// Payment marked (not the line back), Explore from there, then with the lane
// and the line from Payment to Receipt
async function runExports(cdp, htmlFile, shots)
{
  var page = await openPage(cdp, pathToFileURL(htmlFile).href);

  if (await page.evaluate(render, EXPORT_XML, false, true) !== true)
  {
    return null;
  }

  var at = await page.evaluate(targets);
  var exp = {};

  async function center(id)
  {
    return page.evaluate(function(id)
    {
      var r = document.getElementById(id).getBoundingClientRect();

      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, id);
  }

  async function press(id)
  {
    var c = await center(id);

    await page.click(c.x, c.y);
  }

  // Opens Share and chooses an entry of its menu
  async function share(label)
  {
    await press("share-btn");
    await chooseEntry(page, label);
  }

  // Nothing marked: the whole diagram, as before
  exp.none = await page.evaluate(exportState);
  await press("share-btn");
  exp.noneMenu = await page.evaluate(exportState);
  await chooseEntry(page, "Copy as XML");
  await share("Export as .drawio");
  await share("Copy link");
  exp.noneCopiedLabel = await page.evaluate(function() { return document.getElementById("share-label").textContent; });
  exp.noneImages = await page.evaluate(exportImages);
  exp.noneDone = await page.evaluate(exportState);

  // A link longer than the limit: Copy link stays in the menu, disabled,
  // says why, and a click on it copies nothing
  await page.evaluate(function() { SHARE_LINK_MAX_LENGTH = 100; });
  await press("share-btn");
  exp.long = await page.evaluate(exportState);
  await chooseEntry(page, "Copy link");
  exp.longClicked = await page.evaluate(exportState);
  await page.key("Escape");
  await page.evaluate(function() { SHARE_LINK_MAX_LENGTH = 32768; });

  // Cart, Payment and the line from Cart to Payment marked: the line back
  // from Payment to Cart stays out
  await press("select-tool-btn");
  await page.click(at.a.x, at.a.y);
  await page.click(at.b.x, at.b.y);
  await page.click(at.e1.x, at.e1.y);
  exp.marked = await page.evaluate(exportState);

  var shareAt = await center("share-btn");

  await page.hover(shareAt.x, shareAt.y, 900);
  exp.shareTip = await page.evaluate(tipOf, "share-btn");

  if (shots != null)
  {
    await page.screenshot(path.join(shots, "share-tip.png"));
  }

  await press("share-btn");
  exp.menu = await page.evaluate(exportState);

  if (shots != null)
  {
    await page.screenshot(path.join(shots, "share-menu.png"));
  }

  await chooseEntry(page, "Copy selection as XML");
  await share("Export selection as .drawio");
  await share("Copy selection as link");
  exp.markedImages = await page.evaluate(exportImages);
  exp.markedDone = await page.evaluate(exportState);
  exp.markedCells = await page.evaluate(cellsOf, exp.markedDone.copied[2]);

  if (shots != null)
  {
    exp.markedDone.downloads.forEach(function(file)
    {
      var name = file.uri.substring(file.uri.lastIndexOf("/") + 1);

      fs.writeFileSync(path.join(shots, name), (file.blob != null) ? Buffer.from(file.blob, "base64") : file.text);
    });
  }

  // Explore starts at the first marked shape, Cart; Escape closes it, and
  // the focus goes back to Share, with the marks kept
  await share("Explore");
  await new Promise(function(resolve) { setTimeout(resolve, 1500); });
  exp.explore = await page.evaluate(exploreState);

  if (shots != null)
  {
    await page.screenshot(path.join(shots, "explore.png"));
  }

  await page.key("Escape");
  exp.explored = await page.evaluate(exploreState);

  // Escape: the whole diagram again
  await page.key("Escape");
  exp.cleared = await page.evaluate(exportState);
  await share("Copy as XML");

  // The lane with its task, and the line from Payment to Receipt alone
  var e2 = await page.evaluate(function()
  {
    var b = streamGraph.view.getState(streamGraph.getModel().getCell("b")).shape.node.getBoundingClientRect();
    var c = streamGraph.view.getState(streamGraph.getModel().getCell("c")).shape.node.getBoundingClientRect();

    return { x: b.right + (c.left - b.right) / 4, y: b.top + b.height / 2 };
  });

  await page.click(at.lane.x, at.lane.y);
  await page.click(e2.x, e2.y);
  await share("Copy selection as XML");
  exp.lane = await page.evaluate(exportState);
  exp.laneCells = await page.evaluate(cellsOf, exp.lane.copied[exp.lane.copied.length - 1]);

  return exp;
}

// Two shapes and no line between them: nothing to explore
const LONE_XML = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  '<mxCell id="a" value="Alone" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="b" value="Apart" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="260" y="40" width="120" height="60" as="geometry"/></mxCell></root></mxGraphModel>';

// Share where the host neither saves files nor grants the clipboard: its
// menu with the keyboard, in dark mode, on a phone, and for a diagram
// without lines; and where the host does both (fullFile), with every entry
// in the lowest frame
async function runShareMenu(cdp, htmlFile, fullFile, shots)
{
  var page = await openPage(cdp, pathToFileURL(htmlFile).href);

  if (await page.evaluate(render, EXPORT_XML, false, true) !== true)
  {
    return null;
  }

  var out = {};

  async function openShare()
  {
    var c = await page.evaluate(function()
    {
      var r = document.getElementById("share-btn").getBoundingClientRect();

      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });

    await page.click(c.x, c.y);
  }

  await openShare();
  out.menu = await page.evaluate(shareMenuState);
  await page.press("ArrowDown");
  out.down = await page.evaluate(shareMenuState);
  await page.press("ArrowUp");
  await page.press("ArrowUp");
  out.up = await page.evaluate(shareMenuState);
  await page.key("Escape");
  out.closed = await page.evaluate(shareMenuState);

  await page.dark(true);
  await openShare();
  out.dark = await page.evaluate(shareMenuState);

  if (shots != null)
  {
    await page.screenshot(path.join(shots, "share-menu-dark.png"));
  }

  await page.key("Escape");
  await page.dark(false);

  await page.resize(340, 640);
  await openShare();
  out.phone = await page.evaluate(shareMenuState);

  if (shots != null)
  {
    await page.screenshot(path.join(shots, "share-menu-phone.png"));
  }

  await page.key("Escape");

  // Every entry (files and clipboard) for a diagram of one row, in the
  // lowest frame the viewer has: the menu is higher than the room above Share
  var full = await openPage(cdp, pathToFileURL(fullFile).href);

  if (await full.evaluate(render, LONE_XML, false, true) === true)
  {
    page = full;
    await openShare();
    out.full = await page.evaluate(shareMenuState);

    if (shots != null)
    {
      await page.screenshot(path.join(shots, "share-menu-full.png"));
    }

    await page.key("Escape");
  }

  var lone = await openPage(cdp, pathToFileURL(htmlFile).href);

  if (await lone.evaluate(render, LONE_XML, false, true) !== true)
  {
    return out;
  }

  page = lone;
  await openShare();
  out.lone = await page.evaluate(shareMenuState);
  await chooseEntry(page, "Explore");
  out.loneClicked = await page.evaluate(shareMenuState);
  await page.key("Escape");

  // The same diagram with lines, where the tool call didn't ask for Explore
  // (explore missing) or asked with a value that isn't true
  for (var value of [undefined, "yes"])
  {
    var plain = await openPage(cdp, pathToFileURL(htmlFile).href);

    if (await plain.evaluate(render, EXPORT_XML, false, value) === true)
    {
      page = plain;
      await openShare();
      out[(value === undefined) ? "noExplore" : "invalidExplore"] = await page.evaluate(shareMenuState);
      await page.key("Escape");
    }
  }

  return out;
}

// Runs in the page: the PNG a Share entry makes (action, as copy.png or
// export.lightpng), as Copy as Image hands it to the clipboard (a stub of
// navigator.clipboard.write keeps the ClipboardItem) or as Export as PNG
// saves it, decoded: its type, the RGBA of its corner, the share of its
// pixels that are clear, and of those drawn opaque the share that is light
function sharePng(action)
{
  var before = (window.__downloads || []).length;
  var item = null;

  navigator.clipboard.write = function(items)
  {
    item = items[0];

    return Promise.resolve();
  };

  try
  {
    SHARE_ACTIONS[action]();
  }
  catch (e)
  {
    return { error: String(e && e.message) };
  }

  return new Promise(function(resolve, reject)
  {
    var start = Date.now();

    (function poll()
    {
      var downloads = window.__downloads || [];

      if (item != null)
      {
        resolve(item.getType("image/png"));
      }
      else if (downloads.length > before)
      {
        var r = downloads[downloads.length - 1].contents[0].resource;

        resolve(fetch("data:" + r.mimeType + ";base64," + r.blob).then(function(res) { return res.blob(); }));
      }
      else if (Date.now() - start > 30000)
      {
        reject(new Error("no PNG from " + action));
      }
      else
      {
        setTimeout(poll, 50);
      }
    })();
  }).then(function(png)
  {
    return createImageBitmap(png).then(function(img)
    {
      var canvas = document.createElement("canvas");

      canvas.width = img.width;
      canvas.height = img.height;

      var ctx = canvas.getContext("2d");

      ctx.drawImage(img, 0, 0);

      var data = ctx.getImageData(0, 0, img.width, img.height).data;
      var clear = 0;
      var opaque = 0;
      var light = 0;

      for (var i = 0; i < data.length; i += 4)
      {
        if (data[i + 3] == 0)
        {
          clear++;
        }
        else if (data[i + 3] == 255)
        {
          opaque++;

          if (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2] > 128)
          {
            light++;
          }
        }
      }

      return { type: png.type, corner: Array.prototype.slice.call(data, 0, 4), clear: clear / (data.length / 4),
        light: (opaque > 0) ? light / opaque : null };
    });
  }, function(e)
  {
    return { error: String(e && e.message) };
  });
}

// Runs in the page: the SVG Export as SVG saves, once it is made
function shareSvg()
{
  var before = (window.__downloads || []).length;

  MENU_ACTIONS.export.svg();

  return new Promise(function(resolve)
  {
    var start = Date.now();

    (function poll()
    {
      var downloads = window.__downloads || [];

      if (downloads.length > before || Date.now() - start > 30000)
      {
        resolve((downloads.length > before) ? downloads[downloads.length - 1].contents[0].resource.text : null);
      }
      else
      {
        setTimeout(poll, 50);
      }
    })();
  });
}

// Share's PNGs (sharePng) where the host saves files and grants the
// clipboard: in the light color scheme; in the dark one, with the light PNG
// beside the dark one; and for a diagram with a page color. And the SVG in
// the dark color scheme, which follows the page it is shown on.
async function runPng(cdp, fullFile, shots)
{
  var page = await openPage(cdp, pathToFileURL(fullFile).href);

  // asked for Explore, so the dark menu is checked whole, Present too
  if (await page.evaluate(render, EXPORT_XML, false, true) !== true)
  {
    return null;
  }

  var out = {};

  async function menu(name)
  {
    var c = await page.evaluate(function()
    {
      var r = document.getElementById("share-btn").getBoundingClientRect();

      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });

    await page.click(c.x, c.y);

    var state = await page.evaluate(exportState);

    if (shots != null && name != null)
    {
      await page.screenshot(path.join(shots, name + ".png"));
    }

    await page.key("Escape");

    return { menu: state.menu, hints: state.hints };
  }

  out.lightMenu = await menu(null);
  out.copy = await page.evaluate(sharePng, "copy.png");
  out.export = await page.evaluate(sharePng, "export.png");

  await page.dark(true);
  out.darkMenu = await menu("share-menu-dark-png");
  out.darkCopy = await page.evaluate(sharePng, "copy.png");
  out.darkExport = await page.evaluate(sharePng, "export.png");
  out.lightCopy = await page.evaluate(sharePng, "copy.lightpng");
  out.lightExport = await page.evaluate(sharePng, "export.lightpng");
  out.darkSvg = await page.evaluate(shareSvg);
  await page.dark(false);

  var colored = await openPage(cdp, pathToFileURL(fullFile).href);

  if (await colored.evaluate(render, EXPORT_XML.replace("<mxGraphModel>", '<mxGraphModel background="#FFF2CC">')) === true)
  {
    out.pageColor = await colored.evaluate(sharePng, "copy.png");
    out.pageColorExport = await colored.evaluate(sharePng, "export.png");
  }

  return out;
}

// Runs in the page: the selection as the viewer holds it, as the last
// update the host took tells the chat, and as get_selection answers; the
// band of the rubberband, whether it shows; the container's touch-action
function chatState()
{
  var ctx = window.__ctx || [];
  var last = (ctx.length > 0) ? ctx[ctx.length - 1].content : [];
  var block = last[last.length - 1];
  var text = (block != null && block.type === "text" && block.text.indexOf("The user has") === 0) ? block.text : null;
  var tool = app.tools.get_selection.cb({}).structuredContent;
  var band = document.querySelector("#diagram-container .rubberband");

  function selected(result)
  {
    return result.selection.filter(function(entry) { return entry.selected; }).map(function(entry) { return entry.id; });
  }

  return {
    local: selectedCellIds.slice(),
    text: (text != null) ? text.substring(0, text.indexOf("\n\n")) : null,
    chat: (text != null) ? selected(JSON.parse(text.substring(text.indexOf("\n\n") + 2))) : null,
    tool: selected(tool),
    band: band != null && !band.hidden,
    touchAction: getComputedStyle(document.getElementById("diagram-container")).touchAction
  };
}

// Runs in the page: where to press and drag for each check of runFindings,
// in the page's coordinates
function fixTargets()
{
  var graph = streamGraph;
  var svg = graph.container.querySelector("svg");
  var rect = svg.getBoundingClientRect();
  var vis = readVisibleTransform(svg);
  var s = (vis != null) ? vis.scale : 1;

  function client(x, y)
  {
    return { x: rect.left + x * s, y: rect.top + y * s };
  }

  function state(id)
  {
    return graph.view.getState(graph.getModel().getCell(id));
  }

  // Diagram units at the view's scale, as the states have them
  var u = graph.view.scale;
  var a = state("a");
  var b = state("b");
  var img = state("img");
  var rot = state("rot");
  var angle = Number(rot.style.rotation) * Math.PI / 180;
  var cx = rot.x + rot.width / 2;
  var cy = rot.y + rot.height / 2;
  // Near the turned box's corner that sticks out under its unturned bounds
  var lx = rot.width * 0.44;
  var ly = rot.height * 0.45;
  var pts = state("cv").absolutePoints;
  var ctl = pts[1];

  return {
    // under the row, beside Payment: the page
    gap: client(b.x + b.width + 30 * u, b.y + b.height + 15 * u),
    // right of Payment, under it: from there a band over Payment alone
    besideB: client(b.x + b.width + 30 * u, b.y + b.height + 8 * u),
    b: client(b.x + b.width / 2, b.y + b.height / 2),
    // right of Cart, under the line to Payment: a band to Cart's middle
    // has Cart and the line
    besideA: client(a.x + a.width + 30 * u, a.y + a.height + 8 * u),
    a: client(a.x + a.width / 2, a.y + a.height / 2),
    img: client(img.x + img.width / 2, img.y + img.height / 2),
    // the page right of the image, under the row
    farRight: client(img.x + img.width + 20 * u, img.y + img.height + 30 * u),
    // in the turned box, outside its unturned bounds
    rotCorner: client(cx + lx * Math.cos(angle) - ly * Math.sin(angle), cy + lx * Math.sin(angle) + ly * Math.cos(angle)),
    // in the unturned bounds, outside the turned box
    rotOutside: client(rot.x + rot.width * 0.03, rot.y + rot.height * 0.1),
    // the top of the curve the line draws, and the point that bends it,
    // which only the straight segments go through
    apex: client(0.25 * pts[0].x + 0.5 * ctl.x + 0.25 * pts[2].x, 0.25 * pts[0].y + 0.5 * ctl.y + 0.25 * pts[2].y),
    bend: client(ctl.x, ctl.y),
    points: pts.length,
    container: document.getElementById("diagram-container").getBoundingClientRect().toJSON(),
    // the top of the box "p", and the bottom of the container's inside
    pTop: client(state("p").x, state("p").y).y,
    bottom: (function()
    {
      var container = document.getElementById("diagram-container");

      return container.getBoundingClientRect().top + container.clientTop + container.clientHeight;
    })()
  };
}

// Runs in the page: moves the diagram down by dy px, as a pan does, and says
// where the box "p" is then and where to press under the container's
// bottom edge, on the page, above it
function panDown(dy)
{
  applyViewTransform(streamGraph, viewTransform.scale, viewTransform.tx, viewTransform.ty + dy / viewTransform.scale, true);

  var box = streamGraph.view.getState(streamGraph.getModel().getCell("p")).shape.node.getBoundingClientRect();
  var container = document.getElementById("diagram-container");
  var cr = container.getBoundingClientRect();
  var bottom = cr.top + container.clientTop + container.clientHeight;

  return { p: box.toJSON(), bottom: bottom, press: { x: box.left + box.width / 2, y: bottom - 3 },
    // what a band from there to the bottom edge touches
    visible: cellsUnderRubberband(streamGraph, box.left + box.width / 2 - 1, bottom - 4, box.left + box.width / 2 + 7, bottom),
    height: innerHeight };
}

// Runs in the page: a second pointer (a finger) presses and lifts at x, y
function secondPointer(x, y)
{
  var target = document.elementFromPoint(x, y);
  var init = { pointerId: 9, pointerType: "touch", isPrimary: true, clientX: x, clientY: y, bubbles: true,
    cancelable: true, button: 0, buttons: 1 };

  target.dispatchEvent(new PointerEvent("pointerdown", init));
  target.dispatchEvent(new PointerEvent("pointerup", Object.assign({}, init, { buttons: 0 })));
}

// Runs in the page: a touchmove of a pen (Apple Pencil on an iPad, touchType
// "stylus") and one of a finger ("direct") at x, y; whether the viewer kept
// each from scrolling the chat
function touchMoves(x, y)
{
  var target = document.elementFromPoint(x, y);

  function move(type)
  {
    var touch = { identifier: 41, target: target, clientX: x, clientY: y, touchType: type };
    var ev = new Event("touchmove", { cancelable: true, bubbles: true });

    ["touches", "targetTouches", "changedTouches"].forEach(function(name)
    {
      Object.defineProperty(ev, name, { value: [touch] });
    });
    target.dispatchEvent(ev);

    return ev.defaultPrevented;
  }

  return { stylus: move("stylus"), finger: move("direct") };
}

// Runs in the page: the host refuses the next update that clears the
// selection
function refuseNextClear()
{
  var take = app.updateModelContext;

  window.__refused = [];
  app.updateModelContext = function(params)
  {
    var clear = params.content.some(function(block)
    {
      return block.type === "text" && block.text.indexOf("The user has nothing selected") === 0;
    });

    if (clear && window.__refused.length == 0)
    {
      window.__refused.push(params);

      return Promise.reject(new Error("refused for the test"));
    }

    return take.call(this, params);
  };
}

// Runs in the page: the host refuses every update while on, from the first
// call on; the refused ones are kept in window.__refusedAll
function refuseUpdates(on)
{
  if (window.__refusedAll == null)
  {
    var take = app.updateModelContext;

    window.__refusedAll = [];
    app.updateModelContext = function(params)
    {
      if (window.__refuseAll)
      {
        window.__refusedAll.push(params);

        return Promise.reject(new Error("refused for the test"));
      }

      return take.call(this, params);
    };
  }

  window.__refuseAll = on;
}

function wait(ms)
{
  return new Promise(function(resolve) { setTimeout(resolve, ms); });
}

// The findings of the review, on a page of their own: a pen over the cursor
// tool, the chat while a band is dragged, a second pointer during a band, a
// selected cell too long for the model, a clear the host refuses, a turned
// box and a curved line under the band, cells under the toolbar
async function runFindings(cdp, htmlFile)
{
  var page = await openPage(cdp, pathToFileURL(htmlFile).href);

  if (await page.evaluate(render, FIX_XML) !== true)
  {
    return null;
  }

  var cursor = await page.evaluate(function()
  {
    var r = document.getElementById("select-tool-btn").getBoundingClientRect();

    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  var fx = await page.evaluate(fixTargets);
  var f = { targets: fx };

  await page.click(cursor.x, cursor.y);

  // A pen over the diagram with the cursor tool, then gone again; the
  // touchmoves of a pen and a finger; a finger's while the pen is down
  f.pen = { before: (await page.evaluate(chatState)).touchAction };
  await page.pointer("pen", "mouseMoved", fx.gap.x, fx.gap.y);
  await wait(100);
  f.pen.over = (await page.evaluate(chatState)).touchAction;
  await page.pointer("pen", "mouseMoved", fx.gap.x, fx.container.bottom + 60);
  await wait(100);
  f.pen.gone = (await page.evaluate(chatState)).touchAction;
  f.pen.moves = await page.evaluate(touchMoves, fx.gap.x, fx.gap.y);
  await page.pointer("pen", "mouseMoved", fx.gap.x, fx.gap.y);
  await page.pointer("pen", "mousePressed", fx.gap.x, fx.gap.y, 1);
  f.pen.down = await page.evaluate(touchMoves, fx.gap.x, fx.gap.y);
  await page.pointer("pen", "mouseReleased", fx.gap.x, fx.gap.y);
  await page.pointer("mouse", "mouseMoved", fx.gap.x, fx.gap.y);
  await wait(600);

  // A click on Cart and at once a band over Payment, held past the 400 ms
  // after which the click goes to the chat, then let go
  await page.pointer("mouse", "mouseMoved", fx.a.x, fx.a.y);
  await page.pointer("mouse", "mousePressed", fx.a.x, fx.a.y, 1);
  await page.pointer("mouse", "mouseReleased", fx.a.x, fx.a.y);
  await page.pointer("mouse", "mouseMoved", fx.besideB.x, fx.besideB.y);
  await page.pointer("mouse", "mousePressed", fx.besideB.x, fx.besideB.y, 1);

  for (var i = 1; i <= 5; i++)
  {
    await page.pointer("mouse", "mouseMoved", fx.besideB.x + (fx.b.x - fx.besideB.x) * i / 5,
      fx.besideB.y + (fx.b.y - fx.besideB.y) * i / 5, 1);
  }

  await wait(900);
  f.held = await page.evaluate(chatState);
  await page.pointer("mouse", "mouseReleased", fx.b.x, fx.b.y);
  await wait(900);
  f.released = await page.evaluate(chatState);

  // A band from beside Cart to its middle; meanwhile a finger taps the
  // page; then the mouse lets go
  await page.pointer("mouse", "mouseMoved", fx.besideA.x, fx.besideA.y);
  await page.pointer("mouse", "mousePressed", fx.besideA.x, fx.besideA.y, 1);

  for (var j = 1; j <= 5; j++)
  {
    await page.pointer("mouse", "mouseMoved", fx.besideA.x + (fx.a.x - fx.besideA.x) * j / 5,
      fx.besideA.y + (fx.a.y - fx.besideA.y) * j / 5, 1);
  }

  await page.evaluate(secondPointer, fx.farRight.x, fx.farRight.y);
  await page.pointer("mouse", "mouseMoved", fx.a.x + 2, fx.a.y, 1);
  f.secondDuring = await page.evaluate(chatState);
  await page.pointer("mouse", "mouseReleased", fx.a.x + 2, fx.a.y);
  await wait(900);
  f.secondAfter = await page.evaluate(chatState);

  // The image whose style is longer than the selection may be
  await page.key("Escape");
  await page.click(fx.img.x, fx.img.y);
  await wait(300);
  f.image = await page.evaluate(chatState);

  // The host refuses the clear of a plain cell that the chat has
  await page.key("Escape");
  await page.click(fx.a.x, fx.a.y);
  await wait(900);
  f.beforeRefused = await page.evaluate(chatState);
  await page.evaluate(refuseNextClear);
  await page.key("Escape");
  await wait(2500);
  f.refused = await page.evaluate(chatState);
  f.refused.count = await page.evaluate(function() { return window.__refused.length; });

  // The host refuses every update for a while: a click on Cart is refused,
  // a click on Payment within the second before its retry is refused too,
  // then the host takes updates again
  await page.evaluate(refuseUpdates, true);
  await page.pointer("mouse", "mouseMoved", fx.a.x, fx.a.y);
  await page.pointer("mouse", "mousePressed", fx.a.x, fx.a.y, 1);
  await page.pointer("mouse", "mouseReleased", fx.a.x, fx.a.y);
  await wait(600);
  await page.pointer("mouse", "mouseMoved", fx.b.x, fx.b.y);
  await page.pointer("mouse", "mousePressed", fx.b.x, fx.b.y, 1);
  await page.pointer("mouse", "mouseReleased", fx.b.x, fx.b.y);
  await wait(600);
  f.refusedTwice = { count: await page.evaluate(function() { return window.__refusedAll.length; }) };
  await page.evaluate(refuseUpdates, false);
  await wait(3000);
  Object.assign(f.refusedTwice, await page.evaluate(chatState));
  await page.key("Escape");
  await wait(900);

  // Bands at the turned box and at the curved line
  f.bands = {};

  for (var name of ["rotCorner", "rotOutside", "apex", "bend"])
  {
    var p = fx[name];

    await page.drag(p.x - 5, p.y - 5, p.x + 5, p.y + 5);
    f.bands[name] = (await page.evaluate(chatState)).local;
    await page.key("Escape");
  }

  // The box "p" moved under the container's bottom edge, behind the
  // toolbar; a band from the page above the edge down over it
  f.clipped = await page.evaluate(panDown, fx.bottom - fx.pTop + 12);

  var c = f.clipped;

  await page.pointer("mouse", "mouseMoved", c.press.x, c.press.y);
  await page.pointer("mouse", "mousePressed", c.press.x, c.press.y, 1);

  for (var k = 1; k <= 5; k++)
  {
    await page.pointer("mouse", "mouseMoved", c.press.x + 6 * k / 5,
      c.press.y + (c.p.top + c.p.height / 2 - c.press.y) * k / 5, 1);
  }

  await page.pointer("mouse", "mouseReleased", c.press.x + 6, c.p.top + c.p.height / 2);
  await wait(900);
  f.clipped.after = await page.evaluate(chatState);

  return f;
}

// A diagram the viewer drew from the tool's input, before its result, with
// a cell marked; then the result is an error, which resets the viewer
async function runReset(cdp, htmlFile)
{
  var page = await openPage(cdp, pathToFileURL(htmlFile).href);

  if (await page.evaluate(render, XML, true) !== true)
  {
    return null;
  }

  var at = await page.evaluate(targets);
  var r = {};

  await page.click(at.cursor.x, at.cursor.y);
  await page.click(at.a.x, at.a.y);
  r.marked = await page.evaluate(chatState);
  await page.evaluate(function()
  {
    app.ontoolresult({ isError: true, content: [{ type: "text", text: "failed for the test" }] });
  });
  await wait(1200);
  r.reset = await page.evaluate(chatState);

  return r;
}

// Runs in the page: the badge, the questions about the selection and the
// messages the host got, each with the cells marked in the context update
// before it
function suggestionState()
{
  var badge = document.querySelector("#diagram-container .selection-badge");
  var menu = document.getElementById("toolbar-menu");
  var shown = menu.classList.contains("shown");
  var items = shown ? Array.prototype.slice.call(menu.querySelectorAll("button")) : [];
  var b = (badge != null && badge.style.display !== "none") ? badge.getBoundingClientRect() : null;
  var m = shown ? menu.getBoundingClientRect() : null;
  var ctx = window.__ctx || [];

  function center(r)
  {
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  function marked(update)
  {
    var block = (update != null) ? update.content[update.content.length - 1] : null;

    if (block == null || block.type !== "text" || block.text.indexOf("The user has") !== 0)
    {
      return null;
    }

    return JSON.parse(block.text.substring(block.text.indexOf("\n\n") + 2)).selection.filter(function(entry)
    {
      return entry.selected;
    }).map(function(entry)
    {
      return entry.id;
    });
  }

  return {
    ids: selectedCellIds.slice(),
    badge: (b != null) ? badge.textContent : null,
    badgeAt: (b != null) ? center(b) : null,
    role: (badge != null) ? badge.getAttribute("role") : null,
    tabIndex: (badge != null) ? badge.getAttribute("tabindex") : null,
    hasPopup: (badge != null) ? badge.getAttribute("aria-haspopup") : null,
    expanded: (badge != null) ? badge.getAttribute("aria-expanded") : null,
    title: (badge != null) ? (badge.getAttribute("title") || badge.getAttribute("data-viewer-tip")) : null,
    cursor: (badge != null) ? getComputedStyle(badge).cursor : null,
    menu: shown ? items.map(function(item) { return item.textContent; }) : null,
    menuLabel: menu.getAttribute("aria-label"),
    itemRoles: items.map(function(item) { return item.getAttribute("role"); }),
    itemsAt: items.map(function(item) { return center(item.getBoundingClientRect()); }),
    itemHeight: (items.length > 0) ? items[0].getBoundingClientRect().height : null,
    focused: (document.activeElement === badge) ? "badge" : items.indexOf(document.activeElement),
    below: m != null && b != null && m.top >= b.bottom && Math.abs(m.left - b.left) < 1,
    inView: m != null && m.left >= 0 && m.top >= 0 && m.right <= window.innerWidth && m.bottom <= window.innerHeight,
    colors: shown ? { menu: getComputedStyle(menu).backgroundColor, item: getComputedStyle(items[0]).color } : null,
    messages: (window.__messages || []).map(function(message)
    {
      return { role: message.params.role, text: message.params.content[0].text,
        marked: marked(ctx[message.contexts - 1]), allDone: message.done === message.contexts };
    }),
    followUps: (window.__followUps || []).slice(),
    context: marked(ctx[ctx.length - 1])
  };
}

// Runs in the page: opens the questions about the selection and picks the
// one at index, as a click on it does; returns its text
function ask(index)
{
  if (openMenuBtn !== selectionBadge)
  {
    toggleSelectionSuggestions();
  }

  var item = document.getElementById("toolbar-menu").querySelectorAll("button")[index];

  if (item == null)
  {
    return null;
  }

  item.click();

  return item.textContent;
}

// Runs in the page: waits, at most ms, until the question asked went out or
// the badge says it could not; returns what the badge says then
async function whenAsked(ms)
{
  var end = Date.now() + ms;

  while (Date.now() < end)
  {
    if (!selectionAsking || selectionBadge.textContent === "Could not send")
    {
      return selectionBadge.textContent;
    }

    await wait(50);
  }

  return null;
}

// Puts functions of this file into the page, for steps that run there in
// one go, since they are about timing
async function install(page, fns)
{
  await page.evaluate(function(source)
  {
    (0, eval)(source);
  }, fns.map(function(fn) { return fn.toString(); }).join("\n"));
}

// The questions about the selection, on a page whose host takes messages:
// the badge opens them, Escape and a click beside them close them, the
// keyboard and a finger choose one, which goes out after the update with
// the selection; a refused one, and the dark color scheme
async function runSuggestions(cdp, htmlFile, shots)
{
  var page = await openPage(cdp, pathToFileURL(htmlFile).href);

  if (await page.evaluate(render, XML) !== true)
  {
    return null;
  }

  var at = await page.evaluate(targets);
  var s = {};

  await page.click(at.cursor.x, at.cursor.y);
  await page.click(at.b.x, at.b.y);
  s.marked = await page.evaluate(suggestionState);

  var badgeAt = s.marked.badgeAt;

  // A click on the badge opens the questions under it
  await page.click(badgeAt.x, badgeAt.y);
  s.open = await page.evaluate(suggestionState);

  // Without them there is nothing more to try: the test fails on them
  if (s.open.menu == null)
  {
    return s;
  }

  if (shots != null)
  {
    await page.screenshot(path.join(shots, "suggestions-light.png"));
  }

  // Escape closes them and keeps the selection
  await page.key("Escape");
  s.escaped = await page.evaluate(suggestionState);

  // With the keyboard: Enter on the badge opens them, an arrow moves to the
  // second, Enter sends it
  await page.press("Enter");
  s.keyOpen = await page.evaluate(suggestionState);
  await page.press("ArrowDown");
  s.keyDown = await page.evaluate(suggestionState);
  await page.press("Enter");
  await wait(300);
  s.keySent = await page.evaluate(suggestionState);

  // A click beside them closes them, and marks or clears nothing
  await page.click(badgeAt.x, badgeAt.y);
  s.reopened = await page.evaluate(suggestionState);
  await page.click(at.background.x, at.background.y);
  s.outside = await page.evaluate(suggestionState);

  // A second shape and a question at once, long before the update with the
  // selection would go out on its own, to a host that takes its time with
  // it: the update goes out first and the question waits for it
  await page.evaluate(function()
  {
    SELECTION_CONTEXT_DELAY_MS = 60000;
    window.__contextDelay = 300;
  });
  await page.click(at.c.x, at.c.y);
  await page.click(badgeAt.x, badgeAt.y);
  s.two = await page.evaluate(suggestionState);
  await page.click(s.two.itemsAt[1].x, s.two.itemsAt[1].y);
  s.twoSent = await page.evaluate(suggestionState);
  await page.evaluate(function()
  {
    SELECTION_CONTEXT_DELAY_MS = 400;
    window.__contextDelay = 0;
  });

  // A host that refuses the message: the badge says so for 2 s
  await page.evaluate(function() { window.__refuseMessage = true; });
  await page.click(badgeAt.x, badgeAt.y);
  await page.click(s.two.itemsAt[0].x, s.two.itemsAt[0].y);
  s.refused = await page.evaluate(suggestionState);
  await wait(2000);
  s.afterRefused = await page.evaluate(suggestionState);
  await page.evaluate(function() { window.__refuseMessage = false; });

  // In the dark color scheme
  await page.dark(true);
  await page.click(badgeAt.x, badgeAt.y);
  s.dark = await page.evaluate(suggestionState);

  if (shots != null)
  {
    await page.screenshot(path.join(shots, "suggestions-dark.png"));
  }

  await page.key("Escape");
  await page.dark(false);

  // A finger's tap opens them, and a tap on one sends it
  await page.enableTouch();
  await page.tap("touch", badgeAt.x, badgeAt.y);
  s.touchOpen = await page.evaluate(suggestionState);
  await page.tap("touch", s.touchOpen.itemsAt[2].x, s.touchOpen.itemsAt[2].y);
  s.touchSent = await page.evaluate(suggestionState);

  return s;
}

// ChatGPT, whose host has no ui/message but sendFollowUpMessage
async function runChatGptSuggestions(cdp, htmlFile)
{
  var page = await openPage(cdp, pathToFileURL(htmlFile).href);

  if (await page.evaluate(render, XML) !== true)
  {
    return null;
  }

  var at = await page.evaluate(targets);
  var s = {};

  await page.click(at.cursor.x, at.cursor.y);
  await page.click(at.b.x, at.b.y);
  s.marked = await page.evaluate(suggestionState);
  await page.click(s.marked.badgeAt.x, s.marked.badgeAt.y);
  s.open = await page.evaluate(suggestionState);

  if (s.open.menu != null)
  {
    await page.click(s.open.itemsAt[0].x, s.open.itemsAt[0].y);
  }

  s.sent = await page.evaluate(suggestionState);

  // A bridge that throws instead of rejecting: the badge says the question
  // could not be sent, and opens the questions again 2 s later
  await page.evaluate(function() { window.__throwFollowUp = true; });
  await page.click(s.sent.badgeAt.x, s.sent.badgeAt.y);
  s.throwOpen = await page.evaluate(suggestionState);

  if (s.throwOpen.menu != null)
  {
    await page.click(s.throwOpen.itemsAt[1].x, s.throwOpen.itemsAt[1].y);
  }

  s.thrown = await page.evaluate(suggestionState);
  await page.evaluate(function()
  {
    window.__throwFollowUp = false;

    return new Promise(function(resolve) { setTimeout(resolve, 2000); });
  });
  await page.click(s.sent.badgeAt.x, s.sent.badgeAt.y);
  s.afterThrown = await page.evaluate(suggestionState);

  return s;
}

// The findings of the review about a question and the update with the
// selection it waits for, on a page of their own. Each step runs in the
// page in one go, as it is about timing; each one starts with the update
// for one shape taken
async function runAskFindings(cdp, htmlFile)
{
  var page = await openPage(cdp, pathToFileURL(htmlFile).href);

  if (await page.evaluate(render, XML) !== true)
  {
    return null;
  }

  await install(page, [wait, ask, whenAsked, refuseUpdates, suggestionState]);

  var at = await page.evaluate(targets);
  var s = {};

  await page.click(at.cursor.x, at.cursor.y);
  await page.click(at.b.x, at.b.y);

  // The host refused the update with two shapes, and its retry is due when
  // a question about them is asked
  s.retry = await page.evaluate(async function()
  {
    var before = suggestionState().messages.length;

    refuseUpdates(true);
    setSelection(["b", "c"]);
    await wait(600);
    refuseUpdates(false);

    var question = ask(1);
    var badge = await whenAsked(5000);

    return { question: question, badge: badge, sent: suggestionState().messages.slice(before) };
  });

  // The host refuses every update, the retries too: the question doesn't go
  s.refused = await page.evaluate(async function()
  {
    setSelection(["b"]);
    await wait(700);

    var before = suggestionState().messages.length;

    SELECTION_RETRY_MS = 200;
    refuseUpdates(true);
    setSelection(["a"]);
    await wait(500);

    var question = ask(0);
    var badge = await whenAsked(6000);

    refuseUpdates(false);
    SELECTION_RETRY_MS = 1000;

    return { question: question, badge: badge, sent: suggestionState().messages.slice(before) };
  });

  // An update of the diagram is due, which takes the selection with it, so
  // the update with the selection alone didn't go out
  s.diagram = await page.evaluate(async function()
  {
    await wait(2500);
    setSelection(["b"]);
    await wait(700);

    var before = suggestionState().messages.length;

    SELECTION_CONTEXT_DELAY_MS = 50;
    setSelection(["b", "c"]);
    scheduleModelContext(currentXml);
    await wait(200);

    var question = ask(1);
    var badge = await whenAsked(5000);

    SELECTION_CONTEXT_DELAY_MS = 400;

    return { question: question, badge: badge, sent: suggestionState().messages.slice(before) };
  });

  // A slow host: a third shape is marked while the question about two waits
  // for their update. It goes out with the two, and the three after it
  s.changed = await page.evaluate(async function()
  {
    await wait(700);
    setSelection(["b"]);
    await wait(700);

    var before = suggestionState().messages.length;

    window.__contextDelay = 1500;
    setSelection(["b", "c"]);

    var question = ask(1);

    await wait(100);
    SELECTION_CONTEXT_DELAY_MS = 100;
    setSelection(["a", "b", "c"]);

    var badge = await whenAsked(6000);

    await wait(2000);
    SELECTION_CONTEXT_DELAY_MS = 400;
    window.__contextDelay = 0;

    var state = suggestionState();

    return { question: question, badge: badge, sent: state.messages.slice(before), context: state.context };
  });

  // Enter held on the badge opens the questions; its repeat doesn't send
  // the first one
  var before = (await page.evaluate(suggestionState)).messages.length;

  await page.evaluate(function() { selectionBadge.focus(); });
  await page.press("Enter", true);
  s.heldEnter = await page.evaluate(suggestionState);
  s.heldEnter.sent = s.heldEnter.messages.slice(before);
  await page.key("Escape");

  return s;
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

  var exportFile = path.join(dir, "export.html");
  var fullFile = path.join(dir, "full.html");
  var askFile = path.join(dir, "ask.html");
  var chatGptFile = path.join(dir, "chatgpt.html");
  var pages = [[htmlFile, APP_STUB], [exportFile, EXPORT_STUB], [fullFile, FULL_STUB], [askFile, ASK_STUB],
    [chatGptFile, CHATGPT_STUB]].map(function(page)
  {
    return { file: page[0], html: buildHtml(page[1], "", null, {}) };
  });
  var mirror = await startMirror();

  for (var p = 0; p < pages.length; p++)
  {
    try
    {
      pages[p].html = await mirror.localize(pages[p].html);
    }
    catch (e)
    {
      await mirror.close();
      fs.rmSync(dir, { recursive: true, force: true });

      return { skip: "the viewer could not be loaded: " + downloadFailure(e) };
    }
  }

  var cdp = null;

  try
  {
    pages.forEach(function(entry) { fs.writeFileSync(entry.file, entry.html); });

    var opened = await openViewer(function(args) { return browserTools.launch(browser, args); },
      function(cdp) { return openPage(cdp, pathToFileURL(htmlFile).href); }, shown);
    var page = opened.page;
    cdp = opened.cdp;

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

    async function press(point)
    {
      if (point != null)
      {
        await page.click(point.x, point.y);
      }
    }

    await step("shown");
    // The hand tool: a click selects nothing
    await page.click(at.b.x, at.b.y);
    await step("hand-click");
    await page.tap("pen", at.b.x, at.b.y);
    await step("hand-pen-tap");
    await press(at.cursor);
    await step("cursor");
    await page.click(at.b.x, at.b.y);
    await step("payment");
    // The mouse rests on a button and on the badge: their tooltips show in
    // the page, and come back as titles when the mouse leaves
    var tips = {};
    await page.hover(at.cursor.x, at.cursor.y, 900);
    tips.cursor = await page.evaluate(tipOf, "select-tool-btn");
    await page.hover(at.zoomFit.x, at.zoomFit.y, 150);
    tips.next = await page.evaluate(tipOf, "zoom-fit-btn");
    await page.hover(at.help.x, at.help.y, 900);
    tips.help = await page.evaluate(tipOf, "help-btn");
    var badgeAt = await page.evaluate(function()
    {
      var r = document.querySelector("#diagram-container .selection-badge").getBoundingClientRect();

      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.hover(badgeAt.x, badgeAt.y, 900);
    tips.badge = await page.evaluate(tipOf, "selection-badge");

    if (shots != null)
    {
      await page.screenshot(path.join(shots, "tip-badge.png"));
    }

    await page.hover(at.background.x, at.background.y, 300);
    tips.left = await page.evaluate(tipOf, "selection-badge");
    tips.leftCursor = await page.evaluate(tipOf, "select-tool-btn");
    // A click on the badge, to read its tooltip, marks and clears nothing
    await page.click(badgeAt.x, badgeAt.y);
    await step("badge-click");
    await page.click(at.e1.x, at.e1.y);
    await step("payment-and-line");
    await page.click(at.b.x, at.b.y);
    await step("toggle-off");
    await page.click(at.background.x, at.background.y);
    await step("background");
    await page.click(at.lane.x, at.lane.y);
    await step("lane");
    await page.click(at.lane.x, at.lane.y);
    await step("lane-again");
    await page.click(at.c.x, at.c.y);
    await step("before-band");
    await page.drag(at.band.x1, at.band.y1, at.band.x2, at.band.y2);
    await step("band");
    await page.key("Escape");
    await step("escape");
    await page.drag(at.laneBand.x1, at.laneBand.y1, at.laneBand.x2, at.laneBand.y2);
    await step("lane-band");
    // Containers only when the band holds them whole
    await page.drag(at.laneEdgeBand.x1, at.laneEdgeBand.y1, at.laneEdgeBand.x2, at.laneEdgeBand.y2);
    await step("lane-edge-band");
    await page.drag(at.emptyLaneBand.x1, at.emptyLaneBand.y1, at.emptyLaneBand.x2, at.emptyLaneBand.y2);
    await step("empty-lane-band");
    await page.drag(at.emptyLaneEdgeBand.x1, at.emptyLaneEdgeBand.y1, at.emptyLaneEdgeBand.x2, at.emptyLaneEdgeBand.y2);
    await step("empty-lane-edge-band");
    await page.drag(at.wholeLaneBand.x1, at.wholeLaneBand.y1, at.wholeLaneBand.x2, at.wholeLaneBand.y2);
    await step("whole-lane-band");
    await page.key("Escape");
    await page.click(at.t.x, at.t.y);
    await step("before-hand");
    await press(at.hand);
    await step("hand-again");
    await page.click(at.a.x, at.a.y);
    await step("hand-again-click");
    await page.drag(at.background.x, at.background.y, at.background.x + 60, at.background.y + 30);
    await step("hand-pan");

    // A finger and a pen, as on a phone or a tablet
    await page.enableTouch();
    at = await page.evaluate(targets);
    await page.tap("touch", at.a.x, at.a.y);
    await step("hand-touch-tap");
    await page.swipe(2, at.background.x, at.background.y, at.background.x + 40, at.background.y + 20);
    await step("hand-touch-pan");
    at = await page.evaluate(targets);
    await press(at.cursor);
    await step("cursor-touch");
    // A finger moves a little while it taps
    await page.tap("touch", at.a.x, at.a.y, 6);
    await step("touch-tap");
    await page.tap("touch", at.a.x, at.a.y);
    await step("touch-tap-again");
    await page.tap("pen", at.c.x, at.c.y, 3);
    await step("pen-tap");
    await page.swipe(1, at.background.x, at.background.y, at.b.x, at.b.y);
    await step("touch-drag");
    await page.tap("touch", at.background.x, at.background.y);
    await step("touch-background");
    // An error nobody catches, and a finger's tap on the help button, which
    // shows no tooltip
    await page.evaluate(function()
    {
      setTimeout(function() { throw new Error("a test failure"); }, 0);

      return new Promise(function(resolve) { setTimeout(resolve, 100); });
    });
    await step("error");
    at = await page.evaluate(targets);

    if (at.help != null)
    {
      await page.tap("touch", at.help.x, at.help.y);
    }

    await step("help-touch");
    // The mouse: a click closes the menu, the next opens it again
    await press(at.help);
    await step("help-click-closed");
    await press(at.help);
    await step("help-click");

    // A narrow chat and a phone: the toolbar drops its labels, then wraps,
    // and the badge takes a shorter text
    await page.key("Escape");
    await page.resize(480, 800);
    // The fingers panned it away: the fit button shows it whole again
    var fitAt = await page.evaluate(function()
    {
      var r = document.getElementById("zoom-fit-btn").getBoundingClientRect();

      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.click(fitAt.x, fitAt.y);
    at = await page.evaluate(targets);
    await page.click(at.a.x, at.a.y);
    await step("narrow");
    await page.resize(340, 800);
    await step("phone");

    return { steps: steps, tips: tips, exports: await runExports(cdp, exportFile, shots),
      share: await runShareMenu(cdp, htmlFile, fullFile, shots), png: await runPng(cdp, fullFile, shots),
      findings: await runFindings(cdp, htmlFile), reset: await runReset(cdp, htmlFile),
      suggestions: await runSuggestions(cdp, askFile, shots), chatGpt: await runChatGptSuggestions(cdp, chatGptFile),
      asking: await runAskFindings(cdp, askFile) };
  }
  finally
  {
    if (cdp != null)
    {
      await cdp.close();
    }

    await mirror.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const results = await run();
const skip = results.skip || false;

test("the hand tool is the default: a click selects nothing, and the toolbar shows it pressed", { skip: skip }, function()
{
  const shown = results.steps.shown;
  const handClick = results.steps["hand-click"];

  assert.equal(shown.mode, "hand");
  assert.deepEqual(shown.pressed, ["hand-tool-btn"]);
  assert.deepEqual(shown.ids, [], "nothing is selected before a click");
  assert.equal(shown.badge, null);
  assert.deepEqual(handClick.ids, [], "a click with the hand tool selected a cell");
  assert.equal(handClick.updates, shown.updates, "the model was told about a click with the hand tool");
});

// Each group is a pill of its own, a rounded frame around its buttons, and
// the gap between two pills on a row sets them apart, without a line
function assertPills(bar, label)
{
  bar.groups.forEach(function(g, i)
  {
    assert.equal(g.pill, true, label + g.id + " is not a pill");
    assert.equal(g.inside, true, label + g.id + ": a button sticks out of its pill");
    assert.deepEqual(g.framed, [], label + g.id + ": a button inside a pill has a frame of its own");
    assert.equal(g.line, false, label + g.id + " has a line before it");

    var prev = bar.groups[i - 1];

    if (prev != null && prev.top == g.top)
    {
      var gap = g.left - prev.right;

      assert.ok(gap >= 4 && gap <= 10, label + "the gap between " + prev.id + " and " + g.id + " is " + gap + " px");
    }
  });
}

test("the toolbar has its groups, each a pill: the tools, zoom, open and share, fullscreen and expand, help", { skip: skip }, function()
{
  const bar = results.steps.shown.toolbar;

  assert.deepEqual(bar.groups.map(function(g) { return g.id; }),
    ["tool-group", "zoom-group", "file-group", "view-group", "help-group"],
    "the layout group has nothing to show for this diagram and is left out");
  assert.deepEqual(bar.groups.map(function(g) { return g.buttons; }), [
    ["hand-tool-btn", "select-tool-btn"],
    ["zoom-out-btn", "zoom-in-btn", "zoom-fit-btn"],
    ["open-drawio", "share-btn"],
    ["fullscreen-btn", "expand-btn"],
    ["help-btn"]]);
  assertPills(bar, "");
  assert.equal(bar.compact, false);
  assert.deepEqual(bar.labels, ["Open in draw.io", "Share"]);
  assert.equal(bar.overflow, false);
});

test("narrow, Open and Share lose their labels, and on a phone the pills wrap whole", { skip: skip }, function()
{
  [results.steps.narrow, results.steps.phone].forEach(function(step)
  {
    const bar = step.toolbar;

    assert.equal(bar.compact, true);
    assert.deepEqual(bar.labels, [], "a label is still shown");
    assert.equal(bar.overflow, false, "a button is cut off");
    assert.deepEqual(bar.groups.map(function(g) { return g.buttons.length; }), [2, 3, 2, 2, 1]);
    assertPills(bar, step === results.steps.phone ? "340 px: " : "480 px: ");
  });

  const rows = new Set(results.steps.phone.toolbar.groups.map(function(g) { return g.top; }));

  assert.equal(results.steps.narrow.toolbar.groups.every(function(g) { return g.top == results.steps.narrow.toolbar.groups[0].top; }), true,
    "at 480 px the icons fit on one row");
  assert.ok(rows.size > 1, "at 340 px the groups didn't wrap");
});

test("the badge says the chat sees the selection, shorter when the diagram is narrow", { skip: skip }, function()
{
  const payment = results.steps.payment;

  assert.equal(payment.badgeTitle, "The chat can see the marked shape: ask about it, or ask to change it.");
  assert.equal(results.steps.band.badgeTitle, "The chat can see the 4 marked shapes: ask about them, or ask to change them.");
  assert.deepEqual(results.steps["badge-click"].ids, ["b"], "a click on the badge changed the selection");
  assert.equal(results.steps["badge-click"].updates, payment.updates);
  // A host that takes no messages from the app keeps the badge a status:
  // a click on it opens no questions
  assert.equal(payment.badgeRole, "status");
  assert.equal(results.steps["badge-click"].suggestions, null, "the badge opened questions the host can't send");

  const narrow = results.steps.narrow;
  const phone = results.steps.phone;

  assert.deepEqual(narrow.ids, ["a"]);
  assert.notEqual(phone.badge, "1 selected · Ask about your selection");
  assert.match(phone.badge, /^1 selected( · Ask about it)?$/);
  [payment, narrow, phone].forEach(function(step)
  {
    assert.ok(step.badgeFit[0] <= step.badgeFit[1] || step.badge === "1 selected",
      "the badge \"" + step.badge + "\" takes more than half the diagram's width");
  });
});

test("a mouse resting on a button or on the badge shows its tooltip in the page, in view, with no browser tooltip doubling it", { skip: skip }, function()
{
  const tips = results.tips;

  assert.equal(tips.cursor.shown, true, "no tooltip in the page for the cursor tool");
  assert.equal(tips.cursor.text, "Select: click shapes to mark them for the chat, drag to mark an area");
  assert.equal(tips.cursor.title, null, "the button kept its title: the browser's tooltip shows as well");
  assert.equal(tips.cursor.above, true, "the tooltip isn't above the button (the frame ends below the toolbar)");
  assert.equal(tips.cursor.inView, true);
  assert.equal(tips.cursor.overlaps, true, "the tooltip isn't over its button");
  // Along the toolbar the next tooltip shows at once
  assert.equal(tips.next.shown, true, "the next button's tooltip waited");
  assert.match(tips.next.text, /^(Fit to view|Zoom in from the top)$/, "the fit toggle's tooltip is the + button's");
  assert.equal(tips.next.centered, true);
  // The help button's lines, set while the mouse is on it, go into the tip
  assert.equal(tips.help.shown, true);
  assert.match(tips.help.text, /^Viewer help \(viewer [^)]+\)\nTool: cursor · diagram ready · tools shown · 1 marked\n/);
  assert.equal(tips.help.title, null);
  assert.equal(tips.help.inView, true, "the help tooltip goes past the frame");
  assert.equal(tips.help.overlaps, true);
  // The badge sits at the top of the frame: its tooltip shows below it
  assert.equal(tips.badge.shown, true, "no tooltip in the page for the badge");
  assert.equal(tips.badge.text, "The chat can see the marked shape: ask about it, or ask to change it.");
  assert.equal(tips.badge.below, true);
  assert.equal(tips.badge.inView, true);
  // The mouse left: no tooltip, and the titles are back
  assert.equal(tips.left.shown, false, "the tooltip stayed after the mouse left");
  assert.equal(tips.left.title, "The chat can see the marked shape: ask about it, or ask to change it.");
  assert.equal(tips.leftCursor.title, "Select: click shapes to mark them for the chat, drag to mark an area");
});

test("the cursor tool is switched on with its button", { skip: skip }, function()
{
  const cursor = results.steps.cursor;

  assert.equal(cursor.mode, "select");
  assert.deepEqual(cursor.pressed, ["select-tool-btn"]);
  assert.deepEqual(cursor.ids, [], "switching the tool selected something");
});

test("a click with the cursor tool selects a shape, highlights it and tells the model", { skip: skip }, function()
{
  const cursor = results.steps.cursor;
  const payment = results.steps.payment;

  assert.deepEqual(payment.ids, ["b"]);
  assert.equal(payment.highlights, 1);
  assert.equal(payment.badge, "1 selected · Ask about your selection");
  assert.ok(payment.updates > cursor.updates, "no update for the model after the click");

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

test("a click on a second cell adds it, with a connector's ends; a click on a selected cell unmarks it", { skip: skip }, function()
{
  const step = results.steps["payment-and-line"];
  const off = results.steps["toggle-off"];

  assert.deepEqual(step.ids, ["b", "e1"]);
  assert.equal(step.highlights, 2);
  assert.equal(step.badge, "2 selected · Ask about your selection");

  const sent = selectionOf(step.lastText[step.lastText.length - 1]);
  const edge = sent.selection[1];

  assert.deepEqual([edge.id, edge.type, edge.source, edge.target],
    ["e1", "edge", { id: "a", label: "Cart" }, { id: "b", label: "Payment" }]);

  assert.deepEqual(off.ids, ["e1"]);
  assert.equal(off.highlights, 1);
  assert.equal(off.badge, "1 selected · Ask about your selection");
  assert.deepEqual(selectionOf(off.lastText[off.lastText.length - 1]).selection.filter(function(e) { return e.selected; })
    .map(function(e) { return e.id; }), ["e1"]);
});

test("a lane comes with what is inside it; a second click unmarks it", { skip: skip }, function()
{
  const lane = results.steps.lane;
  const again = results.steps["lane-again"];

  assert.deepEqual(lane.ids, ["lane"]);
  assert.deepEqual(lane.tool.result.structuredContent.selection.map(function(e) { return [e.id, e.selected]; }),
    [["lane", true], ["t", false]]);
  assert.deepEqual(again.ids, []);
});

test("a click on the background and Escape clear the selection, and the model is told", { skip: skip }, function()
{
  const background = results.steps.background;
  const escape = results.steps.escape;

  assert.deepEqual(results.steps["toggle-off"].ids, ["e1"], "nothing was selected before the click on the background");
  assert.deepEqual(background.ids, []);
  assert.equal(background.highlights, 0);
  assert.equal(background.badge, null);
  assert.match(background.lastText[background.lastText.length - 1], /^The user has nothing selected/);
  assert.deepEqual(escape.ids, []);
  assert.match(escape.lastText[escape.lastText.length - 1], /^The user has nothing selected/);
});

test("a rubberband adds every cell it touches, also those only partly inside it, and doesn't pan", { skip: skip }, function()
{
  const before = results.steps["before-band"];
  const band = results.steps.band;

  assert.deepEqual(before.ids, ["c"]);
  assert.deepEqual(band.ids, ["c", "a", "b", "e1"], "Cart and Payment are only half inside the band, the line between them crosses it");
  assert.equal(band.highlights, 4);
  assert.equal(band.badge, "4 selected · Ask about your selection");
  assert.equal(band.band, false, "the rubberband is still shown after the drag");
  assert.deepEqual(band.view, before.view, "the drag panned the diagram");
  assert.deepEqual(selectionOf(band.lastText[band.lastText.length - 1]).selection.filter(function(e) { return e.selected; })
    .map(function(e) { return e.id; }), ["c", "a", "b", "e1"]);
});

test("a rubberband inside a lane takes the cells it touches, not the lane around it", { skip: skip }, function()
{
  assert.deepEqual(results.steps["lane-band"].ids, ["t"]);
});

test("a rubberband takes a lane, an empty one too, only when it holds the lane whole", { skip: skip }, function()
{
  assert.deepEqual(results.steps["lane-edge-band"].ids, ["t"], "the lane is only partly inside the band");
  assert.deepEqual(results.steps["empty-lane-band"].ids, ["t"], "a band inside an empty lane took the lane");
  assert.deepEqual(results.steps["empty-lane-edge-band"].ids, ["t"], "a band across an empty lane's edge took the lane");

  const whole = results.steps["whole-lane-band"];

  assert.deepEqual(whole.ids, ["t", "lane"]);
  assert.equal(whole.badge, "2 selected · Ask about your selection");
  assert.deepEqual(selectionOf(whole.lastText[whole.lastText.length - 1]).selection.map(function(e)
  {
    return [e.id, e.selected];
  }), [["t", true], ["lane", true]]);
});

test("back to the hand tool: clicks select nothing, a drag pans, the selection stays", { skip: skip }, function()
{
  const hand = results.steps["hand-again"];
  const click = results.steps["hand-again-click"];
  const pan = results.steps["hand-pan"];

  assert.equal(hand.mode, "hand");
  assert.deepEqual(hand.pressed, ["hand-tool-btn"]);
  assert.deepEqual(hand.ids, ["t"]);
  assert.deepEqual(click.ids, ["t"]);
  assert.deepEqual(pan.ids, ["t"]);
  assert.notDeepEqual(pan.view, click.view, "the drag did not pan the diagram");
});

test("with the hand tool a finger or a pen selects nothing, and two fingers still pan", { skip: skip }, function()
{
  const shown = results.steps.shown;
  const penTap = results.steps["hand-pen-tap"];
  const tap = results.steps["hand-touch-tap"];
  const pan = results.steps["hand-touch-pan"];

  assert.deepEqual(penTap.ids, [], "a pen's tap with the hand tool selected a cell");
  assert.equal(penTap.updates, shown.updates);
  assert.deepEqual(tap.ids, ["t"], "a finger's tap with the hand tool changed the selection");
  assert.deepEqual(pan.ids, ["t"]);
  assert.notDeepEqual(pan.view, tap.view, "two fingers did not pan the diagram");
});

test("with the cursor tool a tap with a finger or a pen marks and unmarks, and a finger's drag selects nothing", { skip: skip }, function()
{
  const cursor = results.steps["cursor-touch"];
  const tap = results.steps["touch-tap"];

  assert.equal(cursor.mode, "select");
  assert.deepEqual(cursor.ids, ["t"]);
  assert.deepEqual(tap.ids, ["t", "a"], "a finger's tap that moved 6 px did not mark Cart");
  assert.equal(tap.highlights, 2);
  assert.equal(tap.badge, "2 selected · Ask about your selection");
  assert.ok(tap.updates > cursor.updates, "no update for the model after the tap");
  assert.deepEqual(selectionOf(tap.lastText[tap.lastText.length - 1]).selection.filter(function(e) { return e.selected; })
    .map(function(e) { return e.id; }), ["t", "a"]);
  assert.deepEqual(results.steps["touch-tap-again"].ids, ["t"], "a second tap did not unmark Cart");
  assert.deepEqual(results.steps["pen-tap"].ids, ["t", "c"], "a pen's tap did not mark Receipt");

  const drag = results.steps["touch-drag"];

  assert.deepEqual(drag.ids, ["t", "c"], "a finger's drag changed the selection");
  assert.equal(drag.band, false);
  assert.deepEqual(results.steps["touch-background"].ids, [], "a tap on the background did not clear the selection");
});

test("the help button's tooltip shows the tool, the last press, what it did, what the chat was told and the last error", { skip: skip }, function()
{
  const steps = results.steps;

  assert.match(steps.shown.help, /^Viewer help \(viewer [^)]+\)\n/);
  assert.match(steps.shown.help, /\nTool: hand · diagram ready · tools shown · 0 marked\n/);
  assert.match(steps.shown.help, /\nLast pointer: none yet\n/);
  assert.match(steps.shown.help, /\nLast error: none\n/);
  assert.match(steps.shown.help, /\nFrame \d+×\d+, loaded \d+ s ago$/);
  assert.match(steps["hand-click"].help, /\nLast pointer: pointerup, mouse, on the diagram, \d+ s ago \(1 presses, 0 moves in the last\)\n/);
  assert.match(steps["hand-click"].help, /\nLast result: hand tool: it pans, the cursor tool marks, /);
  assert.match(steps["hand-pen-tap"].help, /\nLast pointer: pointerup, pen, on the diagram, /);
  assert.match(steps.cursor.help, /\nTool: cursor · /);
  assert.match(steps.cursor.help, /\nLast pointer: pointerup, mouse, on the cursor tool, /);
  assert.match(steps.cursor.help, /\nLast result: cursor tool on, /);
  assert.match(steps.payment.help, /\nTool: cursor · diagram ready · tools shown · 1 marked\n/);
  assert.match(steps.payment.help, /\nLast result: marked b, /);
  assert.match(steps["toggle-off"].help, /\nLast result: unmarked b, /);
  assert.match(steps.background.help, /\nLast result: background: cleared, /);
  assert.match(steps.band.help, /\nLast pointer: pointerup, mouse, on the diagram, \d+ s ago \(\d+ presses, [1-9]\d* moves in the last\)\n/);
  assert.match(steps.band.help, new RegExp("\\nLast result: rubberband: " + steps.band.ids.length + " marked, "));
  assert.match(steps.band.help, /\nChat told: \d+ marked, sent, /);
  assert.match(steps["touch-tap"].help, /\nLast pointer: pointerup, touch, on the diagram, /);
  assert.match(steps["touch-tap"].help, /\nLast result: marked a, /);
  assert.match(steps["touch-drag"].help, /\nLast result: finger drag: it scrolls, a tap marks, /);
  assert.match(steps.error.help, /\nLast error: [^\n]*a test failure[^\n]*, \d+ s ago\n/);
});

test("a finger's tap on the help button opens a menu with the help and the tooltip's lines", { skip: skip }, function()
{
  const menu = results.steps["help-touch"].menu;

  assert.ok(menu != null, "no menu after a tap on the help button");
  assert.equal(menu[0], "Viewer help");
  assert.match(menu[1], /^Tool: cursor · diagram ready · tools shown · 0 marked$/);
  assert.match(menu[2], /^Last pointer: pointerup, touch, on the diagram, /, "the tap on the help button replaced the last press");
  assert.match(menu.join("\n"), /\nLast error: [^\n]*a test failure/);
  assert.match(menu[menu.length - 1], /^Frame \d+×\d+, loaded \d+ s ago, viewer [^ ]+$/, "the menu doesn't name the build");
  assert.equal(results.steps.error.menu, null);
});

test("a mouse click on the help button opens the same menu, with the host the frame is shown in", { skip: skip }, function()
{
  const menu = results.steps["help-click"].menu;

  assert.equal(results.steps["help-click-closed"].menu, null, "a click didn't close the open menu");
  assert.ok(menu != null, "no menu after a mouse click on the help button (a tooltip shows in no screenshot)");
  assert.equal(menu[0], "Viewer help");
  assert.match(menu[1], /^Tool: cursor · diagram ready · tools shown · 0 marked$/);
  assert.match(menu.join("\n"), /\nHost: [^\n]* · (Chrome|Electron|Edg)\/[0-9.]+\n/, "no host line with the browser");
  assert.match(menu[menu.length - 1], /^Frame \d+×\d+, loaded \d+ s ago, viewer [^ ]+$/);
  assert.match(results.steps["help-click"].help, /\nHost: /, "the tooltip has no host line");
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

// Share's Copy and Export take the marked cells while cells are marked, and
// the whole diagram while none are (runExports)
const exportSkip = skip || ((results.exports == null) ? "the viewer could not be loaded for Share" : false);

function fileOf(xml)
{
  return '<mxfile><diagram name="Page-1" id="page-1">' + xml + "</diagram></mxfile>";
}

function byUri(downloads)
{
  return downloads.slice().sort(function(a, b) { return a.uri < b.uri ? -1 : 1; });
}

const BLUE = ["rgb(0, 134, 204)", "rgb(77, 184, 255)"];

test("with nothing marked, Share copies and exports the whole diagram, as before, and Copy link holds it", { skip: exportSkip }, function()
{
  const exp = results.exports;
  const done = exp.noneDone;

  assert.deepEqual(exp.none.ids, []);
  assert.equal(exp.none.forSelection, false);
  assert.equal(exp.none.share.title, "Share, copy or export the diagram");
  assert.equal(exp.none.share.label, "Share");
  assert.equal(exp.none.share.shown, true);
  assert.equal(exp.none.menu, null, "the menu is open before Share is pressed");
  assert.deepEqual(exp.noneMenu.menu, ["# Share", "Copy link", "Copy as XML", "Export as .drawio", "Export as PNG",
    "Export as SVG", "# Present", "Explore"]);
  assert.equal(exp.noneImages, 2, "the PNG and the SVG were not saved");
  assert.equal(done.menu, null, "the menu stays open after its entry ran");
  assert.equal(done.copied.length, 2);
  assert.equal(done.copied[0], done.currentXml);
  // The browser copied both, and Share said so
  assert.deepEqual(done.copyResults, [true, true]);
  assert.equal(exp.noneCopiedLabel, "Copied!");

  const link = done.copied[1];

  assert.ok(link.startsWith("https://viewer.diagrams.net/?lightbox=1&viewer-ui=modern&edit=_blank&layers=1&nav=1&dark=auto#R"),
    link.substring(0, 110));
  assert.equal(linkXml(link), done.currentXml, "the link doesn't hold the diagram");

  const files = byUri(done.downloads);

  assert.deepEqual(files.map(function(f) { return f.uri; }),
    ["file:///diagram.drawio", "file:///diagram.drawio.png", "file:///diagram.drawio.svg"]);
  assert.equal(files[0].text, fileOf(done.currentXml));
  assert.equal(pngOf(files[1].blob).file, fileOf(done.currentXml));
  assert.equal(svgOf(files[2].text).file, fileOf(done.currentXml));
  assert.match(files[2].text, /Receipt/);
  assert.match(files[2].text, /Triage/);
  assert.match(files[2].text, /retry/, "the whole diagram's SVG has no line back from Payment to Cart");
});

test("a link longer than the limit is disabled, says to export instead, and copies nothing", { skip: exportSkip }, function()
{
  const exp = results.exports;

  assert.deepEqual(exp.long.menu.slice(0, 3), ["# Share", "- Copy link", "Copy as XML"]);
  assert.equal(exp.long.hints[0], "Too large for a link: use Export as .drawio");
  assert.ok(exp.longClicked.menu != null, "a click on the disabled entry closed the menu");
  assert.equal(exp.longClicked.copied.length, exp.noneDone.copied.length, "the disabled entry copied something");
});

test("with cells marked, Share says it takes the selection, in its tooltip, its menu and its color", { skip: exportSkip }, function()
{
  const exp = results.exports;
  const marked = exp.marked;

  assert.deepEqual(marked.ids, ["a", "b", "e1"]);
  assert.equal(marked.forSelection, true);
  assert.equal(marked.share.title, "Share, copy or export the selection (3 shapes)");
  assert.equal(marked.share.label, "Share selection");
  assert.equal(marked.open.title, exp.none.open.title, "Open in draw.io still opens the whole diagram");
  assert.ok(BLUE.indexOf(marked.share.color) >= 0, "Share is not blue while cells are marked: " + marked.share.color);
  assert.notEqual(exp.none.share.color, marked.share.color);
  assert.equal(exp.shareTip.shown, true);
  assert.equal(exp.shareTip.text, "Share, copy or export the selection (3 shapes)");
  assert.deepEqual(exp.menu.menu, ["# Share", "Copy selection as link", "Copy selection as XML",
    "Export selection as .drawio", "Export selection as PNG", "Export selection as SVG", "# Present", "Explore"]);
  assert.equal(exp.menu.hints[0], "Opens a copy, edits aren't saved back");
  assert.deepEqual(exp.markedDone.ids, ["a", "b", "e1"], "Copy or Export changed the selection");
  assert.equal(linkXml(exp.markedDone.copied[3]), exp.markedDone.copied[2], "the link doesn't hold the selection");
});

test("Explore opens draw.io's explorer at the first marked shape; Escape closes it and gives the focus back to Share", { skip: exportSkip }, function()
{
  const exp = results.exports;

  assert.equal(exp.explore.open, true, "the explorer did not open");
  assert.equal(exp.explore.focus, "a");
  assert.equal(exp.explore.covers, true, "the explorer doesn't cover the frame");
  assert.equal(exp.explore.label, "Explore");
  assert.equal(exp.explore.menuShown, false);
  assert.equal(exp.explored.open, false, "Escape did not close the explorer");
  assert.equal(exp.explored.dialogs, 0);
  assert.equal(exp.explored.activeId, "share-btn");
  assert.deepEqual(exp.explored.ids, ["a", "b", "e1"], "closing the explorer dropped the marks");
});

test("Share takes only the marked cells, not a line between them that isn't marked, with their ids, cropped to them", { skip: exportSkip }, function()
{
  const exp = results.exports;
  const done = exp.markedDone;
  const cells = exp.markedCells;
  const xml = done.copied[2];

  assert.equal(done.copied.length, 4);
  assert.deepEqual(cells.map(function(c) { return c.id; }), ["0", "1", "a", "b", "e1"],
    "not just the marked cells: the line back from Payment to Cart isn't marked");
  assert.deepEqual(cells.filter(function(c) { return c.id == "e1"; }).map(function(c) { return [c.source, c.target]; }), [["a", "b"]]);
  assert.deepEqual(cells.filter(function(c) { return c.id == "a" || c.id == "b"; }).map(function(c) { return [c.x, c.y, c.parent]; }),
    [[40, 40, "1"], [260, 40, "1"]]);

  const files = byUri(done.downloads.slice(exp.noneDone.downloads.length));

  assert.deepEqual(files.map(function(f) { return f.uri; }),
    ["file:///selection.drawio", "file:///selection.drawio.png", "file:///selection.drawio.svg"]);
  assert.equal(files[0].text, fileOf(xml));

  const whole = byUri(exp.noneDone.downloads);
  const png = pngOf(files[1].blob);
  const svg = svgOf(files[2].text);

  assert.equal(png.file, fileOf(xml));
  assert.equal(svg.file, fileOf(xml));
  assert.match(files[2].text, /Payment/);
  assert.doesNotMatch(files[2].text, /Receipt|Triage|Support|retry/, "the SVG shows cells that aren't marked");
  assert.doesNotMatch(xml, /id="e3"/, "the copy has the line back from Payment to Cart, which isn't marked");
  assert.ok(svg.width < svgOf(whole[2].text).width - 150, "the SVG is not cropped to the marked cells: " + svg.width);
  assert.ok(svg.height < svgOf(whole[2].text).height / 2, "the SVG is not cropped to the marked cells: " + svg.height);
  assert.ok(png.width < pngOf(whole[1].blob).width - 300, "the PNG is not cropped to the marked cells: " + png.width);
});

test("without marks again, Copy takes the whole diagram; a lane comes with its contents, a line with loose ends where they are drawn", { skip: exportSkip }, function()
{
  const exp = results.exports;

  assert.deepEqual(exp.cleared.ids, []);
  assert.equal(exp.cleared.forSelection, false);
  assert.equal(exp.cleared.share.title, "Share, copy or export the diagram");
  assert.equal(exp.cleared.share.label, "Share");
  assert.equal(exp.lane.copied[4], exp.lane.currentXml);

  const cells = exp.laneCells;

  assert.deepEqual(exp.lane.ids, ["lane", "e2"]);
  assert.deepEqual(cells.map(function(c) { return c.id; }), ["0", "1", "e2", "lane", "t"], "not in the order they are drawn");

  const lane = cells[3];
  const t = cells[4];
  const e2 = cells[2];

  assert.deepEqual([lane.x, lane.y, lane.parent], [40, 160, "1"]);
  assert.deepEqual([t.x, t.y, t.parent], [220, 55, "lane"]);
  assert.deepEqual([e2.source, e2.target, e2.value], [null, null, "ok"]);
  assert.ok(e2.sourcePoint != null && Math.abs(e2.sourcePoint[0] - 380) <= 2 && Math.abs(e2.sourcePoint[1] - 70) <= 2,
    "the line's start is not where it is drawn: " + JSON.stringify(e2.sourcePoint));
  assert.ok(e2.targetPoint != null && Math.abs(e2.targetPoint[0] - 480) <= 2 && Math.abs(e2.targetPoint[1] - 70) <= 2,
    "the line's end is not where it is drawn: " + JSON.stringify(e2.targetPoint));
});

// Share on a host without files or clipboard, and on one with both (runShareMenu)
const shareSkip = skip || ((results.share == null) ? "the viewer could not be loaded for Share" : false);

test("Share shows where the host neither saves files nor grants the clipboard: Copy link, Copy as XML, Explore", { skip: shareSkip }, function()
{
  const menu = results.share.menu;

  assert.equal(menu.shown, true);
  assert.equal(menu.expanded, "true");
  assert.deepEqual(menu.entries, ["Copy link", "Copy as XML", "Explore"]);
  assert.deepEqual(menu.hints, ["Opens a copy, edits aren't saved back", "To paste into draw.io", "Follow the connections"]);
  assert.deepEqual(menu.glyphs, [true, true, true]);
  assert.deepEqual(menu.groups, [["Share", 2], ["Present", 1]]);
  assert.equal(menu.active, "Copy link", "the first entry doesn't have the focus");
});

test("the keyboard moves through Share's menu, and Escape closes it on Share", { skip: shareSkip }, function()
{
  assert.equal(results.share.down.active, "Copy as XML");
  assert.equal(results.share.up.active, "Explore", "ArrowUp from the first entry doesn't go to the last");
  assert.equal(results.share.closed.shown, false);
  assert.equal(results.share.closed.expanded, "false");
  assert.equal(results.share.closed.active, "share-btn");
});

test("Share's menu fits a phone, and takes the dark colors", { skip: shareSkip }, function()
{
  const phone = results.share.phone;

  assert.ok(phone.rect.left >= 0 && phone.rect.right <= phone.width, "the menu is cut off: " + JSON.stringify(phone.rect));
  assert.ok(phone.rect.top >= 0, "the menu is cut off at the top: " + JSON.stringify(phone.rect));
  assert.notEqual(results.share.dark.background, results.share.menu.background);
});

test("with files and the clipboard, every entry of Share shows without scrolling in the lowest frame: the hints go, the reason of a disabled entry stays", { skip: shareSkip }, function()
{
  const full = results.share.full;

  assert.ok(full != null, "the host with files and the clipboard did not load");
  assert.deepEqual(full.entries, ["Copy link", "Copy as XML", "Copy as Image", "Copy as SVG", "Export as .drawio",
    "Export as PNG", "Export as SVG", "- Explore"]);
  assert.ok(full.rect.top >= 0, "the menu is cut off at the top: " + JSON.stringify(full.rect));
  assert.equal(full.scrolls, false, "the menu scrolls, Explore is out of sight: " + JSON.stringify(full.rect));
  assert.deepEqual(full.shownHints, ["No shape has a connection"]);
  assert.equal(full.hints[0], "Opens a copy, edits aren't saved back", "the hint is gone for a screen reader too");
});

test("a diagram without lines has Explore disabled, and a click on it opens nothing", { skip: shareSkip }, function()
{
  assert.ok(results.share.lone != null, "the diagram without lines did not load");
  assert.deepEqual(results.share.lone.entries, ["Copy link", "Copy as XML", "- Explore"]);
  assert.equal(results.share.lone.hints[2], "No shape has a connection");
  assert.equal(results.share.loneClicked.shown, true);
  assert.equal(results.share.loneClicked.explorer, false);
});

test("Share has no Explore where the tool call didn't ask for it, or asked with a value that isn't true", { skip: shareSkip }, function()
{
  for (const name of ["noExplore", "invalidExplore"])
  {
    const menu = results.share[name];

    assert.ok(menu != null, name + ": the diagram did not load");
    assert.deepEqual(menu.entries, ["Copy link", "Copy as XML"], name);
    assert.deepEqual(menu.groups, [["Share", 2]], name);
  }
});

// The findings of the review (runFindings, runReset)
const pngSkip = skip || ((results.png == null) ? "the viewer could not be loaded for the PNGs" : false);

// As draw.io's Copy as Image (EditorUi.copyImage): a diagram without a page
// color goes transparent, so the picture takes the page it is pasted on
test("Copy as Image and Export as PNG are transparent where the diagram has no page color", { skip: pngSkip }, function()
{
  const png = results.png;

  for (const name of ["copy", "export"])
  {
    assert.equal(png[name].error, undefined, name + ": " + png[name].error);
    assert.equal(png[name].type, "image/png", name);
    assert.equal(png[name].corner[3], 0, name + " has a background: " + png[name].corner);
    assert.ok(png[name].clear > 0.3, name + " is clear on " + png[name].clear);
    assert.ok(png[name].light > 0.5, name + " isn't in the light colors: " + png[name].light);
  }

  assert.deepEqual(png.lightMenu.menu.filter(function(label) { return /Light/.test(label); }), [],
    "the light PNG is offered in the light color scheme");
});

test("a diagram with a page color keeps it in Copy as Image and Export as PNG", { skip: pngSkip }, function()
{
  const png = results.png;

  for (const name of ["pageColor", "pageColorExport"])
  {
    assert.equal(png[name].error, undefined, name + ": " + png[name].error);
    assert.deepEqual(png[name].corner, [255, 242, 204, 255], name);
    assert.equal(png[name].clear, 0, name);
  }
});

// A PNG can't follow light and dark mode: in dark mode it is as shown, and
// the menu has a light one beside it, transparent too
test("in dark mode the PNG is dark as shown, and Share has a light one beside it to copy and to save", { skip: pngSkip }, function()
{
  const png = results.png;

  assert.deepEqual(png.darkMenu.menu, ["# Share", "Copy link", "Copy as XML", "Copy as Image", "Copy as Light Image",
    "Copy as SVG", "Export as .drawio", "Export as PNG", "Export as Light PNG", "Export as SVG", "# Present", "Explore"]);

  for (const name of ["darkCopy", "darkExport", "lightCopy", "lightExport"])
  {
    assert.equal(png[name].error, undefined, name + ": " + png[name].error);
    assert.equal(png[name].type, "image/png", name);
    assert.equal(png[name].corner[3], 0, name + " has a background: " + png[name].corner);
  }

  assert.ok(png.darkCopy.light < 0.5, "the copy isn't dark: " + png.darkCopy.light);
  assert.ok(png.darkExport.light < 0.5, "the export isn't dark: " + png.darkExport.light);
  assert.ok(png.lightCopy.light > 0.5, "the light copy isn't light: " + png.lightCopy.light);
  assert.ok(png.lightExport.light > 0.5, "the light export isn't light: " + png.lightExport.light);
});

// draw.io's SVG with theme auto: its colors as light-dark() pairs, so it
// follows the page it is shown on, also when made in dark mode
test("the SVG made in dark mode still follows light and dark mode, with no page of its own", { skip: pngSkip }, function()
{
  const svg = results.png.darkSvg;

  assert.ok(svg != null, "no SVG saved");
  assert.match(svg, /light-dark\(/);
  assert.match(svg, /color-scheme:\s*light dark/);
});

const findingsSkip = skip || ((results.findings == null) ? "the viewer could not be loaded for the findings" : false);
const resetSkip = skip || ((results.reset == null) ? "the viewer could not be loaded for the reset" : false);

test("inline, a pen over the diagram with the cursor tool draws a band in any direction, while a finger still scrolls the chat", { skip: findingsSkip }, function()
{
  const pen = results.findings.pen;

  assert.equal(pen.before, "pan-y", "a finger's swipe scrolls the chat");
  assert.equal(pen.over, "none", "a pen over the diagram: the browser must not take its drag for a scroll");
  assert.equal(pen.gone, "pan-y", "the pen gone: a finger scrolls the chat again");
  assert.deepEqual(pen.moves, { stylus: true, finger: false }, "an Apple Pencil's touchmove is kept from scrolling, a finger's isn't");
  assert.equal(pen.down.finger, true, "while the pen is down, the touchmoves are kept from scrolling");
});

test("while a band is dragged, the chat and get_selection keep the selection from before it until it is let go", { skip: findingsSkip }, function()
{
  const f = results.findings;

  assert.deepEqual(f.held.local, ["a", "b"], "the band shows Payment marked");
  assert.deepEqual(f.held.chat, ["a"], "the chat got Cart, not the band's Payment");
  assert.deepEqual(f.held.tool, ["a"]);
  assert.deepEqual(f.released.local, ["a", "b"]);
  assert.deepEqual(f.released.chat, ["a", "b"]);
  assert.deepEqual(f.released.tool, ["a", "b"]);
});

test("a second pointer during a band leaves it alone: it ends with the mouse, hidden, its cells marked and sent", { skip: findingsSkip }, function()
{
  const f = results.findings;

  assert.equal(f.secondDuring.band, true);
  assert.deepEqual(f.secondDuring.local, ["a", "b", "e1"]);
  assert.equal(f.secondAfter.band, false, "the band stays on the diagram");
  assert.deepEqual(f.secondAfter.local, ["a", "b", "e1"]);
  assert.deepEqual(f.secondAfter.chat, ["a", "b", "e1"]);
});

test("a selected cell longer than the selection may be stays selected for the model, without its style", { skip: findingsSkip }, function()
{
  const image = results.findings.image;

  assert.deepEqual(image.local, ["img"]);
  assert.match(image.text, /^The user has selected one cell /);
  assert.deepEqual(image.chat, ["img"]);
  assert.deepEqual(image.tool, ["img"]);
});

test("a clear the host refuses is sent again", { skip: findingsSkip }, function()
{
  const refused = results.findings.refused;

  assert.deepEqual(results.findings.beforeRefused.chat, ["a"], "the chat had a before the clear");
  assert.equal(refused.count, 1, "the host refused the clear");
  assert.deepEqual(refused.local, []);
  assert.match(refused.text || "", /^The user has nothing selected/);
  assert.deepEqual(refused.chat, []);
});

test("two updates the host refuses within a second are sent again with the selection as it is", { skip: findingsSkip }, function()
{
  const twice = results.findings.refusedTwice;

  assert.equal(twice.count, 2, "the host refused the update for Cart and the one for Cart and Payment");
  assert.deepEqual(twice.local.slice().sort(), ["a", "b"]);
  assert.match(twice.text || "", /^The user has selected 2 cells /);
  assert.deepEqual(twice.chat.slice().sort(), ["a", "b"], "the chat got both once the host took updates again");
});

test("a band takes a turned box where it is drawn, and a curved line where its curve is drawn", { skip: findingsSkip }, function()
{
  const bands = results.findings.bands;

  assert.equal(results.findings.targets.points, 3);
  assert.deepEqual(bands.rotCorner, ["rot"], "the corner of the turned box, outside its unturned bounds");
  assert.deepEqual(bands.rotOutside, [], "inside its unturned bounds, outside the box");
  assert.deepEqual(bands.apex, ["cv"], "the top of the curve");
  assert.deepEqual(bands.bend, [], "the point that bends the curve, which the curve doesn't go through");
});

test("a band dragged out of the diagram over the toolbar takes no cell hidden there", { skip: findingsSkip }, function()
{
  const c = results.findings.clipped;

  assert.ok(c.p.top > c.bottom, "the box is under the container's bottom edge");
  assert.ok(c.p.top + c.p.height / 2 < c.height, "the box's middle is in the page");
  assert.deepEqual(c.visible, [], "the band's part in the diagram touches nothing");
  assert.deepEqual(c.after.local, []);
  assert.deepEqual(c.after.chat, []);
});

test("when the viewer is reset after the user marked cells, the chat is told they are no longer marked", { skip: resetSkip }, function()
{
  const r = results.reset;

  assert.deepEqual(r.marked.chat, ["a"]);
  assert.deepEqual(r.reset.local, []);
  assert.match(r.reset.text || "", /^The user has nothing selected/);
  assert.deepEqual(r.reset.chat, []);
});

// The questions about the selection (runSuggestions, runChatGptSuggestions)
const suggestionsSkip = skip || ((results.suggestions == null) ? "the viewer could not be loaded for the questions" : false);
const chatGptSkip = skip || ((results.chatGpt == null) ? "the viewer could not be loaded for ChatGPT" : false);

test("where the host takes messages, the badge is a button that opens questions about the selection under it", { skip: suggestionsSkip }, function()
{
  const s = results.suggestions;

  assert.equal(s.marked.badge, "1 selected · Ask about your selection");
  assert.equal(s.marked.role, "button");
  assert.equal(s.marked.tabIndex, "0");
  assert.equal(s.marked.hasPopup, "menu");
  assert.equal(s.marked.expanded, "false");
  assert.equal(s.marked.cursor, "pointer");
  assert.equal(s.marked.title, "The chat can see the marked shape: ask about it, or ask to change it. Click for questions to ask.");
  assert.equal(s.marked.menu, null);

  assert.deepEqual(s.open.menu, ["Explain “Payment”", "What is “Payment” connected to?", "Suggest a clearer label for “Payment”"]);
  assert.deepEqual(s.open.itemRoles, ["menuitem", "menuitem", "menuitem"]);
  assert.equal(s.open.menuLabel, "Ask about your selection");
  assert.equal(s.open.expanded, "true");
  assert.equal(s.open.focused, 0, "the first question has the focus");
  assert.equal(s.open.below, true, "the questions are not under the badge");
  assert.equal(s.open.inView, true);
  assert.deepEqual(s.open.ids, ["b"], "opening them changed the selection");
  assert.deepEqual(s.open.messages, [], "opening them sent a message");
});

test("Escape and a click beside the questions close them and keep the selection", { skip: suggestionsSkip }, function()
{
  const s = results.suggestions;

  assert.equal(s.escaped.menu, null);
  assert.equal(s.escaped.expanded, "false");
  assert.deepEqual(s.escaped.ids, ["b"], "Escape cleared the selection with the questions");
  assert.equal(s.escaped.focused, "badge", "the focus didn't go back to the badge");

  assert.notEqual(s.reopened.menu, null);
  assert.equal(s.outside.menu, null);
  assert.deepEqual(s.outside.ids, ["b"], "the click that closed them cleared the selection");
});

test("with the keyboard, Enter opens the questions, the arrows move, Enter sends one as the user's message", { skip: suggestionsSkip }, function()
{
  const s = results.suggestions;

  assert.notEqual(s.keyOpen.menu, null, "Enter on the badge opened nothing");
  assert.equal(s.keyOpen.focused, 0);
  assert.equal(s.keyDown.focused, 1);
  assert.equal(s.keySent.menu, null, "the questions stayed open after one was sent");
  assert.deepEqual(s.keySent.messages, [{ role: "user", text: "What is “Payment” connected to?", marked: ["b"], allDone: true }]);
});

test("a question goes out after the update with the selection, also when it is asked before that update was due", { skip: suggestionsSkip }, function()
{
  const s = results.suggestions;

  assert.equal(s.two.badge, "2 selected · Ask about your selection");
  assert.deepEqual(s.two.menu, ["Explain the selection", "Summarize these 2 shapes", "What connects these shapes?",
    "Compare “Payment” and “Receipt”"]);
  assert.deepEqual(s.twoSent.messages[1], { role: "user", text: "Summarize these 2 shapes", marked: ["b", "c"], allDone: true });
});

test("a message the host refuses: the badge says so for 2 s", { skip: suggestionsSkip }, function()
{
  const s = results.suggestions;

  assert.equal(s.refused.badge, "Could not send");
  assert.equal(s.afterRefused.badge, "2 selected · Ask about your selection");
  assert.deepEqual(s.afterRefused.ids, ["b", "c"]);
});

test("the questions follow the dark color scheme, and a finger opens and sends them", { skip: suggestionsSkip }, function()
{
  const s = results.suggestions;

  function lightness(color)
  {
    const rgb = color.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);

    return (rgb[0] + rgb[1] + rgb[2]) / 3;
  }

  assert.ok(lightness(s.open.colors.menu) > 200 && lightness(s.open.colors.item) < 100,
    "light: " + JSON.stringify(s.open.colors));
  assert.ok(lightness(s.dark.colors.menu) < 80 && lightness(s.dark.colors.item) > 160,
    "dark: " + JSON.stringify(s.dark.colors));

  assert.deepEqual(s.touchOpen.menu, s.two.menu);
  assert.ok(s.touchOpen.itemHeight >= 32, "a question " + s.touchOpen.itemHeight + " px tall is small for a finger");
  assert.equal(s.touchSent.menu, null);
  assert.equal(s.touchSent.messages[s.touchSent.messages.length - 1].text, "What connects these shapes?");
});

test("in ChatGPT the question goes out with sendFollowUpMessage", { skip: chatGptSkip }, function()
{
  const s = results.chatGpt;

  assert.equal(s.marked.role, "button");
  assert.deepEqual(s.open.menu, ["Explain “Payment”", "What is “Payment” connected to?", "Suggest a clearer label for “Payment”"]);
  assert.deepEqual(s.sent.followUps, [{ prompt: "Explain “Payment”" }]);
});

test("a bridge that throws: the badge says the question could not be sent, and the questions open again", { skip: chatGptSkip }, function()
{
  const s = results.chatGpt;

  assert.notEqual(s.throwOpen.menu, null);
  assert.equal(s.thrown.badge, "Could not send");
  assert.notEqual(s.afterThrown.menu, null, "the badge opens nothing after a bridge that threw");
});

// The question and the update with the selection it waits for
// (runAskFindings)
const askingSkip = skip || ((results.asking == null) ? "the viewer could not be loaded for the questions" : false);

test("a question waits for the retry of a refused update with the selection", { skip: askingSkip }, function()
{
  const s = results.asking.retry;

  assert.equal(s.question, "Summarize these 2 shapes");
  assert.deepEqual(s.sent, [{ role: "user", text: "Summarize these 2 shapes", marked: ["b", "c"], allDone: true }],
    "the question went out before the host had the shapes it is about");
});

test("a question about a selection the host refuses to take is not sent, and the badge says so", { skip: askingSkip }, function()
{
  const s = results.asking.refused;

  assert.equal(s.question, "Explain “Cart”");
  assert.deepEqual(s.sent, [], "the question went out without the shape it is about");
  assert.equal(s.badge, "Could not send");
});

test("a question waits for an update of the diagram that is due and takes the selection with it", { skip: askingSkip }, function()
{
  const s = results.asking.diagram;

  assert.deepEqual(s.sent, [{ role: "user", text: "Summarize these 2 shapes", marked: ["b", "c"], allDone: true }],
    "the question overtook the update with the selection");
});

test("a shape marked while a question waits doesn't change what it is about; the host gets it after the question", { skip: askingSkip }, function()
{
  const s = results.asking.changed;

  assert.deepEqual(s.sent, [{ role: "user", text: "Summarize these 2 shapes", marked: ["b", "c"], allDone: true }],
    "the question went out with another selection than the one it is about");
  assert.deepEqual(s.context, ["a", "b", "c"], "the host didn't get the selection made while the question waited");
});

test("Enter held on the badge opens the questions and sends none", { skip: askingSkip }, function()
{
  const s = results.asking;

  assert.notEqual(s.heldEnter.menu, null, "the questions didn't open, or closed again");
  assert.deepEqual(s.heldEnter.sent, [], "the repeat of Enter sent the first question");
});
