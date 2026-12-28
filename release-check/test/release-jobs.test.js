import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The check as the release jobs run it, in a repository of its own with
// stand-ins for wrangler, npm and the hosted server

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const UNKNOWN = "feedfacefeedfacefeedfacefeedfacefeedface";
const SPLIT = JSON.stringify([{ version_id: "a", percentage: 90 }, { version_id: "b", percentage: 10 }, { version_id: "c", percentage: 0 }]);
const POSIX = { skip: process.platform === "win32" };

function withRepository(run)
{
  const root = mkdtempSync(join(tmpdir(), "release-check-jobs-"));
  const calls = join(root, "calls");
  const git = function(...args)
  {
    return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd: root, encoding: "utf-8" }).trim();
  };
  const write = function(path, text)
  {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };

  try
  {
    for (const name of ["check.mjs", "live.mjs", "lib", "baseline.json", "diagrams.json.br", "package.json"])
    {
      if (existsSync(join(HERE, name)))
      {
        cpSync(join(HERE, name), join(root, "release-check", name), { recursive: true });
      }
    }

    // An entry for a bad release must not decide these tests
    write("release-check/baseline.json", '{ "tool-server": {}, "app-server": {}, "image": {} }\n');
    write(".gitignore", "node_modules\ncalls\nbin\n");
    write("mcp-app-server/package.json", '{ "private": true, "type": "module" }\n');
    // The build of the version it is asked for, or of whichever answers
    write(".github/scripts/smoke-app-server.mjs", "const i = process.argv.indexOf('--worker-version');\n" +
      "const build = JSON.parse(process.env.FAKE_BUILDS)[(i < 0) ? 'any' : process.argv[i + 1]];\n" +
      "if (build == null) { console.error('HTTP 522'); process.exit(1); }\nconsole.log(build + '@2026-12-28T12:00:00.000Z');\n");
    write("mcp-app-server/node_modules/wrangler/bin/wrangler.js", "if (process.env.FAKE_VERSIONS == null || process.env.CLOUDFLARE_API_TOKEN == null) " +
      "{ console.error('not logged in'); process.exit(1); }\nconsole.log('{ \"versions\": ' + process.env.FAKE_VERSIONS + ' }');\n");
    write("bin/npm", '#!/bin/sh\necho "npm $*" >> "' + calls + '"\nexit 1\n');
    chmodSync(join(root, "bin/npm"), 0o755);
    git("init", "--quiet");
    git("add", ".");
    git("commit", "--quiet", "-m", "live");

    const live = git("rev-parse", "HEAD");

    git("commit", "--quiet", "--allow-empty", "-m", "candidate");

    const candidate = git("rev-parse", "HEAD");
    const start = function(script, args, env)
    {
      const all = { ...process.env, PATH: join(root, "bin") + delimiter + process.env.PATH };

      ["GITHUB_ACTIONS", "GITHUB_SHA", "GITHUB_STEP_SUMMARY", "WRANGLER_COMMAND", "CLOUDFLARE_API_TOKEN"].forEach(function(name) { delete all[name]; });
      rmSync(calls, { force: true });

      const result = spawnSync(process.execPath, [join(root, "release-check", script), ...args],
        { cwd: root, encoding: "utf-8", timeout: 60000, env: { ...all, ...env } });

      return { status: result.status, stdout: result.stdout, output: result.stdout + result.stderr, calls: existsSync(calls) ? readFileSync(calls, "utf-8") : "" };
    };

    run({ live: live, candidate: candidate, start: start, write: write });
  }
  finally
  {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the job that deploys draws nothing itself: it takes the result of the job before, for this commit and all that is live", POSIX, function()
{
  withRepository(function({ live, candidate, start, write })
  {
    const deploy = function(compared, builds, env)
    {
      return start("check.mjs", ["app-server"], { GITHUB_ACTIONS: "true", GITHUB_SHA: candidate, WRANGLER_COMMAND: "deploy", CLOUDFLARE_API_TOKEN: "t",
        FAKE_VERSIONS: SPLIT, FAKE_BUILDS: JSON.stringify(builds), EXISTING_DIAGRAMS_COMPARED: compared, ...env });
    };
    const same = { any: live.slice(0, 7), a: live.slice(0, 7), b: UNKNOWN.slice(0, 7) };
    const both = live + " " + UNKNOWN;
    const good = deploy(both, same);

    assert.equal(good.calls, "", "it installs a release to run it, next to the credentials");
    assert.equal(good.status, 0, good.output);

    for (const [name, result] of Object.entries({
      "one version of the split not compared": deploy(live, same),
      "nothing compared": deploy("", same),
      "a build from a changed checkout": deploy(live, { ...same, b: live.slice(0, 7) + "-dirty" }),
      "a version that doesn't answer": deploy(live, { any: live, a: live }),
      "another commit": deploy(both, same, { GITHUB_SHA: live }),
      "versions that can't be read": deploy(both, same, { FAKE_VERSIONS: "[]x" }) }))
    {
      assert.notEqual(result.status, 0, name);
      assert.equal(result.calls, "", name);
      assert.match(result.output, /::error::/, name);
    }

    write("mcp-app-server/package.json", "{}\n");
    assert.notEqual(deploy(both, same).status, 0, "a changed checkout");
  });
});

