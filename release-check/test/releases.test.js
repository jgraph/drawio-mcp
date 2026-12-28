import { test } from "node:test";
import assert from "node:assert/strict";
import { baselineFor, checkoutAppServer, liveAppServer, readExceptions } from "../lib/releases.js";

test("compares with the live release, unless it is one that baseline.json takes back", function()
{
  const exceptions = { "tool-server": { "1.15.4": { compareWith: "1.15.3", why: "took other routes" } },
    "app-server": { "8b2ee2c": { compareWith: "5ecb807", why: "took other routes" } } };

  assert.deepEqual(baselineFor("tool-server", "1.15.5", exceptions), { release: "1.15.5", why: null });
  assert.deepEqual(baselineFor("tool-server", "1.15.40", exceptions), { release: "1.15.40", why: null });
  assert.equal(baselineFor("tool-server", "1.15.4", exceptions).release, "1.15.3");
  assert.match(baselineFor("tool-server", "1.15.4", exceptions).why, /1\.15\.4 is live.*took other routes/);

  // The image says its whole commit, the hosted server a short one
  assert.equal(baselineFor("app-server", "8b2ee2c" + "0".repeat(33), exceptions).release, "5ecb807");
  assert.equal(baselineFor("image", "8b2ee2c", exceptions).release, "8b2ee2c");
});

test("an exception says what to compare with, and why", function()
{
  for (const entry of [{}, { compareWith: "1.15.3" }, { compareWith: "1.15.3", why: "" }, { compareWith: 1, why: "x" }])
  {
    assert.throws(function() { baselineFor("tool-server", "1.15.4", { "tool-server": { "1.15.4": entry } }); }, /needs compareWith and why/);
  }
});

test("baseline.json has nothing but such entries", function()
{
  const exceptions = readExceptions();

  assert.deepEqual(Object.keys(exceptions).sort(), ["app-server", "image", "tool-server"]);

  for (const [kind, entries] of Object.entries(exceptions))
  {
    for (const release of Object.keys(entries))
    {
      assert.notEqual(baselineFor(kind, release, exceptions).release, release);
    }
  }
});

test("the hosted app server's commit comes from its build", async function()
{
  assert.equal(await liveAppServer(".", async function() { return "d6e6e6d@2026-12-28T11:58:00.000Z"; }), "d6e6e6d");
  assert.equal(await liveAppServer(".", async function() { return "d6e6e6d-dirty@2026-12-28T11:58:00.000Z"; }), "d6e6e6d-dirty");

  for (const build of ["", "unknown", "main@2026", "--output=x@2026", "$(id)@2026"])
  {
    await assert.rejects(liveAppServer(".", async function() { return build; }), /names no commit/, build);
  }
});

test("a hosted app server that is down is no reason to guess: baseline.json has to name its commit", async function()
{
  const live = await liveAppServer(".", async function() { throw new Error("HTTP 522"); });

  assert.throws(function() { baselineFor("app-server", live, { "app-server": {} }); }, /baseline\.json.*"unreachable"/);
  assert.throws(function() { baselineFor("app-server", live, { "app-server": { "8b2ee2c": { compareWith: "5ecb807", why: "x" } } }); }, /"unreachable"/);
  assert.equal(baselineFor("app-server", live, { "app-server": { unreachable: { compareWith: "d6e6e6d", why: "down since 12:00" } } }).release, "d6e6e6d");
  // Once it answers again, the entry has no effect
  assert.equal(baselineFor("app-server", "d6e6e6d", { "app-server": { unreachable: { compareWith: "5ecb807", why: "x" } } }).release, "d6e6e6d");
});

test("a release that no commit describes needs an entry in baseline.json", async function()
{
  await assert.rejects(checkoutAppServer(".", "d6e6e6d-dirty", "/nonexistent"), /baseline\.json/);
});
