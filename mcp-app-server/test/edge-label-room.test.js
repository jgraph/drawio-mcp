import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../src/shared.js";

// Room for edge labels in XML the model placed itself (makeRoomForEdgeLabels
// in shared/label-perimeter.js; its cases are in the tool server's
// test/label-perimeter.test.js). A decision between two steps in grid columns
// 180 px apart: "Timeout" stuck to the decision and "Abgelehnt" hid under
// the step on the right until "Fix issues" asked the model to move them.

let client;

before(async function()
{
  const server = createServer("", { iconServiceUrl: null, xmlReference: "XML REFERENCE", mermaidReference: "MERMAID REFERENCE" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  client = new Client({ name: "edge-label-room-test", version: "0.0.0" });
  await client.connect(clientTransport);
});

after(async function()
{
  await client.close();
});

function cell(id, value, style, x, y, w, h)
{
  return '<mxCell id="' + id + '" value="' + value + '" style="' + style + '" vertex="1" parent="1">' +
    '<mxGeometry x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" as="geometry"/></mxCell>';
}

function edge(id, value, source, target)
{
  return '<mxCell id="' + id + '" value="' + value + '" style="edgeStyle=orthogonalEdgeStyle;html=1;edgeVersion=v3;" edge="1" parent="1" source="' +
    source + '" target="' + target + '"><mxGeometry relative="1" as="geometry"/></mxCell>';
}

const payment = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  cell("retry", "Erneut versuchen, max. 3 Versuche", "role=step;", 40, 295, 140, 60) +
  cell("ok", "Zahlung ok?", "role=decision;", 220, 280, 160, 90) +
  cell("cancel", "Bestellung stornieren", "role=step;", 400, 295, 140, 60) +
  cell("ship", "Ware versenden", "role=step;", 230, 400, 140, 60) +
  edge("timeout", "Timeout", "ok", "retry") + edge("declined", "Abgelehnt", "ok", "cancel") + edge("yes", "Ja", "ok", "ship") +
  "</root></mxGraphModel>";

function geometry(xml, id)
{
  const tag = xml.match(new RegExp('<mxCell id="' + id + '"[^>]*>\\s*<mxGeometry([^>]*)'))[1];

  return Number(/\sx="([^"]*)"/.exec(tag)[1]);
}

function styleOf(xml, id)
{
  return xml.match(new RegExp('<mxCell id="' + id + '"[^>]*style="([^"]*)"'))[1];
}

test("create_diagram leaves room for the labels between shapes the model placed", async function()
{
  const result = await client.callTool({ name: "create_diagram", arguments: { xml: payment } });
  const sent = JSON.parse(result.content[0].text).xml;

  assert.equal(result.isError, undefined);
  // The decision's edges were 40 and 20 px long; the labels are about 50 and
  // 63 px wide at the role styles' 11 px edge font.
  assert.equal(geometry(sent, "retry"), 40);
  assert.ok(geometry(sent, "ok") - (40 + 140) >= 50 + 16, "Timeout has room");
  assert.ok(geometry(sent, "cancel") - (geometry(sent, "ok") + 160) >= 63 + 16, "Abgelehnt has room");
  assert.equal(geometry(sent, "ship") - geometry(sent, "ok"), 10, "the column stays aligned");
  // And both sit above the line, between the shapes.
  assert.match(styleOf(sent, "timeout"), /verticalAlign=bottom;/);
  assert.match(styleOf(sent, "declined"), /verticalAlign=bottom;/);
});

test("a change made from the XML sent last leaves the shapes where they were shown", async function()
{
  // As the reference has it: the earlier edges keep their mark, new ones get it
  const changed = payment.replace("</root>", cell("mail", "Mail senden", "role=step;", 230, 520, 140, 60) +
    edge("next", "", "ship", "mail") + "</root>");

  async function placesOf(xml)
  {
    const result = await client.callTool({ name: "create_diagram", arguments: { xml: xml } });
    const shown = JSON.parse(result.content[0].text).xml;

    return ["retry", "ok", "cancel", "ship"].map(function(id) { return geometry(shown, id); });
  }

  const before = await placesOf(payment);

  assert.deepEqual(await placesOf(changed), before);
  // One earlier edge without its mark, and the gaps would close again
  assert.notDeepEqual(await placesOf(changed.replace("edgeVersion=v3;", "")), before);
});

test("with postLayout elk the viewer gets the sizes the model declared", async function()
{
  // The viewer's ELK pass places the shapes and keeps their sizes, so the
  // server leaves them as declared: a bar under the decision and the step on
  // its right spans both ends of "Abgelehnt", whose room would widen it.
  const xml = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
    cell("ok", "Zahlung ok?", "role=decision;", 220, 280, 160, 90) +
    cell("cancel", "Bestellung stornieren", "role=step;", 400, 295, 140, 60) +
    cell("bar", "Protokoll", "role=step;", 220, 420, 320, 40) +
    edge("declined", "Abgelehnt", "ok", "cancel") +
    "</root></mxGraphModel>";
  const result = await client.callTool({ name: "create_diagram", arguments: { xml: xml, postLayout: "elk" } });
  const payload = JSON.parse(result.content[0].text);

  assert.equal(payload.postLayout, "elk");
  assert.match(payload.xml, /<mxCell id="bar"[^>]*><mxGeometry x="220" y="420" width="320" height="40"/);
  assert.equal(geometry(payload.xml, "cancel"), 400);
});

test("create_diagram leaves room for the labels between shapes at their grid origins", async function()
{
  // As the reference's grid places them: every top at row * 120 + 40, so the
  // decision's middle is 15 px below the steps' beside it.
  const xml = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
    cell("retry", "Erneut versuchen, max. 3 Versuche", "role=step;", 40, 280, 140, 60) +
    cell("ok", "Zahlung ok?", "role=decision;", 220, 280, 160, 90) +
    cell("cancel", "Bestellung stornieren", "role=step;", 400, 280, 140, 60) +
    cell("ship", "Ware versenden", "role=step;", 220, 400, 140, 60) +
    edge("timeout", "Timeout", "ok", "retry") + edge("declined", "Abgelehnt", "ok", "cancel") + edge("yes", "Ja", "ok", "ship") +
    "</root></mxGraphModel>";
  const result = await client.callTool({ name: "create_diagram", arguments: { xml: xml } });
  const sent = JSON.parse(result.content[0].text).xml;

  assert.equal(result.isError, undefined);
  assert.equal(geometry(sent, "retry"), 40);
  assert.ok(geometry(sent, "ok") - (40 + 140) >= 50 + 16, "Timeout has room");
  assert.ok(geometry(sent, "cancel") - (geometry(sent, "ok") + 160) >= 63 + 16, "Abgelehnt has room");
  assert.equal(geometry(sent, "ship"), geometry(sent, "ok"), "the column stays aligned");
});
