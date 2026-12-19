import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/shared.js";
import { absolutizeImageUrls } from "../src/normalize-diagram-xml.js";
import { expandDiagramShorthand } from "../../shared/diagram-shorthand.js";
import { convertSource } from "../../shared/convert/index.js";
import { semanticToXml } from "../../shared/semantic/index.js";
import { wellFormedError } from "../../shared/xml-check.js";

// XML as models and users write it, beyond the double quotes and plain text
// of most diagrams: single-quoted attribute values (XML allows both), a raw
// `>` in a value, text pasted with control characters, and XML that isn't
// well-formed. The tool server's readers are covered by its
// test/xml-input.test.js.

let client;

before(async function()
{
  const server = createServer("", { iconServiceUrl: null, xmlReference: "XML REFERENCE", mermaidReference: "MERMAID REFERENCE" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  client = new Client({ name: "xml-input-test", version: "0.0.0" });
  await client.connect(clientTransport);
});

after(async function()
{
  await client.close();
});

function count(text, part)
{
  return text.split(part).length - 1;
}

function texts(result)
{
  return result.content.filter(function(block)
  {
    return block.type === "text";
  }).map(function(block)
  {
    return block.text;
  }).join("\n");
}

async function createDiagram(xml)
{
  return client.callTool({ name: "create_diagram", arguments: { xml: xml } });
}

function model(cells)
{
  return "<mxGraphModel><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/>" + cells + "</root></mxGraphModel>";
}

// Characters XML doesn't allow, as text pasted from a terminal or a PDF can
// carry them: a vertical tab, NUL, ESC, U+FFFE and half of a surrogate pair.
const PASTED = "Start\u000bA\u0000B\u001bC￾D\uD800E";

test("a role in a single-quoted style is expanded, with one style attribute", function()
{
  const xml = model("<mxCell id='a' value='Check' style='role=step;' vertex='1' parent='1'>" +
    "<mxGeometry x='40' y='40' width='120' height='60' as='geometry'/></mxCell>");
  const out = expandDiagramShorthand(xml).xml;
  const tag = /<mxCell id='a'[^>]*>/.exec(out)[0];

  assert.equal(count(tag, "style="), 1, tag);
  assert.ok(!/role=step/.test(tag), tag);
  assert.ok(/fontSize=14/.test(tag), tag);
  assert.equal(wellFormedError(out), null);
});

test("table rows beside a single-quoted style give one style attribute", function()
{
  const xml = model("<mxCell id='t' value='book' style='fillColor=#dae8fc;' rows='PK id|title' vertex='1' parent='1'>" +
    "<mxGeometry x='40' y='40' width='160' as='geometry'/></mxCell>");
  const out = expandDiagramShorthand(xml).xml;
  const tag = /<mxCell id='t'[^>]*>/.exec(out)[0];

  assert.equal(count(tag, "style="), 1, tag);
  assert.ok(/childLayout=stackLayout/.test(tag), tag);
  assert.ok(/fillColor=#dae8fc/.test(tag), tag);
  assert.ok(!/rows=/.test(tag), tag);
  assert.equal(count(out, "parent=\"t\""), 2);
  assert.equal(wellFormedError(out), null);
});

test("a style written inside a single-quoted HTML label stays as written", function()
{
  const label = "&lt;font style=\"color:#ff0000\"&gt;Pay&lt;/font&gt;";
  const xml = model("<mxCell id='a' value='" + label + "' style='role=step;' vertex='1' parent='1'>" +
    "<mxGeometry x='40' y='40' width='120' height='60' as='geometry'/></mxCell>");
  const out = expandDiagramShorthand(xml).xml;

  assert.ok(out.indexOf("value='" + label + "'") >= 0, out);
  assert.ok(/fontSize=14/.test(/<mxCell id='a'[^>]*>/.exec(out)[0].replace(label, "")), out);
  assert.equal(wellFormedError(out), null);
});

test("Mermaid, PlantUML and CSV with pasted control characters convert to well-formed XML", async function()
{
  const sources = [
    ["mermaid", "flowchart TD\n  a[\"" + PASTED + "\"] --> b[Done]\n"],
    ["mermaid", "sequenceDiagram\n  Alice->>Bob: " + PASTED + "\n"],
    ["plantuml", "@startuml\nstart\n:" + PASTED + ";\nstop\n@enduml\n"],
    ["plantuml", "@startuml\nAlice -> Bob: " + PASTED + "\n@enduml\n"],
    ["csv", "# label: %name%\n# connect: {\"from\": \"refs\", \"to\": \"id\"}\nid,name,refs\n1," + PASTED + ",\n2,Done,1\n"]
  ];

  for (const [format, text] of sources)
  {
    const result = await convertSource(format, text, {});

    assert.equal(result.error, undefined, format + ": " + result.error);
    assert.ok(typeof result.xml === "string", format);
    assert.equal(wellFormedError(result.xml), null, format + ": " + text);
    assert.ok(/Start A.B C D E/.test(result.xml), format + ": the characters are written as spaces");
  }
});

test("a description with pasted control characters is laid out as well-formed XML", async function()
{
  const result = await semanticToXml({ type: "flowchart",
    nodes: [{ id: "a", label: PASTED + " 😀", row: 0, col: 0 }, { id: "b", label: "Done", row: 1, col: 0 }],
    edges: [{ from: "a", to: "b", label: PASTED }] }, {});

  assert.equal(wellFormedError(result.xml), null);
  assert.ok(result.xml.indexOf("😀") >= 0, "a surrogate pair is kept");
});

test("create_diagram reads single-quoted ids, parents and ends", async function()
{
  const xml = "<mxGraphModel><root><mxCell id='0'/><mxCell id='1' parent='0'/>" +
    "<mxCell id='a' value='A' style='rounded=1;' vertex='1' parent='1'><mxGeometry x='40' y='40' width='120' height='60' as='geometry'/></mxCell>" +
    "<mxCell id='b' value='B' style='rounded=1;' vertex='1' parent='1'><mxGeometry x='40' y='200' width='120' height='60' as='geometry'/></mxCell>" +
    "<mxCell id='e' style='edgeStyle=orthogonalEdgeStyle;' edge='1' parent='1' source='a' target='b'><mxGeometry relative='1' as='geometry'/></mxCell>" +
    "</root></mxGraphModel>";
  const text = texts(await createDiagram(xml));

  assert.ok(!/ERRORS|WARNINGS/.test(text), text);
});

test("create_diagram checks an edge whose label holds a raw >", async function()
{
  const xml = model("<mxCell id=\"a\" value=\"A\" vertex=\"1\" parent=\"1\"><mxGeometry x=\"40\" y=\"40\" width=\"120\" height=\"60\" as=\"geometry\"/></mxCell>" +
    "<mxCell id=\"b\" value=\"B\" vertex=\"1\" parent=\"1\"><mxGeometry x=\"40\" y=\"200\" width=\"120\" height=\"60\" as=\"geometry\"/></mxCell>" +
    "<mxCell id=\"e\" value=\"retries > 3\" edge=\"1\" parent=\"1\" source=\"a\" target=\"missing\"/>");
  const text = texts(await createDiagram(xml));

  assert.ok(/target="missing" which does not exist/.test(text), text);
});

test("create_diagram counts the ids of cells, not text inside a value", async function()
{
  const xml = "<mxGraphModel><root><mxCell id=\"0\"/>" +
    "<mxCell id=\"note\" value='write id=\"1\" on the layer' vertex=\"1\" parent=\"0\"><mxGeometry width=\"200\" height=\"40\" as=\"geometry\"/></mxCell>" +
    "</root></mxGraphModel>";
  const text = texts(await createDiagram(xml));

  assert.ok(/Missing default layer cell/.test(text), text);
});

test("create_diagram says when the XML isn't well-formed", async function()
{
  const twice = model("<mxCell id=\"a\" value=\"A\" vertex=\"1\" vertex=\"1\" parent=\"1\"><mxGeometry width=\"120\" height=\"60\" as=\"geometry\"/></mxCell>");
  const pasted = model("<mxCell id=\"a\" value=\"" + PASTED + "\" vertex=\"1\" parent=\"1\"><mxGeometry width=\"120\" height=\"60\" as=\"geometry\"/></mxCell>");
  const unclosed = model("<mxCell id=\"a\" value=\"A\" vertex=\"1\" parent=\"1\"><mxGeometry width=\"120\" height=\"60\" as=\"geometry\"/>");

  assert.match(texts(await createDiagram(twice)), /ERRORS[\s\S]*not well-formed: <mxCell> has the attribute vertex twice/);
  assert.match(texts(await createDiagram(pasted)), /ERRORS[\s\S]*not well-formed: the character U\+000B/);
  assert.match(texts(await createDiagram(unclosed)), /ERRORS[\s\S]*not well-formed: <\/root> closes <mxCell>/);
});

test("image paths in a single-quoted style become absolute", function()
{
  const xml = "<mxCell id='a' style='shape=image;image=img/lib/aws/compute.svg;' vertex='1'/>" +
    "<mxCell id=\"b\" value=\"image=img/lib/x.svg\" style=\"image=/img/y.png;\" vertex=\"1\"/>";
  const out = absolutizeImageUrls(xml);

  assert.ok(out.indexOf("style='shape=image;image=https://app.diagrams.net/img/lib/aws/compute.svg;'") >= 0, out);
  assert.ok(out.indexOf("style=\"image=https://app.diagrams.net/img/y.png;\"") >= 0, out);
  assert.ok(out.indexOf("value=\"image=img/lib/x.svg\"") >= 0, "a value is not a style: " + out);
});

test("create_diagram reads cells closed by end tags with white space", async function()
{
  // XML allows white space before the > of an end tag: `</mxCell >`.
  const xml = model("<mxCell id=\"a\" value=\"A\" vertex=\"1\" parent=\"1\"><mxGeometry x=\"40\" y=\"40\" width=\"120\" height=\"60\" as=\"geometry\"/></mxCell >" +
    "<mxCell id=\"e\" edge=\"1\" parent=\"1\" source=\"a\" target=\"b\"></mxCell >" +
    "<mxCell id=\"b\" value=\"B\" vertex=\"1\" parent=\"1\"><mxGeometry x=\"40\" y=\"200\" width=\"120\" height=\"60\" as=\"geometry\"/></mxCell >").replace("</mxGraphModel>", "</mxGraphModel\n>");
  const result = await createDiagram(xml);
  const out = JSON.parse(result.content[0].text).xml;

  // The edge is read, so the normalization gives it the geometry it lacks.
  assert.match(out, /<mxCell id="e"[^>]*><mxGeometry relative="1" as="geometry" ?\/><\/mxCell>/, out);
  assert.equal(count(out, "<mxGeometry"), 3, out);
  assert.equal(wellFormedError(out), null, out);
  assert.doesNotMatch(texts(result), /ERRORS/);
});
