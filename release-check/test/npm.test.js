import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";

// test.yml runs this file on Windows too, where nothing below is imitated.
// Elsewhere process.platform says win32, and execFile refuses batch files as
// Node does there without a shell.
const WINDOWS = process.platform === "win32";

function imitateWindows(t)
{
  if (WINDOWS)
  {
    return;
  }

  const execFile = childProcess.execFile;
  const real = promisify(execFile);
  const refusing = function() { throw new Error("only the promisified execFile is imitated"); };

  refusing[promisify.custom] = async function(command, args, options)
  {
    if (/\.(cmd|bat)$/i.test(command) && !options?.shell)
    {
      throw Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" });
    }

    return real(command, args, options);
  };

  // Where npm is on this computer, since it isn't beside node as on Windows
  const npm = process.env.PATH.split(delimiter).map(function(dir) { return join(dir, "npm"); }).find(existsSync);
  const before = process.env.npm_execpath;
  const platform = process.platform;

  process.env.npm_execpath = realpathSync(npm);
  Object.defineProperty(process, "platform", { value: "win32" });
  childProcess.execFile = refusing;
  syncBuiltinESMExports();

  t.after(function()
  {
    Object.defineProperty(process, "platform", { value: platform });
    childProcess.execFile = execFile;
    syncBuiltinESMExports();

    if (before == null)
    {
      delete process.env.npm_execpath;
    }
    else
    {
      process.env.npm_execpath = before;
    }
  });
}

test("npm runs on Windows, also with characters in a path that a shell reads", async function(t)
{
  const temp = mkdtempSync(join(tmpdir(), "release-check-npm-"));

  t.after(function() { rmSync(temp, { recursive: true, force: true }); });
  imitateWindows(t);

  const source = join(temp, "a & b");

  mkdirSync(source);
  writeFileSync(join(source, "package.json"), '{ "name": "@drawio/mcp", "version": "0.0.1" }\n');

  const { installToolServer } = await import("../lib/releases.js?windows");
  const installed = await installToolServer(source, join(temp, "in & out"));

  assert.equal(JSON.parse(readFileSync(join(installed, "package.json"), "utf-8")).version, "0.0.1");
});

test("npm on Windows is the one this runs under, else the one beside node or on the PATH", async function(t)
{
  const temp = mkdtempSync(join(tmpdir(), "release-check-npm-"));

  t.after(function() { rmSync(temp, { recursive: true, force: true }); });

  const { npmScript } = await import("../lib/releases.js");
  const add = function(dir)
  {
    const script = join(temp, dir, "node_modules/npm/bin/npm-cli.js");

    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(script, "");

    return script;
  };
  const [running, beside, onPath] = ["running", "node", "path"].map(add);
  const node = join(temp, "node", "node.exe");
  const elsewhere = join(temp, "alone", "node.exe");
  const Path = [join(temp, "none"), "", ".", join(temp, "path")].join(delimiter);

  assert.equal(npmScript({ npm_execpath: running, Path: Path }, node), running);
  assert.equal(npmScript({ npm_execpath: join(temp, "pnpm.cjs"), Path: Path }, node), beside);
  assert.equal(npmScript({ npm_execpath: join(temp, "gone", "npm-cli.js"), Path: Path }, node), beside);
  assert.equal(npmScript({ Path: Path }, elsewhere), onPath);
  assert.throws(function() { npmScript({}, elsewhere); }, /npm was found neither beside/);
});
