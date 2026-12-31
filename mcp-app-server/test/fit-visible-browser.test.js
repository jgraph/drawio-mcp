import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { buildHtml } from "../src/shared.js";
import { downloadFailure, startMirror } from "../test-support/viewer-mirror.js";

// Fit and "Zoom in from the top" (1:1) place the diagram in the part of the
// card the user sees. In Claude.ai fullscreen is a side panel; back inline,
// the chat stays scrolled to its end, and the top of a tall card is above the
// chat's visible area. Fit and 1:1 placed the diagram in the whole card, so
// its title and first shape stayed hidden above the chat, with the card's
// visible part empty at the bottom. Runs the app's HTML in a frame of a host
// page with a scrolling chat, in a headless Chrome, Edge or Chromium, and
// presses the buttons with the browser's own mouse.
//
// Needs a browser and the network (the viewer comes from viewer.diagrams.net,
// through the local mirror of test-support/viewer-mirror.js):
// without a browser (CHROME_PATH, or the usual install paths) or with
// DRAWIO_TEST_BROWSER=off the test is skipped, and so it is when the viewer
// can't be loaded. FIT_SCREENSHOTS=<dir> keeps a picture of each step.

const require = createRequire(import.meta.url);
const browserTools = require("../../plugins/claude-code/skills/drawio/scripts/mermaid-to-drawio.js");

// A host as the page around the frame: its context, the frame's height from
// the app's size reports, and fullscreen
const APP_STUB = "var App = function() { this.tools = {}; };" +
  "App.prototype.connect = function() { return Promise.resolve(); };" +
  "App.prototype.getHostContext = function() { return window.parent.__host.ctx; };" +
  "App.prototype.getHostCapabilities = function() { return { updateModelContext: { text: {} } }; };" +
  "App.prototype.getHostVersion = function() { return null; };" +
  "App.prototype.sendSizeChanged = function(p) { window.parent.__host.sizeChanged(p); return Promise.resolve(); };" +
  "App.prototype.requestDisplayMode = function(p) { window.parent.__host.requestDisplayMode(p.mode);" +
  " return Promise.resolve({ mode: p.mode }); };" +
  "App.prototype.registerTool = function(name, config, cb) { this.tools[name] = { config: config, cb: cb }; };" +
  "App.prototype.updateModelContext = function() { return Promise.resolve(); };";

// A chat that scrolls below a header bar: a message, the frame, the answer.
// Fullscreen puts the frame over the whole page, as a panel does.
const HOST = "<!DOCTYPE html><html><head><style>" +
  "html, body { margin: 0; height: 100%; overflow: hidden; font: 14px sans-serif; background: #f4f3ef; }" +
  "#bar { height: 40px; background: #e8e6df; }" +
  "#chat { position: absolute; top: 40px; left: 0; right: 0; bottom: 0; overflow: auto; }" +
  "#col { width: 720px; margin: 0 auto; }" +
  "#f { display: block; width: 720px; height: 300px; border: 0; }" +
  "#f.fs { position: fixed; left: 0; top: 0; width: 100vw !important; height: 100vh !important; }" +
  ".msg { height: 200px; } .after { height: 300px; }" +
  "</style></head><body><div id=\"bar\"></div><div id=\"chat\"><div id=\"col\">" +
  "<div class=\"msg\">User: draw the order fulfillment process</div>" +
  "<iframe id=\"f\" src=\"/viewer.html\"></iframe>" +
  "<div class=\"after\">The flowchart is drawn above.</div></div></div><script>" +
  "window.__host = { ctx: { displayMode: 'inline', containerDimensions: { maxHeight: 6000 } }," +
  " sizeChanged: function(p) { if (__host.ctx.displayMode === 'inline') { document.getElementById('f').style.height = p.height + 'px'; } }," +
  " requestDisplayMode: function(mode) { var f = document.getElementById('f'); f.classList.toggle('fs', mode === 'fullscreen');" +
  " __host.ctx = Object.assign({}, __host.ctx, { displayMode: mode });" +
  " setTimeout(function() { f.contentWindow.app.onhostcontextchanged(__host.ctx); }, 50); } };" +
  "</script></body></html>";

function cell(id, value, style, x, y, w, h)
{
  return '<mxCell id="' + id + '" value="' + value + '" style="' + style + '" vertex="1" parent="1">' +
    '<mxGeometry x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" as="geometry"/></mxCell>';
}

function edge(id, source, target)
{
  return '<mxCell id="' + id + '" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="' +
    source + '" target="' + target + '"><mxGeometry relative="1" as="geometry"/></mxCell>';
}

