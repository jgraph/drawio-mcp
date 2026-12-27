// Waiting for the app's HTML in a headless browser: a viewer that can't be
// loaded is a reason to skip, an app script that doesn't run is a failure.

// Run in the page
function appReady()
{
  return typeof Graph !== "undefined" && window.__libavoidReady != null && typeof routeWithLibavoid === "function";
}

// Run in the page: what comes from viewer.diagrams.net
function viewerReady()
{
  return typeof Graph !== "undefined" && window.__libavoidReady != null;
}

/**
 * Waits until the page has the viewer, the router and the app's own script.
 *
 * @param {function(function): Promise} evaluate - runs a function in the page
 * @param {number} [tries]
 * @param {number} [delay] - ms between them
 * @returns {Promise<string|null>} null, or why the tests have to be skipped;
 *   rejects where only the app's own script is missing
 */
export async function waitForViewer(evaluate, tries = 300, delay = 100)
{
  for (let i = 0; i < tries; i++)
  {
    // The page may navigate while it is asked
    if (await evaluate(appReady).catch(function() { return false; }))
    {
      return null;
    }

    await new Promise(function(resolve) { setTimeout(resolve, delay); });
  }

  if (await evaluate(viewerReady).catch(function() { return false; }))
  {
    throw new Error("the viewer is loaded, but the app's script didn't run");
  }

  return "the viewer could not be loaded";
}
