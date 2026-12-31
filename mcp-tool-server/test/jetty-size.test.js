import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeRoomForArrows } from "../../shared/edge-end-room.js";
import { createEdgeVersions } from "../../shared/edge-version.js";
import { routeXml } from "../src/libavoid-pass.js";
import { drawn } from "./fixtures/drawn.js";

// draw.io's own `jettySize` puts a line further out where it turns back at its
// shape. Where it can do the job, it is all the servers write (the first
// test); the other tests hold the places where it can't, so that the room there
// comes from moved waypoints and routes and is asked for with edgeVersion=v3.
// draw.io's own router is measured in mcp-app-server/test/jetty-size-browser.test.js.

const versions = createEdgeVersions();
const fixture = JSON.parse(readFileSync(new URL("fixtures/existing-diagrams.json", import.meta.url), "utf-8"));

const FIXED = "exitX=0;exitY=0.5;entryX=0;entryY=0.5;";
const ORTHOGONAL = /edgeStyle=orthogonalEdgeStyle;/g;

function vertex(id, x, y, w, h)
{
  return '<mxCell id="' + id + '" value="' + id + '" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="' + x +
    '" y="' + y + '" width="' + w + '" height="' + h + '" as="geometry"/></mxCell>';
}

// A loop back up beside a column of shapes, whose left side is at x = 100
function loop(style, points, others)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + vertex("top", 100, 120, 160, 60) +
    vertex("middle", 100, 260, 160, 60) + vertex("low", 100, 400, 160, 90) + (others || "") +
    '<mxCell id="back" style="edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;' + style + '" edge="1" parent="1" source="low" target="top">' +
    '<mxGeometry relative="1" as="geometry">' + (points == null ? "" : '<Array as="points">' + points.map(function(p)
    {
      return '<mxPoint x="' + p[0] + '" y="' + p[1] + '"/>';
    }).join("") + "</Array>") + "</mxGeometry></mxCell></root></mxGraphModel>";
}

function backOf(xml)
{
  return /<mxCell id="back"[\s\S]*?<\/mxCell>/.exec(xml)[0];
}

function jettyOf(xml)
{
  const m = /(?:^|;)jettySize=([^;]*)/.exec(/style="([^"]*)"/.exec(backOf(xml))[1]);

  return (m != null) ? m[1] : null;
}

// How far beside the column the loop runs, on the side it takes
function out(xml)
{
  const xs = Array.from(backOf(xml).matchAll(/<mxPoint x="([^"]*)"/g), function(m) { return parseFloat(m[1]); });

  assert.ok(xs.length >= 2, "goes around: " + xs);

  return Math.max(100 - Math.min.apply(null, xs), Math.max.apply(null, xs) - 260);
}

async function routed(style, points, others)
{
  return out(await routeXml(makeRoomForArrows(loop(style, points, others)).xml));
}

test("a loop from fixed points gets draw.io's own jettySize and nothing else", async function()
{
  const before = loop(FIXED + "edgeVersion=v3;");
  const after = makeRoomForArrows(before).xml;

  assert.equal(after, before.replace("edgeVersion=v3;", "edgeVersion=v3;jettySize=24;"));

  // which does it alone from there on: in libavoid too, and in the file
  const file = versions.take(after).xml;

  assert.equal(file, loop(FIXED + "jettySize=24;"));
  assert.equal(out(await routeXml(file)), 24);
  assert.equal(out(await routeXml(after)), 24);
  assert.equal(await routed(FIXED), 20, "as it was without");
});

test("the arrows' room brings no key of our own into a style", function()
{
  const names = function(style)
  {
    return style.split(";").map(function(entry) { return entry.split("=")[0]; }).filter(Boolean);
  };
  let written = 0;

  for (const d of fixture.diagrams)
  {
    const before = d.xml.replace(ORTHOGONAL, "$&edgeVersion=v3;");
    const styles = Array.from(before.matchAll(/ style="([^"]*)"/g), function(m) { return names(m[1]); });

    Array.from(makeRoomForArrows(before).xml.matchAll(/ style="([^"]*)"/g)).forEach(function(m, i)
    {
      const added = names(m[1]).filter(function(name) { return !styles[i].includes(name); });

      assert.ok(added.length === 0 || added.join() === "jettySize", d.name + ": " + added);
      written += added.length;
    });
  }

  assert.ok(written >= 5, written + " edges with a jettySize");
});

test("libavoid doesn't read a jettySize at an open end, so the room there needs the version", async function()
{
  const today = await routed("");

  assert.ok(today < 24, today + " px");
  assert.equal(await routed("jettySize=24;"), today, "a jettySize changes nothing");
  assert.equal(await routed("edgeVersion=v3;"), 24);
});

test("a jettySize doesn't move waypoints, so the room there needs the version", function()
{
  const points = [[82, 445], [82, 150]];

  assert.equal(out(makeRoomForArrows(loop(FIXED + "jettySize=24;", points)).xml), 18);
  assert.equal(out(makeRoomForArrows(loop(FIXED + "edgeVersion=v3;", points)).xml), 24);
});

test("one jettySize for all is wrong in a narrow gap and for a large arrowhead", function()
{
  function written(style, others)
  {
    return jettyOf(makeRoomForArrows(loop(FIXED + "edgeVersion=v3;" + style, null, others)).xml);
  }

  // The gap to the shape on the left: 24 px out would be on it or at its side
  assert.equal(written("", vertex("next", 0, 240, 60, 100)), "24", "a gap of 40 px");
  assert.equal(written("", vertex("next", 0, 240, 72, 100)), "14", "a gap of 28 px, in its middle");
  assert.equal(written("", vertex("next", 0, 240, 80, 100)), null, "a gap of 20 px, where 10 px are its middle already");

  // An arrowhead of 16 px and the corner behind it end only there
  assert.equal(written("endArrow=block;endSize=14;strokeWidth=2;"), "42");
});

test("a larger jettySize moves lines of existing diagrams, so only new edges get one", async function()
{
  const own = function(lines)
  {
    return lines.map(function(line)
    {
      return line.split(/[; ]/).filter(function(entry) { return !/^jettySize=/.test(entry); }).join(" ");
    });
  };
  let moved = 0;

  for (const d of fixture.diagrams)
  {
    assert.equal(makeRoomForArrows(d.xml).xml, d.xml, "nothing is written into " + d.name);

    const before = own(drawn(await routeXml(d.xml)));
    const after = own(drawn(await routeXml(d.xml.replace(ORTHOGONAL, "$&jettySize=24;"))));

    moved += (before.join() !== after.join()) ? 1 : 0;
  }

  assert.ok(moved >= 15, "with it on every edge " + moved + " of " + fixture.diagrams.length + " diagrams change");
});
