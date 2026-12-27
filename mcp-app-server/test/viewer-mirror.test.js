import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { buildHtml } from "../src/shared.js";
import { CDN, VIEWER_FILE, startMirror } from "../test-support/viewer-mirror.js";

// The mirror that gives the browser tests draw.io's files
// (test-support/viewer-mirror.js), against a stand-in for the CDN that fails,
// stalls or breaks off. No browser and no network.

// Answers the nth request for a file with answers[n] (the last one from then
// on), passes the mirror to run and closes both
async function withCdn(answers, run)
{
  const asked = Object.create(null);
  const server = http.createServer(function(req, res)
  {
    const n = asked[req.url] = (asked[req.url] || 0) + 1;

    answers[Math.min(n, answers.length) - 1](res);
  });

  await new Promise(function(resolve) { server.listen(0, "127.0.0.1", resolve); });

  const mirror = await startMirror({ cdn: "http://127.0.0.1:" + server.address().port + "/", stallMs: 300 });

  try
  {
    await run(mirror, asked);
  }
  finally
  {
    await mirror.close();
    server.closeAllConnections();
    await new Promise(function(resolve) { server.close(resolve); });
  }
}

function good(res)
{
  res.end("var Graph;");
}

function failing(res)
{
  res.writeHead(503);
  res.end();
}

function dropped(res)
{
  res.destroy();
}

function stalled(res)
{
  res.writeHead(200, { "content-length": "10" });
  res.write("var");
}

test("the app's page loads every draw.io file from the mirror, downloaded before it opens", { timeout: 30000 },
  async function()
{
  await withCdn([good], async function(mirror, asked)
  {
    const html = await mirror.localize(buildHtml("", "", null, {}));
    const sources = [...html.matchAll(/<script src="([^"]*)"/g)].map(function(m) { return m[1]; });

    assert.ok(sources.includes(mirror.base + VIEWER_FILE), sources.join(", "));
    assert.ok(sources.every(function(src) { return src.startsWith(mirror.base); }), sources.join(", "));
    assert.equal(html.includes(CDN), false, "nothing is left to load from the CDN");
    assert.equal(Object.keys(asked).length, sources.length);

    for (const src of sources)
    {
      assert.equal(await (await fetch(src)).text(), "var Graph;");
    }

    assert.ok(Object.values(asked).every(function(n) { return n === 1; }), "each file is downloaded once");
  });
});

for (const [name, answer] of Object.entries({ "answered 503": failing, "dropped": dropped, "stalled": stalled }))
{
  test("a download that is " + name + " is tried again", { timeout: 30000 }, async function()
  {
    await withCdn([answer, good], async function(mirror, asked)
    {
      const res = await fetch(mirror.base + VIEWER_FILE);

      assert.equal(res.status, 200);
      assert.equal(await res.text(), "var Graph;");
      assert.equal(asked["/" + VIEWER_FILE], 2);
    });
  });
}

test("a file that can't be downloaded is an error that names it", { timeout: 30000 }, async function()
{
  await withCdn([dropped], async function(mirror)
  {
    await assert.rejects(mirror.localize(buildHtml("", "", null, {})), /\.js could not be downloaded: /);
  });
});
