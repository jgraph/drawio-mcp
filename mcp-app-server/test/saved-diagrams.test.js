import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../src/shared.js";
import { SAVED, geometries, plain, relabeled } from "../../mcp-tool-server/test/fixtures/saved-diagrams.js";

// A saved diagram that is sent to create_diagram again keeps its shapes and
// waypoints where they are, also where the label of a line has no room
// between two shapes. The diagrams are described in the fixture, the tool
// server's part is in its test of the same name.

const fixture = JSON.parse(readFileSync(new URL("../../mcp-tool-server/test/fixtures/existing-diagrams.json", import.meta.url), "utf-8"));

let client;

before(async function()
{
  const server = createServer("", { iconServiceUrl: null, xmlReference: "XML REFERENCE", mermaidReference: "MERMAID REFERENCE" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  client = new Client({ name: "saved-diagrams-test", version: "0.0.0" });
  await client.connect(clientTransport);
});

after(async function()
{
  await client.close();
});

// What the viewer gets, and what the link to draw.io opens
async function sent(args)
{
  const result = await client.callTool({ name: "create_diagram", arguments: args });

  assert.ok(!result.isError, JSON.stringify(result.content).slice(0, 300));

  const link = result.content.map(function(block) { return block.text; }).join("\n").match(/https:\/\/app\.diagrams\.net\/[^\s)]*#R([^\s)]*)/);

  return {
    viewer: JSON.parse(result.content[0].text).xml,
    link: (link != null) ? decodeURIComponent(inflateRawSync(Buffer.from(decodeURIComponent(link[1]), "base64")).toString("latin1")) : null,
  };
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

    for (const options of [{}, { routing: "libavoid" }])
    {
      const again = await sent(Object.assign({ xml: d.xml }, options));

      assert.deepEqual(geometries(again.viewer), before, JSON.stringify(options));
      assert.ok(again.link != null, "there is a link");
      assert.deepEqual(geometries(again.link), before, "the link, " + JSON.stringify(options));
    }
  });
});

// Without this the tests above would pass as well with diagrams whose labels
// have room.
test("the same diagrams drawn today get room for their labels", async function()
{
  for (const d of SAVED)
  {
    const xml = marked(plain(d.xml));

    assert.notDeepEqual(geometries((await sent({ xml })).viewer), geometries(xml), d.name);
  }
});

test("a longer label moves nothing in a diagram made before", async function()
{
  const label = "sent on to the warehouse in the next town";

  for (const d of fixture.diagrams)
  {
    // As draw.io saves what the viewer shows, without the mark of new edges
    const made = (await sent({ xml: marked(d.xml) })).viewer.replace(/edgeVersion=v3;/g, "");
    const xml = relabeled(made, label);

    assert.ok(xml.includes(label));
    assert.deepEqual(geometries((await sent({ xml })).viewer), geometries(xml), d.name);
  }
});
