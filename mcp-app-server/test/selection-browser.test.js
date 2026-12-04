import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { buildHtml } from "../src/shared.js";

// The user switches the finished inline diagram from the hand tool (pan, the
// default) to the cursor tool and selects cells with the mouse: a click
// toggles a cell, a click on the background clears, a drag draws a rubberband
// that adds every cell it touches. The model gets them: with the next message
// (ui/update-model-context, after the diagram's own update) and from the
// app's tool get_selection. Runs the app's HTML in a headless Chrome, Edge or
// Chromium with a stand-in for the MCP Apps host, and clicks and drags with
// the browser's own mouse, touch and pen events.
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

// A host that also saves files (ui/download-file, kept in window.__downloads),
// for Copy and Export, and whose copies are kept in window.__copied
const EXPORT_STUB = APP_STUB.replace("{ updateModelContext: { text: {} } }",
  "{ updateModelContext: { text: {} }, downloadFile: {} }") +
  "App.prototype.downloadFile = function(request) { (window.__downloads = window.__downloads || []).push(request);" +
  " return Promise.resolve({ isError: false }); };" +
  "(function() { var exec = document.execCommand.bind(document);" +
  " document.execCommand = function(command) { if (command === 'copy') { var all = document.querySelectorAll('textarea');" +
  " (window.__copied = window.__copied || []).push(all[all.length - 1].value); } return exec.apply(null, arguments); }; })();";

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
// back to a decision: Copy and Export (runExports) mark both boxes and the
// line from Cart to Payment, but not this one
const EXPORT_XML = XML.replace("</root>",
  '<mxCell id="e3" value="retry" style="edgeStyle=orthogonalEdgeStyle;html=1;exitX=0.5;exitY=0;entryX=0.5;entryY=0;" edge="1" parent="1" source="b" target="a">' +
  '<mxGeometry relative="1" as="geometry"/></mxCell></root>');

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

  return { evaluate: evaluate, click: click, drag: drag, tap: tap, swipe: swipe, enableTouch: enableTouch, key: key,
    screenshot: screenshot, resize: resize, hover: hover };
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

