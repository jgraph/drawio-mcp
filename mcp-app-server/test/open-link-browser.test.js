import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { buildHtml } from "../src/shared.js";
import { downloadFailure, startMirror } from "../test-support/viewer-mirror.js";

// "Open in draw.io" goes through the host (ui/open-link), which can refuse:
// Claude answers isError when the user dismisses its "Open external link"
// confirmation, and also without showing it while another approval waits,
// and the spec allows a JSON-RPC error (-32000). The click then did nothing.
// The viewer shows a small fallback above the button instead: a message, the
// edit link to copy and Copy XML. Runs the app's HTML in a headless Chrome,
// Edge or Chromium with an SDK stand-in whose ui/open-link answers as the
// test says, and clicks with the browser's own mouse.
//
// Needs a browser and the network (the viewer comes from viewer.diagrams.net,
// through the local mirror of test-support/viewer-mirror.js):
// without a browser (CHROME_PATH, or the usual install paths) or with
// DRAWIO_TEST_BROWSER=off the test is skipped, and so it is when the viewer
// can't be loaded. OPEN_LINK_SCREENSHOTS=<dir> keeps a picture of the fallback,
// light and dark.

const require = createRequire(import.meta.url);
const browserTools = require("../../plugins/claude-code/skills/drawio/scripts/mermaid-to-drawio.js");

// A host that declares openLinks and answers ui/open-link with
// window.__openLinkAnswer: "isError", "reject" (JSON-RPC -32000), "ok" or
// "defer", which answers only once the test settles it from
// window.__openLinkPending (a host that answers late, or the SDK's timeout).
// The requests are kept in window.__openLinks, the copies in window.__copied.
const APP_STUB = "var App = function() { this.tools = {}; };" +
  "App.prototype.connect = function() { return Promise.resolve(); };" +
  "App.prototype.getHostContext = function() { return null; };" +
  "App.prototype.getHostCapabilities = function() { return { updateModelContext: { text: {} }, openLinks: {} }; };" +
  "App.prototype.getHostVersion = function() { return null; };" +
  "App.prototype.sendSizeChanged = function() { return Promise.resolve(); };" +
  "App.prototype.requestDisplayMode = function() { return Promise.resolve(); };" +
  "App.prototype.registerTool = function(name, config, cb) { this.tools[name] = { config: config, cb: cb }; };" +
  "App.prototype.updateModelContext = function() { return Promise.resolve(); };" +
  "App.prototype.openLink = function(params) { (window.__openLinks = window.__openLinks || []).push(params.url);" +
  " var answer = window.__openLinkAnswer;" +
  " if (answer === 'defer') { return new Promise(function(resolve, reject) {" +
  " (window.__openLinkPending = window.__openLinkPending || []).push({ resolve: resolve, reject: reject }); }); }" +
  " if (answer === 'reject') { var e = new Error('MCP error -32000: Link opening denied by user'); e.code = -32000;" +
  " return Promise.reject(e); }" +
  " return Promise.resolve(answer === 'isError' ? { isError: true } : {}); };" +
  "(function() { var exec = document.execCommand.bind(document);" +
  " document.execCommand = function(command) { if (command === 'copy') { var all = document.querySelectorAll('textarea');" +
  " (window.__copied = window.__copied || []).push(all[all.length - 1].value); } return exec.apply(null, arguments); }; })();";

const BOX = "rounded=1;whiteSpace=wrap;html=1;";
const XML = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  '<mxCell id="a" value="Receive order" style="' + BOX + '" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="40" width="140" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="b" value="Ship order" style="' + BOX + '" vertex="1" parent="1">' +
  '<mxGeometry x="260" y="40" width="140" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="e" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="a" target="b">' +
  '<mxGeometry relative="1" as="geometry"/></mxCell>' +
  '</root></mxGraphModel>';

const MESSAGE = "Couldn't open draw.io. Copy the link and paste it into your browser.";

function pakoDeflateJs()
{
  var entry = fileURLToPath(import.meta.resolve("pako"));

  return fs.readFileSync(path.join(path.dirname(entry), "..", "dist", "pako_deflate.min.js"), "utf-8");
}

