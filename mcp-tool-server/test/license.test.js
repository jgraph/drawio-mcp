import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The LICENSE at the repository root is version 3 of the GNU AGPL, with no
// grant of later versions beside it, so its SPDX identifier is the "only" one.
// Every manifest and page that names our license names it the same way.
const SPDX = "AGPL-3.0-only";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function read(name)
{
  return readFileSync(join(root, name), "utf8");
}

function json(name)
{
  return JSON.parse(read(name));
}

test("the LICENSE is version 3 of the GNU AGPL", function()
{
  assert.match(read("LICENSE"), /^\s*GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3, 19 November 2007/);
});

for (const dir of ["mcp-app-server", "mcp-tool-server"])
{
  test(`${dir} names the license in its package.json and its lockfile`, function()
  {
    assert.equal(json(`${dir}/package.json`).license, SPDX);
    assert.equal(json(`${dir}/package-lock.json`).packages[""].license, SPDX);
  });
}

test("every plugin manifest that names a license names this one", function()
{
  const manifests = [
    "plugins/claude-code/.claude-plugin/plugin.json",
    "plugins/codex/drawio/.codex-plugin/plugin.json",
    "plugins/copilot/plugin.json",
    "plugins/cursor/.cursor-plugin/plugin.json",
    "plugins/grok-build/plugin.json"
  ];

  for (const name of manifests)
  {
    assert.equal(json(name).license, SPDX, name);
  }

  for (const plugin of json(".github/plugin/marketplace.json").plugins)
  {
    assert.equal(plugin.license, SPDX, ".github/plugin/marketplace.json");
  }
});

test("the Docker image carries the license text and names it in its labels", function()
{
  const label = `org.opencontainers.image.licenses=${SPDX}`;
  const dockerfile = read("mcp-app-server/Dockerfile");

  assert.ok(dockerfile.split(/\r?\n/).includes(`LABEL ${label}`), "Dockerfile label");
  assert.match(dockerfile, /^COPY LICENSE /m);
  // docker/metadata-action takes GitHub's identifier for the repository, the
  // deprecated "AGPL-3.0", unless the workflow names one itself.
  assert.ok(read(".github/workflows/publish-app-server-image.yml").split(/\r?\n/)
    .some(function(line) { return line.trim() === label; }), "workflow label");
});

test("the npm package ships the license text", function()
{
  const pkg = json("mcp-tool-server/package.json");

  assert.ok(pkg.files.includes("LICENSE"));
  assert.match(pkg.scripts.prepack, /cp \.\.\/LICENSE LICENSE/);
});

test("the pages people read name the license", function()
{
  for (const name of ["README.md", "mcp-app-server/README.md", "mcp-tool-server/README.md", "mcp-app-server/DOCKER_HUB.md"])
  {
    assert.ok(read(name).includes(SPDX), name);
  }
});

test("no manifest, page or build file names another license of ours", function()
{
  // of the folders whose name starts with a dot, only those we publish from
  const skipped = /^(node_modules|vendor|\.(?!github$|agents$|[a-z]+-plugin$).*)$/;
  const found = [];

  (function walk(dir)
  {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true }))
    {
      const name = dir === "" ? entry.name : `${dir}/${entry.name}`;

      if (entry.isDirectory() && !skipped.test(entry.name))
      {
        walk(name);
      }
      // the lockfiles name the licenses of our dependencies
      else if (entry.isFile() && /(\.(json|md|ya?ml|toml)|Dockerfile)$/.test(entry.name) && entry.name !== "package-lock.json" &&
        /Apache[- ](License|2\.0)|AGPL-3\.0(?!-only)/i.test(read(name)))
      {
        found.push(name);
      }
    }
  })("");

  assert.deepEqual(found, []);
});
