// Opens the app's page for a browser test. Once draw.io's files are there
// (viewer-mirror.js), a page that doesn't get ready is a failure, never a
// reason to skip: on a busy computer a browser may not get it up, so it is
// opened again in a new one, and the last attempt's error stands.
import { attempt } from "./router-loading.js";

/**
 * @param {function(Array<string>): {close: function(): Promise}} launch -
 *   starts a browser with these extra arguments
 * @param {function(object): Promise} open - opens the page in it
 * @param {function(*): Promise} ready - waits until the page is ready, and
 *   throws where it doesn't get so
 * @returns {Promise<{cdp: object, page: *}>} the browser, to be closed by the
 *   caller, and the page; no other browser is left open
 */
export async function openViewer(launch, open, ready)
{
  let args = [];

  return attempt(async function()
  {
    let cdp = launch(args);

    try
    {
      let page;

      try
      {
        page = await open(cdp);
      }
      catch (e)
      {
        if (e.code !== "NO_SANDBOX" || args.length > 0)
        {
          throw e;
        }

        args = ["--no-sandbox"];
        await cdp.close();
        cdp = launch(args);
        page = await open(cdp);
      }

      await ready(page);

      return { cdp: cdp, page: page };
    }
    catch (e)
    {
      await cdp.close();
      throw e;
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
