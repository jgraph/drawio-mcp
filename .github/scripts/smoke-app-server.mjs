#!/usr/bin/env node
/**
 * Smoke test of a deployed app server (deploy-app-server.yml, also by hand):
 * initialize, tools/list and one create_diagram.
 *
 *   node .github/scripts/smoke-app-server.mjs <MCP URL> [--version <x.y.z>]
 *     [--commit <full sha>] [--attempts <n>] [--delay <ms>]
 *
 * --version and --commit are what has to answer: serverInfo.version and the
 * commit in the _buildId of the diagram. Right after a deploy the old build
 * may still answer, so it tries again until it fits or the attempts are used
 * up. Without them it only prints what is live.
 */
import { pathToFileURL } from "node:url";
import { fetchToolsList, post, PROTOCOL_VERSION, readResult, TIMEOUT } from "../../mcp-app-server/src/tools-list-hash.js";

const TOOLS = ["create_diagram", "search_shapes", "get_drawio_reference"];
const XML = "<mxGraphModel><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/>" +
  "<mxCell id=\"a\" value=\"Smoke test\" style=\"rounded=1;\" vertex=\"1\" parent=\"1\">" +
  "<mxGeometry x=\"40\" y=\"40\" width=\"120\" height=\"60\" as=\"geometry\"/></mxCell></root></mxGraphModel>";

/**
 * One pass over the server. Resolves with { version, buildId, tools } or
 * throws an error that says what is wrong, also when it isn't through after
 * `timeout` ms.
 */
export async function smokeTest(url, expected, timeout = TIMEOUT)
{
  const signal = AbortSignal.timeout(timeout);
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
  }, null, signal);
  const info = readResult(init.body, 1).serverInfo;

  if (info.name !== "drawio-mcp-app")
  {
    throw new Error("initialize answered as " + info.name + ", not drawio-mcp-app");
  }

  if (expected.version != null && info.version !== expected.version)
  {
    throw new Error("version " + info.version + " is live, expected " + expected.version);
  }

  await post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, init.session, signal);

  const call = await post(url,
  {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "create_diagram", arguments: { xml: XML } },
  }, init.session, signal);
  const result = readResult(call.body, 2);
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
export async function smokeTestWithRetries(url, expected, attempts, delay)
{
  for (let i = 1; ; i++)
  {
    try
    {
      return await smokeTest(url, expected);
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
    console.error("Usage: smoke-app-server.mjs <MCP URL> [--version <x.y.z>] [--commit <sha>] [--attempts <n>] [--delay <ms>]");
    process.exit(2);
  }

  smokeTestWithRetries(options.url, options, options.attempts, options.delay).then(function(live)
  {
    console.log("Version " + live.version + ", build " + live.buildId + ", tools: " + live.tools.join(", "));
  }, function(e)
  {
    console.error(e.message);
    process.exit(1);
  });
}
