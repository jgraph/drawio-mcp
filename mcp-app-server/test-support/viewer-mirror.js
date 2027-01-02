import http from "node:http";
import { LIBAVOID_FILES } from "../src/libavoid-versions.js";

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
export const ELK_FILE = "elk/drawio-elk.min.js";
// (libavoid and its routing core: a page needs both)
export const ROUTER_FILES = LIBAVOID_FILES.map(function(file) { return "libavoid-js/" + file; });

/** A file that could not be downloaded now, as the CDN or the way to it is out of order. */
export class DownloadError extends Error {}

/**
 * The reason to skip a browser test after localize() failed: the message of a
 * failed download. Any other error is one of the page or the test and is thrown.
 */
export function downloadFailure(e)
{
  if (!(e instanceof DownloadError))
  {
    throw e;
  }

  return e.message;
}

// A proxy's address in the environment that no proxy can be asked with: an error
// of the setup, never a failed download
class ProxyAddressError extends Error {}

// The error of the setup that a failed fetch comes from, or null
function proxyAddressError(e)
{
  let cause = e;

  while (cause instanceof Error && !(cause instanceof ProxyAddressError))
  {
    cause = cause.cause;
  }

  return (cause instanceof ProxyAddressError) ? cause : null;
}

const ATTEMPTS = 3;
const STALL_MS = 20000;
const TOTAL_MS = 120000;

// An environment variable, in lower or upper case as curl reads them
function setting(env, name)
{
  return env[name] || env[name.toUpperCase()] || "";
}

// Whether an address is asked directly: this computer, and the hosts of
// NO_PROXY (*, a host with those below it, each also with a port)
function isDirect(url, noProxy)
{
  const host = url.hostname.toLowerCase();
  const port = url.port || ((url.protocol === "https:") ? "443" : "80");

  return /^(localhost|127\.[\d.]+|\[::1\])$/.test(host) || noProxy.split(/[,\s]+/).some(function(entry)
  {
    const parts = /^(.+?)(?::(\d+))?$/.exec(entry.toLowerCase());
    const name = (parts != null) ? parts[1].replace(/^\*?\./, "") : "";

    return name === "*" || (name !== "" && (parts[2] == null || parts[2] === port) &&
      (host === name || host.endsWith("." + name)));
  });
}

// The fetch for the addresses below cdn: Node's own where the environment
// names no proxy, else undici's, since Node 20's fetch knows no proxy and Node
// 22's only when it is started with NODE_USE_ENV_PROXY. Every address, that of
// a redirect too, is asked through the proxy of its own protocol, or directly.
// close() ends the connections. The errors never quote the proxy's address,
// which can hold a password.
async function fetcherFor(cdn, env)
{
  const proxies = { "http:": setting(env, "http_proxy"), "https:": setting(env, "https_proxy") };
  const noProxy = setting(env, "no_proxy");

  if (proxies["http:"] === "" && proxies["https:"] === "")
  {
    return { fetch: fetch, close: async function() {} };
  }

  const undici = await import("undici");
  const agents = new Map();

  function agentFor(url)
  {
    const proxy = isDirect(url, noProxy) ? "" : proxies[url.protocol];
    const uri = (proxy === "" || proxy.includes("://")) ? proxy : "http://" + proxy;

    if (uri !== "" && !URL.canParse(uri))
    {
      throw new ProxyAddressError("the proxy's address in the environment is not a URL");
    }

    if (!agents.has(uri))
    {
      try
      {
        agents.set(uri, (uri === "") ? new undici.Agent() : new undici.ProxyAgent({ uri: uri, proxyTunnel: false }));
      }
      catch (e)
      {
        throw new ProxyAddressError("the proxy's address in the environment can't be used: " + e.message);
      }
    }

    return agents.get(uri);
  }

  class ByAddress extends undici.Dispatcher
  {
    dispatch(options, handler)
    {
      return agentFor(new URL(options.origin)).dispatch(options, handler);
    }
  }

  agentFor(new URL(cdn));

  const dispatcher = new ByAddress();

  return {
    fetch: function(address, options)
    {
      return undici.fetch(address, { ...options, dispatcher: dispatcher });
    },
    close: function()
    {
      return Promise.all([...agents.values()].map(function(agent) { return agent.destroy(); }));
    }
  };
}

