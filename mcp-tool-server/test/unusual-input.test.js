import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Input that no model writes on purpose, and input written to do harm, at the
// real server over stdio: cells that are their own parents, arguments of the
// wrong type. Each test fails without the check or the change it names. The
// app server's, and those of the shared passes, are in its
// test/unusual-input.test.js.

const server = fileURLToPath(new URL("../src/index.js", import.meta.url));
const folder = realpathSync(mkdtempSync(join(tmpdir(), "drawio-unusual-input-test-")));

// A pass that never ends would block the server: the call fails after this.
const CALL_TIMEOUT = 20000;

let client;

before(async function()
{
  client = new Client({ name: "unusual-input-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport(
  {
    command: process.execPath,
    args: [server],
    cwd: folder,
    env:
    {
      PATH: process.env.PATH,
      HOME: process.env.HOME || tmpdir(),
      DRAWIO_BROWSER: "off",
      DRAWIO_ICON_SERVICE_URL: "off",
    },
    stderr: "ignore",
  }));
});

after(async function()
{
  await client.close();
  rmSync(folder, { recursive: true, force: true });
});

async function call(name, args)
{
  const result = await client.callTool({ name: name, arguments: args }, undefined, { timeout: CALL_TIMEOUT });

  return { isError: result.isError === true, text: result.content.map(function(c) { return c.text || ""; }).join("\n") };
}

function model(cells)
{
  return "<mxGraphModel><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/>" + cells + "</root></mxGraphModel>";
}

function vertex(id, parent, y)
{
  return "<mxCell id=\"" + id + "\" value=\"" + id + "\" vertex=\"1\" parent=\"" + parent + "\">" +
    "<mxGeometry x=\"40\" y=\"" + (y || 40) + "\" width=\"120\" height=\"60\" as=\"geometry\"/></mxCell>";
}

const EDGE = "<mxCell id=\"e\" style=\"edgeStyle=orthogonalEdgeStyle;\" edge=\"1\" parent=\"1\" source=\"2\" target=\"3\">" +
  "<mxGeometry relative=\"1\" as=\"geometry\"/></mxCell>";

function cellTag(xml, id)
{
  return new RegExp("<mxCell id=\"" + id + "\"[^>]*>").exec(xml)[0];
}

test("create_drawio_file saves a cell that is its own parent on the layer at once", async function()
{
  const result = await call("create_drawio_file", { path: "own.drawio", content: model(vertex("2", "2") + vertex("3", "1", 200) + EDGE) });

  assert.equal(result.isError, false, result.text);
  assert.match(cellTag(readFileSync(join(folder, "own.drawio"), "utf8"), "2"), /parent="1"/);
});

test("create_drawio_file breaks a ring of parents, which draw.io doesn't open, also with ELK", async function()
{
  for (const postLayout of [undefined, "elk"])
  {
    const name = "ring-" + (postLayout || "none") + ".drawio";
    const result = await call("create_drawio_file", { path: name, content: model(vertex("2", "3") + vertex("3", "2", 200) + EDGE), postLayout: postLayout });
    const text = readFileSync(join(folder, name), "utf8");

    assert.equal(result.isError, false, result.text);
    // The walk up from 2 comes back to 2 through 3: 3 closes the ring.
    assert.match(cellTag(text, "3"), /parent="1"/, String(postLayout));
    assert.match(cellTag(text, "2"), /parent="3"/, String(postLayout));
  }
});

test("create_drawio_file saves an edge that contains the container of its ends at once, also with ELK or libavoid", async function()
{
  const cells = EDGE + vertex("g", "e") + vertex("2", "g") + vertex("3", "g", 200);

  for (const options of [{}, { postLayout: "elk" }, { routing: "libavoid" }])
  {
    const name = "around-" + (options.postLayout || options.routing || "none") + ".drawio";
    const result = await call("create_drawio_file", { path: name, content: model(cells), ...options });
    const text = readFileSync(join(folder, name), "utf8");

    assert.equal(result.isError, false, result.text);
    assert.match(cellTag(text, "e"), /parent="1"/, name);
    assert.match(cellTag(text, "g"), /parent="e"/, name);
  }
});

test("open_drawio_xml returns at once for a cell that is its own parent", async function()
{
  const result = await call("open_drawio_xml", { content: model(vertex("2", "2") + vertex("3", "1", 200) + EDGE) });

  assert.equal(result.isError, false, result.text);
});

test("set_page refuses content that isn't a string and leaves the page as it was", async function()
{
  await call("create_drawio_file", { path: "pages.drawio", content: model(vertex("2", "1")) });

  const filePath = join(folder, "pages.drawio");
  const before = readFileSync(filePath, "utf8");

  for (const content of [123, true, {}, [model(vertex("9", "1"))], { toString: "x", trim: 1 }])
  {
    const result = await call("set_page", { path: filePath, page: 0, content: content });

    assert.equal(result.isError, true, JSON.stringify(content));
    assert.match(result.text, /content parameter must be the page XML as a string/);
  }

  assert.equal(readFileSync(filePath, "utf8"), before);
});

test("the page tools refuse a path that isn't a string", async function()
{
  const filePath = join(folder, "pages.drawio");

  for (const path of [[filePath], 5, { toString: filePath }])
  {
    for (const name of ["list_pages", "get_page"])
    {
      const result = await call(name, { path: path, page: 0 });

      assert.equal(result.isError, true, name + " " + JSON.stringify(path));
      assert.match(result.text, /path parameter is required/, name + " " + JSON.stringify(path));
    }
  }
});

test("search_shapes refuses a query that isn't a string, and takes the default for a limit that isn't a number", async function()
{
  for (const query of [{}, 5, ["box"], { toLowerCase: 1 }])
  {
    const result = await call("search_shapes", { query: query });

    assert.equal(result.isError, true, JSON.stringify(query));
    assert.match(result.text, /query parameter must be the search words as a string/);
  }

  for (const limit of ["abc", -3, {}, 0.5])
  {
    const result = await call("search_shapes", { query: "rectangle", limit: limit });

    assert.equal(result.isError, false, result.text);
    assert.equal(JSON.parse(result.text).length, 10, JSON.stringify(limit));
  }

  assert.equal(JSON.parse((await call("search_shapes", { query: "rectangle", limit: 2.9 })).text).length, 2);
});
