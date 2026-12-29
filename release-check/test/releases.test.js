import { test } from "node:test";
import assert from "node:assert/strict";
import { baselineFor, checkoutAppServer, liveAppServers, liveImage, notCompared, readExceptions, readVersions } from "../lib/releases.js";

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

test("an exception for a build with uncommitted changes is none for its commit, nor the other way round", function()
{
  const full = "8b2ee2c" + "0".repeat(33);
  const dirty = { "app-server": { "8b2ee2c-dirty": { compareWith: "5ecb807", why: "a bad build" } } };
  const clean = { "app-server": { "8b2ee2c": { compareWith: "5ecb807", why: "a bad commit" } } };

  for (const live of ["8b2ee2c", full])
  {
    assert.equal(baselineFor("app-server", live, dirty).release, live);
    assert.equal(baselineFor("app-server", live + "-dirty", clean).release, live + "-dirty");
    assert.equal(baselineFor("app-server", live + "-dirty", dirty).release, "5ecb807");
    assert.equal(baselineFor("app-server", live, clean).release, "5ecb807");
  }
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

function liveOf(ask, versions = async function() { return ["a"]; }, strict = false)
{
  return liveAppServers(".", { strict: strict, versions: versions, ask: ask });
}

test("the hosted app server's commit comes from its build", async function()
{
  assert.deepEqual(await liveOf(async function() { return "d6e6e6d@2026-12-28T11:58:00.000Z"; }), ["d6e6e6d"]);
  assert.deepEqual(await liveOf(async function() { return "d6e6e6d-dirty@2026-12-28T11:58:00.000Z"; }), ["d6e6e6d-dirty"]);

  for (const build of ["", "unknown", "unreachable", "main@2026", "--output=x@2026", "$(id)@2026"])
  {
    await assert.rejects(liveOf(async function() { return build; }), /names no commit/, build);
  }
});

test("where the traffic is split, every version with a share of it is asked", async function()
{
  const builds = { a: "d6e6e6d@1", b: "58a227c@1", c: "d6e6e6d@2" };

  assert.deepEqual(await liveOf(async function(root, id) { return builds[id]; }, async function() { return ["a", "b", "c"]; }), ["d6e6e6d", "58a227c"]);
  assert.deepEqual(await liveOf(async function(root, id)
  {
    if (id === "b")
    {
      throw new Error("HTTP 522");
    }

    return builds[id];
  }, async function() { return ["a", "b"]; }), ["d6e6e6d", "unreachable"]);

  assert.deepEqual(readVersions('{"versions":[{"version_id":"a-1","percentage":99.5},{"version_id":"b","percentage":0.5},{"version_id":"c","percentage":0}]}'), ["a-1", "b"]);

  for (const status of ["", "{}", "[]", '{"versions":[]}', '{"versions":[{"version_id":"--x","percentage":100}]}', '{"versions":[{"percentage":100}]}'])
  {
    assert.throws(function() { readVersions(status); }, Error, status);
  }
});

test("versions that can't be read are looked for by asking often, but never to decide on a deploy", async function()
{
  let asked = 0;
  const ask = async function(root, id)
  {
    assert.equal(id, null);

    return (++asked % 10 === 0) ? "58a227c@1" : "d6e6e6d@1";
  };
  const unread = async function() { throw new Error("not logged in"); };

  assert.deepEqual(await liveOf(ask, unread), ["d6e6e6d", "58a227c"]);
  await assert.rejects(liveOf(ask, unread, true), /could not be read: not logged in/);

  // One that is down isn't asked again and again
  asked = 0;
  assert.deepEqual(await liveOf(async function() { asked++; throw new Error("HTTP 522"); }, unread), ["unreachable"]);
  assert.equal(asked, 1);
});

test("a commit counts as compared only when it is that one", function()
{
  const whole = "d6e6e6d".padEnd(40, "0");

  assert.deepEqual(notCompared(["d6e6e6d", "58a227c", "unreachable"], [whole, "unreachable"]), ["58a227c"]);
  assert.deepEqual(notCompared([whole], ["d6e6e6d"]), []);
  assert.deepEqual(notCompared(["d6e6e6d-dirty"], [whole, "d6e6e6d"]), ["d6e6e6d-dirty"]);
  assert.deepEqual(notCompared(["d6e6e6d"], ["d6e6e6d-dirty", "", "d6"]), ["d6e6e6d"]);
});

test("a hosted app server that is down is no reason to guess: baseline.json has to name its commit", async function()
{
  const [live] = await liveOf(async function() { throw new Error("HTTP 522"); });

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

// Docker Hub's answers, each [status, body]: the registry's for latest, and the Hub's list of tags
async function imageOf(latest, tags)
{
  const real = globalThis.fetch;

  globalThis.fetch = async function(url)
  {
    const [status, body] = url.startsWith("https://auth.docker.io/") ? [200, { token: "t" }] : url.startsWith("https://hub.docker.com/") ? tags :
      url.endsWith("/manifests/latest") ? latest : [200, { config: { Labels: { "org.opencontainers.image.revision": "d6e6e6d".padEnd(40, "0") } } }];

    if (status === 0)
    {
      throw new Error("no network");
    }

    return new Response(JSON.stringify(body), { status: status });
  };

  try
  {
    return await liveImage();
  }
  finally
  {
    globalThis.fetch = real;
  }
}

const NO_REPOSITORY = [404, { message: "object not found", errinfo: {} }];

test("the first image has none before it, once the registry and Docker Hub both say so", async function()
{
  assert.equal(await imageOf([401, { errors: [{ code: "UNAUTHORIZED" }] }], NO_REPOSITORY), null);
  // A repository that was created before the first push
  assert.equal(await imageOf([404, { errors: [{ code: "MANIFEST_UNKNOWN" }] }], [200, { count: 0, results: [] }]), null);
});

test("an image that can't be read is no first one", async function()
{
  assert.equal(await imageOf([200, { config: { digest: "sha256:0" } }], NO_REPOSITORY), "d6e6e6d".padEnd(40, "0"));

  for (const [latest, tags] of [[[401, {}], [200, { count: 30 }]], [[404, {}], [200, { count: 30 }]], [[404, {}], [200, {}]], [[404, {}], [404, {}]],
    [[401, {}], [429, {}]], [[401, {}], [0]], [[401, {}], [503, {}]], [[429, {}], NO_REPOSITORY], [[500, {}], NO_REPOSITORY], [[403, {}], NO_REPOSITORY],
    [[0], NO_REPOSITORY]])
  {
    await assert.rejects(imageOf(latest, tags), Error, JSON.stringify([latest, tags]));
  }
});
