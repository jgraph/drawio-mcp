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

// The entries of a lockfile that are copies of a package, by path. One
// installed under another name (`npm:ws@…`) has its own in `name`.
function copiesOf(packages, name)
{
  return Object.entries(packages).filter(function ([path, entry])
  {
    const at = path.lastIndexOf("node_modules/");

    return at >= 0 && (entry.name ?? path.slice(at + "node_modules/".length)) === name;
  });
}

test("a copy under another name counts, another package under this name doesn't", function ()
{
  const packages = {
    "": { name: "ws", version: "1.0.0" },
    "node_modules/ws": { version: "8.23.4" },
    "node_modules/a/node_modules/ws": { version: "8.23.5" },
    "node_modules/old-ws": { name: "ws", version: "7.0.0" },
    "node_modules/b/node_modules/ws": { name: "other", version: "1.0.0" },
    "node_modules/@types/ws": { version: "8.0.0" }
  };

  assert.deepEqual(copiesOf(packages, "ws").map(function ([path]) { return path; }),
    ["node_modules/ws", "node_modules/a/node_modules/ws", "node_modules/old-ws"]);
});

for (const [name, floor] of Object.entries(FLOORS))
{
  test(`every ${name} in the lockfile is ${floor} or later`, function ()
  {
    for (const [path, entry] of copiesOf(lock.packages, name))
    {
      assert.ok(isAtLeast(entry.version, floor), `${path} is ${entry.version}`);
    }
  });
}
