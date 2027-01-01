import { test } from "node:test";
import assert from "node:assert/strict";
import { waitForViewer } from "./viewer-ready.js";

// A page with these globals, `window` among them
function page(globals)
{
  const names = ["window", "Graph", "routeWithLibavoid"];

  return async function(fn)
  {
    return new Function(...names, "return (" + fn.toString() + ")();")(...names.map(function(n) { return globals[n]; }));
  };
}

const LOADED = { window: { __libavoidReady: {} }, Graph: function() {} };

test("a page with the viewer, the router and the app's script is ready", async function()
{
  assert.equal(await waitForViewer(page({ ...LOADED, routeWithLibavoid: function() {} }), 2, 1), undefined);
});

test("without the viewer or the router the page is a failure, as its files were there", async function()
{
  for (const missing of [{ window: {} }, { ...LOADED, Graph: undefined }, { ...LOADED, window: {} }])
  {
    await assert.rejects(async function() { return waitForViewer(page(missing), 2, 1); }, /the viewer or the router didn't load/);
  }

  await assert.rejects(waitForViewer(async function() { throw new Error("navigating"); }, 2, 1), /the viewer or the router didn't load/);
});

test("an app script that doesn't run fails, although the viewer and the router are there", async function()
{
  await assert.rejects(waitForViewer(page(LOADED), 2, 1), /app's script/);
});
