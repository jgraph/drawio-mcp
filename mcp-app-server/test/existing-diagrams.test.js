import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../src/shared.js";
import { drawn } from "../../mcp-tool-server/test/fixtures/drawn.js";

// A change to the routing never changes a diagram that exists: create_diagram
// draws XML whose edges have no edgeVersion as it did on 12 December 2026. The
// fixture and what to do when one of these tests fails are described in the
// tool server's test of the same name; the viewer's part is in
// existing-diagrams-browser.test.js.

const fixture = JSON.parse(readFileSync(new URL("../../mcp-tool-server/test/fixtures/existing-diagrams.json", import.meta.url), "utf-8"));

let client;

before(async function()
{
  const server = createServer("", { iconServiceUrl: null, xmlReference: "XML REFERENCE", mermaidReference: "MERMAID REFERENCE" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  client = new Client({ name: "existing-diagrams-test", version: "0.0.0" });
  await client.connect(clientTransport);
});

after(async function()
{
  await client.close();
});

async function call(args)
{
  const result = await client.callTool({ name: "create_diagram", arguments: args });

  assert.ok(!result.isError, JSON.stringify(result.content).slice(0, 300));

  return result;
}

async function sent(args)
{
  return JSON.parse((await call(args)).content[0].text).xml;
}

// Edges as a model writes them today, or wrote them with an earlier version
function marked(xml, version)
{
  return xml.replace(/edgeStyle=orthogonalEdgeStyle;/g, "edgeStyle=orthogonalEdgeStyle;edgeVersion=" + (version || 2) + ";");
}

fixture.diagrams.forEach(function(d)
{
  test("an existing diagram stays as it is: " + d.name, async function()
  {
    const xml = await sent({ xml: d.xml });

    assert.deepEqual(drawn(xml), d.placed);
    assert.doesNotMatch(xml, /edgeVersion/, "it isn't taken for a new one afterwards");
    assert.deepEqual(drawn(await sent({ xml: marked(d.xml, 1) })), d.version1.placed, "with edgeVersion=1");
  });
});

test("the same diagrams drawn today get the new rules", async function()
{
  let changed = 0;

  for (const d of fixture.diagrams)
  {
    changed += (drawn(await sent({ xml: marked(d.xml) })).join() !== d.placed.join()) ? 1 : 0;
  }

  assert.ok(changed >= 10, changed + " differ");
});

test("the viewer gets the version of the edges, the link to draw.io doesn't", async function()
{
  const zlib = await import("node:zlib");
  const result = await call({ xml: marked(fixture.diagrams[0].xml) });
  const link = result.content.map(function(block) { return block.text; }).join("\n").match(/https:\/\/app\.diagrams\.net\/[^\s)]*#R([^\s)]*)/);
  const opened = decodeURIComponent(zlib.inflateRawSync(Buffer.from(decodeURIComponent(link[1]), "base64")).toString("latin1"));

  assert.match(JSON.parse(result.content[0].text).xml, /edgeVersion=2;/);
  assert.match(opened, /<mxCell [^>]*edge="1"/);
  assert.doesNotMatch(opened, /edgeVersion/);
});

// With the number it was released with, so that the same text gives the same
// diagram again
test("what the server draws from Mermaid or a description is new", async function()
{
  const fromMermaid = await sent({ mermaid: "flowchart TD\n  a[Start] -->|go| b[End]\n" });
  const described = await client.callTool({ name: "create_semantic_diagram", arguments:
    { type: "flowchart", nodes: [{ id: "a", label: "A", row: 1, col: 1 }, { id: "b", label: "B", row: 2, col: 1 }], edges: [{ from: "a", to: "b" }] } });

  for (const xml of [fromMermaid, JSON.parse(described.content[0].text).xml])
  {
    const edges = xml.match(/<mxCell [^>]*edge="1"[^>]*>/g);

    assert.ok(edges.length > 0);
    edges.forEach(function(edge) { assert.match(edge, /edgeVersion=1;/); });
  }
});

test("a result says that lines routed before stay, only where there are some", async function()
{
  const xml = fixture.diagrams[0].xml;
  const routed = xml.replace(/edgeStyle=orthogonalEdgeStyle;/g, "edgeStyle=orthogonalEdgeStyle;libavoidRouting=1;");

  assert.notEqual(routed, xml);
  assert.equal(JSON.parse((await call({ xml: routed })).content[0].text).keepRoutes, true);
  assert.equal(JSON.parse((await call({ xml: routed })).content[0].text).keepBorders, true, "and those from its shape's border");
  assert.equal("keepBorders" in JSON.parse((await call({ xml: xml })).content[0].text), false);
  assert.equal("keepRoutes" in JSON.parse((await call({ xml: xml })).content[0].text), false);

  // Sent again as it came back, so that no other pass writes its styles anew
  const shown = JSON.parse((await call({ xml: routed })).content[0].text).xml;

  for (const written of ["libavoidRouting&#61;1", "libavoidRoutin&#x67;=1", "libavoidRouting =1"])
  {
    assert.equal(JSON.parse((await call({ xml: shown.replaceAll("libavoidRouting=1", written) })).content[0].text).keepRoutes,
      true, written);
  }
});
