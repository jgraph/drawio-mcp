import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { becomesTrue, openViewer } from "../test-support/open-viewer.js";

// Stand-ins for the browsers: what each was started with, whether it is closed
function browsers()
{
  const list = [];

  return { list: list, launch: function(args)
  {
    const one = { args: args, closed: 0, close: async function() { one.closed++; } };
    list.push(one);

    return one;
  } };
}

function closed(all)
{
  return all.list.map(function(one) { return one.closed; });
}

async function open(cdp)
{
  return { of: cdp };
}

test("a page that never gets ready fails after three browsers, all closed", async function()
{
  const all = browsers();

  await assert.rejects(openViewer(all.launch, open, async function() { throw new Error("no viewer " + all.list.length); }), /no viewer 3/);
  assert.deepEqual(closed(all), [1, 1, 1]);
});

test("a page that gets ready in the second browser is used, and only the first is closed", async function()
{
  const all = browsers();
  const { cdp, page } = await openViewer(all.launch, open, async function()
  {
    if (all.list.length < 2)
    {
      throw new Error("not yet");
    }
  });

  assert.equal(cdp, all.list[1]);
  assert.equal(page.of, cdp);
  assert.deepEqual(closed(all), [1, 0]);
});

test("a browser that can't have a sandbox is started without one, in every later attempt too", async function()
{
  const all = browsers();

  await assert.rejects(openViewer(all.launch, async function(cdp)
  {
    throw cdp.args.length > 0 ? new Error("no page") : Object.assign(new Error("sandbox"), { code: "NO_SANDBOX" });
  }, async function() {}), /no page/);

  assert.deepEqual(all.list.map(function(one) { return one.args; }), [[], ["--no-sandbox"], ["--no-sandbox"], ["--no-sandbox"]]);
  assert.deepEqual(closed(all), [1, 1, 1, 1]);
});

test("a page that never answers is given up after the limit, its browser closed and another opened", { timeout: 10000 }, async function(t)
{
  const never = new Promise(function() {});
  // so that Node doesn't end while nothing but the limit is waited for
  const busy = setInterval(function() {}, 1000);

  t.after(function() { clearInterval(busy); });

  const all = browsers();
  const { cdp } = await openViewer(all.launch, open, function() { return all.list.length < 2 ? never : null; }, 50);

  assert.equal(cdp, all.list[1]);
  assert.deepEqual(closed(all), [1, 0]);

  const stuck = browsers();

  await assert.rejects(openViewer(stuck.launch, function() { return never; }, async function() {}, 50), /not ready after 50 ms/);
  assert.deepEqual(closed(stuck), [1, 1, 1]);
});

test("a slow page is waited for as long as the tests' own waits for it take together", { timeout: 10000 }, async function(t)
{
  // Loading the file and drawing the diagram in selection-browser.test.js, and
  // in the tests that ask with becomesTrue (30 s) before they draw
  for (const waits of [[60000, 45000], [30000, 45000]])
  {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const all = browsers();

    function takes(ms)
    {
      return new Promise(function(resolve) { setTimeout(resolve, ms); });
    }

    const opened = openViewer(all.launch, async function(cdp)
    {
      // the browser's start
      await takes(20000);
      await takes(waits[0]);

      return { of: cdp };
    }, function() { return takes(waits[1]); });
    let done = false;
    const ended = opened.finally(function() { done = true; });

    ended.catch(function() {});

    for (let s = 0; s < 600 && !done; s++)
    {
      t.mock.timers.tick(1000);
      await new Promise(function(resolve) { setImmediate(resolve); });
    }

    t.mock.timers.reset();
    assert.ok(done, "it ends");
    assert.equal((await ended).cdp, all.list[0], waits.join(" + "));
    assert.deepEqual(closed(all), [0], "the first browser is used");
  }
});

test("an attempt given up while it changes to a browser without a sandbox leaves none open", { timeout: 10000 }, async function()
{
  const all = browsers();

  await assert.rejects(openViewer(function(args)
  {
    const one = all.launch(args);
    const close = one.close;

    one.close = async function()
    {
      await new Promise(function(resolve) { setTimeout(resolve, 100); });
      await close();
    };

    return one;
  }, async function(cdp)
  {
    throw Object.assign(new Error("sandbox"), { code: "NO_SANDBOX" });
  }, async function() {}, 50));

  await new Promise(function(resolve) { setTimeout(resolve, 300); });
  assert.ok(closed(all).every(function(n) { return n >= 1; }), closed(all).join(", "));
});

test("a question is asked until the answer is true, also over a page that navigates", async function()
{
  let asked = 0;

  assert.equal(await becomesTrue(async function()
  {
    asked++;

    if (asked === 1)
    {
      throw new Error("navigating");
    }

    return asked === 3;
  }, 5, 1), true);
  assert.equal(asked, 3);
  assert.equal(await becomesTrue(async function() { return false; }, 2, 1), false);
});

test("nothing that goes wrong once draw.io's files are there skips a browser test", function()
{
  const dir = new URL("./", import.meta.url);
  const allowed = /^("DRAWIO_TEST_BROWSER is off"|"no Chrome, Edge or Chromium found \(set CHROME_PATH\)"|"[^"]*" \+ downloadFailure\(e\))$/;
  let checked = 0;

  for (const name of fs.readdirSync(dir))
  {
    const source = name.endsWith(".test.js") ? fs.readFileSync(new URL(name, dir), "utf8") : "";

    if (source.includes("mirror.localize("))
    {
      for (const [, reason] of source.matchAll(/(?:\breturn \{ skip: |^\s+skip = )(.*?)(?: \})?;$/gm))
      {
        assert.match(reason, allowed, name);
        checked++;
      }
    }
  }

  assert.ok(checked >= 24, String(checked));
});
