import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/shared.js";

// The viewer's links leave the sandbox through the host. In ChatGPT they go
// through window.openai.openExternal, whose trusted targets come from
// openai/widgetCSP redirect_domains, and the fullscreen header's own "Open in
// draw.io" button gets the diagram as its target. openUrl and setOpenInAppUrl
// run in the app's HTML, so they are taken from the source of the template.

const source = readFileSync(new URL("../src/shared.js", import.meta.url), "utf-8");

function viewerFunction(name)
{
  const fn = source.match(new RegExp("\\nfunction " + name + "\\([^)]*\\)\\n\\{\\n[\\s\\S]*?\\n\\}\\n"));

  assert.ok(fn, name + " not found in src/shared.js");

  return new Function("window", "app", "console", fn[0].replace(/\\\\/g, "\\") + "\nreturn " + name + ";");
}

// A host: calls to window.openai and app.openLink are recorded, and so are the
// console lines. answer(arg) is what ui/open-link answers (a promise, as the
// SDK's app.openLink returns), caps what the host declares.
function host(openai, answer, caps)
{
  const calls = [];
  const logs = [];
  const window = (openai != null) ? { openai: openai(calls) } : {};
  const app = {
    openLink: function(arg)
    {
      calls.push(["openLink", arg]);

      return (answer != null) ? answer(arg) : Promise.resolve({});
    }
  };

  if (caps !== undefined)
  {
    app.getHostCapabilities = function() { return caps; };
  }

  const console = { log: function() { logs.push(Array.prototype.slice.call(arguments)); } };

  return {
    calls: calls,
    logs: logs,
    openUrl: viewerFunction("openUrl")(window, app, console),
    setOpenInAppUrl: viewerFunction("setOpenInAppUrl")(window, app, console)
  };
}

// The console lines that start with tag
function logged(h, tag)
{
  return h.logs.filter(function(line) { return line[0] === tag; });
}

function chatgpt(calls)
{
  return {
    openExternal: function(arg) { calls.push(["openExternal", arg]); },
    setOpenInAppUrl: function(arg) { calls.push(["setOpenInAppUrl", arg]); }
  };
}

const url = "https://app.diagrams.net/?pv=0&grid=0#create=%7B%22type%22%3A%22xml%22%7D";

test("in ChatGPT, links open with openExternal and without a redirectUrl", function()
{
  const h = host(chatgpt);
  h.openUrl(url);

  assert.deepEqual(h.calls, [["openExternal", { href: url, redirectUrl: false }]]);
});

test("other hosts open links with ui/open-link", function()
{
  const h = host(null);
  h.openUrl(url);

  assert.deepEqual(h.calls, [["openLink", { url: url }]]);
});

test("a failing openExternal falls back to ui/open-link", function()
{
  const h = host(function()
  {
    return { openExternal: function() { throw new Error("not allowed"); } };
  });
  h.openUrl(url);

  assert.deepEqual(h.calls, [["openLink", { url: url }]]);
});

// ui/open-link can be refused: Claude answers isError when the user dismisses
// its "Open external link" confirmation, and also without showing it while
// another approval waits; the spec allows a JSON-RPC error (-32000). Nothing
// opens, so the viewer has to show the link to copy (showOpenFallback).
test("a ui/open-link answered with isError calls onFailure and logs the link's length", async function()
{
  const failures = [];
  const h = host(null, function() { return Promise.resolve({ isError: true }); }, { openLinks: {} });
  const opened = await h.openUrl(url, function(error) { failures.push(error); });

  assert.equal(opened, false);
  assert.deepEqual(h.calls, [["openLink", { url: url }]]);
  assert.equal(failures.length, 1, "the fallback is shown once");

  const failed = logged(h, "[open-link] failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0][1], url.length, "the log line has the link's length");
  assert.match(String(failed[0][2]), /isError/);
});

test("a ui/open-link answered with a JSON-RPC error (-32000) calls onFailure and logs the error", async function()
{
  const failures = [];
  const h = host(null, function()
  {
    const e = new Error("MCP error -32000: Link opening denied by user");
    e.code = -32000;

    return Promise.reject(e);
  }, { openLinks: {} });
  const opened = await h.openUrl(url, function(error) { failures.push(error); });

  assert.equal(opened, false);
  assert.equal(failures.length, 1);
  assert.match(String(failures[0]), /-32000/);

  const failed = logged(h, "[open-link] failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0][1], url.length);
  assert.match(String(failed[0][2]), /-32000.*Link opening denied by user/);
});

test("an app.openLink that throws at once calls onFailure", async function()
{
  const failures = [];
  const h = host(null, function() { throw new Error("App.openLink() called before connect()"); }, { openLinks: {} });
  const opened = await h.openUrl(url, function(error) { failures.push(error); });

  assert.equal(opened, false);
  assert.equal(failures.length, 1);
  assert.equal(logged(h, "[open-link] failed").length, 1);
});

test("an opened link calls no onFailure", async function()
{
  const failures = [];
  const h = host(null, function() { return Promise.resolve({}); }, { openLinks: {} });
  const opened = await h.openUrl(url, function(error) { failures.push(error); });

  assert.equal(opened, true);
  assert.deepEqual(failures, []);
  assert.deepEqual(logged(h, "[open-link] failed"), []);

  const sent = logged(h, "[open-link] ui/open-link");
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1], url.length);
});

