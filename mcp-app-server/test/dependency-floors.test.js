import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// miniflare, which wrangler runs the Worker in on this machine, names one exact
// version of ws, so npm takes a later one only by the "overrides" in
// package.json. The override can go once miniflare itself asks for this
// version or a later one; the lockfile has to keep it either way.
const FLOORS = { ws: "8.23.4" };

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));

function parseVersion(version)
{
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  assert.ok(match != null, "not a plain x.y.z version: " + version);

  return match.slice(1).map(Number);
}

function isAtLeast(version, floor)
{
  const a = parseVersion(version);
  const b = parseVersion(floor);

  for (let i = 0; i < 3; i++)
  {
    if (a[i] !== b[i])
    {
      return a[i] > b[i];
    }
  }

  return true;
}

for (const [name, floor] of Object.entries(FLOORS))
{
  test(`every ${name} in the lockfile is ${floor} or later`, function ()
  {
    const copies = Object.entries(lock.packages).filter(function ([path])
    {
      return path.endsWith("node_modules/" + name);
    });

    for (const [path, entry] of copies)
    {
      assert.ok(isAtLeast(entry.version, floor), `${path} is ${entry.version}`);
    }
  });
}
