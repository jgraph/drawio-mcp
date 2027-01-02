import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildHtml } from "../src/shared.js";
import { CDN, DownloadError, MERMAID_FILE, ROUTER_FILES, VIEWER_FILE, downloadFailure, startMirror } from "../test-support/viewer-mirror.js";

// The mirror that gives the browser tests draw.io's files
// (test-support/viewer-mirror.js), against a stand-in for the CDN that fails,
// stalls or breaks off, and behind a proxy. No browser and no network.

// How long nothing may arrive before a download is given up. Every answer here
// has to be there by then, also on a computer whose cores are all busy.
const STALL_MS = 3000;

// Answers the nth request for a file with answers[n] (the last one from then
// on), passes the mirror to run and closes both
async function withCdn(answers, run, options)
{
  const asked = Object.create(null);
  const server = http.createServer(function(req, res)
  {
    const n = asked[req.url] = (asked[req.url] || 0) + 1;

    answers[Math.min(n, answers.length) - 1](res, req);
  });

  await new Promise(function(resolve) { server.listen(0, "127.0.0.1", resolve); });

  const mirror = await startMirror({ cdn: "http://127.0.0.1:" + server.address().port + "/", stallMs: STALL_MS,
    ...options });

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

for (const status of [404, 410])
{
  for (const [name, end] of Object.entries({ "stalls": function() {}, "breaks off": function(res) { res.destroy(); } }))
  {
    test("a file answered " + status + " is gone, also where the rest of the answer " + name, { timeout: 60000 }, async function()
    {
      await withCdn([function(res, req)
      {
        if (!req.url.includes(VIEWER_FILE))
        {
          good(res);
          return;
        }

        res.writeHead(status, { "content-length": "10" });
        res.write("var", function() { setTimeout(end, 100, res); });
      }], async function(mirror, asked)
      {
        await assert.rejects(mirror.localize(buildHtml("", "", null, {})), function(e)
        {
          assert.match(e.message, new RegExp("could not be downloaded: HTTP " + status));
          assert.equal(e instanceof DownloadError, false, "no reason to skip");

          return true;
        });
        assert.equal(asked["/" + VIEWER_FILE], 1, "and it is not asked for again");
      });
    });
  }
}

// Answers `status` for the files whose path has `part` in it
function without(part, status)
{
  return function(res, req)
  {
    res.writeHead(req.url.includes(part) ? status : 200);
    res.end("var Graph;");
  };
}

for (const status of [404, 410, 401, 403, 408, 429, 451, 503])
{
  test("a file the page needs that is answered " + status + " is an error with its name and status", { timeout: 30000 },
    async function()
  {
    await withCdn([without(VIEWER_FILE, status)], async function(mirror)
    {
      await assert.rejects(mirror.localize(buildHtml("", "", null, {})), function(e)
      {
        assert.ok(e.message.includes(VIEWER_FILE), e.message);
        assert.match(e.message, new RegExp("could not be downloaded: HTTP " + status));

        // a file that is gone fails the browser tests; a CDN out of order, or a
        // proxy or firewall on the way that refuses, skips them
        assert.equal(e instanceof DownloadError, status !== 404 && status !== 410);

        return true;
      });
    });
  });
}

for (const [name, answer] of Object.entries({ "answered 404": without("libavoid", 404),
  "dropped": function(res, req) { return req.url.includes("libavoid") ? dropped(res) : good(res); } }))
{
  test("a libavoid that is " + name + " stops only the tests that ask for it", { timeout: 30000 }, async function()
  {
    await withCdn([answer], async function(mirror)
    {
      const html = buildHtml("", "", null, {});
      const page = await mirror.localize(html);
      const router = /<script src="([^"]*libavoid[^"]*)"/.exec(page)[1];

      assert.ok(router.startsWith(mirror.base));
      assert.ok((await fetch(router)).status >= 400, "the page gets an answer at once");
      assert.equal((await fetch(mirror.base + VIEWER_FILE)).status, 200);
      await assert.rejects(mirror.localize(html, [VIEWER_FILE, ROUTER_FILES]), /libavoid\S* could not be downloaded: /);
      await mirror.localize(html, [VIEWER_FILE, MERMAID_FILE]);
    });
  });
}

test("a file asked for that the page doesn't load is an error", { timeout: 30000 }, async function()
{
  await withCdn([good], async function(mirror)
  {
    await assert.rejects(mirror.localize("<p></p>", [VIEWER_FILE]), /viewer-static\S* is not in the page/);
  });
});

test("only a download that failed is a reason to skip, an error of the page is thrown", { timeout: 30000 }, async function()
{
  function failure(mirror, html, needed)
  {
    return mirror.localize(html, needed).then(assert.fail, downloadFailure);
  }

  const html = buildHtml("", "", null, {});

  await withCdn([dropped], async function(mirror)
  {
    assert.match(await failure(mirror, html), /could not be downloaded: /);

    // a tag that is missing or was renamed, whatever the downloads do
    for (const page of [html.replaceAll(VIEWER_FILE, "viewer-renamed.js"), html.replaceAll(MERMAID_FILE, "mermaid.js")])
    {
      await assert.rejects(failure(mirror, page, [VIEWER_FILE, MERMAID_FILE]), /is not in the page/);
    }
  });

  assert.throws(function() { downloadFailure(new TypeError("x is not a function")); }, /x is not a function/);
});

test("a download that trickles in is given up in the end", { timeout: 10000 }, async function()
{
  function trickle(res)
  {
    const timer = setInterval(function() { res.write("v"); }, 50);

    res.on("close", function() { clearInterval(timer); });
  }

  await withCdn([trickle], async function(mirror)
  {
    await assert.rejects(mirror.localize(buildHtml("", "", null, {})), /could not be downloaded: .*1000 ms/);
  }, { totalMs: 1000 });
});

test("closing the mirror ends the downloads still running", { timeout: 10000 }, async function()
{
  let opened = null;
  let ended = null;
  const open = new Promise(function(resolve) { opened = resolve; });
  const end = new Promise(function(resolve) { ended = resolve; });
  let asked = 0;

  await withCdn([function(res)
  {
    asked++;
    res.on("close", ended);
    stalled(res);
    opened();
  }], async function(mirror)
  {
    const page = fetch(mirror.base + VIEWER_FILE).catch(function() {});

    await open;
    await mirror.close();
    await end;
    await page;
    assert.equal(asked, 1, "and starts none again");
  }, { stallMs: 60000 });
});

test("the query of a script's address reaches the CDN, and each is a file of its own", { timeout: 30000 }, async function()
{
  await withCdn([function(res, req) { res.end(req.url); }], async function(mirror, asked)
  {
    const page = await mirror.localize("<script src=\"" + CDN + VIEWER_FILE + "?v=1&amp;x=2\"></script>" +
      "<script src=\"" + CDN + VIEWER_FILE + "?v=2\"></script>");

    assert.deepEqual(Object.keys(asked), ["/" + VIEWER_FILE + "?v=1&x=2", "/" + VIEWER_FILE + "?v=2"]);
    assert.ok(page.includes(mirror.base + VIEWER_FILE + "?v=1&amp;x=2"));
    assert.equal(await (await fetch(mirror.base + VIEWER_FILE + "?v=1&x=2")).text(), "/" + VIEWER_FILE + "?v=1&x=2");
    assert.equal(await (await fetch(mirror.base + VIEWER_FILE + "?v=2")).text(), "/" + VIEWER_FILE + "?v=2");
    assert.equal(asked["/" + VIEWER_FILE + "?v=2"], 1);
    assert.deepEqual(mirror.log, [VIEWER_FILE, VIEWER_FILE]);
  });
});

test("a page that doesn't ask for both files of libavoid is an error, also while libavoid can't be downloaded", { timeout: 60000 }, async function()
{
  const html = buildHtml("", "", null, {});
  const router = "libavoid-js/libavoid.min.js";
  const core = "libavoid-js/libavoid-routing.js";

  for (const answer of [good, failing])
  {
    for (const missing of [[router], [core], [router, core]])
    {
      const page = missing.reduce(function(rest, file)
      {
        const tag = rest.split("<script").find(function(part) { return part.includes(file); });

        assert.ok(tag != null, file);

        return rest.replace("<script" + tag, "");
      }, html);

      await withCdn([answer], async function(mirror)
      {
        // as a list in the list, as the tests name them, and alone
        for (const needed of [[ROUTER_FILES], ROUTER_FILES])
        {
          await assert.rejects(mirror.localize(page, needed), function(e)
          {
            assert.match(e.message, /libavoid-js\/\S+ is not in the page/, String(missing));
            assert.equal(e instanceof DownloadError, false, "no reason to skip");

            return true;
          });
        }
      });
    }
  }
});

test("a browser test is skipped only for a file that couldn't be downloaded", function()
{
  const dir = new URL("./", import.meta.url);
  let checked = 0;

  for (const name of fs.readdirSync(dir))
  {
    const source = name.endsWith("-browser.test.js") || name.startsWith("mermaid-") ? fs.readFileSync(new URL(name, dir), "utf8") : "";

    for (const line of source.match(/^.*\.localize\(.*$/gm) || [])
    {
      // nothing but the download is in the try whose catch skips the test, and
      // the HTML is built before it
      const at = source.indexOf(line);
      const before = source.slice(0, at).trimEnd().split("\n").slice(-2).map(function(l) { return l.trim(); });
      const after = source.slice(at + line.length).trimStart();

      assert.deepEqual(before, ["try", "{"], name + ": " + line.trim());
      assert.match(after, /^\}\s*catch \(e\)/, name + ": " + line.trim());

      // the reason to skip is that of a failed download, any other error is thrown
      assert.match(after.slice(0, after.indexOf("\n\n", after.indexOf("skip"))), /skip[:=\s]+"[^"]*" \+ downloadFailure\(e\)/, name + ": " + line.trim());
      assert.doesNotMatch(line, /buildHtml|readFile|writeFile|pako/, name);
      checked++;
    }
  }

  assert.ok(checked >= 8, String(checked));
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
async function throughProxy(cdn, env, answer)
{
  const asked = [];
  const auth = [];
  const server = http.createServer(function(req, res)
  {
    asked.push(req.method + " " + req.url);
    auth.push(req.headers["proxy-authorization"]);
    (answer || good)(res, req);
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
  assert.match(got.text, /the proxy's address in the environment is not a URL/);
  assert.doesNotMatch(got.text, /cret/);
});

test("a proxy address that can't be read fails a browser test instead of skipping it", { timeout: 30000 }, async function()
{
  // one that is no URL, and one of a kind the client doesn't know
  for (const proxy of ["http://user:cret@[", "gopher://user:cret@127.0.0.1:9"])
  {
    const mirror = await startMirror({ cdn: "https://cdn.invalid/js/", env: { HTTPS_PROXY: proxy } });

    try
    {
      await assert.rejects(mirror.localize(buildHtml("", "", null, {})), function(e)
      {
        assert.equal(e instanceof DownloadError, false, "no reason to skip: " + e.message);
        assert.doesNotMatch(e.message, /cret/);

        return true;
      });
    }
    finally
    {
      await mirror.close();
    }
  }
});

test("a proxy address that can't be read fails a browser test also where only a redirect asks for it", { timeout: 30000 }, async function()
{
  let asked = 0;
  const cdn = http.createServer(function(req, res)
  {
    asked++;
    res.writeHead(302, { location: "https://other.invalid" + req.url });
    res.end();
  });

  await new Promise(function(resolve) { cdn.listen(0, "127.0.0.1", resolve); });

  try
  {
    for (const proxy of ["http://user:cret@[", "gopher://user:cret@127.0.0.1:9"])
    {
      const mirror = await startMirror({ cdn: "http://127.0.0.1:" + cdn.address().port + "/", env: { HTTPS_PROXY: proxy } });

      asked = 0;

      try
      {
        await assert.rejects(mirror.localize('<script src="' + CDN + VIEWER_FILE + '"></script>'), function(e)
        {
          assert.equal(e instanceof DownloadError, false, "no reason to skip: " + e.message);
          assert.match(e.message, /proxy/);
          assert.doesNotMatch(e.message, /cret/);

          return true;
        });
        assert.equal(asked, 1, "it is not tried again");
      }
      finally
      {
        await mirror.close();
      }
    }
  }
  finally
  {
    cdn.closeAllConnections();
    await new Promise(function(resolve) { cdn.close(resolve); });
  }
});

test("a malformed proxy address doesn't matter where no proxy is asked", { timeout: 30000 }, async function()
{
  for (const [cdn, noProxy] of [["https://cdn.invalid/js/", "*"], ["https://cdn.invalid/js/", "cdn.invalid:443"],
    ["http://127.0.0.1:2/", ""]])
  {
    const got = await throughProxy(cdn, function()
    {
      return { HTTPS_PROXY: "http://user:cret@[", HTTP_PROXY: "http://user:cret@[", NO_PROXY: noProxy };
    });

    assert.equal(got.status, 502);
    assert.doesNotMatch(got.text, /not a URL/, cdn + " " + noProxy);
  }
});

test("a redirect to the other protocol goes through that protocol's proxy", { timeout: 30000 }, async function()
{
  const tunnels = [];
  const other = http.createServer();

  other.on("connect", function(req, socket)
  {
    tunnels.push(req.url);
    socket.on("error", function() {});
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  });

  await new Promise(function(resolve) { other.listen(0, "127.0.0.1", resolve); });

  function redirect(res)
  {
    res.writeHead(302, { location: "https://other.invalid/viewer.js" });
    res.end();
  }

  try
  {
    const got = await throughProxy("http://cdn.invalid/js/", function(proxy)
    {
      return { HTTP_PROXY: "http://" + proxy, HTTPS_PROXY: "http://127.0.0.1:" + other.address().port };
    }, redirect);

    assert.equal(got.status, 502);
    assert.ok(got.asked.every(function(line) { return line.startsWith("GET http://cdn.invalid/"); }), got.asked.join(", "));
    assert.deepEqual([...new Set(tunnels)], ["other.invalid:443"]);

    // and without one for https, through none
    const direct = await throughProxy("http://cdn.invalid/js/", function(proxy) { return { HTTP_PROXY: proxy }; }, redirect);

    assert.equal(direct.status, 502);
    assert.ok(direct.asked.every(function(line) { return line.startsWith("GET http://cdn.invalid/"); }), direct.asked.join(", "));
  }
  finally
  {
    other.closeAllConnections();
    await new Promise(function(resolve) { other.close(resolve); });
  }
});

test("this computer is asked directly also where Node's fetch takes the proxy of the environment", { timeout: 30000 },
  async function()
{
  // NODE_USE_ENV_PROXY is read when Node starts, so the mirror runs in a Node of its own
  const script = "import { startMirror } from " + JSON.stringify(new URL("../test-support/viewer-mirror.js", import.meta.url).href) +
    "; const mirror = await startMirror({ cdn: process.argv[1] }); try { await mirror.localize('<script src=\"" + CDN +
    VIEWER_FILE + "\"></script>'); } finally { await mirror.close(); }";
  const asked = [];
  const proxy = http.createServer(function(req, res)
  {
    asked.push(req.url);
    res.writeHead(500);
    res.end();
  });

  await new Promise(function(resolve) { proxy.listen(0, "127.0.0.1", resolve); });

  const cdn = http.createServer(function(req, res) { good(res); });

  await new Promise(function(resolve) { cdn.listen(0, "127.0.0.1", resolve); });

  try
  {
    const address = "http://127.0.0.1:" + proxy.address().port;
    const error = await new Promise(function(resolve)
    {
      execFile(process.execPath, ["--input-type=module", "-e", script, "http://127.0.0.1:" + cdn.address().port + "/"],
        { cwd: fileURLToPath(new URL("../", import.meta.url)), timeout: 20000, env: { PATH: process.env.PATH, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: address,
          HTTPS_PROXY: address } }, resolve);
    });

    assert.equal(error, null);
    assert.deepEqual(asked, []);
  }
  finally
  {
    for (const server of [proxy, cdn])
    {
      server.closeAllConnections();
      await new Promise(function(resolve) { server.close(resolve); });
    }
  }
});
