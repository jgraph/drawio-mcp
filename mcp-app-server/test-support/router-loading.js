// Steps of test/mermaid-swimlane-routing.test.js: what a page does with a
// libavoid that comes in time, too late or not at all. Checked without a browser
// in test/router-loading.test.js.
//
// Not in test/, where node --test would run it as a test.

import { ROUTER_FILES, downloadFailure } from "./viewer-mirror.js";

export const ATTEMPTS = 3;

/**
 * Runs step(n) for n = 1, 2, … until it doesn't throw and complete(result) is
 * true, ATTEMPTS times at most; the last attempt's result or error stands.
 */
export async function attempt(step, complete)
{
  for (let n = 1; ; n++)
  {
    try
    {
      const result = await step(n);

      if (n >= ATTEMPTS || complete(result))
      {
        return result;
      }
    }
    catch (e)
    {
      if (n >= ATTEMPTS)
      {
        throw e;
      }
    }
  }
}

/**
 * What the app's viewer makes of a diagram when libavoid can't be loaded: the
 * mirror answers 404 for it while open() opens the page. convert(page) gives
 * { xml, router } or { error }; one with an error is tried again, as a page may
 * have missed another file too.
 *
 * @param {object} mirror
 * @param {function(number): Promise<{close: function(): Promise}>} open
 * @param {function(object): Promise<object>} convert
 */
export async function convertWithoutRouter(mirror, open, convert)
{
  mirror.withoutRouter = true;

  try
  {
    return await attempt(async function(n)
    {
      const page = await open(n);

      try
      {
        return await convert(page);
      }
      finally
      {
        await page.close();
      }
    }, function(result) { return result.error == null; });
  }
  finally
  {
    mirror.withoutRouter = false;
  }
}

// Holds libavoid back in the mirror; returns the function that lets it go. A
// page gets it HOLD_MS after it asked anyway, so one that never gives up on it
// fails the test.
const HOLD_MS = 20000;

function holdRouter(mirror, onAsked)
{
  let release;
  const released = new Promise(function(resolve) { release = resolve; });

  mirror.routerGate = function()
  {
    if (onAsked != null)
    {
      onAsked();
    }

    return Promise.race([released, new Promise(function(resolve) { setTimeout(resolve, HOLD_MS).unref(); })]);
  };

  return function()
  {
    mirror.routerGate = null;
    release();
  };
}

// Waits up to 30 s for done()
async function until(done)
{
  const start = Date.now();

  while (!done() && Date.now() - start < 30000)
  {
    await new Promise(function(resolve) { setTimeout(resolve, 100); });
  }
}

/**
 * Why the tests that need libavoid have to be skipped: its files could not be
 * downloaded now. Null where they are there. Rejects where one is gone or the
 * page doesn't ask for it, as the tests have to fail then.
 *
 * @param {object} mirror
 * @param {string} html - The app's HTML, before localize().
 */
export async function routerFailure(mirror, html)
{
  try
  {
    await mirror.localize(html, [ROUTER_FILES]);
  }
  catch (e)
  {
    return "libavoid could not be loaded: " + downloadFailure(e);
  }

  return null;
}

/**
 * Whether the page of a conversion got libavoid. With a drawio-mermaid that
 * routes, the result shows it; one that doesn't gives the same result anyway,
 * so there it counts that the files were sent.
 *
 * @param {{xml: ?string}} result
 * @param {{files: string[], sent: string[], unrouted: {xml: ?string}, routingBuild: boolean}} run
 */
export function routedRun(result, run)
{
  return result.xml != null && run.files.every(function(file) { return run.sent.includes(file); }) &&
    (!run.routingBuild || result.xml !== run.unrouted.xml);
}

/**
 * Runs convert() with libavoid held back. Rejects where it went on for more than
 * limit ms after the page asked for libavoid: then it didn't give up on it when
 * it was told to. The start of the browser doesn't count.
 */
export async function convertLate(mirror, convert, limit)
{
  let asked = null;
  const release = holdRouter(mirror, function() { asked = asked ?? Date.now(); });

  try
  {
    const result = await convert();
    const waited = (asked == null) ? null : Date.now() - asked;

    if (waited == null)
    {
      throw new Error("the conversion never asked for libavoid");
    }

    if (waited > limit)
    {
      throw new Error("the conversion ended " + waited + " ms after it asked for libavoid, not within " + limit + " ms");
    }

    return result;
  }
  finally
  {
    release();

    // Once what that conversion asked for has been answered
    await until(function() { return mirror.pending === 0; });
  }
}

/** Whether one call of the loader asked for all files and got them too late. */
export function loadedLate(late, files)
{
  return !late.loaded && files.every(function(file) { return late.sent.includes(file); });
}

/**
 * The plugins' loader of the optional scripts (load) in a blank page: libavoid
 * sent only after its timeout never runs, not even once it has arrived, and
 * libavoid in time runs. `late` is what the last call saw that got it too late.
 */
export async function loadRouter(open, mirror, load, files, hasRouter)
{
  let page = null;
  let release = function() {};

  try
  {
    let late;

    // Again with more time where the page gave up before it had asked for all.
    // Each call has a page, requests and answers of its own: what the last page
    // asked for late would count for the next call.
    for (let timeout = 300; timeout <= 3000; timeout *= 10)
    {
      if (page != null)
      {
        await page.cdp.close();
        page = null;
        await until(function() { return mirror.pending === 0; });
      }

      page = await open();
      late = {};
      mirror.log = [];
      mirror.sent = [];
      release = holdRouter(mirror);
      late.loaded = await page.evaluate(load, mirror.base, files, timeout);

      const asked = new Set(mirror.log);

      release();
      await until(function() { return mirror.pending === 0; });
      late.sent = Array.from(new Set(mirror.sent)).filter(function(file) { return asked.has(file); });

      if (late.loaded || loadedLate(late, files))
      {
        break;
      }
    }

    await new Promise(function(resolve) { setTimeout(resolve, 1000); });
    late.router = await page.evaluate(hasRouter);

    return { late: late, loaded: await page.evaluate(load, mirror.base, files, 60000),
      router: await page.evaluate(hasRouter) };
  }
  finally
  {
    release();

    if (page != null)
    {
      await page.cdp.close();
    }
  }
}
