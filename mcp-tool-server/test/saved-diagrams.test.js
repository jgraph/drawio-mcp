import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pako from "pako";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SAVED, geometries, plain, relabeled } from "./fixtures/saved-diagrams.js";

// A saved diagram that is sent to a tool again keeps its shapes and waypoints
// where they are, also where the label of a line has no room between two
// shapes: only a newly drawn diagram gets its gaps widened (the repository's
// AGENTS.md, "Diagrams that were output keep their drawing"). The geometries are
// compared as they are written. What becomes of files from an earlier
// release is in existing-diagrams.test.js.

const fixture = JSON.parse(readFileSync(new URL("fixtures/existing-diagrams.json", import.meta.url), "utf-8"));
const LONG = "sent on to the warehouse in the next town";

// The vendored routing core, not the one of the last draw.io release
const VENDORED = "data:text/javascript," + encodeURIComponent("import { ROUTING_CORE } from " +
  JSON.stringify(new URL("../src/cdn-cache.js", import.meta.url).href) + "; ROUTING_CORE.url = " +
  JSON.stringify(fileURLToPath(new URL("../vendor/libavoid/libavoid-routing.js", import.meta.url))) + ";");

let client = null;
let dir = null;
let count = 0;

before(async function()
{
  dir = mkdtempSync(join(tmpdir(), "drawio-saved-"));
  client = new Client({ name: "saved-diagrams-test", version: "0.0.0" });

  await client.connect(new StdioClientTransport(
  {
    command: process.execPath,
    args: ["--import", VENDORED, fileURLToPath(new URL("../src/index.js", import.meta.url))],
    env: Object.assign({}, process.env, { DRAWIO_BROWSER: "off" }),
    stderr: "pipe",
  }));
});

after(async function()
{
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(name, args)
{
  const result = await client.callTool({ name: name, arguments: args });

  assert.ok(!result.isError, JSON.stringify(result.content).slice(0, 300));

  return result.content[0].text;
}

async function saved(content, options)
{
  const path = join(dir, (count++) + ".drawio");

  await call("create_drawio_file", Object.assign({ path, content }, options));

  return readFileSync(path, "utf-8");
}

async function opened(content)
{
  const hash = new URL((await call("open_drawio_xml", { content })).match(/https:\/\/\S+/)[0]).hash;

  return decodeURIComponent(pako.inflateRaw(Buffer.from(decodeURIComponent(hash.substring(2)), "base64"), { to: "string" }));
}

// Edges as a model writes them today
function marked(xml)
{
  return xml.replace(/edgeStyle=orthogonalEdgeStyle;/g, "edgeStyle=orthogonalEdgeStyle;edgeVersion=v3;");
}

SAVED.forEach(function(d)
{
  test("a saved diagram sent again keeps its shapes and waypoints: " + d.name, async function()
  {
    const before = geometries(d.xml);

    assert.ok(before.length >= 4, "the geometries are found");

    const again = await saved(d.xml);

    assert.deepEqual(geometries(again), before, "create_drawio_file");
    assert.deepEqual(geometries(await saved(again)), before, "and once more");
    assert.deepEqual(geometries(await opened(d.xml)), before, "open_drawio_xml");
  });

  test("a page put back into its file keeps its shapes and waypoints: " + d.name, async function()
  {
    const path = join(dir, (count++) + ".drawio");

    writeFileSync(path, d.xml);
    await call("set_page", { path, page: "0", content: await call("get_page", { path, page: "0" }) });

    assert.deepEqual(geometries(readFileSync(path, "utf-8")), geometries(d.xml));
  });
});

// Without this the tests above would pass as well with diagrams whose labels
// have room.
test("the same diagrams drawn today get room for their labels", async function()
{
  for (const d of SAVED)
  {
    const xml = marked(plain(d.xml));

    assert.notDeepEqual(geometries(await saved(xml)), geometries(xml), d.name);
  }
});

test("a new edge on a saved page leaves the page as it is", async function()
{
  const d = SAVED[0];
  const edge = '<mxCell id="new" value="' + LONG + '" style="edgeStyle=orthogonalEdgeStyle;html=1;edgeVersion=v3;" edge="1" ' +
    'parent="1" source="b" target="c"><mxGeometry relative="1" as="geometry"/></mxCell>';
  const after = geometries(await saved(d.xml.replace("</root>", edge + "</root>")));

  assert.deepEqual(after.slice(0, -1), geometries(d.xml));
  assert.match(after[after.length - 1], /^new: /);
});

test("lines libavoid has drawn keep their waypoints when they are routed again", async function()
{
  const d = SAVED.find(function(saved) { return saved.name === "lines libavoid has drawn"; });

  assert.deepEqual(geometries(await saved(d.xml, { routing: "libavoid" })), geometries(d.xml));
});

// What a tool saved today, with labels that were changed since
fixture.diagrams.forEach(function(d)
{
  test("a longer label moves nothing in a file saved today: " + d.name, async function()
  {
    for (const options of [{}, { routing: "libavoid" }])
    {
      const file = relabeled(await saved(marked(d.xml), options), LONG);

      assert.ok(file.includes(LONG));
      assert.deepEqual(geometries(await saved(file)), geometries(file), JSON.stringify(options));
    }
  });
});
