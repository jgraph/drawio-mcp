import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { routeXml } from "../src/libavoid-pass.js";
import { ROUTING_CORE } from "../src/cdn-cache.js";
import { ROUTING_LIMIT, routeXmlInTime } from "../src/libavoid-time-limit.js";

// The routing core in the package, as a server uses it that can't reach
// draw.io's: loaded as a module, after draw.io's failed to load. A path without
// a file fails like the network does, but at once and past the cache.

ROUTING_CORE.url = fileURLToPath(new URL("no-file-from-the-cdn.js", import.meta.url));

// 51 lines that @drawio/mcp 1.15.5 routed and saved with the core in its
// package. That core had no limit of 50 lines for its last step: e26 runs
// through a shape, and through fewer when it is routed with today's
const FILE = readFileSync(new URL("fixtures/routed-offline.drawio", import.meta.url), "utf-8");

function lineOf(xml, id)
{
  return new RegExp('<mxCell id="' + id + '"[\\s\\S]*?</mxCell>').exec(xml)[0];
}

// The limit of each routing that `run` starts
async function limitsOf(run)
{
  await routeXml('<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>'); // loads the core

  const Routing = globalThis.AvoidRouting;
  const computeRoutes = Routing.computeRoutes;
  const limits = [];

  Routing.computeRoutes = function()
  {
    limits.push(Routing.maxUnifyingEdges);

    return computeRoutes.apply(this, arguments);
  };

  try
  {
    await run();
  }
  finally
  {
    Routing.computeRoutes = computeRoutes;
  }

  assert.equal(Routing.maxUnifyingEdges, 50, "the limit is back");

  return limits;
}

test("a file with more than 50 lines that was routed without the CDN keeps them when it is routed again", async function()
{
  assert.equal(FILE.match(/edge="1"/g).length, 51);
  assert.equal(await routeXml(FILE), FILE);
});

test("only a page with a line that would move is routed without the limit", async function()
{
  const first = FILE.replace(/libavoidRouting=1;/g, "").replace(/<Array as="points">.*?<\/Array>/g, "");

  assert.doesNotMatch(first, /libavoidRouting|<mxPoint/);
  assert.deepEqual(await limitsOf(async function()
  {
    assert.match(await routeXml(first), /libavoidRouting=1/);
  }), [50], "a new diagram");
  assert.deepEqual(await limitsOf(function() { return routeXml(FILE); }), [50, Infinity], "one that was routed before");

  // One line less, and there is no limit to lift
  const fewer = FILE.replace(lineOf(FILE, "e0"), "");

  assert.equal(fewer.match(/edge="1"/g).length, 50);
  assert.deepEqual(await limitsOf(function() { return routeXml(fewer); }), [50]);
});

test("a line that a shape was put in the way of is routed anew", async function()
{
  // Across the long piece at the bottom of e26, which runs through no shape there
  const wall = '<mxCell id="wall" value="" style="html=1;" vertex="1" parent="1"><mxGeometry x="100" y="640" width="60" height="80" as="geometry"/></mxCell>';
  const routed = await routeXml(FILE.replace("</root>", wall + "</root>"));

  assert.notEqual(lineOf(routed, "e26"), lineOf(FILE, "e26"));
  assert.match(lineOf(routed, "e26"), /libavoidRouting=1;.*<mxPoint/);
  // Far from it, and through no shape
  assert.equal(lineOf(routed, "e0"), lineOf(FILE, "e0"));
});

function box(id, x, y, width, height)
{
  return '<mxCell id="' + id + '" value="" style="html=1;" vertex="1" parent="1"><mxGeometry x="' + x + '" y="' + y +
    '" width="' + width + '" height="' + height + '" as="geometry"/></mxCell>';
}

// A page of 10 x 10 shapes that are all connected, routed and then edited: a
// shape in the way of some lines, and a new line. Without the limit it takes
// minutes
async function editedPage()
{
  let cells = '<mxCell id="0"/><mxCell id="1" parent="0"/>';

  for (let i = 0; i < 10; i++)
  {
    cells += box("s" + i, 0, i * 100, 100, 40) + box("t" + i, 600, i * 100, 100, 40);
  }

  for (let i = 0; i < 100; i++)
  {
    cells += '<mxCell id="e' + i + '" value="" style="html=1;" edge="1" parent="1" source="s' + Math.floor(i / 10) +
      '" target="t' + (i % 10) + '"><mxGeometry relative="1" as="geometry"/></mxCell>';
  }

  const file = await routeXml("<mxGraphModel><root>" + cells + "</root></mxGraphModel>");

  assert.equal(file.match(/libavoidRouting=1/g).length, 100);

  return file.replace("</root>", box("wall", 280, 300, 60, 80) +
    '<mxCell id="new" value="" style="html=1;" edge="1" parent="1" source="s0" target="wall"><mxGeometry relative="1" as="geometry"/></mxCell></root>');
}

// Routes with 5 s, too few for the step without the limit on that page
async function routeInShortTime(xml)
{
  const ms = ROUTING_LIMIT.ms;

  ROUTING_LIMIT.ms = 5000;

  try
  {
    return await routeXmlInTime(xml);
  }
  finally
  {
    ROUTING_LIMIT.ms = ms;
  }
}

test("a large page that was routed before and edited is routed, also where the step without the limit takes too long", async function()
{
  const result = await routeInShortTime(await editedPage());

  assert.equal(result.failed, null);
  assert.match(lineOf(result.xml, "new"), /libavoidRouting=1;.*<mxPoint/);

  // The next one has a new thread
  const next = await routeInShortTime(FILE);

  assert.equal(next.failed, null);
  assert.equal(next.xml, FILE);
});

test("where the time is up before it is known whether a saved line stays, it stays, on every page", async function()
{
  // Beside the others a line that lies 3 px off its connection points, as where
  // the router spread the lines that share one, and one that ends beside its
  // shape, which no route can keep
  function saved(id, target, y, style)
  {
    return '<mxCell id="' + id + '" value="" style="' + style + 'edgeStyle=orthogonalEdgeStyle;rounded=0;libavoidRouting=1;orthogonalLoop=1;jettySize=auto;html=1;" ' +
      'edge="1" parent="1" source="a" target="' + target + '"><mxGeometry relative="1" as="geometry"><Array as="points">' +
      '<mxPoint x="200" y="' + y + '"/><mxPoint x="400" y="' + y + '"/></Array></mxGeometry></mxCell>';
  }

  const edited = (await editedPage()).replace("</root>", box("a", 0, 1200, 100, 40) + box("b", 600, 1200, 100, 40) +
    saved("off", "b", 1223, "exitX=1;exitY=0.5;entryX=0;entryY=0.5;") + saved("beside", "b", 1300, "") + "</root>");
  const page = /<mxGraphModel[\s\S]*<\/mxGraphModel>/;
  const first = page.exec(FILE)[0];
  const file = '<mxfile><diagram id="one" name="One">' + first + '</diagram><diagram id="two" name="Two">' + edited + "</diagram></mxfile>";
  const result = await routeInShortTime(file);
  const pages = result.xml.split("</diagram>");

  assert.equal(result.failed, null);
  assert.equal(page.exec(pages[0])[0], first, "the page that wasn't touched");

  // On the page that took too long only what can't stay is routed
  const changed = edited.match(/<mxCell id="[^"]*"/g).map(function(start)
  {
    return start.slice(12, -1);
  }).filter(function(id)
  {
    return lineOf(pages[1], id) !== lineOf(edited, id);
  });

  assert.deepEqual(changed, ["new", "beside"]);
});