// A tall flowchart with a title: taller than the inline card, so it fits
// smaller than 1:1 and the card shows its bottom gutter
const BOX = "rounded=1;whiteSpace=wrap;html=1;";
const XML = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  cell("title", "Order fulfillment", "text;html=1;fontSize=20;fontStyle=1;align=center;verticalAlign=middle;", 140, 0, 240, 30) +
  cell("start", "Start", "ellipse;whiteSpace=wrap;html=1;", 200, 60, 120, 60) +
  cell("receive", "Receive order", BOX, 180, 170, 160, 70) +
  cell("pay", "Payment ok?", "rhombus;whiteSpace=wrap;html=1;", 180, 290, 160, 90) +
  cell("pick", "Pick items", BOX, 180, 430, 160, 70) +
  cell("ship", "Ship", BOX, 180, 550, 160, 70) +
  cell("end", "End", "ellipse;whiteSpace=wrap;html=1;", 200, 680, 120, 60) +
  edge("e1", "start", "receive") + edge("e2", "receive", "pay") + edge("e3", "pay", "pick") +
  edge("e4", "pick", "ship") + edge("e5", "ship", "end") +
  '</root></mxGraphModel>';

async function openPage(cdp, url)
{
  var target = await cdp.send("Target.createTarget", { url: "about:blank" });
  var attached = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  var session = attached.sessionId;

  // A screen as tall as a laptop's: the inline card's cap follows it
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1,
    mobile: false, screenWidth: 1920, screenHeight: 1080 }, session);
  await cdp.send("Page.navigate", { url: url }, session);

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

  // A click as the mouse makes it, then the camera's ease
  async function click(x, y)
  {
    var base = { x: x, y: y, button: "left", modifiers: 0 };

    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseMoved", button: "none" }, base), session);
    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mousePressed", clickCount: 1 }, base), session);
    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseReleased", clickCount: 1 }, base), session);
    await new Promise(function(resolve) { setTimeout(resolve, 900); });
  }

  // A double-click as the mouse makes it, then the camera's ease
  async function dblclick(x, y)
  {
    var base = { x: x, y: y, button: "left", modifiers: 0 };

    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseMoved", button: "none" }, base), session);

    for (var n = 1; n <= 2; n++)
    {
      await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mousePressed", clickCount: n }, base), session);
      await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseReleased", clickCount: n }, base), session);
    }

    await new Promise(function(resolve) { setTimeout(resolve, 900); });
  }

  async function screenshot(file)
  {
    var shot = await cdp.send("Page.captureScreenshot", { format: "png" }, session);

    fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
  }

  return { evaluate: evaluate, click: click, dblclick: dblclick, screenshot: screenshot };
}

