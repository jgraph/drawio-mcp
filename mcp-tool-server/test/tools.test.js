import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Runs the real server over stdio and checks what a client sees in tools/list
// and get_drawio_reference.

// Clients index tool descriptions: VS Code Copilot embeds them in batches for
// its tool search, and one description over the embedding limit fails the
// whole batch, other servers' tools included (jgraph/drawio-mcp#76). The
// references used to be appended to two descriptions (~35k / 14k characters);
// they are served by get_drawio_reference now, and this keeps them out.
const MAX_DESCRIPTION_LENGTH = 2048;

const server = fileURLToPath(new URL("../src/index.js", import.meta.url));

function readShared(name)
{
  return readFileSync(new URL("../../shared/" + name, import.meta.url), "utf-8").replace(/\r\n/g, "\n");
}

let client;

before(async function()
{
  client = new Client({ name: "tools-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport(
  {
    command: process.execPath,
    args: [server],
    stderr: "ignore",
  }));
});

after(async function()
{
  await client.close();
});

test("every tool description stays short", async function()
{
  const { tools } = await client.listTools();

  assert.ok(tools.length > 0);

  for (const tool of tools)
  {
    assert.ok(tool.description.length <= MAX_DESCRIPTION_LENGTH,
      tool.name + " description is " + tool.description.length +
      " characters (max " + MAX_DESCRIPTION_LENGTH + ")");
  }
});

test("the diagram tools point at get_drawio_reference", async function()
{
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map(function(tool) { return [tool.name, tool]; }));

  assert.deepEqual(byName.get_drawio_reference.inputSchema.properties.format.enum,
    ["xml", "mermaid"]);
  assert.match(byName.open_drawio_xml.description, /get_drawio_reference with format "xml"/);
  assert.match(byName.open_drawio_mermaid.description, /get_drawio_reference with format "mermaid"/);
});

test("open_drawio_xml inlines the XML essentials", async function()
{
  const { tools } = await client.listTools();
  const xmlTool = tools.find(function(tool) { return tool.name === "open_drawio_xml"; });

  const essentials = readShared("xml-essentials.md").trim();

  // Without the label gap, which fitEdgeLabels adds to every edge, and with
  // the mark of an edge drawn now (edge-version.js) in its place
  assert.ok(essentials.includes("defaultLabelBackgroundColor=page;"));
  assert.ok(xmlTool.description.includes(essentials.replace("defaultLabelBackgroundColor=page;", "edgeVersion=v3;")));
  assert.ok(!xmlTool.description.includes("defaultLabelBackgroundColor"));
});

test("both XML tools say that only new edges get edgeVersion=v3", async function()
{
  const { tools } = await client.listTools();

  ["open_drawio_xml", "create_drawio_file"].forEach(function(name)
  {
    const tool = tools.find(function(t) { return t.name === name; });

    assert.match(tool.inputSchema.properties.content.description,
      /Edges you draw have edgeVersion=v3 in their style; never add it to the edges of a diagram that existed before\./, name);
  });

  // The skill and the project instructions read the shared references, and
  // nothing takes the key out of the files they write
  ["xml-essentials.md", "xml-reference.md"].forEach(function(name)
  {
    assert.ok(!readShared(name).includes("edgeVersion"), name);
  });
});

test("get_drawio_reference returns the shared references", async function()
{
  const xml = await client.callTool({ name: "get_drawio_reference", arguments: { format: "xml" } });
  const mermaid = await client.callTool({ name: "get_drawio_reference", arguments: { format: "mermaid" } });

  assert.equal(xml.isError, undefined);
  assert.deepEqual(xml.content, [{ type: "text", text: readShared("xml-reference.md") }]);
  assert.equal(mermaid.isError, undefined);
  assert.deepEqual(mermaid.content, [{ type: "text", text: readShared("mermaid-reference.md") }]);
});

test("get_drawio_reference rejects an unknown format", async function()
{
  for (const args of [{ format: "csv" }, { format: "toString" }, {}])
  {
    const result = await client.callTool({ name: "get_drawio_reference", arguments: args });

    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, /format must be "xml" or "mermaid"/);
  }
});

// A Windows checkout with core.autocrlf=true has CRLF in shared/*.md: the nine
// carriage returns in xml-essentials.md took the open_drawio_xml description
// from 2046 to 2055 characters (jgraph/drawio-mcp#180). Runs a copy of the
// server beside a shared/ with CRLF line ends: a client sees what it sees
// from this checkout. The copy is in this package's folder, so that it finds
// the same node_modules.
test("a checkout with CRLF line ends serves the same descriptions and references", async function()
{
  const root = fileURLToPath(new URL("../", import.meta.url));
  const dir = mkdtempSync(join(root, ".crlf-checkout-"));
  let other = null;

  try
  {
    const pkg = join(dir, "mcp-tool-server");

    mkdirSync(join(dir, "shared"));
    mkdirSync(pkg);
    cpSync(join(root, "package.json"), join(pkg, "package.json"));
    cpSync(join(root, "vendor"), join(pkg, "vendor"), { recursive: true });
    mkdirSync(join(pkg, "src"));

    // Without the copies of shared/ that npm start leaves in src/
    for (const entry of readdirSync(join(root, "src"), { withFileTypes: true }))
    {
      if (entry.isDirectory() || !/\.md$/.test(entry.name))
      {
        cpSync(join(root, "src", entry.name), join(pkg, "src", entry.name), { recursive: true });
      }
    }

    for (const entry of readdirSync(join(root, "..", "shared"), { withFileTypes: true }))
    {
      if (entry.isFile())
      {
        const text = readFileSync(join(root, "..", "shared", entry.name), "utf-8").replace(/\r\n/g, "\n");

        writeFileSync(join(dir, "shared", entry.name),
          /\.md$/.test(entry.name) ? text.replace(/\n/g, "\r\n") : text);
      }
    }

    assert.ok(readFileSync(join(dir, "shared", "xml-essentials.md"), "utf-8").includes("\r\n"));

    other = new Client({ name: "tools-test-crlf", version: "0.0.0" });
    await other.connect(new StdioClientTransport(
    {
      command: process.execPath,
      args: [join(pkg, "src", "index.js")],
      stderr: "ignore",
    }));

    const expected = (await client.listTools()).tools;
    const actual = (await other.listTools()).tools;

    assert.deepEqual(actual.map(function(tool) { return [tool.name, tool.description]; }),
      expected.map(function(tool) { return [tool.name, tool.description]; }));

    for (const tool of actual)
    {
      assert.ok(tool.description.length <= MAX_DESCRIPTION_LENGTH,
        tool.name + " description is " + tool.description.length + " characters");
      assert.ok(!tool.description.includes("\r"), tool.name);
    }

    for (const format of ["xml", "mermaid"])
    {
      const result = await other.callTool({ name: "get_drawio_reference", arguments: { format: format } });

      assert.deepEqual(result.content, [{ type: "text", text: readShared(format + "-reference.md") }]);
    }
  }
  finally
  {
    if (other != null)
    {
      await other.close();
    }

    rmSync(dir, { recursive: true, force: true });
  }
});
