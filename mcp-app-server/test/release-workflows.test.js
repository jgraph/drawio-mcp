import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArguments, readBuild, smokeTest, smokeTestWithRetries } from "../../.github/scripts/smoke-app-server.mjs";
import { fetchToolsList } from "../src/tools-list-hash.js";

// The release workflows run by hand and only on GitHub, so their checks are
// tested here: the steps' scripts as they stand in the workflow files, in bash
// with fakes for gh, npm, curl and mcp-publisher, and the smoke test against a
// fake server.

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DEPLOY = readWorkflow("deploy-app-server.yml");
const REGISTRY = readWorkflow("publish-mcp-registry.yml");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

function readWorkflow(name)
{
  return readFileSync(path.join(ROOT, ".github/workflows", name), "utf8");
}

// The lines of the step with this name, and its `run: |` script
function readStep(workflow, name)
{
  const lines = workflow.split("\n");
  const start = lines.indexOf("      - name: " + name);

  assert.ok(start >= 0, "no step \"" + name + "\"");

  let end = start + 1;

  while (end < lines.length && !/^ {0,6}\S/.test(lines[end]))
  {
    end++;
  }

  const step = lines.slice(start, end);
  const run = step.indexOf("        run: |");

  return {
    text: step.join("\n"),
    script: (run < 0) ? null : step.slice(run + 1).map(function(line)
    {
      return line.slice(10);
    }).join("\n"),
  };
}

// The lines of one job
function readJob(workflow, name)
{
  const match = new RegExp("^  " + name + ":\\n(?:(?: {3,}.*)?\\n)*", "m").exec(workflow);

  assert.ok(match != null, "no job " + name);

  return match[0];
}

