import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

// The MCP servers, last release and new one alike, run as their users run
// them: a process that is asked over stdio. No MCP SDK here, so the check has
// no dependencies of its own.

const CALL_TIMEOUT = 60000;
const START_TIMEOUT = 120000;
const PROTOCOL = "2025-06-18";
const HELLO = { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "release-check", version: "1" } };

// The text a tool answered with
function textOf(message)
{
  const text = message.result?.content?.[0]?.text;

  if (message.error != null || message.result?.isError || typeof text !== "string")
  {
    throw new Error("the tool answered: " + String(message.error?.message ?? text).slice(0, 300));
  }

  return text;
}

// The page that shows a chat: the one create_diagram names, where a host looks
// for it. Older hosts read the second name.
async function pageFrom(request)
{
  const tool = (await request("tools/list", {})).result?.tools?.find(function(t) { return t.name === "create_diagram"; });
  const named = [...new Set([tool?._meta?.ui?.resourceUri, tool?._meta?.["ui/resourceUri"]].filter(function(uri) { return uri != null; }))];
  const uri = (named.length === 1 && /^ui:\/\//.test(named[0])) ? named[0] : null;
  const page = (uri != null) ? (await request("resources/read", { uri: uri })).result?.contents?.find(function(c) { return c.uri === uri; })?.text : null;

  if (typeof page !== "string" || page === "")
  {
    throw new Error("the app server serves no page of its viewer where create_diagram names it (" + (named.join(" and ") || "nowhere") + ")");
  }

  return page;
}

/**
 * Starts a server. A call resolves with the text of the result, and rejects
 * where the tool says an error, the server ends or doesn't answer in time.
 *
 * @param {{args: string[], env?: Object}} command - for this Node
 */
export function startServer(command)
{
  const child = spawn(process.execPath, command.args, { env: { ...process.env, ...command.env }, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map();
  let errors = "";
  let ended = null;
  let next = 1;

  function end(reason)
  {
    ended = ended ?? new Error("the server ended (" + reason + ")" + (errors !== "" ? ": " + errors.trim().slice(-400) : ""));

    for (const call of waiting.values())
    {
      call.reject(ended);
    }

    waiting.clear();
  }

  child.on("error", function(e) { end(e.message); });
  child.on("close", function(code, signal) { end(signal ?? "exit code " + code); });
  child.stdin.on("error", function() {});
  child.stderr.on("data", function(data) { errors = (errors + data).slice(-2000); });
  createInterface({ input: child.stdout }).on("line", function(line)
  {
    let message;

    try
    {
      message = JSON.parse(line);
    }
    catch (e)
    {
      return;
    }

    const call = waiting.get(message.id);

    if (call != null)
    {
      waiting.delete(message.id);
      call.resolve(message);
    }
  });

  function request(method, params, timeout)
  {
    if (ended != null)
    {
      return Promise.reject(ended);
    }

    const id = next++;

    return new Promise(function(resolve, reject)
    {
      const timer = setTimeout(function()
      {
        waiting.delete(id);
        reject(new Error("no answer after " + timeout / 1000 + " s"));
        child.kill("SIGKILL");
      }, timeout);

      waiting.set(id,
      {
        resolve: function(message) { clearTimeout(timer); resolve(message); },
        reject: function(e) { clearTimeout(timer); reject(e); }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: id, method: method, params: params }) + "\n");
    });
  }

  const ready = request("initialize", HELLO, CALL_TIMEOUT).then(function()
  {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  });

  ready.catch(function() {});

  return {
    alive: function() { return ended == null; },
    errors: function() { return errors; },
    call: async function(name, args, timeout = CALL_TIMEOUT)
    {
      await ready;

      return textOf(await request("tools/call", { name: name, arguments: args }, timeout));
    },
    page: async function()
    {
      await ready;

      return pageFrom(function(method, params) { return request(method, params, CALL_TIMEOUT); });
    },
    close: function() { child.kill(); }
  };
}

/**
 * Runs jobs on `workers` at once: open() makes what a worker runs its jobs
 * with, run(opened, job) does one. Returns for each job { value } or
 * { error }; a job that fails gets the next one a fresh worker.
 */
export async function runAll(jobs, workers, open, run)
{
  const results = new Array(jobs.length);
  let next = 0;

  await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, async function()
  {
    let opened = null;

    try
    {
      while (next < jobs.length)
      {
        const i = next++;

        try
        {
          opened = opened ?? await open();
          results[i] = { value: await run(opened, jobs[i]) };
        }
        catch (e)
        {
          results[i] = { error: String((e && e.message) || e) };
          await opened?.close();
          opened = null;
        }
      }
    }
    finally
    {
      await opened?.close();
    }
  }));

  return results;
}

