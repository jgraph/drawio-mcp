// Opens the app's page for a browser test. Once draw.io's files are there
// (viewer-mirror.js), a page that doesn't get ready is a failure, never a
// reason to skip: on a busy computer a browser may not get it up, so it is
// opened again in a new one, and the last attempt's error stands.
import { attempt } from "./router-loading.js";

// How long one attempt may take: longer than all of the tests' own waits for a
// page after each other, so that a slow page is never given up before they end.
// The longest are 105 s (60 s for the file to load and 45 s for the diagram, in
// selection-browser.test.js); the rest is for the start of the browser, twice
// where it can't have a sandbox. A test that waits longer hands in its own limit.
// A page that doesn't answer at all would hold each question for 90 s, the
// timeout of the browser's transport.
const ATTEMPT_MS = 150000;

/**
 * @param {function(Array<string>): {close: function(): Promise}} launch -
 *   starts a browser with these extra arguments
 * @param {function(object): Promise} open - opens the page in it
 * @param {function(*): Promise} ready - waits until the page is ready, and
 *   throws where it doesn't get so
 * @param {number} [limit] - ms for opening the page and waiting, after which
 *   the browser is closed and the attempt has failed
 * @returns {Promise<{cdp: object, page: *}>} the browser, to be closed by the
 *   caller, and the page; no other browser is left open
 */
export async function openViewer(launch, open, ready, limit = ATTEMPT_MS)
{
  let args = [];

  return attempt(async function()
  {
    let cdp = launch(args);
    let late = false;
    let timer = null;

    async function opened()
    {
      let page;

      try
      {
        page = await open(cdp);
      }
      catch (e)
      {
        if (late || e.code !== "NO_SANDBOX" || args.length > 0)
        {
          throw e;
        }

        args = ["--no-sandbox"];
        await cdp.close();

        // Given up meanwhile: nobody would close another browser
        if (late)
        {
          throw e;
        }

        cdp = launch(args);
        page = await open(cdp);
      }

      await ready(page);

      return { cdp: cdp, page: page };
    }

    try
    {
      return await Promise.race([opened(), new Promise(function(resolve, reject)
      {
        timer = setTimeout(function()
        {
          late = true;
          reject(new Error("the page was not ready after " + limit + " ms"));
        }, limit);
      })]);
    }
    catch (e)
    {
      await cdp.close();
      throw e;
    }
    finally
    {
      clearTimeout(timer);
    }
  }, function() { return true; });
}

/**
 * Asks until the answer is true, 30 s by default.
 *
 * @param {function(): Promise<boolean>} ask
 * @param {number} [tries]
 * @param {number} [delay] - ms between them
 * @returns {Promise<boolean>} whether it was
 */
export async function becomesTrue(ask, tries = 300, delay = 100)
{
  for (let i = 0; i < tries; i++)
  {
    // The page may navigate while it is asked
    if (await ask().catch(function() { return false; }))
    {
      return true;
    }

    await new Promise(function(resolve) { setTimeout(resolve, delay); });
  }

  return false;
}
