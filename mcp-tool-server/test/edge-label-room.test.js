import { test, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pako from "pako";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// open_drawio_xml runs makeRoomForEdgeLabels (shared/label-perimeter.js)
// before fitEdgeLabels; its cases are in test/label-perimeter.test.js.

const server = fileURLToPath(new URL("../src/index.js", import.meta.url));
let client = null;

after(async function()
{
  if (client != null)
  {
    await client.close();
  }
});

function cell(id, style, x, y, w, h)
{
  return '<mxCell id="' + id + '" value="' + id + '" style="' + style + '" vertex="1" parent="1">' +
    '<mxGeometry x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" as="geometry"/></mxCell>';
}

function openedXml(result)
{
  const hash = new URL(result.content[0].text.match(/https:\/\/\S+/)[0]).hash;

  return decodeURIComponent(pako.inflateRaw(Buffer.from(decodeURIComponent(hash.substring(2)), "base64"),
    { to: "string" }));
}

test("open_drawio_xml leaves room for the labels between shapes the model placed", async function()
{
  client = new Client({ name: "edge-label-room-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport(
  {
    command: process.execPath,
    args: [server],
    env: Object.assign({}, process.env, { DRAWIO_BROWSER: "off" }),
    stderr: "pipe",
  }));

  // Grid columns 180 px apart: a 20 px edge for "Abgelehnt", about 63 px wide.
  const xml = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
    cell("ok", "rhombus;whiteSpace=wrap;html=1;", 220, 40, 160, 90) +
    cell("cancel", "rounded=1;whiteSpace=wrap;html=1;", 400, 55, 140, 60) +
    '<mxCell id="declined" value="Abgelehnt" style="edgeStyle=orthogonalEdgeStyle;html=1;edgeVersion=v3;" edge="1" parent="1" ' +
    'source="ok" target="cancel"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>';
  const result = await client.callTool({ name: "open_drawio_xml", arguments: { content: xml } });
  const text = result.content[0].text;
  const hash = new URL(text.match(/https:\/\/\S+/)[0]).hash;
  const opened = decodeURIComponent(pako.inflateRaw(Buffer.from(decodeURIComponent(hash.substring(2)), "base64"),
    { to: "string" }));

  assert.match(opened, /<mxCell id="ok"[^>]*><mxGeometry x="220" /);
  assert.match(opened, /<mxCell id="cancel"[^>]*><mxGeometry x="460" /);
  assert.match(opened, /<mxCell id="declined" value="Abgelehnt" style="[^"]*verticalAlign=bottom;/);
  // The key that asked for the room is for the passes only (shared/edge-version.js).
  assert.doesNotMatch(opened, /edgeVersion/);

  // The same diagram without it is one that exists: its shapes stay.
  const existing = await client.callTool({ name: "open_drawio_xml",
    arguments: { content: xml.replace("edgeVersion=v3;", "") } });

  assert.match(openedXml(existing), /<mxCell id="cancel"[^>]*><mxGeometry x="400" /);
});

test("with postLayout elk the shapes keep the sizes the model declared", async function()
{
  // ELK places the shapes itself and keeps their sizes, so it must get them
  // as declared: a bar under two steps spans both ends of their edge, and the
  // room for "Abgelehnt" would widen it. ELK that can't load leaves the
  // diagram as the passes before it made it.
  const noElk = new Client({ name: "edge-label-room-elk-test", version: "0.0.0" });

  await noElk.connect(new StdioClientTransport(
  {
    command: process.execPath,
    args: [server],
    env: Object.assign({}, process.env, { DRAWIO_BROWSER: "off",
      DRAWIO_ELK_URL: join(tmpdir(), "edge-label-room-no-such-elk-" + process.pid + ".js") }),
    stderr: "pipe",
  }));

  try
  {
    const xml = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
      cell("a", "rounded=1;whiteSpace=wrap;html=1;", 40, 40, 140, 60) +
      cell("b", "rounded=1;whiteSpace=wrap;html=1;", 200, 40, 140, 60) +
      cell("bar", "rounded=1;whiteSpace=wrap;html=1;", 40, 160, 300, 40) +
      '<mxCell id="declined" value="Abgelehnt" style="html=1;edgeVersion=v3;" edge="1" parent="1" ' +
      'source="a" target="b"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>';
    const result = await noElk.callTool({ name: "open_drawio_xml", arguments: { content: xml, postLayout: "elk" } });

    assert.match(result.content.map(function(c) { return c.text; }).join("\n"), /ELK layout pass could not run/);
    const opened = openedXml(result);

    assert.match(opened, /<mxCell id="bar"[^>]*><mxGeometry x="40" y="160" width="300" height="40"/);
    assert.match(opened, /<mxCell id="b"[^>]*><mxGeometry x="200" /);
  }
  finally
  {
    await noElk.close();
  }
});