/**
 * A clock that goes a thousand times slower, for both sides: the choice between
 * two routings (shared/route-choice.js) ends after a second as well as after a
 * number of tries, so on a busy machine it ends earlier, and the same code
 * would seem to draw a diagram in two ways. Only the number of tries is left.
 */
export function slowClock()
{
  const now = Date.now;
  const start = now();

  Date.now = function() { return start + Math.floor((now() - start) / 1000); };
}

/**
 * The tool server in `dir` (the folder of its package.json).
 *
 * draw.io's files (the routing core, ELK) are the given ones for both sides
 * instead of the CDN's at that moment, and its cache is a folder of the check.
 *
 * @param {{routing: string|null, elk: string|null}} files - paths; routing null is the core in the package,
 * loaded as a server does that can't reach the CDN: as a module, after draw.io's file failed to load
 */
export function toolServer(dir, files, cache)
{
  const packaged = files.routing == null;
  // A path without a file fails like the CDN, but at once and past the cache
  const routing = files.routing ?? join(dir, "no-file-from-the-cdn/libavoid-routing.js");
  const patch = "import { ROUTING_CORE, ELK_BUNDLE } from " + JSON.stringify(pathToFileURL(join(dir, "src/cdn-cache.js")).href) + ";" +
    "ROUTING_CORE.url = " + JSON.stringify(routing) + ";" +
    (files.elk != null ? "ELK_BUNDLE.url = " + JSON.stringify(files.elk) + ";" : "") +
    // Node runs an --import in the thread the server routes in as well
    "(" + slowClock.toString() + ")();";

  return {
    open: async function()
    {
      const out = mkdtempSync(join(tmpdir(), "release-check-files-"));
      const server = startServer({ args: ["--import", "data:text/javascript," + encodeURIComponent(patch), join(dir, "src/index.js")],
        env: { DRAWIO_BROWSER: "off", XDG_CACHE_HOME: cache } });

      return { server: server, out: out, n: 0, close: function()
      {
        server.close();
        rmSync(out, { recursive: true, force: true });
      } };
    },
    // What the tool saves for a diagram
    run: async function(opened, job)
    {
      const path = join(opened.out, (opened.n++) + ".drawio");

      const said = await opened.server.call("create_drawio_file", { path: path, content: job.xml, ...job.options });

      // It saves the diagram without the routing or the layout it gave up,
      // alike on both sides, and says so in its answer only
      if (/did not finish|could not run/.test(said))
      {
        throw new Error("the server gave up: " + (/NOTE: [^\n]*(?:did not finish|could not run)[^\n]*/.exec(said)?.[0] ?? said).slice(0, 300));
      }

      // It falls back to its own copy of the routing core, or leaves out ELK:
      // then this would not compare what it says it does. Only the notice of
      // the core in the package is right where that one is asked for.
      const errors = packaged ? opened.server.errors().replace(/^.*using the vendored copy.*$/gm, "") : opened.server.errors();

      if (/unavailable|could not be loaded|using the vendored copy/i.test(errors))
      {
        throw new Error("the server could not load a file of draw.io: " + errors.trim().slice(-300));
      }

      const xml = readFileSync(path, "utf-8");

      rmSync(path);

      return xml;
    }
  };
}

// The result of a diagram as the chat keeps it, without the build it names
async function create(opened, job)
{
  const payload = JSON.parse(await opened.call("create_diagram", { ...job.source, ...(job.xml != null ? { xml: job.xml } : {}), ...job.options }));

  delete payload._buildId;

  return payload;
}

// The page as one opened server sends it
async function pageWith(open)
{
  const opened = await open();

  try
  {
    return await opened.page();
  }
  finally
  {
    await opened.close();
  }
}

/** The app server in `dir` (mcp-app-server in a checkout with its dependencies), as the Docker image runs it. */
export function appServer(dir)
{
  const open = async function() { return startServer({ args: [join(dir, "src/index.js"), "--stdio"] }); };

  return { open: open, run: create, page: function() { return pageWith(open); }, close: async function() {} };
}