// Runs a script as GitHub does (bash -e), with fake commands first on the PATH
// and its files in a new folder in `base`
function runScript(script, fakes, env, cwd, base)
{
  const dir = mkdtempSync(path.join(base ?? tmpdir(), "release-workflow-"));

  try
  {
    mkdirSync(path.join(dir, "bin"));

    Object.keys(fakes).forEach(function(name)
    {
      writeFileSync(path.join(dir, "bin", name), "#!/bin/bash\n" + fakes[name] + "\n");
      chmodSync(path.join(dir, "bin", name), 0o755);
    });

    writeFileSync(path.join(dir, "step.sh"), script);

    const result = spawnSync("bash", ["-e", path.join(dir, "step.sh")],
    {
      cwd: cwd || dir,
      encoding: "utf8",
      timeout: 30000,
      env: Object.assign({}, process.env,
      {
        PATH: path.join(dir, "bin") + path.delimiter + process.env.PATH,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: path.join(dir, "output"),
        GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
        GITHUB_REPOSITORY: "jgraph/drawio-mcp",
      }, env),
    });

    function read(name)
    {
      return existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), "utf8") : "";
    }

    return {
      status: result.status,
      output: result.stdout + result.stderr,
      outputs: read("output"),
      summary: read("summary"),
      calls: read("calls"),
      login: existsSync(path.join(dir, "login")) ? readFileSync(path.join(dir, "login"), "utf8") : null,
      keyLeft: existsSync(path.join(dir, "registry-key.hex")) || existsSync(path.join(dir, "registry-key.der")),
    };
  }
  finally
  {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("both release workflows start by hand only, from main, with read rights and pinned actions", function()
{
  [DEPLOY, REGISTRY].forEach(function(workflow)
  {
    const on = /^on:\n((?: .*\n)+)/m.exec(workflow)[1];

    assert.deepEqual(on.match(/^ {2}\S+/gm), ["  workflow_dispatch:"]);
    assert.doesNotMatch(workflow, /: write\b/);
    assert.match(readStep(workflow, "Only from main").text, /if: github\.ref != 'refs\/heads\/main'/);

    workflow.match(/uses: .*/g).forEach(function(uses)
    {
      assert.match(uses, /@[0-9a-f]{40} # v/);
    });
  });
});

// main can move between the final review and a run, and between two runs of one
// cycle, and a run takes main as it is when it starts
test("every release workflow ends before it does anything where main is not the reviewed commit", function()
{
  ["deploy-app-server.yml", "publish-app-server-image.yml", "publish-mcp-registry.yml", "publish-tool-server.yml"].forEach(function(name)
  {
    const workflow = readWorkflow(name);
    const input = /^ {6}commit:\n((?: {8}.*\n)+)/m.exec(workflow.split(/^permissions:/m)[0]);

    assert.ok(input != null, name + " releases whatever main is by then: it takes no reviewed commit");
    assert.match(input[1], /^ {8}type: string\n {8}required: true$/m, name);

    const step = readStep(workflow, "Only the reviewed commit");

    assert.match(step.text, /^ {10}COMMIT: \$\{\{ inputs\.commit \}\}$/m, name);
    assert.doesNotMatch(step.text, /^ {8}(if|continue-on-error):/m, name);

    // in the job every other one waits for, before its checkout
    const jobs = workflow.split(/^jobs:\n/m)[1].match(/^ {2}[\w-]+:$/gm).map(function(line)
    {
      return line.trim().slice(0, -1);
    });
    const check = readJob(workflow, "check");

    assert.equal(jobs[0], "check", name);
    assert.ok(check.includes(step.text.trimEnd()), name);
    assert.ok(!check.includes("uses: ") || check.indexOf("Only the reviewed commit") < check.indexOf("uses: "), name);

    jobs.slice(1).forEach(function(job)
    {
      assert.match(readJob(workflow, job), /^ {4}needs: (check|\[check\b.*\])$/m, name + ": " + job);
    });

    function run(commit)
    {
      return runScript(step.script, {}, { COMMIT: commit, GITHUB_SHA: COMMIT });
    }

    assert.equal(run(COMMIT).status, 0, name);

    ["f" + COMMIT.slice(1), COMMIT.slice(0, 7), "", "main", "*", COMMIT + " ", "$(echo " + COMMIT + ")"].forEach(function(commit)
    {
      const result = run(commit);

      assert.equal(result.status, 1, name + " went on for \"" + commit + "\"");
      assert.match(result.output, /^::error::/m);
      assert.ok(result.output.includes(COMMIT), result.output);
    });
  });
});

test("the docs start every release workflow with the reviewed commit", function()
{
  let commands = 0;

  ["AGENTS.md", "docs/release.md", "mcp-app-server/AGENTS.md", "mcp-app-server/README.md", "mcp-tool-server/AGENTS.md"].forEach(function(name)
  {
    (readFileSync(path.join(ROOT, name), "utf8").match(/gh workflow run (deploy|publish)-[^`\n]*/g) || []).forEach(function(command)
    {
      commands++;
      assert.match(command, / --ref main -f commit=/, name + ": " + command);
    });
  });

  assert.ok(commands >= 4);
});

test("a release branch that got another commit leaves no pull request open once the reviewed one is on main", function()
{
  const steps = readFileSync(path.join(ROOT, "docs/release.md"), "utf8").split("## Bringing the version bump to `main`")[1].split("\n## ")[0];
  const push = steps.split("\n").find(function(line) { return line.startsWith("4. "); });

  // GitHub marks a pull request as merged only by the commit at its head, and
  // an open one of a release branch holds every other merge (AGENTS.md)
  assert.match(push, /marks the pull request as merged where `\$sha` is its head/);
  assert.match(push, /another commit[^.]*stays open[^.]*close it[^.]*`gh pr close/);
  assert.match(readFileSync(path.join(ROOT, "AGENTS.md"), "utf8"), /`release\/<versions>` is the sign of one/);
});

test("the README publishes to the registry after npm and the hosted server, as docs/release.md does", function()
{
  const readme = readFileSync(path.join(ROOT, "mcp-app-server/README.md"), "utf8").replace(/\r\n/g, "\n");
  const from = readme.indexOf("**Publish / update**");
  const steps = readme.slice(from, readme.indexOf("\n## ", from));

  assert.notEqual(from, -1);
  // The version goes into the release pull request, so it can't be one that
  // is on npm already where the tool server goes out in the same cycle
  assert.match(steps, /`packages\[0\]\.version`[^\n]*same (release )?pull request[^\n]*also when that version only goes out in this cycle/);
  assert.doesNotMatch(steps, /set `packages\[0\]\.version` to the current npm release/);
  assert.match(steps, /only (after|once)[^\n]*npm[^\n]*hosted[^\n]*live[^\n]*:\n\n```bash\ngh workflow run publish-mcp-registry/);
});

test("only the production job deploys to production, in the environment production", function()
{
  const production = readJob(DEPLOY, "production");

  assert.match(production, /needs: \[check, staging\]\n {4}if: inputs\.production\n/);
  assert.match(production, /environment:\n {6}name: production\n/);
  assert.match(production, /wrangler deploy --env "" --tag /);
  assert.match(readJob(DEPLOY, "staging"), /environment:\n {6}name: staging\n/);
  assert.match(readJob(DEPLOY, "staging"), /needs: check\n/);
  assert.deepEqual(DEPLOY.match(/wrangler deploy .*/g), ["wrangler deploy --env staging", "wrangler deploy --env \"\" --tag \"run-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT\""]);
  assert.doesNotMatch(readJob(DEPLOY, "check"), /secrets\./);
});

test("production is replaced only by a commit that isn't older than its own", function()
{
  const production = readJob(DEPLOY, "production");
  const step = readStep(production, "Check what production serves");
  const dir = mkdtempSync(path.join(tmpdir(), "release-history-"));

  function git(...args)
  {
    return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"]
      .concat(args), { cwd: dir, encoding: "utf8" }).trim();
  }

  function commit(name)
  {
    git("commit", "--quiet", "--allow-empty", "-m", name);

    return git("rev-parse", "HEAD");
  }

  mkdirSync(path.join(dir, "mcp-app-server"));

  // `live` is what the smoke script prints as the build of production, whose
  // full test fails, as in a partial outage; `versions` what wrangler says
  function check(candidate, live, versions)
  {
    return runScript(step.script,
    {
      sleep: "",
      npx: (typeof versions === "string") ? versions :
        (versions == null) ? "exit 1" : "echo '" + JSON.stringify({ versions: versions }) + "'",
      node: "case \"$1\" in -p) exec '" + process.execPath + "' \"$@\";; esac\ncase \"$*\" in *smoke*--build) " + live + ";; *smoke*) echo 'tools/list lacks search_shapes' >&2; exit 1;; " +
        "*) echo tools-now; echo '3 tools';; esac",
    }, { GITHUB_SHA: candidate, PRODUCTION_URL: "https://production.invalid/mcp" }, dir);
  }

  function build(sha)
  {
    return "echo '" + sha + "@2026-01-01T00:00:00.000Z'";
  }

  try
  {
    git("init", "--quiet");

    const first = commit("first");
    const second = commit("second");
    const older = check(first, build(second.slice(0, 7)));

    assert.notEqual(older.status, 0);
    assert.match(older.output, /::error::.*Run this workflow again/);
    assert.notEqual(check(first, build(second.slice(0, 7) + "-dirty")).status, 0);

    // one from a history that went another way
    git("checkout", "--quiet", "-b", "other", first);

    const diverged = check(second, build(commit("other").slice(0, 7)));

    assert.notEqual(diverged.status, 0, diverged.output);
    assert.match(diverged.output, /::error::/);

    for (const [candidate, live] of [[second, build(first.slice(0, 7))], [second, build(second.slice(0, 7))]])
    {
      const result = check(candidate, live);

      assert.equal(result.status, 0, result.output);
      assert.doesNotMatch(result.output, /::warning::/);
      assert.match(result.outputs, /^tools=tools-now$/m);
    }

    // a split: each version that gets traffic says its own build
    const each = "case \"$*\" in *'--worker-version newer '*) " + build(second) + ";; *) " + build(first) + ";; esac";

    for (const [shares, status] of [[[90, 10], 1], [[100, 0], 0]])
    {
      const split = check(first, each, [{ version_id: "old", percentage: shares[0] }, { version_id: "newer", percentage: shares[1] }]);

      assert.equal(split.status, status, split.output);
      assert.match(split.outputs + split.output, status ? /::error::Production serves/ : /^tools=tools-now$/m);

      // the versions compared, for the step that deploys
      if (status === 0)
      {
        assert.match(split.outputs, /^checked=old$/m);
      }
    }

    // the versions are asked for again where that fails once or twice, or gives
    // no JSON, not where nothing was deployed yet
    const asked = "echo asked >> \"$RUNNER_TEMP/calls\"\n";
    const old = "echo '" + JSON.stringify({ versions: [{ version_id: "old", percentage: 100 }] }) + "'";

    for (const [answer, calls, checked] of [
      ["[ $(wc -l < \"$RUNNER_TEMP/calls\") -gt 1 ] || exit 1\n" + old, 2, "old"],
      ["[ $(wc -l < \"$RUNNER_TEMP/calls\") -gt 2 ] || { echo '{'; exit 0; }\n" + old, 3, "old"],
      ["echo 'fetch failed' >&2; exit 1", 3, ""],
      ["echo 'The Worker drawio-mcp-app has no deployments.' >&2; exit 1", 1, ""]])
    {
      const result = check(second, build(first.slice(0, 7)), asked + answer);

      assert.equal(result.status, 0, result.output);
      assert.equal(result.calls.trim().split("\n").length, calls, answer);
      assert.ok(result.outputs.split("\n").includes("checked=" + checked), answer + ": " + result.outputs);
    }

    // a production that is down or has a build nobody knows can be replaced
    for (const live of ["echo 'fetch failed' >&2; exit 1", build("no-git"), build("fedcba9")])
    {
      const result = check(second, live);

      assert.equal(result.status, 0, result.output);
      assert.match(result.output, /::warning::/);
    }
  }
  finally
  {
    rmSync(dir, { recursive: true, force: true });
  }

  // in the job that holds the lock, with the history, before the deploy
  assert.match(production, /group: deploy-app-server-production\n/);
  assert.match(production, /fetch-depth: 0/);
  assert.ok(production.indexOf("- name: Check what production serves") < production.indexOf("- name: Deploy to production"));
});

test("a production deploy that fails its smoke test is taken back", function()
{
  const production = readJob(DEPLOY, "production");
  const deploy = readStep(production, "Deploy to production");
  const restore = readStep(production, "Restore the previous version");
  const secrets = { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", CHECKED: "old" };

  // Fakes for npx: `active` are the versions wrangler says are live
  function npx(active)
  {
    return "echo \"$*\" >> \"$RUNNER_TEMP/calls\"\n" +
      "case \"$*\" in\n" +
      "  *'deployments status'*) " + ((active == null) ? "exit 1" :
        (typeof active === "string") ? "echo '" + active + "' >&2; exit 1" :
        "echo '" + JSON.stringify({ versions: active.map(function(v)
        {
          return { version_id: v.split("@")[0], percentage: Number(v.split("@")[1] || 100) };
        }) }) + "'") + ";;\n" +
      "  *'wrangler deploy '*) echo '{\"type\":\"wrangler-session\"}' > \"$WRANGLER_OUTPUT_FILE_PATH\"\n" +
      "    echo '{\"type\":\"deploy\",\"version_id\":\"new\"}' >> \"$WRANGLER_OUTPUT_FILE_PATH\";;\n" +
      "esac";
  }

  const deployed = runScript(deploy.script, { npx: npx(["old"]) }, secrets);

  assert.equal(deployed.status, 0, deployed.output);
  assert.match(deployed.outputs, /^previous=old@100$/m);
  assert.match(deployed.outputs, /^deployed=new$/m);

  // a deploy that went well and names no version leaves none, so that the step
  // that restores the previous one goes by the tag of the run
  for (const record of ['{"type":"deploy"}', '{"type":"deploy","version_id":null}', '{"type":"deploy","version_id":""}', '{"type":"deploy","version_id":7}',
    '{"type":"deploy","version_id":"new\\nprevious=x"}', '{"type":"other"}', "no JSON"])
  {
    const unnamed = runScript(deploy.script, { npx: npx(["old"]) + "\ncase \"$*\" in *'wrangler deploy '*) echo '" + record +
      "' > \"$WRANGLER_OUTPUT_FILE_PATH\";; esac" }, secrets);

    assert.equal(unnamed.status, 0, record + unnamed.output);
    assert.match(unnamed.outputs, /^deployed=$/m, record);
    assert.doesNotMatch(unnamed.outputs, /previous=x/, record);

    const id = unnamed.outputs.match(/^deployed=(.*)$/m)[1];
    const back = takeBackFailedDeploy([["new"]], "old@100", [OURS], { DEPLOY: "success", DEPLOYED: id });

    assert.match(back.calls, /wrangler rollback old /, record + back.output);
  }

  // the first deploy, or one that finds production split between two versions
  for (const [active, previous] of [["The Worker drawio-mcp-app has no deployments.", ""],
    ["This Worker does not exist on your account. [code: 10007]", ""], [["old@90", "older@10"], "old@90 older@10"],
    [["old@33.333", "older@66.666"], "old@33.333 older@66.666"]])
  {
    // (the versions compared before, in any order)
    const result = runScript(deploy.script, { npx: npx(active) },
      Object.assign({}, secrets, { CHECKED: (previous === "") ? "" : "older old" }));

    assert.equal(result.status, 0, result.output);
    assert.ok(result.outputs.split("\n").includes("previous=" + previous), result.outputs);
    assert.match(result.outputs, /^deployed=new$/m);
  }

  // what is live can't be looked up: nothing is replaced
  const unknown = runScript(deploy.script, { npx: npx("fetch failed"), sleep: "" }, secrets);

  assert.notEqual(unknown.status, 0);
  assert.match(unknown.output, /::error::/);
  assert.doesNotMatch(unknown.calls, /wrangler deploy /);

  // nor where the shares are no whole split to go back to
  for (const versions of [[["old", null]], [["old", "100"]], [["old", 150]], [["old", -1], ["older", 101]], [["old", 60], ["older", 30]], [["old", 60], ["older", 39.95]],
    [["old", 50], ["old", 50]], [["--env", 100]], [["old x", 100]], [[7, 100]], []])
  {
    const result = runScript(deploy.script, { sleep: "", npx: "echo \"$*\" >> \"$RUNNER_TEMP/calls\"\n" +
      "case \"$*\" in *'deployments status'*) echo '" + JSON.stringify({ versions: versions.map(function(v)
      {
        return { version_id: v[0], percentage: v[1] };
      }) }) + "';; *) echo '{\"type\":\"deploy\",\"version_id\":\"new\"}' > \"$WRANGLER_OUTPUT_FILE_PATH\";; esac" },
      Object.assign({}, secrets, { CHECKED: versions.map(function(v) { return v[0]; }).join(" ") }));

    assert.notEqual(result.status, 0, JSON.stringify(versions));
    assert.match(result.output, /could not be read/, JSON.stringify(versions));
    assert.doesNotMatch(result.calls, /wrangler deploy /, JSON.stringify(versions));
  }

  // nor where a version is live that the step before didn't compare
  for (const [active, checked] of [[["other"], "old"], [["old@90", "other@10"], "old"], [["old"], "old older"], [["old"], ""],
    ["The Worker drawio-mcp-app has no deployments.", "old"]])
  {
    const result = runScript(deploy.script, { npx: npx(active) }, Object.assign({}, secrets, { CHECKED: checked }));

    assert.notEqual(result.status, 0, active + " / " + checked);
    assert.match(result.output, /::error::.*Run this workflow again/);
    assert.doesNotMatch(result.calls, /wrangler deploy /);
  }

  assert.match(deploy.text, /^ {10}CHECKED: \$\{\{ steps\.live\.outputs\.checked \}\}$/m);

  // a version without traffic counts on neither side
  assert.equal(runScript(deploy.script, { npx: npx(["old@100", "idle@0"]) }, secrets).status, 0);

  // and a lookup that fails once is made again
  const again = runScript(deploy.script, { sleep: "",
    npx: "[ -e \"$RUNNER_TEMP/calls\" ] || { echo first > \"$RUNNER_TEMP/calls\"; exit 1; }\n" + npx(["old"]) }, secrets);

  assert.equal(again.status, 0, again.output);
  assert.match(again.outputs, /^previous=old@100$/m);

  assert.match(restore.text, /\n {8}if: failure\(\) && steps\.deploy\.outputs\.started == 'true' && \(steps\.smoke\.outcome == 'failure' \|\| steps\.deploy\.outcome == 'failure'\)\n/);
  assert.match(readStep(production, "Smoke test").text, /id: smoke\n/);

  function takeBack(active, previous, id)
  {
    return runScript(restore.script, { npx: npx(active), sleep: "" }, Object.assign({ PREVIOUS: previous, DEPLOYED: (id == null) ? "new" : id }, secrets));
  }

  const back = takeBack(["new"], "old@100");

  assert.equal(back.status, 0, back.output);
  assert.match(back.calls, /wrangler rollback old --env {2}--yes/);
  assert.match(back.summary, /old/);

  // the whole split comes back
  const split = takeBack(["new"], "old@90 older@10");

  assert.equal(split.status, 0, split.output);
  assert.match(split.calls, /wrangler versions deploy old@90 older@10 --env {2}--yes/);
  assert.match(split.summary, /old@90 older@10/);

  // something else went live meanwhile
  const other = takeBack(["other"], "old@100");

  assert.equal(other.status, 0, other.output);
  assert.doesNotMatch(other.calls, /rollback/);

  // nothing to go back to
  for (const [previous, said] of [["", /::error::Production failed its smoke test, live as version new: there was none before it to go back to/],
    ["new@100", /::error::.*by hand/]])
  {
    const result = takeBack(["new"], previous);

    assert.notEqual(result.status, 0);
    assert.match(result.output, said);
    assert.doesNotMatch(result.calls, /rollback/);
  }

  // what is live can't be read, or not whether it is this run's
  for (const [active, previous, id] of [[null, "old@100"], [null, ""], [["new"], "old@100", ""]])
  {
    const result = takeBack(active, previous, id);

    assert.notEqual(result.status, 0);
    assert.match(result.output, /::error::.*live version unknown: check it before any rollback/);
    assert.doesNotMatch(result.output, /by hand/);
    assert.doesNotMatch(result.calls, /rollback/);
  }
});

// The step that takes a deploy back whose command failed, with a wrangler that
// says what `live` has for each time it is asked (the last one from then on):
// version ids with their shares, or null where it has no answer; `tags` are
// those Cloudflare has for a version, in the same way
function takeBackFailedDeploy(live, previous, tags, env)
{
  function pick(answers, count)
  {
    return "n=$(grep -c '" + count + "' \"$RUNNER_TEMP/calls\"); case $n in\n" + answers.map(function(answer, i)
    {
      return ((i === answers.length - 1) ? "*" : i + 1) + ") " + ((answer == null) ? "exit 1" : (typeof answer === "string") ? "echo '" + answer + "' >&2; exit 1" :
        "echo '" + JSON.stringify(answer) + "'") + ";;\n";
    }).join("") + "esac";
  }

  const deployments = live.map(function(versions)
  {
    return (!Array.isArray(versions)) ? versions : { versions: versions.map(function(v)
    {
      return { version_id: v.split("@")[0], percentage: Number(v.split("@")[1] ?? 100) };
    }) };
  });
  const versions = tags.map(function(tag) { return (tag == null) ? null : { id: "new", annotations: (tag === "") ? undefined : { "workers/tag": tag } }; });
  const npx = "echo \"$*\" >> \"$RUNNER_TEMP/calls\"\n" +
    "case \"$*\" in\n" +
    "  *'deployments status'*) " + pick(deployments, "deployments status") + ";;\n" +
    "  *'versions view new '*) " + pick(versions, "versions view") + ";;\n" +
    "esac";
  // The public endpoint has no answer: the failed version is broken
  const node = "case \"$*\" in\n" +
    "  *smoke-app-server.mjs*) echo \"node $*\" >> \"$RUNNER_TEMP/calls\"; exit 1;;\n" +
    "  *) exec '" + process.execPath + "' \"$@\";;\n" +
    "esac";

  return runScript(readStep(readJob(DEPLOY, "production"), "Restore the previous version").script, { npx: npx, node: node, sleep: "" },
    Object.assign({ DEPLOY: "failure", PREVIOUS: previous, DEPLOYED: "", GITHUB_SHA: COMMIT, GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "2",
      PRODUCTION_URL: "https://example.com/mcp", CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" }, env));
}

const OURS = "run-77-2";

test("a production deploy that fails with its version live already is taken back, also one that doesn't answer", function()
{
  const deploy = readStep(readJob(DEPLOY, "production"), "Deploy to production");

  // wrangler as it is when the routes fail: the version is live, no word of it
  const failed = runScript(deploy.script, { npx: "echo \"$*\" >> \"$RUNNER_TEMP/calls\"\n" +
    "case \"$*\" in\n" +
    "  *'deployments status'*) echo '" + JSON.stringify({ versions: [{ version_id: "old", percentage: 100 }] }) + "';;\n" +
    "  *'wrangler deploy '*) echo '{\"type\":\"command-failed\"}' > \"$WRANGLER_OUTPUT_FILE_PATH\"; exit 1;;\n" +
    "esac" }, { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", CHECKED: "old", GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "2" });

  assert.notEqual(failed.status, 0);
  assert.match(failed.outputs, /^previous=old@100$/m);
  assert.doesNotMatch(failed.outputs, /^deployed=/m);

  // Cloudflare keeps the run with the version
  assert.match(failed.calls, new RegExp("wrangler deploy --env {2}--tag " + OURS + "( |\\n)"));

  // at once, and where Cloudflare doesn't answer at first
  for (const tags of [[OURS], [null, null, OURS]])
  {
    const back = takeBackFailedDeploy([["new"]], "old@100", tags);

    assert.equal(back.status, 0, back.output);
    assert.match(back.calls, /wrangler rollback old --env {2}--yes --message 0123456 failed its deploy/);
    assert.match(back.summary, /new failed its deploy/);
    assert.doesNotMatch(back.calls, /smoke-app-server/);
  }

  const split = takeBackFailedDeploy([["new"]], "old@90 older@10", [OURS]);

  assert.equal(split.status, 0, split.output);
  assert.match(split.calls, /wrangler versions deploy old@90 older@10 --env {2}--yes/);

  // it failed before its version was live
  for (const [active, previous] of [[["old"], "old@100"], [["old@50", "older@50"], "old@90 older@10"], [["older"], "old@90 older@10"]])
  {
    const result = takeBackFailedDeploy([active], previous, [OURS]);

    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /::notice::.*nothing to restore/);
    assert.doesNotMatch(result.calls, /rollback|versions deploy|versions view/);
  }

  // somebody else's version, another run's or attempt's, one that can't be told, or no answer from wrangler
  for (const [active, tags] of [[["new"], [""]], [["new"], ["run-76-1"]], [["new"], ["run-77-1"]], [["new"], ["run-77-22"]], [["new"], [null]], [null, [OURS]]])
  {
    const result = takeBackFailedDeploy([active], "old@100", tags);

    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /::error::Production failed its deploy, live version unknown: check it before any rollback\..* Live before this run: old@100\./);
    assert.doesNotMatch(result.output, /by hand/);
    assert.doesNotMatch(result.calls, /rollback|versions deploy/);
    assert.equal(result.calls.match(/deployments status/g).length, (active == null) ? 5 : 1);
  }

  // wrangler has no answer at first: nothing went live, or this run's version did
  for (const [active, rolledBack] of [["old", false], ["new", true]])
  {
    const result = takeBackFailedDeploy([null, null, null, null, [active]], "old@100", [OURS]);

    assert.equal(result.status, 0, result.output);
    assert.equal(/wrangler rollback old /.test(result.calls), rolledBack, result.calls);
    assert.equal(/::notice::.*nothing to restore/.test(result.output), !rolledBack, result.output);
  }

  // nor is it sure at first that nothing is live: the deploy can still take effect
  const NOTHING = "The Worker drawio-mcp-app has no deployments.";
  const late = takeBackFailedDeploy([NOTHING, NOTHING, ["new"]], "", [OURS]);

  assert.notEqual(late.status, 0, late.output);
  assert.match(late.output, /::error::Production failed its deploy, live as version new: there was none before it/);
  assert.match(takeBackFailedDeploy([NOTHING, ["new"]], "old@100", [OURS]).calls, /wrangler rollback old /);

  // where wrangler has no answer after that, it isn't known
  assert.match(takeBackFailedDeploy([NOTHING, null], "", [OURS]).output, /::error::.*live version unknown/);
});

test("a deploy without a recorded version that fails its smoke test is taken back by its tag", function()
{
  const env = { DEPLOY: "success" };
  const back = takeBackFailedDeploy([["new"]], "old@100", [null, OURS], env);

  assert.equal(back.status, 0, back.output);
  assert.match(back.calls, /wrangler rollback old --env {2}--yes --message 0123456 failed its smoke test/);

  // another run's version, or one without a tag
  for (const tag of ["run-76-1", ""])
  {
    const other = takeBackFailedDeploy([["new"]], "old@100", [tag], env);

    assert.notEqual(other.status, 0, other.output);
    assert.match(other.output, /::error::Production failed its smoke test, live version unknown/);
    assert.doesNotMatch(other.calls, /wrangler rollback|versions deploy/);
  }

  // somebody went back by hand meanwhile
  const old = takeBackFailedDeploy([["old"]], "old@100", [OURS], env);

  assert.equal(old.status, 0, old.output);
  assert.match(old.output, /::notice::Production serves old, .*nothing to restore/);
  assert.doesNotMatch(old.calls, /wrangler rollback|versions deploy/);
});

test("what went live while the step looked is not replaced by the version before", function()
{
  for (const env of [{}, { DEPLOY: "success", DEPLOYED: "new" }])
  {
    for (const later of [["newer"], ["new@50", "newer@50"]])
    {
      const result = takeBackFailedDeploy([["new"], later], "old@100", [OURS], env);

      assert.equal(result.status, 0, result.output);
      assert.match(result.output, /::notice::Production serves new.*nothing to restore/);
      assert.doesNotMatch(result.calls, /wrangler rollback|versions deploy/);
    }

    const unread = takeBackFailedDeploy([["new"], null], "old@100", [OURS], env);

    assert.notEqual(unread.status, 0, unread.output);
    assert.match(unread.output, /::error::.*live version unknown: check it before any rollback/);
    assert.doesNotMatch(unread.calls, /wrangler rollback|versions deploy/);
  }
});

test("a first production deploy that fails says what is live", function()
{
  const deploy = readStep(readJob(DEPLOY, "production"), "Deploy to production");
  const secrets = { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" };
  const npx = function(status)
  {
    return { sleep: "", npx: "case \"$*\" in *'deployments status'*) " + status + ";; esac; exit 1" };
  };

  // the step runs once wrangler was asked to deploy, whatever was live before
  const first = runScript(deploy.script, npx("echo 'The Worker drawio-mcp-app has no deployments.'"), secrets);

  assert.notEqual(first.status, 0);
  assert.match(first.outputs, /^previous=$/m);
  assert.match(first.outputs, /^started=true$/m);
  assert.doesNotMatch(runScript(deploy.script, npx("echo 'fetch failed'"), secrets).outputs, /started/);

  const live = takeBackFailedDeploy([["new"]], "", [OURS]);

  assert.notEqual(live.status, 0);
  assert.match(live.output, /::error::Production failed its deploy, live as version new: there was none before it to go back to/);

  const none = takeBackFailedDeploy(["This Worker does not exist on your account. [code: 10007]"], "", [OURS]);

  assert.equal(none.status, 0, none.output);
  assert.match(none.output, /::notice::.*nothing is live, as before/);

  for (const result of [live, none, takeBackFailedDeploy([null], "", [OURS]), takeBackFailedDeploy([["new"]], "", [""])])
  {
    assert.doesNotMatch(result.calls, /wrangler rollback|versions deploy/);
  }
});

test("the workflow says how to go back by hand, to one version and to a split", function()
{
  const header = DEPLOY.slice(0, DEPLOY.indexOf("\non:\n")).replace(/\n# ?/g, " ");

  assert.match(header, /npx wrangler rollback <version> --env ""/);
  assert.match(header, /npx wrangler versions deploy <version>@<percent> <version>@<percent> --env ""/);
});

test("nothing is deployed to production with a token that can't read the routes", function()
{
  const production = readJob(DEPLOY, "production");
  const check = readStep(production, "Check that the token can read the routes");
  const zones = { success: true, result: [{ id: "z1", name: "draw.io" }] };
  const routes = { success: true, result: [{ id: "r1", pattern: "mcp.draw.io/mcp*", script: "drawio-mcp-app" }] };
  const refused = [403, { success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null }];

  // before the deploy, and about the zone the routes are in
  assert.ok(production.indexOf("- name: Check that the token can read the routes\n") < production.indexOf("- name: Deploy to production\n"));
  assert.doesNotMatch(check.text, /\n {8}(if|continue-on-error):/);
  assert.deepEqual([...new Set(readFileSync(path.join(ROOT, "mcp-app-server/wrangler.toml"), "utf8").match(/zone_name = "[^"]*"/g))],
    ["zone_name = \"draw.io\""]);

  // `before` is what the curl runs first; `base` as in runScript
  function ask(zones, routes, env, before, base)
  {
    // As curl: with -o the body goes to that file, which each retry starts
    // anew, and without it one body after the other to its output. An answer
    // is the body, [status, body], or a list of those with a retry after each.
    function answer(value)
    {
      const tries = (value?.tries ?? [value]).map(function(one) { return Array.isArray(one) ? one : [200, one]; });

      return tries.map(function([status, body])
      {
        return (body == null) ? "exit 28" : "if [ -n \"$out\" ]; then : > \"$out\"; fi; echo '" + ((typeof body === "string") ? body : JSON.stringify(body)) +
          "' >> \"${out:-/dev/stdout}\"; status=" + status;
      }).join("; ") + "; case \"$*\" in *'%{http_code}'*) printf %s \"$status\";; esac";
    }

    return runScript(check.script, { curl: (before ?? "") + "\nprintf '%s\\0' \"$@\" >> \"$RUNNER_TEMP/calls\"\n" +
      "[ \"$(cat)\" = 'Authorization: Bearer secret-token' ] || exit 1\n" +
      "out=''; before=''; for arg in \"$@\"; do [ \"$before\" != -o ] || out=\"$arg\"; before=\"$arg\"; done\n" +
      "case \"$*\" in\n" +
      "  *'/client/v4/zones?name=draw.io&account.id=a1') " + answer(zones) + ";;\n" +
      "  *'/client/v4/zones/z1/workers/routes') " + answer(routes) + ";;\n" +
      "  *) exit 1;;\n" +
      "esac" }, Object.assign({ CLOUDFLARE_API_TOKEN: "secret-token", CLOUDFLARE_ACCOUNT_ID: "a1" }, env), undefined, base);
  }

  const passed = ask(zones, routes);

  assert.equal(passed.status, 0, passed.output);
  assert.match(passed.output, /^Routes on draw\.io: 1$/m);
  assert.doesNotMatch(passed.calls + passed.output, /secret-token/);

  // it only reads, and says that this is no proof of the right to write
  assert.match(passed.output, /Workers Routes > Write\), is not checked here/);

  // each argument by itself: the path of the folder in -o can hold a -X or " -d"
  function writes(calls)
  {
    return calls.split("\0").filter(function(arg)
    {
      return /^(-[A-Za-z]*[XTdF]|--request|--data|--json|--upload-file|--form)/.test(arg);
    });
  }

  assert.deepEqual(writes(passed.calls), []);
  assert.deepEqual(writes("-sS\0-XPOST\0--data\0-o\0/tmp/ci -data/x\0"), ["-XPOST", "--data"]);

  const spaced = mkdtempSync(path.join(tmpdir(), "with a -data-"));

  try
  {
    const calls = ask(zones, routes, null, "", spaced).calls;

    assert.ok(calls.includes(" -data"), calls);
    assert.deepEqual(writes(calls), []);
  }
  finally
  {
    rmSync(spaced, { recursive: true, force: true });
  }

  // Cloudflare lists no zone for a token without the right, or refuses it
  for (const answer of [{ success: true, result: [] }, refused])
  {
    const result = ask(answer, routes);

    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /::error::.*Zone > Zone > Read/);
    assert.doesNotMatch(result.calls, /workers\/routes/);
  }

  const unread = ask(zones, refused);

  assert.equal(unread.status, 1, unread.output);
  assert.match(unread.output, /::error::.*can't read the routes.*neither Zone > Workers Routes > Read nor Write.*deploy needs Write/);
  assert.match(unread.output, /Authentication error/);
  assert.doesNotMatch(unread.output, /not checked here/);

  // no answer, or none about the token: that says nothing about its rights
  const down = { success: false, errors: [{ code: 10001, message: "Service unavailable" }], result: null };

  for (const answer of [null, "<html>", "", "null", { success: true, result: null }, [503, down], [429, down], [502, "<html>"]])
  {
    for (const result of [ask(answer, routes), ask(zones, answer)])
    {
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /::error::Cloudflare could not be asked .*Nothing was deployed\. Run this workflow again\./);
      assert.doesNotMatch(result.output, /it needs Zone|neither Zone|not checked here/);
    }
  }

  // a token that Cloudflare doesn't accept at all says nothing about rights:
  // the secret is what to check, whatever the status, as a bad one gets 400 too
  for (const [status, code, message] of [[401, 1000, "Invalid API Token"], [401, 10000, "Authentication error"], [403, 9109, "Invalid access token"],
    [403, 9109, "Cannot use the access token from location: 192.0.2.1"], [400, 6003, "Invalid request headers"], [400, 9106, "Missing headers"],
    [400, 9109, "Invalid access token"], [400, 10000, "Authentication error"]])
  {
    const rejected = [status, { success: false, errors: [{ code: code, message: message }], result: null }];

    for (const result of [ask(rejected, routes), ask(zones, rejected)])
    {
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, new RegExp("^::error::Cloudflare does not accept the token .*check the secret CLOUDFLARE_API_TOKEN.*Nothing was deployed.*" +
        status + ".*" + code + ".*" + message, "m"));
      assert.doesNotMatch(result.output, /it needs Zone|neither Zone|not checked here|Run this workflow again/);
    }
  }

  // also where the answer can't be kept for the message
  for (const [answer, said] of [[[503, down], /::error::Cloudflare could not be asked/], [[429, down], /::error::Cloudflare could not be asked/],
    [[401, { success: false, errors: [{ code: 1000, message: "Invalid API Token" }], result: null }], /::error::Cloudflare does not accept the token/]])
  {
    const result = ask(answer, routes, null, "mkdir -p \"$RUNNER_TEMP/cloudflare-answer-told\"");

    assert.equal(result.status, 1, result.output);
    assert.match(result.output, said);
    assert.doesNotMatch(result.output, /it needs Zone/);
  }

  // the same code stands for a missing right too, told by its message
  const forbidden = [403, { success: false, errors: [{ code: 9109, message: "Unauthorized to access requested resource" }], result: null }];

  assert.match(ask(forbidden, routes).output, /::error::.*Zone > Zone > Read/);
  assert.match(ask(zones, forbidden).output, /::error::.*neither Zone/);

  // an error about something else is told as what it is
  for (const [status, code, message] of [[400, 7003, "Could not route to the zone"], [404, 1001, "zone\n::warning::gone"], [422, 1004, "50% invalid"],
    [400, 1004, "50%0A::warning::gone"]])
  {
    const other = [status, { success: false, errors: [{ code: code, message: message }], result: null }];

    for (const result of [ask(other, routes), ask(zones, other)])
    {
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, new RegExp("^::error::Cloudflare refused .*Nothing was deployed.*" + status + ".*" + code + ".*" + message.slice(-4), "m"));

      // GitHub decodes %0A and the like in a message, so its own % is escaped
      if (message.includes("%"))
      {
        assert.ok(result.output.includes(message.replaceAll("%", "%25")), result.output);
      }

      assert.doesNotMatch(result.output, /it needs Zone|neither Zone|not checked here|Run this workflow again|^::warning/m);
    }
  }

  // one that curl asks again is read by its last answer
  const retried = ask({ tries: [[503, down], zones] }, { tries: [[502, "<html>"], routes] });

  assert.equal(retried.status, 0, retried.output);
  assert.match(retried.output, /^Routes on draw\.io: 1$/m);
  assert.doesNotMatch(retried.calls + retried.output, /secret-token/);

  for (const env of [{ CLOUDFLARE_API_TOKEN: "" }, { CLOUDFLARE_ACCOUNT_ID: "" }])
  {
    const result = ask(zones, routes, env);

    assert.equal(result.status, 1);
    assert.match(result.output, /::error::.*lacks the secret/);
    assert.equal(result.calls, "");
  }
});

test("the summary of a production deploy compares its tools with the ones it replaced", function()
{
  const production = readJob(DEPLOY, "production");
  const summary = readStep(production, "Summary");

  function run(before, now)
  {
    return runScript(summary.script, { node: (now === "") ? "exit 1" : "echo " + now + "; echo '3 tools'" },
      { VERSION: "2.0.0", TOOLS_BEFORE: before, GITHUB_SHA: COMMIT, PRODUCTION_URL: "https://production.invalid/mcp" }).summary;
  }

  assert.match(summary.text, /TOOLS_BEFORE: \$\{\{ steps\.live\.outputs\.tools \}\}/);
  assert.match(readStep(production, "Check what production serves").text, /id: live\n/);
  assert.match(run("a", "a"), /needs no rescan/);
  assert.match(run("a", "b"), /rescan and resubmit/);
  assert.match(run("", "b"), /could not be compared/);
  assert.match(run("a", ""), /could not be compared/);
});

test("the release workflows read their secrets only in jobs of an environment", function()
{
  assert.match(readJob(REGISTRY, "publish"), /\n {4}environment:\n {6}name: mcp-registry\n/);

  [DEPLOY, REGISTRY].forEach(function(workflow)
  {
    const [head, jobs] = workflow.split(/^jobs:\n/m);

    assert.doesNotMatch(head, /\$\{\{[^}]*\bsecrets\b/);

    jobs.match(/^ {2}[\w-]+(?=:\n)/gm).forEach(function(name)
    {
      const job = readJob(workflow, name.trim());

      assert.ok(!/\$\{\{[^}]*\bsecrets\b/.test(job) || /^ {4}environment:\n {6}name: \S+\n/m.test(job),
        name.trim() + " reads a secret without an environment");
    });
  });

  // the setup the workflow and the README describe puts the key there too
  [REGISTRY, readFileSync(path.join(ROOT, "mcp-app-server/README.md"), "utf8")].forEach(function(text)
  {
    assert.deepEqual(text.match(/gh secret set MCP_REGISTRY_PRIVATE_KEY.*(?= <)/g),
      ["gh secret set MCP_REGISTRY_PRIVATE_KEY --env mcp-registry --repo jgraph/drawio-mcp"]);
  });
});

test("no job names an environment before the run has checked that only main can use it",
  { skip: spawnSync("jq", ["--version"]).status !== 0 && "needs jq" }, function()
{
  const name = "Check that only main can use the environment";
  const script = readStep(REGISTRY, name).script;

  // the same check in both, in a first job that names no environment itself
  assert.equal(readStep(DEPLOY, name).script.trim(), script.trim());

  [DEPLOY, REGISTRY].forEach(function(workflow)
  {
    const check = readJob(workflow, "check");

    assert.ok(check.includes("- name: " + name));
    assert.match(check, /actions: read/);
    assert.doesNotMatch(check, /^ {4}environment:/m);
  });

  assert.match(readStep(REGISTRY, name).text, /ENVIRONMENTS: mcp-registry\n/);
  assert.match(readStep(DEPLOY, name).text,
    /ENVIRONMENTS: \$\{\{ inputs\.production && 'staging production' \|\| 'staging' \}\}\n/);
  assert.match(readJob(REGISTRY, "publish"), /\n {4}needs: check\n/);

  // gh answers with the policies of each environment, through the step's filter
  function check(environments)
  {
    return runScript(script,
    {
      gh: "name=${2%/deployment-branch-policies}\nset -o pipefail\n" +
        "jq -e --arg name \"${name##*/}\" '.[$name]' <<< \"$POLICIES\" | jq -r \"$4\"",
    }, { ENVIRONMENTS: Object.keys(environments).join(" "), POLICIES: JSON.stringify(environments) });
  }

  function allowing(policies)
  {
    return { total_count: policies.length, branch_policies: policies };
  }

  const main = { name: "main", type: "branch" };

  assert.equal(check({ "mcp-registry": allowing([main]) }).status, 0);
  assert.equal(check({ staging: allowing([main]), production: allowing([main]) }).status, 0);

  [
    { "mcp-registry": null },
    { "mcp-registry": allowing([]) },
    { "mcp-registry": allowing([{ name: "*", type: "branch" }]) },
    { "mcp-registry": allowing([{ name: "main", type: "tag" }]) },
    { "mcp-registry": allowing([main, { name: "voice/*", type: "branch" }]) },
    { staging: allowing([main]), production: null },
    { staging: allowing([]), production: allowing([main]) },
  ].forEach(function(environments)
  {
    const result = check(environments);

    assert.equal(result.status, 1, JSON.stringify(environments));
    assert.match(result.output, /::error::The environment '[\w-]+' must exist/);
  });
});

test("a production run goes on only while alderg is the environment's one required reviewer, for admins too",
  { skip: spawnSync("jq", ["--version"]).status !== 0 && "needs jq" }, function()
{
  const step = readStep(DEPLOY, "Check that production waits for approval");

  function check(environment)
  {
    return runScript(step.script,
    {
      gh: (environment == null) ? "echo 'Not Found' >&2; exit 1" : "cat <<< \"$ENVIRONMENT\"",
    },
    { REVIEWER: "alderg", ENVIRONMENT: JSON.stringify(environment) });
  }

  function reviewedBy(reviewers, adminsBypass = false)
  {
    return { can_admins_bypass: adminsBypass,
      protection_rules: [{ type: "branch_policy" }, { type: "required_reviewers", reviewers: reviewers }] };
  }

  const alderg = { type: "User", reviewer: { login: "alderg" } };

  assert.match(step.text, /if: inputs\.production\n/);
  assert.equal(check(reviewedBy([alderg])).status, 0);

  [
    null,
    {},
    { protection_rules: [] },
    { protection_rules: [{ type: "branch_policy" }] },
    reviewedBy([]),
    reviewedBy([{ type: "User", reviewer: { login: "someone" } }]),
    reviewedBy([{ type: "Team", reviewer: { slug: "alderg" } }]),
    reviewedBy([alderg, { type: "User", reviewer: { login: "someone" } }]),
    reviewedBy([alderg], true),
    reviewedBy([alderg], null),
    reviewedBy([alderg], "false"),
    { protection_rules: reviewedBy([alderg]).protection_rules },
  ].forEach(function(environment)
  {
    const result = check(environment);

    assert.equal(result.status, 1, JSON.stringify(environment));
    assert.match(result.output, /::error::The environment 'production'/);
  });
});

test("the registry workflow publishes only a new version that lists npm's current release", function()
{
  const script = readStep(REGISTRY, "Check the versions").script;
  const dir = mkdtempSync(path.join(tmpdir(), "registry-versions-"));

  function check(options)
  {
    writeFileSync(path.join(dir, "server.json"),
      JSON.stringify({ version: "2.0.0",
        packages: options.packages || [{ registryType: "npm", identifier: "@drawio/mcp", version: "1.5.0" }] }));
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: options.app || "2.0.0" }));

    return runScript(script,
    {
      curl: options.curl || "printf '%s' " + (options.status || "404"),
      npm: "[ \"$3\" = mcpName ] && echo '" + (options.name || "io.draw/mcp") + "' || echo " + (options.npm || "1.5.0"),
    }, { REGISTRY: "https://registry.invalid" }, dir);
  }

  try
  {
    const ok = check({});

    assert.equal(ok.status, 0, ok.output);

    [
      [{ app: "2.0.1" }, /bump them together/],
      [{ status: "200" }, /already in the registry/],
      [{ status: "503" }, /answered 503/],
      [{ curl: "exit 28" }, /^$/],
      [{ npm: "1.5.1" }, /npm has 1\.5\.1/],
      [{ name: "io.other/mcp" }, /mcpName 'io\.other\/mcp'/],
      [{ packages: [{ registryType: "npm", identifier: "@other/mcp", version: "1.5.0" }] }, /npm:@other\/mcp/],
      [{ packages: [{ registryType: "oci", identifier: "@drawio/mcp", version: "1.5.0" }] }, /oci:@drawio\/mcp/],
      [{ packages: [{ registryType: "npm", identifier: "@drawio/mcp", version: "1.5.0" },
        { registryType: "npm", identifier: "@other/mcp", version: "1.5.0" }] }, /npm:@drawio\/mcp npm:@other\/mcp/],
    ].forEach(function(entry)
    {
      const result = check(entry[0]);

      assert.notEqual(result.status, 0, JSON.stringify(entry[0]));
      assert.match(result.output, entry[1]);
    });
  }
  finally
  {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the registry workflow publishes a version only once the hosted server serves it", async function()
{
  const step = readStep(REGISTRY, "Check the hosted server");
  const dir = mkdtempSync(path.join(tmpdir(), "registry-hosted-"));

  writeFileSync(path.join(dir, "server.json"), JSON.stringify({ remotes: [{ type: "streamable-http", url: "https://hosted.invalid/mcp" }] }));

  try
  {
    const script = "echo \"$*\" >> \"$RUNNER_TEMP/calls\"; exit ";
    // node -p reads server.json; the smoke test itself is a fake
    const fake = function(status)
    {
      return { node: "[ \"$1\" = -p ] && exec '" + process.execPath + "' \"$@\"\n" + script + status };
    };
    const ok = runScript(step.script, fake(0), { VERSION: "2.0.0" }, dir);

    assert.equal(ok.status, 0, ok.output);
    assert.match(ok.calls, /^\.\.\/\.github\/scripts\/smoke-app-server\.mjs https:\/\/hosted\.invalid\/mcp --version 2\.0\.0/);

    const behind = runScript(step.script, fake(1), { VERSION: "2.0.0" }, dir);

    assert.notEqual(behind.status, 0);
    assert.match(behind.output, /::error::.*2\.0\.0/);

    // every remote the registry would list has to serve it, and there is one
    const old = "$([[ \"$*\" == *old.invalid* ]] && echo 1 || echo 0)";

    writeFileSync(path.join(dir, "server.json"), JSON.stringify({ remotes: [{ url: "https://hosted.invalid/mcp" },
      { url: "https://old.invalid/mcp" }] }));

    const second = runScript(step.script, fake(old), { VERSION: "2.0.0" }, dir);

    assert.notEqual(second.status, 0);
    assert.match(second.output, /::error::https:\/\/old\.invalid\/mcp /);
    assert.equal(runScript(step.script, fake(0), { VERSION: "2.0.0" }, dir).calls.trim().split("\n").length, 2);

    writeFileSync(path.join(dir, "server.json"), JSON.stringify({ remotes: [] }));
    assert.notEqual(runScript(step.script, fake(0), { VERSION: "2.0.0" }, dir).status, 0);
  }
  finally
  {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.ok(REGISTRY.indexOf("- name: Check the hosted server") < REGISTRY.indexOf("- name: Log in with the DNS key"));
});

test("no production deploy runs between the check of the hosted server and the publication", function()
{
  function lock(job)
  {
    // (queue: max keeps every job that waits, not only the last one)
    const match = /^ {4}concurrency:\n {6}group: (\S+)\n {6}cancel-in-progress: false\n {6}queue: max\n/m.exec(job);

    return match && match[1];
  }

  const publish = readJob(REGISTRY, "publish");

  assert.equal(lock(publish), "deploy-app-server-production");
  assert.equal(lock(readJob(DEPLOY, "production")), lock(publish));
  assert.match(publish, /- name: Check the hosted server\n/);
  assert.match(publish, /- name: Publish\n/);
});

test("a release run that waits is never cancelled by a later one", function()
{
  // GitHub keeps one waiting run per group and cancels the others, unless the
  // group says queue: max
  for (const [name, workflow, groups] of [["deploy", DEPLOY, 2], ["registry", REGISTRY, 2]])
  {
    const blocks = workflow.match(/^( *)concurrency:\n(?:\1 {2}.*\n)+/gm);

    assert.equal(blocks.length, groups, name);

    blocks.forEach(function(block)
    {
      assert.match(block, /^ *cancel-in-progress: false$/m, name + ":\n" + block);
      assert.match(block, /^ *queue: max(?: #.*)?$/m, name + ":\n" + block);
    });
  }
});

test("the registry login turns the PEM secret into the hex key and leaves no file",
  { skip: spawnSync("openssl", ["genpkey", "-algorithm", "Ed25519"]).status !== 0 && "needs an openssl with Ed25519" }, function()
{
  const script = readStep(REGISTRY, "Log in with the DNS key").script;
  const publisher = "echo \"$@\" > \"$RUNNER_TEMP/login\"; cat \"${@: -1}\" >> \"$RUNNER_TEMP/login\"; exit ${LOGIN_STATUS:-0}";

  function pem(type, options)
  {
    return generateKeyPairSync(type, options).privateKey.export({ type: "pkcs8", format: "pem" });
  }

  function login(key, env)
  {
    return runScript(script, { "mcp-publisher": publisher }, Object.assign({ PRIVATE_KEY: key }, env));
  }

  for (let i = 0; i < 5; i++)
  {
    const { privateKey } = generateKeyPairSync("ed25519");
    const hex = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url").toString("hex");
    const text = privateKey.export({ type: "pkcs8", format: "pem" });

    // with and without the line break at the end, or with Windows line ends
    [text, text.trimEnd(), text.replace(/\n/g, "\r\n")].forEach(function(key)
    {
      const result = login(key);

      assert.equal(result.status, 0, result.output);
      assert.match(result.login, /^login dns --domain draw\.io --private-key-file \S+\n/);
      assert.equal(result.login.split("\n")[1], hex);
      assert.equal(result.output.trim(), "::add-mask::" + hex);
      assert.equal(result.keyLeft, false);
    });
  }

  ["", "not a key", "ab".repeat(32), pem("ec", { namedCurve: "P-256" }), pem("ed448")].forEach(function(key)
  {
    const result = login(key);

    assert.equal(result.status, 1);
    assert.match(result.output, /^::error::.*MCP_REGISTRY_PRIVATE_KEY.*\n$/);
    assert.equal(result.login, null);
    assert.equal(result.keyLeft, false);
  });

  const refused = login(pem("ed25519"), { LOGIN_STATUS: "1" });

  assert.equal(refused.status, 1);
  assert.equal(refused.keyLeft, false);
});

/**
 * An MCP server that answers as `builds[n]` on the nth create_diagram (the last
 * one from then on), and what a test overrides.
 */
async function withFakeServer(options, run)
{
  let calls = 0;
  const server = createHttpServer(function(req, res)
  {
    let body = "";

    req.on("data", function(chunk)
    {
      body += chunk;
    });
    req.on("end", function()
    {
      const message = JSON.parse(body);

      if (options.requests != null)
      {
        options.requests.push({ method: message.method, headers: req.headers });
      }

      if (message.id == null)
      {
        res.writeHead(202).end();

        return;
      }

      const builds = options.builds || ["0123456@2026-01-01T00:00:00.000Z"];
      let result;

      if (message.method === "initialize")
      {
        result = { protocolVersion: "2025-06-18", serverInfo: { name: options.name || "drawio-mcp-app", version: "2.0.0" } };
      }
      else if (message.method === "tools/list")
      {
        result = { tools: (options.tools || ["create_diagram", "search_shapes", "get_drawio_reference"]).map(function(name)
        {
          return { name: name };
        }) };
      }
      else
      {
        const buildId = builds[Math.min(calls++, builds.length - 1)];

        result = options.call || { content: [{ type: "text",
          text: JSON.stringify({ xml: message.params.arguments.xml, _buildId: buildId }) }] };
      }

      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "s" });

      if (options.error != null)
      {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: options.error }));

        return;
      }

      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: result }));
    });
  });

  await new Promise(function(resolve)
  {
    server.listen(0, "127.0.0.1", resolve);
  });

  try
  {
    return await run("http://127.0.0.1:" + server.address().port + "/mcp");
  }
  finally
  {
    server.closeAllConnections();
    server.close();
  }
}

test("the smoke test passes on the deployed version and commit", async function()
{
  await withFakeServer({}, async function(url)
  {
    const live = await smokeTest(url, { version: "2.0.0", commit: COMMIT });

    assert.equal(live.version, "2.0.0");
    assert.equal(live.buildId, "0123456@2026-01-01T00:00:00.000Z");
  });
});

test("the smoke test fails on another version, build, server or a failing tool", async function()
{
  const expected = { version: "2.0.0", commit: COMMIT };
  const cases = [
    [{}, { version: "2.0.1", commit: COMMIT }, /version 2\.0\.0 is live, expected 2\.0\.1/],
    [{ builds: ["fedcba9@x"] }, expected, /build fedcba9@x is live/],
    [{ builds: ["0123456-dirty@x"] }, expected, /build 0123456-dirty@x is live/],
    [{ builds: ["no-git@x"] }, expected, /build no-git@x is live/],
    [{ builds: [""] }, expected, /build {2}is live/],
    [{ builds: ["@x"] }, expected, /build @x is live/],
    [{ name: "other" }, expected, /answered as other/],
    [{ tools: ["create_diagram"] }, expected, /lacks search_shapes, get_drawio_reference/],
    [{ call: { isError: true, content: [{ type: "text", text: "broken" }] } }, expected, /create_diagram failed: broken/],
    [{ call: { content: [{ type: "text", text: "{}" }] } }, expected, /returned no diagram/],
  ];

  for (const [options, wanted, message] of cases)
  {
    await withFakeServer(options, async function(url)
    {
      await assert.rejects(smokeTest(url, wanted), message);
    });
  }
});

test("the build a server says is read without the smoke test's checks", async function()
{
  const build = "0123456@2026-01-01T00:00:00.000Z";
  const cases = [{}, { tools: [] }, { name: "other" },
    { call: { content: [{ type: "text", text: JSON.stringify({ _buildId: build }) }] } }];

  for (const options of cases)
  {
    await withFakeServer(options, async function(url)
    {
      assert.equal(await readBuild(url), build, JSON.stringify(options));
    });
  }

  for (const text of ["broken", "null", "{}", "{\"_buildId\":7}", "{\"_buildId\":\"a\\nb\"}"])
  {
    await withFakeServer({ call: { content: [{ type: "text", text: text }] } }, async function(url)
    {
      await assert.rejects(readBuild(url), text);
    });
  }

  assert.deepEqual(parseArguments(["https://a.invalid/mcp", "--build"]), { url: "https://a.invalid/mcp", build: true });
  assert.equal(parseArguments(["--build"]), null);
  assert.equal(parseArguments(["https://a.invalid/mcp", "--build", "x"]), null);
});

test("the build of one version of a split is asked for by its id", async function()
{
  const url = "https://a.invalid/mcp", id = "0b1c2d3e-0000-4000-8000-000000000000";

  assert.deepEqual(parseArguments([url, "--worker-version", id, "--build"]), { url: url, build: true, workerVersion: id });

  for (const wrong of ["", "a b", "a\"", "a\nb"])
  {
    assert.equal(parseArguments([url, "--worker-version", wrong, "--build"]), null, JSON.stringify(wrong));
  }

  const requests = [];

  await withFakeServer({ requests: requests }, function(server) { return readBuild(server, undefined, id); });

  assert.equal(requests.length, 3);
  requests.forEach(function(r)
  {
    assert.equal(r.headers["cloudflare-workers-version-overrides"], "drawio-mcp-app=\"" + id + "\"", r.method);
  });
});

test("a failed initialize is reported, not acknowledged", async function()
{
  const requests = [];

  await withFakeServer({ requests: requests, error: { code: -32603, message: "out of order" } }, async function(url)
  {
    await assert.rejects(smokeTest(url, {}), /out of order/);
  });

  assert.deepEqual(requests.map(function(r) { return r.method; }), ["initialize"]);
});

test("the smoke test waits for the new build, but not forever", async function()
{
  const builds = ["fedcba9@old", "fedcba9@old", "0123456@new"];

  await withFakeServer({ builds: builds }, async function(url)
  {
    assert.equal((await smokeTestWithRetries(url, { commit: COMMIT }, 3, 1)).buildId, "0123456@new");
  });
  await withFakeServer({ builds: builds }, async function(url)
  {
    await assert.rejects(smokeTestWithRetries(url, { commit: COMMIT }, 2, 1), /fedcba9@old is live/);
  });
});

test("a server that never ends its answer ends the smoke test and the tools list", { timeout: 20000 }, async function()
{
  // an event stream that stays open and keeps sending
  const server = createHttpServer(function(req, res)
  {
    res.writeHead(200, { "Content-Type": "text/event-stream" });

    const timer = setInterval(function()
    {
      res.write(": still here\n\n");
    }, 20);

    res.on("close", function()
    {
      clearInterval(timer);
    });
  });

  await new Promise(function(resolve)
  {
    server.listen(0, "127.0.0.1", resolve);
  });

  const url = "http://127.0.0.1:" + server.address().port + "/mcp";

  // Fails the test instead of leaving it waiting for the answer
  function inTime(promise)
  {
    return Promise.race([promise, new Promise(function(resolve)
    {
      setTimeout(resolve, 3000, "still waiting");
    })]);
  }

  try
  {
    await assert.rejects(inTime(smokeTest(url, {}, 200)), /timeout/);
    await assert.rejects(inTime(fetchToolsList(url, AbortSignal.timeout(200))), /timeout/);
  }
  finally
  {
    server.closeAllConnections();
    server.close();
  }
});

test("the smoke test refuses arguments that would check nothing", function()
{
  const url = "https://mcp.draw.io/mcp";

  assert.deepEqual(parseArguments([url, "--version", "2.0.0", "--commit", COMMIT, "--attempts", "12"]),
    { url: url, version: "2.0.0", commit: COMMIT, attempts: 12, delay: 5000 });

  [[], [""], ["file:///etc/passwd"], [url, "--commit"], [url, "--commit", ""], [url, "--other", "x"],
    [url, "--attempts", "0"], [url, "--attempts", "many"], [url, "--attempts", "Infinity"], [url, "--attempts", "1.5"],
    [url, "--delay", "Infinity"], [url, "--delay", "-1"], [url, "--delay", "2147483648"], [url, "__proto__", "x"]].forEach(function(args)
  {
    assert.equal(parseArguments(args), null, args.join(" "));
  });
});
