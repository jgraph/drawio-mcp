import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../src/shared.js";
import { drawn } from "../../mcp-tool-server/test/fixtures/drawn.js";

// A diagram that was output keeps its drawing: a file of 1.14.0 of the tool
// server that is sent to create_diagram comes out as it is. The
// fixtures and what to do when one of these tests fails are described in the
// tool server's test of the same name; the viewer's part is in
// existing-diagrams-browser.test.js.

const fixture = JSON.parse(readFileSync(new URL("../../mcp-tool-server/test/fixtures/existing-diagrams.json", import.meta.url), "utf-8"));
const outputs = JSON.parse(readFileSync(new URL("../../mcp-tool-server/test/fixtures/output-diagrams.json", import.meta.url), "utf-8")).diagrams;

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
  return xml.replace(/edgeStyle=orthogonalEdgeStyle;/g, "edgeStyle=orthogonalEdgeStyle;edgeVersion=" + (version || "v3") + ";");
}

fixture.diagrams.forEach(function(d, i)
{
  test("a diagram that was output stays as it is: " + d.name, async function()
  {
    assert.equal(outputs[i].name, d.name);

    for (const [output, expected] of [[outputs[i].saved, d.placed], [outputs[i].routed, d.routed]])
    {
      const xml = await sent({ xml: output });

      assert.deepEqual(drawn(xml), expected);
      assert.doesNotMatch(xml, /edgeVersion/, "it isn't taken for a new one afterwards");
    }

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

  assert.match(JSON.parse(result.content[0].text).xml, /edgeVersion=v3;/);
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
  assert.equal("keepRoutes" in JSON.parse((await call({ xml: xml })).content[0].text), false);

  // Sent again as it came back, so that no other pass writes its styles anew.
  // App server 1.16.3 looked for the key in the text as written: where it has a
  // character reference, the lines are routed again, as they were.
  const shown = JSON.parse((await call({ xml: routed })).content[0].text).xml;

  for (const [written, keeps] of [["libavoidRouting =1", true], ["libavoidRouting&#61;1", false], ["libavoidRoutin&#x67;=1", false]])
  {
    assert.equal("keepRoutes" in JSON.parse((await call({ xml: shown.replaceAll("libavoidRouting=1", written) })).content[0].text),
      keeps, written);
  }
});
