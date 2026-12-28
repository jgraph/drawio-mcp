import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

// The MCP servers, last release and new one alike, run as their users run
// them: a process that is asked over stdio. No MCP SDK here, so the check has
// no dependencies of its own.

const CALL_TIMEOUT = 60000;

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

  const ready = request("initialize", { protocolVersion: "2025-06-18", capabilities: {},
    clientInfo: { name: "release-check", version: "1" } }, CALL_TIMEOUT).then(function()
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

      const message = await request("tools/call", { name: name, arguments: args }, timeout);
      const text = message.result?.content?.[0]?.text;

      if (message.error != null || message.result?.isError || typeof text !== "string")
      {
        throw new Error("the tool answered: " + String(message.error?.message ?? text).slice(0, 300));
      }

      return text;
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
 * @param {{routing: string|null, elk: string|null}} files - paths; routing null is the server's own copy
 */
export function toolServer(dir, files, cache)
{
  const routing = files.routing ?? join(dir, "vendor/libavoid/libavoid-routing.js");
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
      // then this would not compare what it says it does.
      if (/unavailable|could not be loaded|using the vendored copy/i.test(opened.server.errors()))
      {
        throw new Error("the server could not load a file of draw.io: " + opened.server.errors().trim().slice(-300));
      }

      const xml = readFileSync(path, "utf-8");

      rmSync(path);

      return xml;
    }
  };
}

/** The app server in `dir` (mcp-app-server in a checkout with its dependencies). */
export function appServer(dir)
{
  return {
    open: async function()
    {
      return startServer({ args: [join(dir, "src/index.js"), "--stdio"] });
    },
    // The result of a diagram as the chat keeps it, without the build it names
    run: async function(opened, job)
    {
      const payload = JSON.parse(await opened.call("create_diagram", { ...job.source, ...(job.xml != null ? { xml: job.xml } : {}), ...job.options }));

      delete payload._buildId;

      return payload;
    }
  };
}