test("wrangler deploy by hand compares with every version that gets traffic", POSIX, function()
{
  withRepository(function({ live, start })
  {
    // Only a check that asks the second version can say that its commit is missing here
    const result = start("check.mjs", ["app-server"], { WRANGLER_COMMAND: "deploy", CLOUDFLARE_API_TOKEN: "t", FAKE_VERSIONS: SPLIT,
      FAKE_BUILDS: JSON.stringify({ any: live, a: live, b: UNKNOWN }) });

    assert.equal(result.status, 2);
    assert.match(result.output, new RegExp("commit " + UNKNOWN + " is not in this checkout"));

    // and never with a guess
    const unread = start("check.mjs", ["app-server"], { WRANGLER_COMMAND: "deploy", FAKE_BUILDS: JSON.stringify({ any: live }) });

    assert.equal(unread.status, 2);
    assert.match(unread.output, /versions .* could not be read/);
    assert.equal(unread.calls, "");
  });
});

test("the job without credentials says what it compares with, and takes the commits it is given", POSIX, function()
{
  withRepository(function({ live, start })
  {
    const env = { FAKE_BUILDS: JSON.stringify({ any: live }) };

    assert.equal(start("live.mjs", [""], env).stdout, live + "\n");
    assert.equal(start("live.mjs", [UNKNOWN + ", unreachable " + live], env).stdout, live + " " + UNKNOWN + " unreachable\n");

    for (const bad of ["main", "--output=x", "$(id)", "abc", live + "\nx=y"])
    {
      const result = start("live.mjs", [bad], env);

      assert.notEqual(result.status, 0, bad);
      assert.equal(result.stdout, "", bad);
    }

    const compared = start("check.mjs", ["app-server", "--live", live + " " + UNKNOWN], env);

    assert.equal(compared.status, 2);
    assert.match(compared.output, new RegExp("commit " + UNKNOWN + " is not in this checkout"));
  });
});

function workflow(name)
{
  return readFileSync(new URL("../../.github/workflows/" + name, import.meta.url), "utf-8").split(/^jobs:\n/m);
}

// The jobs of a workflow by name, without their comments
function jobs(name)
{
  return Object.fromEntries(workflow(name)[1].split(/^(?= {2}[\w-]+:\n)/m).filter(function(job) { return /^ {2}[\w-]+:\n/.test(job); }).map(function(job)
  {
    return [/^ {2}([\w-]+):/.exec(job)[1], job.replace(/^\s*#.*\n/gm, "")];
  }));
}

test("no job that can publish runs the comparison, and each one waits for the job that does", function()
{
  for (const [name, check] of [["publish-tool-server.yml", "tool-server"], ["publish-app-server-image.yml", "image"], ["deploy-app-server.yml", "app-server"]])
  {
    const all = Object.entries(jobs(name));
    const privileged = all.filter(function([, job]) { return /id-token: write|\bsecrets\./.test(job); });
    const comparing = all.filter(function([, job]) { return job.includes("check.mjs " + check); }).map(function([job]) { return job; });

    assert.doesNotMatch(workflow(name)[0], /^ {2}[\w-]+: write/m, name + " gives every job more than it needs");
    assert.equal(comparing.length, 1, name);
    assert.ok(privileged.length > 0, name);

    for (const [job, text] of privileged)
    {
      assert.doesNotMatch(text, /check\.mjs|npm test/, name + ": " + job);
      assert.match(text, new RegExp("needs: \\[?" + comparing[0] + "\\b"), name + ": " + job);
    }
  }
});

test("npm gets the very package that was compared", function()
{
  const { check, publish } = jobs("publish-tool-server.yml");

  assert.match(check, /check\.mjs tool-server --package /);
  // Hashed and kept before a release's code runs beside it
  assert.ok(check.indexOf("sha256=") > 0 && check.indexOf("sha256=") < check.indexOf("check.mjs"));
  assert.ok(check.indexOf("actions/upload-artifact") > 0 && check.indexOf("actions/upload-artifact") < check.indexOf("check.mjs"));
  // npm runs no script for a package; for a folder it runs prepublishOnly
  assert.match(publish, /sha256sum --check --strict\n\s*npm publish "\.\/\$PACKAGE"\n/);
  assert.doesNotMatch(publish, /actions\/checkout|npm ci/);
});
