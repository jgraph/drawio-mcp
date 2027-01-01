import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { buildHtml } from "../src/shared.js";
import { startMirror } from "../test-support/viewer-mirror.js";
import { attempt, convertLate, loadRouter, loadedLate, routedRun, routerFailure } from "../test-support/router-loading.js";

// The steps of test/mermaid-swimlane-routing.test.js, with a page and a
// converter that do what a broken or a slow one would. No browser, no network.

const FILES = ["libavoid-js/libavoid.min.js", "libavoid-js/libavoid-routing.js"];

// A mirror's part the steps use. ask() is a page's request for a file.
function fakeMirror()
{
  const mirror = { base: "http://mirror.invalid/", log: [], sent: [], pending: 0, routerGate: null };

  mirror.ask = async function(file)
  {
    const gate = mirror.routerGate;

    mirror.log.push(file);
    mirror.pending++;

    if (gate != null)
    {
      await gate();
    }

    mirror.sent.push(file);
    mirror.pending--;
  };

  return mirror;
}

function wait(ms)
{
  return new Promise(function(resolve) { setTimeout(resolve, ms); });
}

test("a conversion that waits longer for libavoid than it was told to is a failure", async function()
{
  function converter(ms)
  {
    const mirror = fakeMirror();

    return convertLate(mirror, async function()
    {
      mirror.ask(FILES[0]);
      await wait(ms);

      return ["converted"];
    }, 1000);
  }

  assert.deepEqual(await converter(10), ["converted"]);
  await assert.rejects(converter(1300), /ended \d+ ms after it asked for libavoid, not within 1000 ms/);

  // one that never asked says nothing about the timeout
  await assert.rejects(convertLate(fakeMirror(), async function() { return []; }, 1000), /never asked for libavoid/);
});

// A page whose loader asks for the files asks[n] in its nth call
function fakePage(mirror, asks)
{
  let calls = 0;

  return function()
  {
    return Promise.resolve({ cdp: { close: async function() {} }, evaluate: async function(what, base, files, timeout)
    {
      if (what === "hasRouter")
      {
        return calls > 1 && timeout == null && mirror.routerGate == null && mirror.inTime === true;
      }

      const wanted = asks[Math.min(calls++, asks.length - 1)];

      wanted.forEach(mirror.ask);
      mirror.inTime = timeout > 3000;

      return mirror.inTime;
    } });
  };
}

test("libavoid counts as sent too late only where one call asked for all its files", async function()
{
  // each call asked for one, or none for the second
  for (const asks of [[[FILES[0]], [FILES[1]], FILES], [[FILES[0]], [FILES[0]], FILES], [[FILES[0]], [], FILES]])
  {
    const mirror = fakeMirror();
    const result = await loadRouter(fakePage(mirror, asks), mirror, "load", FILES, "hasRouter");

    assert.equal(result.loaded, true);
    assert.equal(loadedLate(result.late, FILES), false, JSON.stringify(result.late));
    assert.notDeepEqual(result.late.sent.sort(), FILES);
  }

  // the second call asks for both
  const mirror = fakeMirror();
  const result = await loadRouter(fakePage(mirror, [[FILES[0]], FILES]), mirror, "load", FILES, "hasRouter");

  assert.deepEqual(result.late, { loaded: false, sent: FILES, router: false });
  assert.equal(loadedLate(result.late, FILES), true);
});

test("a conversion is repeated only where the page didn't get libavoid", async function()
{
  const run = { files: FILES, sent: FILES, unrouted: { xml: "<a/>" }, routingBuild: false };

  // a drawio-mermaid that doesn't route: the same XML is right
  assert.equal(routedRun({ xml: "<a/>" }, run), true);
  assert.equal(routedRun({ xml: "<a/>" }, { ...run, sent: [FILES[0]] }), false);
  assert.equal(routedRun({ error: "no page" }, run), false);

  // one that routes: the same XML means that libavoid didn't run
  assert.equal(routedRun({ xml: "<a/>" }, { ...run, routingBuild: true }), false);
  assert.equal(routedRun({ xml: "<b/>" }, { ...run, routingBuild: true }), true);

  let runs = 0;

  await attempt(async function() { runs++; return { xml: "<a/>" }; }, function(result) { return routedRun(result, run); });
  assert.equal(runs, 1);
});

test("the tests with libavoid are skipped while it can't be downloaded, not where a file is gone", { timeout: 60000 }, async function()
{
  // [libavoid, its routing core]: a status, or null for a connection that breaks
  for (const [statuses, skipped] of [[[200, 200], false], [[503, 200], true], [[200, 429], true], [[null, 200], true], [[200, null], true],
    [[403, 200], true], [[200, 401], true], [[403, 404], false], [[404, 200], false], [[404, 503], false], [[503, 404], false], [[429, 404], false], [[null, 404], false]])
  {
    const cdn = http.createServer(function(req, res)
    {
      const at = FILES.indexOf(req.url.slice(1));
      const status = (at < 0) ? 200 : statuses[at];

      if (status == null)
      {
        res.destroy();
        return;
      }

      res.writeHead(status);
      res.end("var Graph;");
    });

    await new Promise(function(resolve) { cdn.listen(0, "127.0.0.1", resolve); });

    const mirror = await startMirror({ cdn: "http://127.0.0.1:" + cdn.address().port + "/" });

    try
    {
      const reason = await routerFailure(mirror, buildHtml("", "", null, {}));

      assert.equal(reason != null, skipped, statuses + ": " + reason);
    }
    finally
    {
      await mirror.close();
      cdn.closeAllConnections();
      await new Promise(function(resolve) { cdn.close(resolve); });
    }
  }
});