async function openPage(cdp, url)
{
  var target = await cdp.send("Target.createTarget", { url: "about:blank" });
  var attached = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  var session = attached.sessionId;

  // An inline frame of a chat, as wide as Claude's
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 720, height: 520, deviceScaleFactor: 1,
    mobile: false }, session);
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

  // A click as the mouse makes it on the element with the id (or the first
  // one the selector finds), nothing where there is no such element (the
  // tests then say what is missing)
  async function click(id)
  {
    var r = await evaluate(function(id)
    {
      var el = document.getElementById(id) || document.querySelector(id);

      if (el == null || el.offsetWidth == 0)
      {
        return null;
      }

      var b = el.getBoundingClientRect();

      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    }, id);

    if (r == null)
    {
      return;
    }

    await clickAt(r.x, r.y);
  }

  async function clickAt(x, y)
  {
    var base = { x: x, y: y, button: "left", modifiers: 0 };

    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseMoved", button: "none" }, base), session);
    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mousePressed", clickCount: 1 }, base), session);
    await cdp.send("Input.dispatchMouseEvent", Object.assign({ type: "mouseReleased", clickCount: 1 }, base), session);
    await new Promise(function(resolve) { setTimeout(resolve, 300); });
  }

  async function key(name)
  {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name, windowsVirtualKeyCode: 27 }, session);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: 27 }, session);
    await new Promise(function(resolve) { setTimeout(resolve, 200); });
  }

  async function scheme(dark)
  {
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme",
      value: dark ? "dark" : "light" }] }, session);
    await new Promise(function(resolve) { setTimeout(resolve, 300); });
  }

  async function screenshot(file)
  {
    var shot = await cdp.send("Page.captureScreenshot", { format: "png" }, session);

    fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
  }

  return { evaluate: evaluate, click: click, clickAt: clickAt, key: key, scheme: scheme, screenshot: screenshot };
}

// Runs in the page: draws the diagram as a tool call does and waits until
// it is shown with its edit link
function render(xml)
{
  return new Promise(function(resolve)
  {
    var start = Date.now();
    var sent = false;

    (function poll()
    {
      if (Date.now() - start > 45000)
      {
        resolve(false);
        return;
      }

      if (!sent && document.readyState === "complete" && typeof Graph !== "undefined" &&
          window.app != null && typeof window.app.ontoolresult === "function")
      {
        sent = true;
        window.app.ontoolinput({ arguments: { xml: xml } });
        window.app.ontoolresult({ content: [{ type: "text", text: JSON.stringify({ xml: xml }) }] });
      }

      if (sent && window.customViewerInteractive && window.drawioEditUrl != null)
      {
        setTimeout(function() { resolve(true); }, 800);
        return;
      }

      setTimeout(poll, 100);
    })();
  });
}

// Runs in the page: what the fallback shows, and where
function fallbackState()
{
  var el = document.getElementById("open-fallback");

  if (el == null)
  {
    return { exists: false, shown: false, requests: (window.__openLinks || []).length,
      selected: (window.selectedCellIds || []).slice() };
  }

  var r = el.getBoundingClientRect();
  var btn = document.getElementById("open-drawio").getBoundingClientRect();
  var msg = document.getElementById("open-fallback-msg");
  var input = document.getElementById("open-fallback-url");
  var copyXml = document.getElementById("open-fallback-copy-xml");

  return {
    exists: true,
    shown: el.classList.contains("shown") && r.width > 0 && r.height > 0 && getComputedStyle(el).display !== "none",
    message: msg.textContent,
    alert: msg.getAttribute("role"),
    url: input.value,
    readOnly: input.readOnly,
    copyXmlShown: copyXml.offsetWidth > 0,
    editUrl: window.drawioEditUrl,
    xml: window.currentXml,
    requests: (window.__openLinks || []).length,
    lastRequest: (window.__openLinks || []).slice(-1)[0] || null,
    copied: (window.__copied || []).slice(),
    inWindow: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
    aboveButton: r.bottom <= btn.top + 1,
    selected: (window.selectedCellIds || []).slice()
  };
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

  var html = buildHtml(APP_STUB, pakoDeflateJs(), null, {});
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
    res.end(viewer);
  });

  await new Promise(function(resolve) { server.listen(0, "127.0.0.1", resolve); });

  var url = "http://127.0.0.1:" + server.address().port + "/viewer.html";
  var shots = process.env.OPEN_LINK_SCREENSHOTS || null;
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
        loaded = await page.evaluate(function() { return document.readyState === "complete"; });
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

    async function step(name, shot)
    {
      steps[name] = await page.evaluate(fallbackState);

      if (shots != null && shot)
      {
        fs.mkdirSync(shots, { recursive: true });
        await page.screenshot(path.join(shots, name + ".png"));
      }
    }

    function answer(kind)
    {
      return page.evaluate(function(kind) { window.__openLinkAnswer = kind; }, kind);
    }

    // Refused with isError: the fallback, then its two copies and its close
    await answer("isError");
    await page.click("open-drawio");
    await step("refused", true);
    await page.click("open-fallback-copy-link");
    await step("copied-link");
    await page.click("open-fallback-copy-xml");
    await step("copied-xml");
    await page.scheme(true);
    await step("refused-dark", true);
    await page.scheme(false);
    await page.click("open-fallback-close");
    await step("closed");

    // Refused with a JSON-RPC error, then Escape closes it
    await answer("reject");
    await page.click("open-drawio");
    await step("rejected");
    await page.key("Escape");
    await step("escaped");

    // Opened: nothing to show, and an open fallback goes away on a retry
    // that opens
    await answer("isError");
    await page.click("open-drawio");
    await answer("ok");
    await page.click("open-drawio");
    await step("opened");

    // Settles the oldest request still waiting for the host's answer
    function settle(how)
    {
      return page.evaluate(function(how)
      {
        return new Promise(function(resolve)
        {
          var p = window.__openLinkPending.shift();

          if (how === "reject")
          {
            var e = new Error("Request timed out");
            e.code = -32001;
            p.reject(e);
          }
          else
          {
            p.resolve(how === "isError" ? { isError: true } : {});
          }

          setTimeout(resolve, 200);
        });
      }, how);
    }

    // A refusal that comes after a retry that opened (a host that answers
    // late, the SDK's timeout) leaves the panel closed
    await answer("defer");
    await page.click("open-drawio");
    await answer("ok");
    await page.click("open-drawio");
    await settle("reject");
    await step("late-refusal");

    // A late refusal of the help link leaves the panel of a newer refusal of
    // "Open in draw.io" as it is
    await answer("defer");
    await page.click("help-btn");
    await page.click("#toolbar-menu button[role=menuitem]");
    await answer("isError");
    await page.click("open-drawio");
    await step("newer-refusal");
    await settle("isError");
    await step("late-help-refusal");
    await page.click("open-fallback-close");

    // Escape closes the panel and keeps the cells marked with the cursor
    // tool; the next Escape clears them, as before
    await page.click("select-tool-btn");
    var cell = await page.evaluate(function()
    {
      var state = streamGraph.view.getState(streamGraph.getModel().getCell("a"));
      var b = state.shape.node.getBoundingClientRect();

      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    });
    await page.clickAt(cell.x, cell.y);
    await answer("isError");
    await page.click("open-drawio");
    await step("marked-refused");
    await page.key("Escape");
    await step("marked-escaped");
    await page.key("Escape");
    await step("marked-escaped-twice");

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

