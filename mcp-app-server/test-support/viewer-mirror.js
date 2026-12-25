import http from "node:http";

// The draw.io files of the browser tests (the viewer, drawio-elk,
// drawio-mermaid, libavoid) from a mirror of viewer.diagrams.net/js/ on
// 127.0.0.1. Loaded by the page itself, a download that failed or stalled left
// it without the viewer: "Graph is not defined", or a test skipped. The mirror
// downloads each file once per test file, before the page opens, and tries
// again when a download fails or stalls.
//
// Not in test/, where node --test would run it as a test.

export const CDN = "https://viewer.diagrams.net/js/";
export const VIEWER_FILE = "viewer-static.min.js";
export const MERMAID_FILE = "mermaid/drawio-mermaid.min.js";

const ATTEMPTS = 3;
const STALL_MS = 20000;

// One download, given up once nothing has arrived for stallMs
async function download(url, stallMs)
{
  const abort = new AbortController();
  let timer = null;

  function alive()
  {
    clearTimeout(timer);
    timer = setTimeout(function()
    {
      abort.abort(new Error("nothing arrived for " + stallMs + " ms"));
    }, stallMs);
  }

  alive();

  try
  {
    const res = await fetch(url, { signal: abort.signal });
    const chunks = [];

    if (res.body != null)
    {
      for await (const chunk of res.body)
      {
        alive();
        chunks.push(chunk);
      }
    }

    return { status: res.status, type: res.headers.get("content-type"), body: Buffer.concat(chunks) };
  }
  finally
  {
    clearTimeout(timer);
  }
}

// The CDN's answer; a failed or stalled download and a server error are tried
// again
async function downloadWithRetry(url, stallMs)
{
  for (let attempt = 1; ; attempt++)
  {
    try
    {
      const answer = await download(url, stallMs);

      if (answer.status < 500 || attempt >= ATTEMPTS)
      {
        return answer;
      }
    }
    catch (e)
    {
      if (attempt >= ATTEMPTS)
      {
        throw new Error(url + " could not be downloaded: " + ((e.cause && e.cause.message) || e.message));
      }
    }
  }
}

/**
 * Starts the mirror. It logs every file asked for, keeps the CDN's answers for
 * the next page, serves options.mermaidJs as the drawio-mermaid bundle when
 * given, answers 404 for libavoid while withoutRouter is set and sends it
 * routerDelay ms late. sent logs the files it has answered, pending counts
 * those it has yet to answer.
 *
 * @param {object} [options]
 * @param {string} [options.mermaidJs] - A drawio-mermaid build to serve in place of the CDN's.
 * @param {string} [options.cdn] - The folder to mirror (for the mirror's own test).
 * @param {number} [options.stallMs] - Without data for this long, a download is given up.
 */
export async function startMirror(options)
{
  const mermaidJs = (options && options.mermaidJs) || null;
  const cdn = (options && options.cdn) || CDN;
  const stallMs = (options && options.stallMs) || STALL_MS;
  const cache = new Map();
  const mirror = { log: [], sent: [], pending: 0, status: Object.create(null), withoutRouter: false,
    routerDelay: 0, mermaidJs: null };

  function upstream(file)
  {
    if (file === MERMAID_FILE && mermaidJs != null)
    {
      return Promise.resolve({ status: 200, body: Buffer.from(mermaidJs) });
    }

    if (!cache.has(file))
    {
      cache.set(file, downloadWithRetry(cdn + file, stallMs));
    }

    return cache.get(file);
  }

  const server = http.createServer(async function(req, res)
  {
    const file = new URL(req.url, "http://mirror/").pathname.replace(/^\/+/, "");
    const router = file.indexOf("libavoid-js/") === 0;
    const delay = router ? mirror.routerDelay : 0;
    const missing = router && mirror.withoutRouter;

    mirror.log.push(file);
    mirror.pending++;

    try
    {
      const answer = missing ? { status: 404, body: Buffer.alloc(0) } : await upstream(file);

      if (delay > 0)
      {
        await new Promise(function(resolve) { setTimeout(resolve, delay); });
      }

      mirror.status[file] = answer.status;
      mirror.sent.push(file);

      if (file === MERMAID_FILE && answer.status === 200)
      {
        mirror.mermaidJs = answer.body.toString("utf8");
      }

      res.writeHead(answer.status, { "Content-Type": answer.type || "text/javascript; charset=utf-8",
        "Access-Control-Allow-Origin": "*" });
      res.end(answer.body);
    }
    catch (e)
    {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end(e.message);
    }
    finally
    {
      mirror.pending--;
    }
  });

  await new Promise(function(resolve) { server.listen(0, "127.0.0.1", resolve); });

  mirror.base = "http://127.0.0.1:" + server.address().port + "/";

  // The app's HTML with its draw.io files from the mirror. Downloads those its
  // script elements name first, so the page never waits for the network;
  // rejects when one can't be downloaded.
  mirror.localize = async function(html)
  {
    const files = html.split('<script src="' + CDN).slice(1).map(function(rest)
    {
      return new URL(rest.slice(0, rest.indexOf('"')), "http://mirror/").pathname.slice(1);
    });

    await Promise.all(files.map(upstream));

    return html.replaceAll(CDN, mirror.base);
  };

  mirror.close = function()
  {
    server.closeAllConnections();

    return new Promise(function(done) { server.close(done); });
  };

  return mirror;
}
