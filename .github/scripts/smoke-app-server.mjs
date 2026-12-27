#!/usr/bin/env node
/**
 * Smoke test of a deployed app server (deploy-app-server.yml, also by hand):
 * initialize, tools/list and one create_diagram.
 *
 *   node .github/scripts/smoke-app-server.mjs <MCP URL> [--version <x.y.z>]
 *     [--commit <full sha>] [--attempts <n>] [--delay <ms>]
 *   node .github/scripts/smoke-app-server.mjs <MCP URL> [--worker-version <id>] --build
 *
 * --version and --commit are what has to answer: serverInfo.version and the
 * commit in the _buildId of the diagram. Right after a deploy the old build
 * may still answer, so it tries again until it fits or the attempts are used
 * up. Without them it only prints what is live.
 *
 * --build prints the _buildId alone, also of a server that fails the rest of
 * the smoke test. --worker-version asks the version of the Worker with this id,
 * one of those the traffic is split between.
 */
import { pathToFileURL } from "node:url";
import { fetchToolsList, post, PROTOCOL_VERSION, readResult, TIMEOUT } from "../../mcp-app-server/src/tools-list-hash.js";

const WORKER = "drawio-mcp-app"; // of production, in wrangler.toml
const TOOLS = ["create_diagram", "search_shapes", "get_drawio_reference"];
const XML = "<mxGraphModel><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/>" +
  "<mxCell id=\"a\" value=\"Smoke test\" style=\"rounded=1;\" vertex=\"1\" parent=\"1\">" +
  "<mxGeometry x=\"40\" y=\"40\" width=\"120\" height=\"60\" as=\"geometry\"/></mxCell></root></mxGraphModel>";

// Cloudflare's header that names the version of a Worker to answer
function versionHeaders(workerVersion)
{
  return (workerVersion == null) ? {} : { "Cloudflare-Workers-Version-Overrides": WORKER + "=\"" + workerVersion + "\"" };
}

async function initialize(url, signal, headers)
{
  const init = await post(url,
  {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params:
    {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "release-smoke-test", version: "1.0.0" },
    },
  }, null, signal, headers);
  const info = readResult(init.body, 1).serverInfo;

  await post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, init.session, signal, headers);

  return { info: info, session: init.session };
}

async function createDiagram(url, session, signal, headers)
{
  const call = await post(url,
  {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "create_diagram", arguments: { xml: XML } },
  }, session, signal, headers);

  return readResult(call.body, 2);
}

/**
 * The _buildId a server answers with, whatever else is wrong with it. Throws
 * where it says none. `workerVersion` is the id of the Worker's version to ask.
 */
export async function readBuild(url, timeout = TIMEOUT, workerVersion = null)
{
  const headers = versionHeaders(workerVersion);
  const signal = AbortSignal.timeout(timeout);
  const { session } = await initialize(url, signal, headers);
  const diagram = JSON.parse((await createDiagram(url, session, signal, headers)).content[0].text);
  const build = (diagram == null) ? null : diagram._buildId;

  if (typeof build !== "string" || !/^\S+$/.test(build))
  {
    throw new Error("the server says no build");
  }

  return build;
}

/**
 * One pass over the server. Resolves with { version, buildId, tools } or
 * throws an error that says what is wrong, also when it isn't through after
 * `timeout` ms.
 */
