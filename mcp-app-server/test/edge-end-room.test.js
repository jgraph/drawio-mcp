import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../src/shared.js";

// create_diagram moves the lane of a line that turns back at its shape out
// until the arrowhead has room (shared/edge-end-room.js, tested in detail in
// the tool server). How the viewer then draws it is in
// edge-end-room-browser.test.js.

let client;

before(async function()
{
  const server = createServer("", { iconServiceUrl: null, xmlReference: "XML REFERENCE", mermaidReference: "MERMAID REFERENCE" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  client = new Client({ name: "edge-end-room-test", version: "0.0.0" });
  await client.connect(clientTransport);
});

after(async function()
{
  await client.close();
});

function flowchart(points)
{
  function vertex(id, y, h, style)
  {
    return '<mxCell id="' + id + '" value="' + id + '" style="' + style + 'whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
      '<mxGeometry x="100" y="' + y + '" width="160" height="' + h + '" as="geometry"/></mxCell>';
  }

  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + vertex("Choose an apple", 120, 60, "rounded=1;") +
    vertex("Put it in the basket", 260, 60, "rounded=1;") + vertex("Basket full?", 400, 90, "rhombus;") +
    '<mxCell id="no" value="No" style="edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;endArrow=classic;exitX=0;exitY=0.5;' +
    'exitDx=0;exitDy=0;entryX=0;entryY=0.5;entryDx=0;entryDy=0;edgeVersion=v3;" edge="1" parent="1" source="Basket full?" ' +
    'target="Choose an apple"><mxGeometry relative="1" as="geometry">' + points + "</mxGeometry></mxCell></root></mxGraphModel>";
}

const WAYPOINTS = '<Array as="points"><mxPoint x="82" y="445"/><mxPoint x="82" y="150"/></Array>';

async function sent(args)
{
  const result = await client.callTool({ name: "create_diagram", arguments: args });

  assert.ok(!result.isError, JSON.stringify(result.content).slice(0, 300));

  return JSON.parse(result.content[0].text).xml.match(/<mxCell id="no"[\s\S]*?<\/mxCell>/)[0];
}

test("a loop with waypoints 18 px beside the shapes is drawn 24 px beside them", async function()
{
  const edge = await sent({ xml: flowchart(WAYPOINTS) });

  assert.deepEqual(Array.from(edge.matchAll(/<mxPoint x="([^"]*)" y="([^"]*)"/g), function(m) { return [Number(m[1]), Number(m[2])]; }),
    [[76, 445], [76, 150]]);
});

test("a loop without waypoints tells draw.io's router the room, by the size of its arrow", async function()
{
  assert.match(await sent({ xml: flowchart("") }), /[;"]jettySize=24;/);
  assert.match(await sent({ xml: flowchart("").replace("endArrow=classic;", "endArrow=block;endSize=14;strokeWidth=2;") }),
    /[;"]jettySize=42;/);
});

test("where ELK lays the diagram out, the edge stays as it is written", async function()
{
  assert.doesNotMatch(await sent({ xml: flowchart(""), postLayout: "elk" }), /jettySize/);
});

// Three loops one beside the other, as App Server 1.16.4 returned them: its
// result keeps edgeVersion=2, so a model can send it again as it came. The
// inner lane wants more room, which a longer search finds.
test("lanes that were output with edgeVersion=2 stay when the result is sent again", async function()
{
  function vertex(id, x, y, w, h)
  {
    return '<mxCell id="' + id + '" value="" style="html=1;" vertex="1" parent="1"><mxGeometry x="' + x + '" y="' + y +
      '" width="' + w + '" height="' + h + '" as="geometry"/></mxCell>';
  }

  function loop(id, source, x, y, size)
  {
    return '<mxCell id="' + id + '" value="" style="edgeStyle=orthogonalEdgeStyle;html=1;edgeVersion=2;exitX=0;exitY=0.5;entryX=0;entryY=0.5;endSize=' +
      size + ';" edge="1" parent="1" source="' + source + '" target="top"><mxGeometry relative="1" as="geometry"><Array as="points">' +
      '<mxPoint x="' + x + '" y="' + y + '"/><mxPoint x="' + x + '" y="0"/></Array></mxGeometry></mxCell>';
  }

  const output = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + vertex("top", 100, -20, 160, 40) +
    vertex("a", 100, 180, 160, 40) + vertex("b", 100, 250, 160, 40) + vertex("c", 100, 320, 160, 40) +
    vertex("s1", 35, 235, 35, 10) + vertex("s2", -40, 305, 55, 10) +
    loop("inner", "a", 79, 200, 40) + loop("middle", "b", 65, 270, 6) + loop("outer", "c", 10, 340, 6) + "</root></mxGraphModel>";

  async function lanes(xml)
  {
    const result = await client.callTool({ name: "create_diagram", arguments: { xml: xml } });
    const points = JSON.parse(result.content[0].text).xml.matchAll(/<mxPoint x="([^"]*)" y="0"/g);

    return Array.from(points, function(m) { return Number(m[1]); });
  }

  assert.deepEqual(await lanes(output), [79, 65, 10]);

  // That release read a higher number as 2, so a result that has one stays too
  for (const number of ["3", "4", "03", "99"])
  {
    assert.deepEqual(await lanes(output.replaceAll("edgeVersion=2;", "edgeVersion=" + number + ";")), [79, 65, 10], "edgeVersion=" + number);
  }

  // Drawn today, the inner one finds its way
  assert.deepEqual(await lanes(output.replaceAll("edgeVersion=2;", "edgeVersion=v3;")), [38, 24, 10]);
});
