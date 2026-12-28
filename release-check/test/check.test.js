import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exitCode, readArguments, releasesNothing } from "../check.mjs";

const CHECK = fileURLToPath(new URL("../check.mjs", import.meta.url));

function read(path)
{
  return readFileSync(new URL("../../" + path, import.meta.url), "utf-8");
}

test("reads what to check, and nothing it doesn't know", function()
{
  assert.deepEqual(readArguments(["tool-server"]), { kind: "tool-server" });
  assert.deepEqual(readArguments(["core", "a.js", "--report", "out"]), { kind: "core", core: "a.js", report: "out" });
  assert.deepEqual(readArguments(["app-server", "--before", "a", "--after", "b"]), { kind: "app-server", before: "a", after: "b" });

  assert.deepEqual(readArguments(["tool-server", "--package", "a.tgz"]), { kind: "tool-server", package: "a.tgz" });
  assert.deepEqual(readArguments(["app-server", "--live", "d6e6e6d unreachable"]), { kind: "app-server", live: "d6e6e6d unreachable" });

  for (const args of [["app-server", "--live", ""], ["app-server", "--live", "main"], ["app-server", "--live", "d6e6e6d", "--before", "a"], ["image", "--live", "d6e6e6d"],
    ["app-server", "--package", "a.tgz"], ["tool-server", "--package", "a.tgz", "--after", "1.0.0"], [], ["all"], ["core"], ["core", "--report", "x"], ["tool-server", "--skip", "x"], ["tool-server", "--force"], ["image", "--before"],
    ["tool-server", "--before", "--after"], ["core", "a.js", "--before", "1.0.0"], ["__proto__"], ["constructor"]])
  {
    assert.equal(readArguments(args), null, args.join(" "));
  }
});

test("only a full pass of the release itself exits with 0", function()
{
  assert.equal(exitCode({ passed: true }, {}), 0);
  assert.equal(exitCode({ passed: false }, {}), 1);
  assert.equal(exitCode({ passed: true }, { before: "1.0.0" }), 2);
  assert.equal(exitCode({ passed: true }, { after: "1.0.0" }), 2);
  assert.equal(exitCode({ passed: false }, { after: "1.0.0" }), 1);
});

test("as a command it fails without a known server", function()
{
  const run = function(command, kind)
  {
    return spawnSync(process.execPath, [CHECK, kind], { env: { ...process.env, WRANGLER_COMMAND: command } }).status;
  };

  assert.equal(run("", "nothing"), 2);
  assert.equal(run("deploy", "nothing"), 2);
  assert.equal(run("versions upload", "nothing"), 2);
  assert.equal(run("dev", "app-server"), 0, "wrangler dev releases nothing");
  assert.equal(run("dev", "nothing"), 2, "only wrangler's own check is left out for it");
});

test("only wrangler dev's check of the app server is left out", function()
{
  assert.equal(releasesNothing({ kind: "app-server" }, { WRANGLER_COMMAND: "dev" }), true);
  assert.equal(releasesNothing({ kind: "app-server" }, { WRANGLER_COMMAND: "deploy" }), false);
  assert.equal(releasesNothing({ kind: "app-server" }, {}), false);
  assert.equal(releasesNothing({ kind: "tool-server" }, { WRANGLER_COMMAND: "dev" }), false, "npm publish");
  assert.equal(releasesNothing({ kind: "image" }, { WRANGLER_COMMAND: "dev" }), false);
});

test("called through a link it runs as well", function()
{
  const folder = mkdtempSync(join(tmpdir(), "release-check-link-"));

  try
  {
    symlinkSync(dirname(CHECK), join(folder, "check"), "junction");

    const { status, stderr } = spawnSync(process.execPath, [join(folder, "check", "check.mjs"), "nothing"], { encoding: "utf-8" });

    assert.equal(status, 2);
    assert.match(stderr, /Usage/);
  }
  finally
  {
    rmSync(folder, { recursive: true, force: true });
  }
});

// What makes the check mandatory: it is part of the commands that publish, by
// hand as well as in a workflow

test("npm publish runs the check first", function()
{
  assert.equal(JSON.parse(read("mcp-tool-server/package.json")).scripts.prepublishOnly, "node ../release-check/check.mjs tool-server");
  assert.doesNotMatch(read(".github/workflows/publish-tool-server.yml"), /ignore-scripts/);
});

test("wrangler deploy runs the check first, except for staging", function()
{
  const [top, staging] = read("mcp-app-server/wrangler.toml").split("[env.staging]");

  assert.match(top, /^\[build\]\ncommand = "node \.\.\/release-check\/check\.mjs app-server && node src\/build-html\.js"$/m);
  assert.match(staging, /^build = \{ command = "node src\/build-html\.js" \}$/m);
});

test("the workflows run the check before they deploy, build an image or merge", function()
{
  const deploy = read(".github/workflows/deploy-app-server.yml");
  const image = read(".github/workflows/publish-app-server-image.yml");
  const tests = read(".github/workflows/test.yml");
  const before = function(text, first, then)
  {
    assert.ok(text.includes(first), first);
    assert.ok(text.includes(then), then);
    assert.ok(text.indexOf(first) < text.indexOf(then), first + " after " + then);
  };

  before(deploy, "run: node release-check/check.mjs app-server --live \"$COMMITS\"", "\n  staging:\n");
  before(image, "node release-check/check.mjs image", "docker/build-push-action");
  assert.match(tests, /server: \[tool-server, app-server\]/);
  assert.match(tests, /run: node release-check\/check\.mjs \$\{\{ matrix\.server \}\}/);
  assert.doesNotMatch(deploy + image + tests, /check\.mjs [^\n]*(\|\||--before|--after)/);
});