// One download, given up once nothing has arrived for stallMs, or when signal
// says so. A file that is gone (404, 410) is so once its headers say it: what
// becomes of the rest of that answer doesn't matter.
async function download(fetcher, url, stallMs, signal)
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
    const res = await fetcher.fetch(url, { signal: AbortSignal.any([abort.signal, signal]) });
    const chunks = [];

    if (res.status === 404 || res.status === 410)
    {
      if (res.body != null)
      {
        res.body.cancel().catch(function() {});
      }
    }
    else if (res.body != null)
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
// again, until closed (a signal) or totalMs have passed for all attempts
async function downloadWithRetry(fetcher, url, limits, closed)
{
  const late = new AbortController();
  const timer = setTimeout(function()
  {
    late.abort(new Error("not complete after " + limits.totalMs + " ms"));
  }, limits.totalMs);
  const signal = AbortSignal.any([late.signal, closed]);

  try
  {
    for (let attempt = 1; ; attempt++)
    {
      try
      {
        const answer = await download(fetcher, url, limits.stallMs, signal);

        if (answer.status < 500 || attempt >= ATTEMPTS)
        {
          return answer;
        }
      }
      catch (e)
      {
        // Only a redirect can ask for a proxy that was not looked at before
        const setup = proxyAddressError(e);

        if (setup != null)
        {
          throw setup;
        }

        if (attempt >= ATTEMPTS || signal.aborted)
        {
          const reason = signal.aborted ? signal.reason : e;

          throw new DownloadError(url + " could not be downloaded: " + ((reason.cause && reason.cause.message) || reason.message));
        }
      }
    }
  }
  finally
  {
    clearTimeout(timer);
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
 * @param {number} [options.totalMs] - A file not complete after this long, all attempts together, is given up.
 * @param {object} [options.env] - Where the proxy's variables are read (process.env).
 */
export async function startMirror(options)
{
  const mermaidJs = (options && options.mermaidJs) || null;
  const cdn = (options && options.cdn) || CDN;
  const limits = { stallMs: (options && options.stallMs) || STALL_MS, totalMs: (options && options.totalMs) || TOTAL_MS };
  const env = (options && options.env) || process.env;
  const cache = new Map();
  const closing = new AbortController();
  let fetcher = null;
  const mirror = { log: [], sent: [], pending: 0, status: Object.create(null), withoutRouter: false,
    routerGate: null, mermaidJs: null };

  // address is the file's path with its query, which can choose the answer
  function upstream(address)
  {
    if (address.split("?")[0] === MERMAID_FILE && mermaidJs != null)
    {
      return Promise.resolve({ status: 200, body: Buffer.from(mermaidJs) });
    }

    if (!cache.has(address))
    {
      // A proxy's address that can't be read, or undici missing, is an error of
      // the setup and no failed download: it stays outside the retries
      fetcher = fetcher || fetcherFor(cdn, env);
      cache.set(address, fetcher.then(function(f)
      {
        return downloadWithRetry(f, cdn + address, limits, closing.signal);
      }));
    }

    return cache.get(address);
  }

  const server = http.createServer(async function(req, res)
  {
    const url = new URL(req.url, "http://mirror/");
    const file = url.pathname.replace(/^\/+/, "");
    const router = file.indexOf("libavoid-js/") === 0;
    const gate = router ? mirror.routerGate : null;
    const missing = router && mirror.withoutRouter;

    mirror.log.push(file);
    mirror.pending++;

    try
    {
      const answer = missing ? { status: 404, body: Buffer.alloc(0) } : await upstream(file + url.search);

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
  // script elements name first, so the page never waits for the network.
  // Rejects when one the test needs can't be downloaded or is answered with an
  // error; needed names them (a file, or a list of files that all have to be
  // there, as ROUTER_FILES), the viewer unless said otherwise. The page gets an
  // error for any other. The
  // error is a DownloadError where the CDN is out of order or busy, or something
  // on the way refuses (a proxy, a firewall), and another where a file is gone
  // (404, 410) or not in the page, which comes first where both are.
  mirror.localize = async function(html, needed)
  {
    const files = html.split('<script src="' + CDN).slice(1).map(function(rest)
    {
      const url = new URL(rest.slice(0, rest.indexOf('"')).replaceAll("&amp;", "&"), "http://mirror/");

      return { name: url.pathname.slice(1), address: url.pathname.slice(1) + url.search };
    });
    const failed = [];
    const answers = await Promise.allSettled(files.map(function(file) { return upstream(file.address); }));

    for (const name of (needed || [VIEWER_FILE]).flat())
    {
      const found = files.map(function(file, i) { return { file: file, answer: answers[i] }; }).filter(function(entry)
      {
        return entry.file.name === name;
      });

      if (found.length === 0)
      {
        throw new Error(name + " is not in the page");
      }

      for (const { file, answer } of found)
      {
        if (answer.status === "rejected")
        {
          failed.push(answer.reason);
        }
        else if (answer.value.status !== 200)
        {
          const { status } = answer.value;

          failed.push(new ((status === 404 || status === 410) ? Error : DownloadError)(cdn + file.address +
            " could not be downloaded: HTTP " + status));
        }
      }
    }

    if (failed.length > 0)
    {
      throw failed.find(function(e) { return !(e instanceof DownloadError); }) ?? failed[0];
    }

    return html.replaceAll(CDN, mirror.base);
  };

  mirror.close = async function()
  {
    closing.abort(new Error("the mirror is closed"));
    server.closeAllConnections();
    await new Promise(function(done) { server.close(done); });
    await Promise.allSettled(cache.values());

    if (fetcher != null)
    {
      // Without a readable proxy address there is nothing to close
      await fetcher.then(function(f) { return f.close(); }, function() {});
    }
  };

  return mirror;
}
