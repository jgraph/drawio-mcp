import http from "node:http";

// The draw.io files of the browser tests (the viewer, drawio-elk,
// drawio-mermaid, libavoid) from a mirror of viewer.diagrams.net/js/ on
// 127.0.0.1. Loaded by the page itself, a download that failed or stalled left
// it without the viewer: "Graph is not defined", or a test skipped. The mirror
// downloads each file once per test file, before the page opens, and tries
// again when a download fails or stalls. Behind a proxy it downloads through
// the one HTTPS_PROXY names, as the browser would (HTTP_PROXY for an http
// address, no proxy for the hosts in NO_PROXY).
//
// Not in test/, where node --test would run it as a test.

export const CDN = "https://viewer.diagrams.net/js/";
export const VIEWER_FILE = "viewer-static.min.js";
export const MERMAID_FILE = "mermaid/drawio-mermaid.min.js";

const ATTEMPTS = 3;
const STALL_MS = 20000;

// An environment variable, in lower or upper case as curl reads them
function setting(env, name)
{
  return env[name] || env[name.toUpperCase()] || "";
}

// The fetch for the addresses below cdn: Node's own, or undici's through the
// proxy that env names for them, since Node 20's fetch knows no proxy and Node
// 22's only when it is started with NODE_USE_ENV_PROXY. close() ends the
// connections to the proxy. The errors never quote the proxy's address, which
// can hold a password.
async function fetcherFor(cdn, env)
{
  const url = new URL(cdn);
  const proxy = setting(env, url.protocol === "https:" ? "https_proxy" : "http_proxy");

  if (proxy === "" || /^(localhost|127\.[\d.]+|\[::1\])$/.test(url.hostname))
  {
    return { fetch: fetch, close: async function() {} };
  }

  const uri = proxy.includes("://") ? proxy : "http://" + proxy;

  if (!URL.canParse(uri))
  {
    throw new Error("the proxy's address in the environment is not a URL");
  }

  const undici = await import("undici");
  const agent = new undici.EnvHttpProxyAgent({ httpProxy: uri, httpsProxy: uri, noProxy: setting(env, "no_proxy"),
    proxyTunnel: false });

  return {
    fetch: function(address, options)
    {
      return undici.fetch(address, { ...options, dispatcher: agent });
    },
    close: function() { return agent.destroy(); }
  };
}

// One download, given up once nothing has arrived for stallMs
async function download(fetcher, url, stallMs)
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
    const res = await (await fetcher).fetch(url, { signal: abort.signal });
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
async function downloadWithRetry(fetcher, url, stallMs)
{
  for (let attempt = 1; ; attempt++)
  {
    try
    {
      const answer = await download(fetcher, url, stallMs);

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
 * given, answers 404 for libavoid while withoutRouter is set and sends it only
 * once the promise of routerGate(), called for each request, has resolved. sent
 * logs the files it has answered, pending counts those it has yet to answer.
 *
 * @param {object} [options]
 * @param {string} [options.mermaidJs] - A drawio-mermaid build to serve in place of the CDN's.
 * @param {string} [options.cdn] - The folder to mirror (for the mirror's own test).
 * @param {number} [options.stallMs] - Without data for this long, a download is given up.
 * @param {object} [options.env] - Where the proxy's variables are read (process.env).
 */
export async function startMirror(options)
{
  const mermaidJs = (options && options.mermaidJs) || null;
  const cdn = (options && options.cdn) || CDN;
  const stallMs = (options && options.stallMs) || STALL_MS;
  const env = (options && options.env) || process.env;
  const cache = new Map();
  let fetcher = null;
  const mirror = { log: [], sent: [], pending: 0, status: Object.create(null), withoutRouter: false,
    routerGate: null, mermaidJs: null };

  function upstream(file)
  {
    if (file === MERMAID_FILE && mermaidJs != null)
    {
      return Promise.resolve({ status: 200, body: Buffer.from(mermaidJs) });
    }

    if (!cache.has(file))
    {
      fetcher = fetcher || fetcherFor(cdn, env);
      cache.set(file, downloadWithRetry(fetcher, cdn + file, stallMs));
    }

    return cache.get(file);
  }

  const server = http.createServer(async function(req, res)
  {
    const file = new URL(req.url, "http://mirror/").pathname.replace(/^\/+/, "");
    const router = file.indexOf("libavoid-js/") === 0;
    const gate = router ? mirror.routerGate : null;
    const missing = router && mirror.withoutRouter;

    mirror.log.push(file);
    mirror.pending++;

    try
    {
      const answer = missing ? { status: 404, body: Buffer.alloc(0) } : await upstream(file);

      if (gate != null)
      {
        await gate();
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

  mirror.close = async function()
  {
    server.closeAllConnections();
    await new Promise(function(done) { server.close(done); });

    if (fetcher != null)
    {
      // Without a readable proxy address there is nothing to close
      await fetcher.then(function(f) { return f.close(); }, function() {});
    }
  };

  return mirror;
}
