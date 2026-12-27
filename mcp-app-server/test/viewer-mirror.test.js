import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { buildHtml } from "../src/shared.js";
import { CDN, VIEWER_FILE, startMirror } from "../test-support/viewer-mirror.js";

// The mirror that gives the browser tests draw.io's files
// (test-support/viewer-mirror.js), against a stand-in for the CDN that fails,
// stalls or breaks off, and behind a proxy. No browser and no network.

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

test("every test that opens the app's page in a browser gets draw.io's files from the mirror", function()
{
  const dir = new URL("./", import.meta.url);
  const browserTests = [];
  const direct = [];

  for (const name of fs.readdirSync(dir))
  {
    const source = name.endsWith(".test.js") ? fs.readFileSync(new URL(name, dir), "utf8") : "";

    if (/\bbuildHtml\(/.test(source) && /\bfindBrowser\(/.test(source))
    {
      browserTests.push(name);

      if (!/\bstartMirror\(/.test(source) || !/\.localize\(/.test(source))
      {
        direct.push(name);
      }
    }
  }

  assert.ok(browserTests.includes("edge-end-room-browser.test.js"), browserTests.join(", "));
  assert.deepEqual(direct, []);
});

// Downloads the viewer from cdn through a mirror with the environment that
// env(proxy) gives, where proxy is a proxy's host and port. The proxy answers
// a plain request itself and refuses a tunnel; asked logs both, auth the
// credentials sent along. The hosts named .invalid exist nowhere, so only a
// proxy can answer for them.
async function throughProxy(cdn, env)
{
  const asked = [];
  const auth = [];
  const server = http.createServer(function(req, res)
  {
    asked.push(req.method + " " + req.url);
    auth.push(req.headers["proxy-authorization"]);
    good(res);
  });

  server.on("connect", function(req, socket)
  {
    asked.push("CONNECT " + req.url);
    auth.push(req.headers["proxy-authorization"]);
    socket.on("error", function() {});
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  });

  await new Promise(function(resolve) { server.listen(0, "127.0.0.1", resolve); });

  const mirror = await startMirror({ cdn: cdn, stallMs: 5000, env: env("127.0.0.1:" + server.address().port) });

  try
  {
    const res = await fetch(mirror.base + VIEWER_FILE);

    return { status: res.status, text: await res.text(), asked: asked, auth: auth };
  }
  finally
  {
    await mirror.close();
    server.closeAllConnections();
    await new Promise(function(resolve) { server.close(resolve); });
  }
}

for (const name of ["HTTPS_PROXY", "https_proxy"])
{
  test("an https download asks the proxy of " + name + " for a tunnel", { timeout: 30000 }, async function()
  {
    const got = await throughProxy("https://cdn.invalid/js/", function(proxy)
    {
      return { [name]: "http://user:s%40cret@" + proxy };
    });

    assert.deepEqual([...new Set(got.asked)], ["CONNECT cdn.invalid:443"]);
    assert.equal(got.auth[0], "Basic " + Buffer.from("user:s@cret").toString("base64"));
    assert.equal(got.status, 502, "this proxy refuses it");
    assert.match(got.text, /could not be downloaded: /);
    assert.doesNotMatch(got.text, /cret/, "the password stays out of the message");
  });
}

for (const [how, prefix] of [["", "http://"], [" without a scheme", ""]])
{
  test("an http download goes through the proxy of HTTP_PROXY" + how, { timeout: 30000 }, async function()
  {
    const got = await throughProxy("http://cdn.invalid/js/", function(proxy) { return { HTTP_PROXY: prefix + proxy }; });

    assert.equal(got.status, 200, got.text);
    assert.equal(got.text, "var Graph;");
    assert.deepEqual(got.asked, ["GET http://cdn.invalid/js/" + VIEWER_FILE]);
  });
}

for (const [name, cdn, env] of [
  ["a host in NO_PROXY", "https://cdn.invalid/js/", { NO_PROXY: "example.com, .invalid" }],
  ["every host with NO_PROXY=*", "https://cdn.invalid/js/", { no_proxy: "*" }],
  ["this computer", "http://127.0.0.1:2/", {}]])
{
  test("the proxy is not asked for " + name, { timeout: 30000 }, async function()
  {
    const got = await throughProxy(cdn, function(proxy)
    {
      return { HTTP_PROXY: "http://" + proxy, HTTPS_PROXY: "http://" + proxy, ...env };
    });

    assert.equal(got.status, 502, "nothing answers there");
    assert.deepEqual(got.asked, []);
  });
}

test("a proxy address that can't be read is an error, not a crash", { timeout: 30000 }, async function()
{
  const got = await throughProxy("https://cdn.invalid/js/", function() { return { HTTPS_PROXY: "http://user:cret@[" }; });

  assert.equal(got.status, 502);
  assert.match(got.text, /could not be downloaded: /);
  assert.doesNotMatch(got.text, /cret/);
});
