import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArguments, smokeTest, smokeTestWithRetries } from "../../.github/scripts/smoke-app-server.mjs";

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
function runScript(script, fakes, env, cwd)
{
  const dir = mkdtempSync(path.join(tmpdir(), "release-workflow-"));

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
        GITHUB_REPOSITORY: "jgraph/drawio-mcp",
      }, env),
    });

    return {
      status: result.status,
      output: result.stdout + result.stderr,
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

test("only the production job deploys to production, in the environment production", function()
{
  const production = readJob(DEPLOY, "production");

  assert.match(production, /needs: \[check, staging\]\n {4}if: inputs\.production\n/);
  assert.match(production, /environment:\n {6}name: production\n/);
  assert.match(production, /wrangler deploy --env ""\n/);
  assert.match(readJob(DEPLOY, "staging"), /environment:\n {6}name: staging\n/);
  assert.match(readJob(DEPLOY, "staging"), /needs: check\n/);
  assert.deepEqual(DEPLOY.match(/wrangler deploy .*/g), ["wrangler deploy --env staging", "wrangler deploy --env \"\""]);
  assert.doesNotMatch(readJob(DEPLOY, "check"), /secrets\./);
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
      JSON.stringify({ version: "2.0.0", packages: [{ version: "1.5.0" }] }));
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

test("the smoke test refuses arguments that would check nothing", function()
{
  const url = "https://mcp.draw.io/mcp";

  assert.deepEqual(parseArguments([url, "--version", "2.0.0", "--commit", COMMIT, "--attempts", "12"]),
    { url: url, version: "2.0.0", commit: COMMIT, attempts: 12, delay: 5000 });

  [[], [""], ["file:///etc/passwd"], [url, "--commit"], [url, "--commit", ""], [url, "--other", "x"],
    [url, "--attempts", "0"], [url, "--attempts", "many"], [url, "__proto__", "x"]].forEach(function(args)
  {
    assert.equal(parseArguments(args), null, args.join(" "));
  });
});
