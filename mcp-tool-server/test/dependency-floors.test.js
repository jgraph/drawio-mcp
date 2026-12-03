import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// npm leaves package-lock.json out of the published package, so the fixed
// versions in it reach nobody who installs @drawio/mcp: a consumer whose own
// lockfile still holds a vulnerable copy that the SDK's range accepts keeps it
// when it upgrades. Only package.json's dependencies travel with the package,
// so a security fix in a transitive dependency needs a floor there. The SDK's
// range must accept the floor too, or npm nests our copy beside the SDK's
// vulnerable one instead of replacing it. And each floor must admit a fixed
// version that installs on the oldest Node that package.json's engines
// promise, or installs with npm's engine-strict fail there (EBADENGINE): the
// engines of each fixed version, from the registry, are listed beside it.
const FLOORS = [
  {
    name: "cross-spawn",
    advisories: "GHSA-ghv9-86vm-4v8m, fixed in 7.1.0",
    vulnerable: ["7.0.6"],
    fixed: { "7.1.2": ">= 8" }
  },
  {
    name: "hono",
    advisories: "GHSA-4m76-xfj5-7975 and four more, fixed in 4.13.16",
    vulnerable: ["4.13.13", "4.13.15"],
    fixed: { "4.13.23": ">=16.9.0" }
  },
  {
    name: "@hono/node-server",
    // 2.x needs Node 20; the 1.x line gets security fixes only, and 1.19.19
    // backports GHSA-rmxm-3fg6-px4f (the repository advisory lists it, the
    // global one still says 2.1.3 only).
    advisories: "GHSA-rmxm-3fg6-px4f from 1.19.10, fixed in 1.19.19 and 2.1.3; GHSA-9mqv-5hh9-4cgg and GHSA-qv5m-9pm6-hqp3 in 2.x before 2.1.6",
    vulnerable: ["1.19.17", "1.19.18", "2.0.9", "2.1.5"],
    fixed: { "1.19.19": ">=18.14.1", "2.1.6": ">=20" }
  }
];

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));

function parseVersion(version)
{
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());

  if (match == null)
  {
    throw new Error("not a plain x.y.z version: " + version);
  }

  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

// The engines forms these packages use: a lower bound, ">=18" or ">= 18.14.1".
function lowerBound(range)
{
  const match = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(range.trim());

  if (match == null)
  {
    throw new Error("not a plain >= engines range: " + range);
  }

  return [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)];
}

function compare(a, b)
{
  for (let i = 0; i < 3; i++)
  {
    if (a[i] !== b[i])
    {
      return a[i] - b[i];
    }
  }

  return 0;
}

// The range forms these manifests use: exact versions and caret ranges,
// joined by ||. Anything else throws, so a new form fails loudly here.
function satisfies(version, range)
{
  const v = parseVersion(version);

  return range.split("||").some(function (part)
  {
    part = part.trim();

    if (part[0] !== "^")
    {
      return compare(v, parseVersion(part)) === 0;
    }

    const base = parseVersion(part.substring(1));
    const upper = (base[0] > 0) ? [base[0] + 1, 0, 0] :
      ((base[1] > 0) ? [0, base[1] + 1, 0] : [0, 0, base[2] + 1]);

    return compare(v, base) >= 0 && compare(v, upper) < 0;
  });
}

for (const floor of FLOORS)
{
  test(`the published manifest keeps ${floor.name} at its fixed versions (${floor.advisories})`, function ()
  {
    const range = pkg.dependencies[floor.name];
    assert.ok(range, `package.json lists no floor for ${floor.name}`);

    for (const version of floor.vulnerable)
    {
      assert.ok(!satisfies(version, range), `${floor.name}@${version} satisfies "${range}"`);
    }

    for (const version of Object.keys(floor.fixed))
    {
      assert.ok(satisfies(version, range), `${floor.name}@${version} does not satisfy "${range}"`);
    }
  });

  test(`the floor for ${floor.name} admits a fixed version that installs on Node ${pkg.engines.node}`, function ()
  {
    const range = pkg.dependencies[floor.name];
    assert.ok(range, `package.json lists no floor for ${floor.name}`);

    const oldest = lowerBound(pkg.engines.node);
    const installable = Object.keys(floor.fixed).filter(function (version)
    {
      return satisfies(version, range) && compare(oldest, lowerBound(floor.fixed[version])) >= 0;
    });

    assert.ok(installable.length > 0, `"${range}" admits no fixed ${floor.name} for Node ${pkg.engines.node}: ` +
      Object.keys(floor.fixed).map(function (version)
      {
        return version + " needs Node " + floor.fixed[version];
      }).join(", "));
  });

  test(`the floor for ${floor.name} replaces the SDK's copy instead of nesting beside it`, function ()
  {
    const range = pkg.dependencies[floor.name];
    assert.ok(range, `package.json lists no floor for ${floor.name}`);

    const sdkRange = lock.packages["node_modules/@modelcontextprotocol/sdk"].dependencies[floor.name];
    assert.ok(sdkRange, `the SDK no longer depends on ${floor.name}: drop its floor`);

    const locked = lock.packages["node_modules/" + floor.name].version;
    assert.ok(satisfies(locked, range), `the locked ${floor.name}@${locked} is below "${range}"`);
    assert.ok(satisfies(locked, sdkRange), `the SDK's "${sdkRange}" refuses the locked ${floor.name}@${locked}`);

    for (const key of Object.keys(lock.packages))
    {
      if (key.endsWith("node_modules/" + floor.name))
      {
        assert.ok(satisfies(lock.packages[key].version, range), `${key}@${lock.packages[key].version} is below "${range}"`);
      }
    }
  });
}