/**
 * Reads the address of a Worker from one stream of wrangler's output: a
 * function that takes its parts as they come and returns the address once its
 * line has shown it whole, null before.
 */
export function urlReader()
{
  let text = "";

  return function(data)
  {
    text += data;

    // A port at the end of a part may lack its last digits
    const at = /Ready on (http:\/\/127\.0\.0\.1:\d+)(?!\d|$)/.exec(text);

    // Cut only once it was read: one part can hold the line and more than is
    // kept after it
    text = text.slice(-4000);

    return (at != null) ? at[1] : null;
  };
}

/**
 * The app server in `dir` as it is hosted: its Worker, built by the commands of
 * its wrangler.toml, in Cloudflare's runtime on this machine, asked over HTTP.
 *
 * @param {string} dir - mcp-app-server in a folder of the check, as the build writes into it
 * @param {string} wrangler - the script of the wrangler that builds it
 * @param {string} state - a folder for what the Worker stores
 */
export async function workerServer(dir, wrangler, state)
{
  const { WRANGLER_COMMAND, WRANGLER_OUTPUT_FILE_PATH, ...env } = process.env;

  mkdirSync(state, { recursive: true });

  const child = spawn(process.execPath, [wrangler, "dev", "--local", "--ip", "127.0.0.1", "--port", "0", "--persist-to", state],
    { cwd: dir, env: { ...env, CI: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: join(state, "log") }, stdio: ["ignore", "pipe", "pipe"] });
  const closed = new Promise(function(resolve) { child.on("close", resolve); });
  let output = "";

  async function close()
  {
    child.kill();
    await closed;
  }

  let url;

  try
  {
    url = await new Promise(function(resolve, reject)
    {
      const timer = setTimeout(function() { reject(new Error("it didn't start in " + START_TIMEOUT / 1000 + " s: " + output.slice(-600))); }, START_TIMEOUT);
      // Each stream by itself: a line can come in parts, with the other's between them
      const read = function(stream)
      {
        const urlIn = urlReader();

        stream.setEncoding("utf8");
        stream.on("data", function(data)
        {
          output = (output + data).slice(-4000);

          const found = urlIn(data);

          if (found != null)
          {
            clearTimeout(timer);
            resolve(found + "/mcp");
          }
        });
      };

      read(child.stdout);
      read(child.stderr);
      child.on("error", reject);
      closed.then(function(code)
      {
        clearTimeout(timer);
        reject(new Error("it ended with " + code + ": " + output.trim().slice(-600)));
      });
    });
  }
  catch (e)
  {
    await close();
    throw new Error("the Worker in " + dir + ": " + e.message);
  }

  async function open()
  {
    let session = null;
    let next = 1;

    async function post(message)
    {
      const res = await fetch(url, { method: "POST", signal: AbortSignal.timeout(CALL_TIMEOUT), body: JSON.stringify({ jsonrpc: "2.0", ...message }),
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL,
          ...(session != null ? { "Mcp-Session-Id": session } : {}) } });
      const text = await res.text();

      if (!res.ok)
      {
        throw new Error("the Worker answered " + res.status + ": " + text.slice(0, 300));
      }

      session = res.headers.get("mcp-session-id") ?? session;

      return { text: text, events: /^text\/event-stream/.test(res.headers.get("content-type") ?? "") };
    }

    async function request(method, params)
    {
      const id = next++;
      const { text, events } = await post({ id: id, method: method, params: params });
      const messages = events ? text.split(/\r?\n/).filter(function(line) { return line.startsWith("data:"); }).map(function(line) { return line.slice(5); }) : [text];
      const answer = messages.filter(function(m) { return m.trim() !== ""; }).map(function(m) { return JSON.parse(m); }).find(function(m) { return m.id === id; });

      if (answer == null)
      {
        throw new Error("the Worker didn't answer " + method);
      }

      return answer;
    }

    await request("initialize", HELLO);
    await post({ method: "notifications/initialized" });

    return {
      call: async function(name, args) { return textOf(await request("tools/call", { name: name, arguments: args })); },
      page: function() { return pageFrom(request); },
      close: async function() {}
    };
  }

  return { open: open, run: create, page: function() { return pageWith(open); }, close: close };
}