// Runs in the host page: draws the diagram in the frame as a tool call does
// and waits until it has stopped moving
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

      var f = document.getElementById("f");
      var w = (f != null) ? f.contentWindow : null;

      if (!sent && w != null && w.document.readyState === "complete" && typeof w.Graph !== "undefined" &&
          w.app != null && typeof w.app.ontoolresult === "function")
      {
        sent = true;
        w.app.ontoolinput({ arguments: { xml: xml } });
        w.app.ontoolresult({ content: [{ type: "text", text: JSON.stringify({ xml: xml }) }] });
      }

      var state = (sent && w.customViewerInteractive && w.streamGraph != null) ?
        w.streamGraph.view.getState(w.streamGraph.getModel().getCell("end")) : null;

      if (state != null && state.shape != null && state.shape.node != null)
      {
        var r = state.shape.node.getBoundingClientRect();
        var key = [r.left, r.top, r.width, f.offsetHeight].map(Math.round).join(",");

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

// Runs in the host page: where the title, the end, the card and the chat's
// visible area are, in the page's coordinates, and where to press
// Runs in the host page: scrolls the chat until the top of the card is the
// given px above the chat's visible top
function scrollCardAbove(above)
{
  var chat = document.getElementById("chat");
  var f = document.getElementById("f");
  var c = f.contentWindow.document.getElementById("diagram-container");
  var top = f.getBoundingClientRect().top + c.getBoundingClientRect().top + c.clientTop;

  chat.scrollTop += top - (chat.getBoundingClientRect().top - above);
}

// Runs in the host page: scrolls the chat on by px in steps of 20, a few
// frames apart, as a wheel or a trackpad does
function slideChat(px)
{
  var chat = document.getElementById("chat");

  return new Promise(function(resolve)
  {
    var left = px;

    (function next()
    {
      if (left <= 0)
      {
        setTimeout(resolve, 100);
        return;
      }

      chat.scrollTop += Math.min(20, left);
      left -= 20;
      requestAnimationFrame(function() { requestAnimationFrame(next); });
    })();
  });
}

function measure()
{
  var f = document.getElementById("f");
  var fr = f.getBoundingClientRect();
  var w = f.contentWindow;
  var d = w.document;

  function rect(el)
  {
    var r = el.getBoundingClientRect();

    return { top: fr.top + r.top, bottom: fr.top + r.bottom, x: fr.left + r.left + r.width / 2, y: fr.top + r.top + r.height / 2 };
  }

  function shape(id)
  {
    return rect(w.streamGraph.view.getState(w.streamGraph.getModel().getCell(id)).shape.node);
  }

  var container = d.getElementById("diagram-container");
  var cr = rect(container);
  var inner = { top: cr.top + container.clientTop, bottom: cr.top + container.clientTop + container.clientHeight };
  var chat = document.getElementById("chat").getBoundingClientRect();
  var fs = f.classList.contains("fs");

  return {
    mode: w.currentDisplayMode,
    title: shape("title").top,
    end: shape("end").bottom,
    card: { top: inner.top, bottom: inner.bottom, x: cr.x },
    // What the user sees of the card: inside the chat, or the whole page in fullscreen
    seen: {
      top: Math.max(inner.top, fs ? 0 : chat.top),
      bottom: Math.min(inner.bottom, fs ? window.innerHeight : chat.bottom)
    },
    fit: rect(d.getElementById("zoom-fit-btn")),
    fitLabel: d.getElementById("zoom-fit-btn").getAttribute("aria-label"),
    zoomedIn: w.dblclickZoomedIn,
    fullscreen: rect(d.getElementById("fullscreen-btn"))
  };
}

// The chat's height and how far it slides with both edges of the card out of
// view: the card is 800 px tall
const SHORT_CHAT = 420;
const SLIDE = 200;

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

  var html = buildHtml(APP_STUB, "", null, {});
  var mirror = await startMirror();
  var viewer;

  try
  {
    viewer = await mirror.localize(html);
  }
  catch (e)
  {
    await mirror.close();

    return { skip: "the viewer could not be loaded: " + downloadFailure(e) };
  }

  var server = http.createServer(function(req, res)
  {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(req.url.indexOf("/viewer.html") === 0 ? viewer : HOST);
  });

  await new Promise(function(resolve) { server.listen(0, "127.0.0.1", resolve); });

  var url = "http://127.0.0.1:" + server.address().port + "/host.html";
  var shots = process.env.FIT_SCREENSHOTS || null;
  var cdp = browserTools.launch(browser);

  try
  {
    var page;

    try
    {
      page = await openPage(cdp, url);
    }
    catch (e)
    {
      if (e.code !== "NO_SANDBOX")
      {
        throw e;
      }

      await cdp.close();
      cdp = browserTools.launch(browser, ["--no-sandbox"]);
      page = await openPage(cdp, url);
    }

    var loaded = false;

    for (var i = 0; i < 300 && !loaded; i++)
    {
      try
      {
        loaded = await page.evaluate(function() { return document.readyState === "complete" && window.__host != null; });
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

    if (!loaded || await page.evaluate(render, XML) !== true)
    {
      return { skip: "the viewer could not be loaded" };
    }

    var steps = {};

    async function step(name)
    {
      await new Promise(function(resolve) { setTimeout(resolve, 300); });
      steps[name] = await page.evaluate(measure);

      if (shots != null)
      {
        fs.mkdirSync(shots, { recursive: true });
        await page.screenshot(path.join(shots, name + ".png"));
      }

      return steps[name];
    }

    // Fit, then 1:1: a press while the button offers 1:1 comes first
    async function fitThenZoom(prefix)
    {
      var m = await step(prefix + "-before");

      if (m.fitLabel !== "Fit to view")
      {
        await page.click(m.fit.x, m.fit.y);
        m = await step(prefix + "-zoomed");
      }

      await page.click(m.fit.x, m.fit.y);
      m = await step(prefix + "-fit");
      await page.click(m.fit.x, m.fit.y);
      await step(prefix + "-1to1");
    }

    // The whole card in the chat, just below its top
    async function showWholeCard()
    {
      await page.evaluate(function()
      {
        document.getElementById("chat").scrollTop = document.querySelector(".msg").offsetHeight - 10;
      });
    }

    await showWholeCard();
    var m = await step("inline");
    await fitThenZoom("inline");

    await page.click(m.fullscreen.x, m.fullscreen.y);
    m = await step("fullscreen");
    await fitThenZoom("fullscreen");

    // Back inline; the chat stays at its end, as Claude.ai leaves it, and
    // the top of the card is above the chat's visible area
    await page.click(m.fullscreen.x, m.fullscreen.y);
    await new Promise(function(resolve) { setTimeout(resolve, 900); });
    await page.evaluate(function()
    {
      var chat = document.getElementById("chat");

      chat.scrollTop = chat.scrollHeight;
    });
    await fitThenZoom("back");

    // The whole card in view again: Fit uses all of it
    await showWholeCard();
    await fitThenZoom("whole");

    // A chat shorter than the card. Its top just out of view, zoomed in (by
    // the 1:1 before, or a double-click); the chat scrolls on with both edges
    // of the card out of view, where the share of it that shows stays the
    // same, and a double-click zooms out again: Fit uses the part that shows
    // now
    await page.evaluate(function(h)
    {
      document.getElementById("chat").style.bottom = (window.innerHeight - 40 - h) + "px";
    }, SHORT_CHAT);
    await page.evaluate(scrollCardAbove, 20);
    m = await step("slid-start");

    if (!m.zoomedIn)
    {
      await page.dblclick(m.card.x, (m.seen.top + m.seen.bottom) / 2);
    }

    await page.evaluate(slideChat, SLIDE);
    m = await step("slid-zoomed");
    await page.dblclick(m.card.x, (m.seen.top + m.seen.bottom) / 2);
    await step("slid-fit");

    return { steps: steps };
  }
  finally
  {
    await cdp.close();
    server.close();
    await mirror.close();
  }
}

const results = await run();
const skip = results.skip || false;

// The diagram whole in what the user sees of the card, the title 24 px below
// its top (with some slack) and End above its bottom gutter
function assertFitted(m, label)
{
  assert.ok(m.title - m.seen.top >= 12 && m.title - m.seen.top <= 60,
    label + ": the title is " + Math.round(m.title - m.seen.top) + " px below the visible top of the card");
  assert.ok(m.seen.bottom - m.end >= 12 && m.seen.bottom - m.end <= 80,
    label + ": End is " + Math.round(m.seen.bottom - m.end) + " px above the visible bottom of the card");
}

// 1:1 shows the top of the diagram at the visible top of the card
function assertTopShown(m, label)
{
  assert.ok(m.title - m.seen.top >= 12 && m.title - m.seen.top <= 40,
    label + ": the title is " + Math.round(m.title - m.seen.top) + " px below the visible top of the card");
}

test("inline, Fit shows the whole diagram in the card and 1:1 its top", { skip: skip }, function()
{
  assert.equal(results.steps["inline-fit"].mode, "inline");
  assertFitted(results.steps["inline-fit"], "inline Fit");
  assertTopShown(results.steps["inline-1to1"], "inline 1:1");
});

test("in fullscreen, Fit shows the whole diagram and 1:1 its top", { skip: skip }, function()
{
  assert.equal(results.steps["fullscreen-fit"].mode, "fullscreen");
  assertFitted(results.steps["fullscreen-fit"], "fullscreen Fit");
  assertTopShown(results.steps["fullscreen-1to1"], "fullscreen 1:1");
});

test("back inline with the card's top scrolled out of the chat, Fit and 1:1 use the part that shows", { skip: skip }, function()
{
  const fit = results.steps["back-fit"];

  assert.equal(fit.mode, "inline");
  assert.ok(fit.seen.top - fit.card.top > 100, "the chat hides the top of the card (" +
    Math.round(fit.seen.top - fit.card.top) + " px)");
  assertFitted(fit, "Fit after fullscreen");
  assertTopShown(results.steps["back-1to1"], "1:1 after fullscreen");
});

test("with the whole card in view again, Fit uses all of it", { skip: skip }, function()
{
  const fit = results.steps["whole-fit"];

  assert.ok(Math.abs(fit.seen.top - fit.card.top) < 1 && Math.abs(fit.seen.bottom - fit.card.bottom) < 1,
    "the whole card is in view");
  assertFitted(fit, "Fit with the whole card");
  assert.ok(fit.title - fit.card.top <= 40, "the title is at the top of the card");
});

test("in a chat shorter than the card, scrolled with both of its edges out of view, Fit uses the part that shows now", { skip: skip }, function()
{
  const start = results.steps["slid-start"];
  const fit = results.steps["slid-fit"];

  assert.equal(results.steps["slid-zoomed"].zoomedIn, true, "zoomed in before the slide");
  assert.equal(fit.zoomedIn, false, "the double-click zoomed out");

  assert.ok(start.card.bottom - start.card.top > SHORT_CHAT + SLIDE + 40, "the card (" +
    Math.round(start.card.bottom - start.card.top) + " px) is taller than the chat and the slide");
  assert.ok(start.seen.top - start.card.top > 10 && start.card.bottom - start.seen.bottom > SLIDE + 10,
    "both edges of the card are out of view before the slide");
  assert.ok(fit.seen.top - fit.card.top > SLIDE && fit.card.bottom - fit.seen.bottom > 10,
    "both edges of the card are out of view after the slide (" + Math.round(fit.seen.top - fit.card.top) + " px above, " +
    Math.round(fit.card.bottom - fit.seen.bottom) + " px below)");
  assertFitted(fit, "Fit after the slide");
});