test("a host that doesn't declare openLinks is asked anyway, and the console says so", async function()
{
  const failures = [];
  const h = host(null, function() { return Promise.resolve({}); }, { updateModelContext: { text: {} } });
  const opened = await h.openUrl(url, function(error) { failures.push(error); });

  assert.equal(opened, true);
  assert.deepEqual(h.calls, [["openLink", { url: url }]]);
  assert.deepEqual(failures, []);
  assert.equal(logged(h, "[open-link] the host does not declare openLinks").length, 1);

  const declared = host(null, function() { return Promise.resolve({}); }, { openLinks: {} });
  await declared.openUrl(url, function() {});
  assert.equal(logged(declared, "[open-link] the host does not declare openLinks").length, 0);
});

test("in ChatGPT, openExternal is unchanged: no ui/open-link and no fallback", async function()
{
  const failures = [];
  const h = host(chatgpt, function() { return Promise.resolve({ isError: true }); }, { openLinks: {} });
  await h.openUrl(url, function(error) { failures.push(error); });

  assert.deepEqual(h.calls, [["openExternal", { href: url, redirectUrl: false }]]);
  assert.deepEqual(failures, []);
});

test("a failing openExternal falls back to ui/open-link, whose refusal calls onFailure", async function()
{
  const failures = [];
  const h = host(function()
  {
    return { openExternal: function() { throw new Error("not allowed"); } };
  }, function() { return Promise.resolve({ isError: true }); }, { openLinks: {} });
  await h.openUrl(url, function(error) { failures.push(error); });

  assert.deepEqual(h.calls, [["openLink", { url: url }]]);
  assert.equal(failures.length, 1);
});

// The "Open in draw.io" button and the help entry pass a failure on to the
// fallback, which the browser test opens (open-link-browser.test.js)
test("Open in draw.io and the help entry show the fallback when the link isn't opened", function()
{
  assert.match(source, /openLinkWithFallback\(drawioEditUrl, 'drawio'\)/);
  assert.match(source, /openLinkWithFallback\(VIEWER_HELP_URL, 'help'\)/);
  assert.match(source, /function openLinkWithFallback\(url, kind\)[\s\S]*?openUrl\(url, function\(\)[\s\S]*?request === openLinkRequests[\s\S]*?showOpenFallback\(kind\)/,
    "only a refusal of the last link asked for shows the panel");
});

test("ChatGPT's fullscreen button gets the diagram as its target, other hosts nothing", function()
{
  const h = host(chatgpt);
  h.setOpenInAppUrl(url);

  assert.deepEqual(h.calls, [["setOpenInAppUrl", { href: url }]]);

  const other = host(null);
  other.setOpenInAppUrl(url);

  assert.deepEqual(other.calls, []);
});

test("the app resource lists the link targets for ChatGPT and repeats its CSP there", async function()
{
  const server = createServer("", { iconServiceUrl: null });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "open-link-test", version: "0.0.0" });
  await client.connect(clientTransport);

  try
  {
    const result = await client.readResource({ uri: "ui://drawio/mcp-app.html" });
    const meta = result.contents[0]._meta;
    const openai = meta["openai/widgetCSP"];

    assert.ok(openai.redirect_domains.includes("https://app.diagrams.net"));
    assert.ok(openai.redirect_domains.includes("https://www.drawio.com"));
    assert.deepEqual(openai.resource_domains, meta.ui.csp.resourceDomains);
    assert.deepEqual(openai.connect_domains, meta.ui.csp.connectDomains);
    // ChatGPT's fullscreen button takes the setOpenInAppUrl target only from
    // the connect domains (or the widget domain), not the redirect domains.
    assert.ok(meta.ui.csp.connectDomains.includes("https://app.diagrams.net"));
  }
  finally
  {
    await client.close();
  }
});
