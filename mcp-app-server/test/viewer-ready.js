// Waiting for the app's HTML in a headless browser. draw.io's files were there
// before the page opened, so whatever is missing in it is a failure.
import { becomesTrue } from "../test-support/open-viewer.js";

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
 * Waits until the page has the viewer, the router and the app's own script;
 * rejects where one of them doesn't come, and says which.
 *
 * @param {function(function): Promise} evaluate - runs a function in the page
 * @param {number} [tries]
 * @param {number} [delay] - ms between them
 */
export async function waitForViewer(evaluate, tries = 300, delay = 100)
{
  if (!await becomesTrue(function() { return evaluate(appReady); }, tries, delay))
  {
    throw new Error(await evaluate(viewerReady).catch(function() { return false; }) ?
      "the viewer is loaded, but the app's script didn't run" : "the viewer or the router didn't load");
  }
}