test("a refused ui/open-link (isError) shows the link to copy above Open in draw.io", { skip: skip }, function()
{
  const s = results.steps.refused;

  assert.equal(s.requests, 1, "the click asked the host to open the link");
  assert.equal(s.lastRequest, s.editUrl, "with the edit link");
  assert.ok(s.exists && s.shown, "the fallback is shown");
  assert.equal(s.message, MESSAGE);
  assert.equal(s.alert, "alert", "screen readers announce it");
  assert.equal(s.url, s.editUrl, "the field holds the edit link");
  assert.equal(s.readOnly, true);
  assert.ok(s.copyXmlShown, "Copy XML is offered with it");
  assert.ok(s.inWindow, "the fallback is inside the frame");
  assert.ok(s.aboveButton, "the fallback is above the button");
});

test("the fallback copies the edit link and the diagram's XML", { skip: skip }, function()
{
  const link = results.steps["copied-link"];
  const xml = results.steps["copied-xml"];

  assert.equal(link.copied[link.copied.length - 1], link.editUrl);
  assert.equal(xml.copied[xml.copied.length - 1], xml.xml);
  assert.ok(xml.shown, "copying leaves the fallback open");
});

test("the fallback closes with its button and with Escape", { skip: skip }, function()
{
  assert.equal(results.steps.closed.shown, false);
  assert.equal(results.steps.escaped.shown, false);
});

test("a ui/open-link rejected with a JSON-RPC error (-32000) shows the fallback too", { skip: skip }, function()
{
  const s = results.steps.rejected;

  assert.ok(s.shown);
  assert.equal(s.message, MESSAGE);
  assert.equal(s.url, s.editUrl);
});

test("an opened link shows no fallback, and clears one left from a refusal", { skip: skip }, function()
{
  const s = results.steps.opened;

  assert.equal(s.lastRequest, s.editUrl);
  assert.equal(s.shown, false);
});

test("a refusal that comes after a retry that opened leaves the panel closed", { skip: skip }, function()
{
  const s = results.steps["late-refusal"];

  assert.equal(s.shown, false, "the first request's late refusal doesn't reopen the panel");
});

test("a late refusal of the help link doesn't replace the panel of a newer refusal", { skip: skip }, function()
{
  const newer = results.steps["newer-refusal"];
  const s = results.steps["late-help-refusal"];

  assert.equal(newer.lastRequest, newer.editUrl, "Open in draw.io was asked after the help link");
  assert.ok(newer.shown && newer.message === MESSAGE, "its refusal shows the panel");
  assert.ok(s.shown, "the panel stays");
  assert.equal(s.message, MESSAGE, "for Open in draw.io");
  assert.equal(s.url, s.editUrl, "with the edit link");
  assert.ok(s.copyXmlShown, "and Copy XML");
});

test("Escape closes the panel and keeps the marked cells", { skip: skip }, function()
{
  const refused = results.steps["marked-refused"];
  const escaped = results.steps["marked-escaped"];

  assert.deepEqual(refused.selected, ["a"], "the cursor tool marked the box");
  assert.ok(refused.shown, "the refusal shows the panel");
  assert.equal(escaped.shown, false, "Escape closes it");
  assert.deepEqual(escaped.selected, ["a"], "and leaves the box marked");
  assert.deepEqual(results.steps["marked-escaped-twice"].selected, [], "the next Escape clears it");
});
