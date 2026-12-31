// Runs the libavoid pass (libavoid-pass.js) in a thread of its own, with a
// time limit. The router is synchronous and can't be interrupted, and a
// page with many lines takes it long: here the server answers other tool calls
// meanwhile. The routes are those of routeXml,
// the same code with the same order of pages. When the time is up, the
// diagram stays as it was written, as whenever routing isn't possible, and
// draw.io draws its lines itself. Where only the long step of keptBeside
// (libavoid-pass.js) is left by then, it has the routes from before that step,
// and the lines that step is about stay as they were written, also through a
// shape that was put in their way: the result says so (`partial`).

import { Worker } from "node:worker_threads";
import { ROUTING_CORE } from "./cdn-cache.js";

// Just under the 60 s after which MCP clients give up on a request by default,
// so a routing that reached them before still does.
export const ROUTING_LIMIT = { ms: 50000 };

let worker = null;
let queue = Promise.resolve();

// Ends the run that is under way: finish(result, reason), reason null when the
// pass has run, whether it changed anything or not
let finish = null;

// The XML routed without the long step, once the run under way has it
let limited = null;

function getWorker()
{
  if (worker == null)
  {
    const created = new Worker(new URL("./libavoid-worker.js", import.meta.url),
      { workerData: { routingCoreUrl: ROUTING_CORE.url } });

    // For as long as the thread lives; one that was given up is ignored
    const ended = function(result, reason)
    {
      if (worker === created && finish != null)
      {
        finish(result, reason);
      }
      else if (worker === created && reason != null)
      {
        worker = null;
      }
    };

    created.on("message", function(routed)
    {
      if (routed.done)
      {
        ended(routed.xml, null);
      }
      else if (worker === created && finish != null)
      {
        limited = routed.xml;
      }
    });
    created.on("error", function(error)
    {
      ended(null, String(error != null && error.message || error));
    });
    created.on("exit", function()
    {
      ended(null, "its thread ended");
    });
    worker = created;
  }

  return worker;
}

function run(xml)
{
  return new Promise(function(resolve)
  {
    let timer = null;

    limited = null;
    finish = function(result, reason)
    {
      const current = worker;

      clearTimeout(timer);
      finish = null;

      if (reason == null)
      {
        // An idle thread doesn't keep the server running
        current.unref();
      }
      else if (current != null)
      {
        worker = null;
        current.terminate();
      }

      if (reason != null && limited != null)
      {
        resolve({ xml: limited, failed: null, partial: reason });
      }
      else
      {
        resolve({ xml: (reason == null) ? result : xml, failed: reason, partial: null });
      }
    };

    try
    {
      const current = getWorker();

      timer = setTimeout(function()
      {
        finish(null, "it took longer than " + Math.round(ROUTING_LIMIT.ms / 1000) + " s");
      }, ROUTING_LIMIT.ms);
      current.ref();
      current.postMessage(xml);
    }
    catch (error)
    {
      finish(null, error.message);
    }
  });
}

/**
 * Routes the edges as routeXml does, but ends after ROUTING_LIMIT.ms. Calls
 * run one after the other, each with the whole time. Never rejects.
 *
 * @param {string} xml
 * @returns {Promise<{xml: string, failed: string|null, partial: string|null}>}
 *   the routed XML, or the one given and why it isn't routed (failed). Where
 *   it is routed without the long step of keptBeside, partial says why: saved
 *   lines may then run through shapes
 */
export function routeXmlInTime(xml)
{
  const result = queue.then(function()
  {
    return run(xml);
  });

  queue = result;

  return result;
}
