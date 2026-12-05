import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "../src/shared.js";
import { canonicalJson, fetchToolsList, toolsListHash } from "../src/tools-list-hash.js";

// The release cycle compares this hash of tools/list on staging and production
// to decide whether the ChatGPT app needs a rescan. zod 3 and zod 4 list the
// same schemas with their keys in another order ("$schema" first, a
// description before its type), so the hash has to depend on the content only.

const INDEX_JS = fileURLToPath(new URL("../src/index.js", import.meta.url));

function readShared(name)
{
  return readFileSync(new URL("../../shared/" + name, import.meta.url), "utf-8");
}

function serverOptions()
{
  return {
    xmlReference: readShared("xml-reference.md"),
    mermaidReference: readShared("mermaid-reference.md"),
    iconServiceUrl: null,
  };
}

async function listInProcess()
{
  const server = createServer("", serverOptions());
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "tools-list-hash-test", version: "0.0.0" });

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const { tools } = await client.listTools();

  await client.close();

  return tools;
}

// The same JSON with every object's keys in reverse order
function reverseKeys(value)
{
  if (Array.isArray(value))
  {
    return value.map(reverseKeys);
  }

  if (value != null && typeof value === "object")
  {
    const result = {};

    Object.keys(value).reverse().forEach(function(key)
    {
      result[key] = reverseKeys(value[key]);
    });

    return result;
  }

  return value;
}

test("canonicalJson sorts the keys of every object and keeps arrays in order", function()
{
  assert.equal(canonicalJson({ b: [2, 1, { d: null, c: "x" }], a: true }),
    "{\"a\":true,\"b\":[2,1,{\"c\":\"x\",\"d\":null}]}");
});

test("the hash of tools/list depends on its content, not on the order of its keys", async function()
{
  const tools = await listInProcess();
  const reordered = reverseKeys(tools);
  const hash = toolsListHash(tools);

  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(JSON.stringify(reordered), JSON.stringify(tools));
  assert.equal(toolsListHash(reordered), hash);

  // as zod 3 wrote it: "$schema" last, the type before the description
  const asZod3 = JSON.parse(JSON.stringify(tools));
  const schema = asZod3[0].inputSchema;
  const property = schema.properties[Object.keys(schema.properties)[0]];
  const description = property.description;
  const $schema = schema.$schema;

  delete property.description;
  property.description = description;
  delete schema.$schema;
  schema.$schema = $schema;
  assert.equal(toolsListHash(asZod3), hash);

  const changed = JSON.parse(JSON.stringify(tools));

  changed[0].description += " ";
  assert.notEqual(toolsListHash(changed), hash);
});

/**
 * Starts src/index.js on a free loopback port and resolves with its MCP URL
 * and a stop function. The Node entry answers in an event stream.
 */
function startIndex()
{
  return new Promise(function(resolve, reject)
  {
    const child = spawn(process.execPath, [INDEX_JS],
    {
      env: Object.assign({}, process.env,
      {
        PORT: "0",
        LISTEN: "127.0.0.1",
        AUTH_TOKEN: undefined,
        AUTH_TOKEN_FILE: undefined,
        ALLOWED_HOSTS: undefined,
        ALLOWED_ORIGINS: undefined,
        DRAWIO_ICON_SERVICE_URL: "off",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const timer = setTimeout(function()
    {
      child.kill();
      reject(new Error("server did not start:\n" + output));
    }, 30000);

    child.stdout.on("data", function(chunk)
    {
      output += chunk;
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)/.exec(output);

      if (match != null && /Shared machine:.*\n/.test(output))
      {
        clearTimeout(timer);
        resolve(
        {
          url: match[1],
          stop: function()
          {
            return new Promise(function(done)
            {
              child.once("exit", function() { done(); });
              child.kill();
            });
          },
        });
      }
    });
    child.stderr.on("data", function(chunk) { output += chunk; });
    child.once("exit", function(code)
    {
      clearTimeout(timer);
      reject(new Error("server exited with " + code + ":\n" + output));
    });
  });
}

async function listWithSdkClient(url)
{
  const client = new Client({ name: "tools-list-hash-test", version: "0.0.0" });

  await client.connect(new StreamableHTTPClientTransport(new URL(url)));

  const { tools } = await client.listTools();

  await client.close();

  return tools;
}

test("fetchToolsList reads tools/list from an event stream, as the SDK's client does", async function()
{
  const server = await startIndex();

  try
  {
    const tools = await fetchToolsList(server.url);

    assert.ok(tools.some(function(tool) { return tool.name === "create_diagram"; }));
    assert.equal(toolsListHash(tools), toolsListHash(await listWithSdkClient(server.url)));
  }
  finally
  {
    await server.stop();
  }
});

test("fetchToolsList reads tools/list from a JSON answer, as the Worker gives it", async function()
{
  const http = createHttpServer(function(req, res)
  {
    let body = "";

    req.on("data", function(chunk) { body += chunk; });
    req.on("end", async function()
    {
      const server = createServer("", serverOptions());
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });

      res.on("close", function()
      {
        transport.close().catch(function() {});
        server.close().catch(function() {});
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, JSON.parse(body));
    });
  });

  await new Promise(function(resolve) { http.listen(0, "127.0.0.1", resolve); });

  try
  {
    const tools = await fetchToolsList("http://127.0.0.1:" + http.address().port + "/mcp");

    assert.equal(toolsListHash(tools), toolsListHash(await listInProcess()));
  }
  finally
  {
    await new Promise(function(resolve) { http.close(resolve); });
  }
});