// Runs in the page: what Copy and Export say they take, and what they took
function exportState()
{
  function button(id)
  {
    var el = document.getElementById(id);

    return { title: el.getAttribute("title") || el.getAttribute("data-viewer-tip"), label: el.getAttribute("aria-label"),
      color: getComputedStyle(el).color, shown: el.offsetParent != null };
  }

  return {
    ids: selectedCellIds.slice(),
    copy: button("copy-xml-btn"),
    copyMenu: button("copy-menu-btn"),
    export: button("export-btn"),
    exportMenu: button("export-menu-btn"),
    open: button("open-drawio"),
    forSelection: ["copy-split", "export-split"].filter(function(id)
    {
      return document.getElementById(id).classList.contains("for-selection");
    }),
    menu: document.querySelector("#toolbar-menu.shown") != null ? Array.prototype.map.call(
      document.querySelectorAll("#toolbar-menu button"), function(el) { return el.textContent; }) : null,
    copied: (window.__copied || []).slice(),
    downloads: (window.__downloads || []).map(function(request)
    {
      var r = request.contents[0].resource;

      return { uri: r.uri, mimeType: r.mimeType, text: r.text, blob: r.blob };
    }),
    currentXml: currentXml
  };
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

// Copy and Export on a page of their own, whose host saves files: with
// nothing marked, then with Cart, Payment and the line from Cart to Payment
// marked (not the line back), then with the lane and the line from Payment
// to Receipt
async function runExports(cdp, htmlFile, shots)
{
  var page = await openPage(cdp, pathToFileURL(htmlFile).href);

  if (await page.evaluate(render, EXPORT_XML) !== true)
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

  // Nothing marked: the whole diagram, as before
  exp.none = await page.evaluate(exportState);
  await press("copy-xml-btn");
  await press("export-btn");
  exp.noneImages = await page.evaluate(exportImages);
  exp.noneDone = await page.evaluate(exportState);

  // Cart, Payment and the line from Cart to Payment marked: the line back
  // from Payment to Cart stays out
  await press("select-tool-btn");
  await page.click(at.a.x, at.a.y);
  await page.click(at.b.x, at.b.y);
  await page.click(at.e1.x, at.e1.y);
  exp.marked = await page.evaluate(exportState);

  var copyAt = await center("copy-xml-btn");

  await page.hover(copyAt.x, copyAt.y, 900);
  exp.copyTip = await page.evaluate(tipOf, "copy-xml-btn");

  if (shots != null)
  {
    await page.screenshot(path.join(shots, "export-tip.png"));
  }

  await press("copy-xml-btn");
  await press("export-btn");
  await press("export-menu-btn");
  exp.menu = await page.evaluate(exportState);

  if (shots != null)
  {
    await page.screenshot(path.join(shots, "export-menu.png"));
  }

  await press("export-menu-btn");
  exp.markedImages = await page.evaluate(exportImages);
  exp.markedDone = await page.evaluate(exportState);
  exp.markedCells = await page.evaluate(cellsOf, exp.markedDone.copied[1]);

  if (shots != null)
  {
    exp.markedDone.downloads.forEach(function(file)
    {
      var name = file.uri.substring(file.uri.lastIndexOf("/") + 1);

      fs.writeFileSync(path.join(shots, name), (file.blob != null) ? Buffer.from(file.blob, "base64") : file.text);
    });
  }

  // Escape: the whole diagram again
  await page.key("Escape");
  exp.cleared = await page.evaluate(exportState);
  await press("copy-xml-btn");

  // The lane with its task, and the line from Payment to Receipt alone
  var e2 = await page.evaluate(function()
  {
    var b = streamGraph.view.getState(streamGraph.getModel().getCell("b")).shape.node.getBoundingClientRect();
    var c = streamGraph.view.getState(streamGraph.getModel().getCell("c")).shape.node.getBoundingClientRect();

    return { x: b.right + (c.left - b.right) / 4, y: b.top + b.height / 2 };
  });

  await page.click(at.lane.x, at.lane.y);
  await page.click(e2.x, e2.y);
  await press("copy-xml-btn");
  exp.lane = await page.evaluate(exportState);
  exp.laneCells = await page.evaluate(cellsOf, exp.lane.copied[exp.lane.copied.length - 1]);

  return exp;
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

  fs.writeFileSync(htmlFile, buildHtml(APP_STUB, "", null, {}));
  fs.writeFileSync(exportFile, buildHtml(EXPORT_STUB, "", null, {}));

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

    return { steps: steps, tips: tips, exports: await runExports(cdp, exportFile, shots) };
  }
  finally
  {
    await cdp.close();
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

test("the toolbar has its groups, each a pill: the tools, zoom, open and copy, fullscreen and expand, help", { skip: skip }, function()
{
  const bar = results.steps.shown.toolbar;

  assert.deepEqual(bar.groups.map(function(g) { return g.id; }),
    ["tool-group", "zoom-group", "file-group", "view-group", "help-group"],
    "the layout group has nothing to show for this diagram and is left out");
  assert.deepEqual(bar.groups.map(function(g) { return g.buttons; }), [
    ["hand-tool-btn", "select-tool-btn"],
    ["zoom-out-btn", "zoom-in-btn", "zoom-fit-btn"],
    ["open-drawio", "copy-xml-btn"],
    ["fullscreen-btn", "expand-btn"],
    ["help-btn"]]);
  assertPills(bar, "");
  assert.equal(bar.compact, false);
  assert.deepEqual(bar.labels, ["Open in draw.io", "Copy"]);
  assert.equal(bar.overflow, false);
});

test("narrow, Open and Copy lose their labels, and on a phone the pills wrap whole", { skip: skip }, function()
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

// Copy and Export take the marked cells while cells are marked, and the
// whole diagram while none are (runExports)
const exportSkip = skip || ((results.exports == null) ? "the viewer could not be loaded for Copy and Export" : false);

function fileOf(xml)
{
  return '<mxfile><diagram name="Page-1" id="page-1">' + xml + "</diagram></mxfile>";
}

function byUri(downloads)
{
  return downloads.slice().sort(function(a, b) { return a.uri < b.uri ? -1 : 1; });
}

test("with nothing marked, Copy and Export take the whole diagram, as before", { skip: exportSkip }, function()
{
  const exp = results.exports;
  const done = exp.noneDone;

  assert.deepEqual(exp.none.ids, []);
  assert.deepEqual(exp.none.forSelection, []);
  assert.equal(exp.none.copy.title, "Copy diagram XML to clipboard");
  assert.equal(exp.none.copy.label, "Copy XML");
  assert.equal(exp.none.export.title, "Export as a draw.io file");
  assert.equal(exp.none.export.shown, true, "the host saves files, but there is no Export button");
  assert.equal(exp.noneImages, 2, "the PNG and the SVG were not saved");
  assert.deepEqual(done.copied, [done.currentXml]);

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

test("with cells marked, Copy and Export say they take the selection, in their tooltips, menus and color", { skip: exportSkip }, function()
{
  const exp = results.exports;
  const marked = exp.marked;

  assert.deepEqual(marked.ids, ["a", "b", "e1"]);
  assert.deepEqual(marked.forSelection, ["copy-split", "export-split"]);
  assert.equal(marked.copy.title, "Copy selection (3 shapes) as XML");
  assert.equal(marked.copy.label, "Copy selection as XML");
  assert.equal(marked.export.title, "Export selection (3 shapes) as a draw.io file");
  assert.equal(marked.export.label, "Export selection");
  assert.equal(marked.exportMenu.title, "More ways to export the selection");
  assert.equal(marked.open.title, exp.none.open.title, "Open in draw.io still opens the whole diagram");
  assert.ok(["rgb(0, 134, 204)", "rgb(77, 184, 255)"].indexOf(marked.copy.color) >= 0,
    "Copy is not blue while cells are marked: " + marked.copy.color);
  assert.ok(["rgb(0, 134, 204)", "rgb(77, 184, 255)"].indexOf(marked.export.color) >= 0);
  assert.notEqual(exp.none.copy.color, marked.copy.color);
  assert.equal(exp.copyTip.shown, true);
  assert.equal(exp.copyTip.text, "Copy selection (3 shapes) as XML");
  assert.equal(exp.menu.menu[0], "Export selection as .drawio");
  assert.ok(exp.menu.menu.length >= 2 && exp.menu.menu.every(function(label) { return label.indexOf("Export selection as ") == 0; }),
    "a menu entry doesn't say it takes the selection: " + exp.menu.menu.join(", "));
  assert.deepEqual(exp.markedDone.ids, ["a", "b", "e1"], "Copy or Export changed the selection");
});

test("Copy and Export take only the marked cells, not a line between them that isn't marked, with their ids, cropped to them", { skip: exportSkip }, function()
{
  const exp = results.exports;
  const done = exp.markedDone;
  const cells = exp.markedCells;
  const xml = done.copied[1];

  assert.equal(done.copied.length, 2);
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
  assert.deepEqual(exp.cleared.forSelection, []);
  assert.equal(exp.cleared.copy.title, "Copy diagram XML to clipboard");
  assert.equal(exp.cleared.export.label, "Export");
  assert.equal(exp.lane.copied[2], exp.lane.currentXml);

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
