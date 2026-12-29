#!/usr/bin/env node
/**
 * The hash of tools/list that the release cycle compares on staging and
 * production to decide whether the ChatGPT app needs a rescan
 * (docs/release.md): SHA-256 of the tools as canonical JSON, with every object's
 * keys sorted. Key order means nothing in JSON, and zod versions write it
 * differently (zod 4 puts "$schema" first and a description before its type,
 * zod 3 after them), so only a change of content changes the hash.
 *
 *   node src/tools-list-hash.js https://mcp.draw.io/mcp
 *
 * prints the hash and the names of the tools.
 */
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

export const PROTOCOL_VERSION = "2025-06-18";

// How long the calls of one listing or smoke test may take together, in ms
export const TIMEOUT = 30000;

/**
 * JSON text of a JSON value with every object's keys sorted and arrays in
 * their order.
 */
export function canonicalJson(value)
{
  if (Array.isArray(value))
  {
    return "[" + value.map(canonicalJson).join(",") + "]";
  }

  if (value != null && typeof value === "object")
  {
    return "{" + Object.keys(value).sort().map(function(key)
    {
      return JSON.stringify(key) + ":" + canonicalJson(value[key]);
    }).join(",") + "}";
  }

  return JSON.stringify(value);
}

/**
 * The hash of the tools of a tools/list result, as hex. The tools go through
 * JSON first, so a listing taken in-process hashes as it would on the wire.
 */
export function toolsListHash(tools)
{
  return createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(tools))), "utf-8").digest("hex");
}

// One JSON-RPC message posted to a Streamable HTTP endpoint. Also used by the
// smoke test after a deploy (.github/scripts/smoke-app-server.mjs), like
// readResult. The signal ends it, also while the answer still comes in; `extra`
// are more headers.
export async function post(url, message, session, signal, extra)
{
  const headers =
  {
    ...extra,
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
  };

  if (session != null)
  {
    headers["Mcp-Session-Id"] = session;
    headers["MCP-Protocol-Version"] = PROTOCOL_VERSION;
  }

  const response = await fetch(url, { method: "POST", headers: headers, body: JSON.stringify(message), signal: signal });
  const body = await response.text();

  if (!response.ok)
  {
    throw new Error((message.method || "request") + ": HTTP " + response.status + " " + body.slice(0, 200));
  }

  return { session: response.headers.get("mcp-session-id"), body: body };
}

// The result of the reply with this id, from a JSON answer or from the data
// lines of an event stream
export function readResult(body, id)
{
  let messages = [];

  if (/^\s*[[{]/.test(body))
  {
    messages = [].concat(JSON.parse(body));
  }
  else
  {
    body.split(/\r?\n\r?\n/).forEach(function(event)
    {
      const data = event.split(/\r?\n/).filter(function(line)
      {
        return line.startsWith("data:");
      }).map(function(line)
      {
        return line.slice(5).replace(/^ /, "");
      }).join("\n");

      if (data !== "")
      {
        messages.push(JSON.parse(data));
      }
    });
  }

  const reply = messages.find(function(message)
  {
    return message.id === id;
  });

  if (reply == null)
  {
    throw new Error("no reply with id " + id + ": " + body.slice(0, 200));
  }

  if (reply.error != null)
  {
    throw new Error("JSON-RPC error " + reply.error.code + ": " + reply.error.message);
  }

  return reply.result;
}

/**
 * The tools an MCP server at a Streamable HTTP URL lists, as it sends them:
 * initialize, then tools/list page by page in the session it opened, until the
 * signal ends it.
 */
export async function fetchToolsList(url, signal = AbortSignal.timeout(TIMEOUT))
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
      clientInfo: { name: "tools-list-hash", version: "1.0.0" },
    },
  }, null, signal);

  readResult(init.body, 1);
  await post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, init.session, signal);

  const tools = [];
  let cursor;
  let id = 2;

  do
  {
    const page = await post(url,
    {
      jsonrpc: "2.0",
      id: id,
      method: "tools/list",
      params: (cursor != null) ? { cursor: cursor } : {},
    }, init.session, signal);
    const result = readResult(page.body, id);

    tools.push.apply(tools, result.tools);
    cursor = result.nextCursor;
    id++;
  }
  while (cursor != null);

  return tools;
}

if (process.argv[1] != null && import.meta.url === pathToFileURL(process.argv[1]).href)
{
  const url = process.argv[2];

  if (url == null)
  {
    console.error("Usage: node src/tools-list-hash.js <MCP endpoint URL>");
    process.exit(2);
  }

  fetchToolsList(url).then(function(tools)
  {
    console.log(toolsListHash(tools));
    console.log(tools.length + " tools: " + tools.map(function(tool) { return tool.name; }).join(", "));
  }, function(e)
  {
    console.error(e.message);
    process.exit(1);
  });
}