export async function smokeTest(url, expected, timeout = TIMEOUT)
{
  const signal = AbortSignal.timeout(timeout);
  const { info, session } = await initialize(url, signal);

  if (info.name !== "drawio-mcp-app")
  {
    throw new Error("initialize answered as " + info.name + ", not drawio-mcp-app");
  }

  if (expected.version != null && info.version !== expected.version)
  {
    throw new Error("version " + info.version + " is live, expected " + expected.version);
  }

  const result = await createDiagram(url, session, signal);
  const text = result.content[0].text;

  if (result.isError)
  {
    throw new Error("create_diagram failed: " + text.slice(0, 200));
  }

  const diagram = JSON.parse(text);

  if (typeof diagram.xml !== "string" || diagram.xml.indexOf("Smoke test") < 0)
  {
    throw new Error("create_diagram returned no diagram: " + text.slice(0, 200));
  }

  // <short sha>@<ISO time>, or <short sha>-dirty@… from a changed checkout
  const buildId = String(diagram._buildId);
  const sha = buildId.split("@")[0];

  if (expected.commit != null && !(/^[0-9a-f]{7,40}$/.test(sha) && expected.commit.startsWith(sha)))
  {
    throw new Error("build " + buildId + " is live, expected commit " + expected.commit);
  }

  const tools = (await fetchToolsList(url, signal)).map(function(tool)
  {
    return tool.name;
  });
  const missing = TOOLS.filter(function(name)
  {
    return !tools.includes(name);
  });

  if (missing.length > 0)
  {
    throw new Error("tools/list lacks " + missing.join(", "));
  }

  return { version: info.version, buildId: buildId, tools: tools };
}

/**
 * smokeTest until it passes, at most `attempts` times with `delay` ms between
 * them; throws the last error.
 */
export function smokeTestWithRetries(url, expected, attempts, delay)
{
  return withRetries(function()
  {
    return smokeTest(url, expected);
  }, attempts, delay);
}

async function withRetries(run, attempts, delay)
{
  for (let i = 1; ; i++)
  {
    try
    {
      return await run();
    }
    catch (e)
    {
      if (i >= attempts)
      {
        throw e;
      }

      console.error("Attempt " + i + " of " + attempts + ": " + e.message);
      await new Promise(function(resolve)
      {
        setTimeout(resolve, delay);
      });
    }
  }
}

const MAX_DELAY = 2 ** 31 - 1; // of setTimeout, which takes a longer one as 1

// The URL and the options, or null where they can't be read. An option without
// a value is an error: an empty --commit would check nothing.
export function parseArguments(args)
{
  if (args.length === 2 && args[1] === "--build")
  {
    return /^https?:\/\//.test(args[0]) ? { url: args[0], build: true } : null;
  }

  if (args.length === 4 && args[1] === "--worker-version" && args[3] === "--build")
  {
    return (/^https?:\/\//.test(args[0]) && /^[\w-]+$/.test(args[2])) ?
      { url: args[0], build: true, workerVersion: args[2] } : null;
  }

  const options = { url: args[0], attempts: "1", delay: "5000" };

  if (!/^https?:\/\//.test(options.url || "") || args.length % 2 === 0)
  {
    return null;
  }

  for (let i = 1; i < args.length; i += 2)
  {
    const name = args[i].slice(2);

    if (!["--version", "--commit", "--attempts", "--delay"].includes(args[i]) || args[i + 1] === "")
    {
      return null;
    }

    options[name] = args[i + 1];
  }

  options.attempts = Number(options.attempts);
  options.delay = Number(options.delay);

  return (Number.isSafeInteger(options.attempts) && options.attempts >= 1 &&
    options.delay >= 0 && options.delay <= MAX_DELAY) ? options : null;
}

if (process.argv[1] != null && import.meta.url === pathToFileURL(process.argv[1]).href)
{
  const options = parseArguments(process.argv.slice(2));

  if (options == null)
  {
    console.error("Usage: smoke-app-server.mjs <MCP URL> [--version <x.y.z>] [--commit <sha>] [--attempts <n>] [--delay <ms>]\n" +
      "       smoke-app-server.mjs <MCP URL> [--worker-version <id>] --build");
    process.exit(2);
  }

  const run = options.build ? withRetries(function()
  {
    return readBuild(options.url, TIMEOUT, options.workerVersion);
  }, 3, 5000) : smokeTestWithRetries(options.url, options, options.attempts, options.delay).then(function(live)
  {
    return "Version " + live.version + ", build " + live.buildId + ", tools: " + live.tools.join(", ");
  });

  run.then(function(line)
  {
    console.log(line);
  }, function(e)
  {
    console.error(e.message);
    process.exit(1);
  });
}
