import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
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

test("a saved line that no routing draws doesn't have the page routed without the limit", async function()
{
  // Only one line of the page is a saved one: as it was, or with a waypoint
  // more, off both axes
  const lines = FILE.match(/<mxCell id="e\d+"[\s\S]*?<\/mxCell>/g);
  const saved = lineOf(FILE, "e26");
  const page = lines.reduce(function(xml, line)
  {
    return (line === saved) ? xml : xml.replace(line,
      line.replace("libavoidRouting=1;", "").replace(/<Array as="points">.*?<\/Array>/, ""));
  }, FILE);
  const wall = '<mxCell id="wall" value="" style="html=1;" vertex="1" parent="1"><mxGeometry x="100" y="640" width="60" height="80" as="geometry"/></mxCell>';
  const slanted = page.replace(saved, saved.replace(/<mxPoint x="([^"]*)" y="([^"]*)"\s*\/>/, function(all, x, y)
  {
    return all + '<mxPoint x="' + (Number(x) + 40) + '" y="' + (Number(y) + 30) + '"/>';
  }));

  assert.equal(page.match(/libavoidRouting=1/g).length, 1);
  assert.notEqual(slanted, page);
  assert.deepEqual(await limitsOf(function() { return routeXml(page.replace("</root>", wall + "</root>")); }), [50, Infinity], "one in the way of a shape");

  let routed = null;

  assert.deepEqual(await limitsOf(async function() { routed = await routeXml(slanted); }), [50]);
  assert.notEqual(lineOf(routed, "e26"), lineOf(slanted, "e26"), "the line is routed again");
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
  assert.equal(result.partial, "it took longer than 5 s");
  assert.match(lineOf(result.xml, "new"), /libavoidRouting=1;.*<mxPoint/);

  // The next one has a new thread
  const next = await routeInShortTime(FILE);

  assert.equal(next.failed, null);
  assert.equal(next.partial, null);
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

// Whether a line of editedPage() from one column to the other runs through its
// wall (box("wall", 280, 300, 60, 80))
function throughWall(xml, id)
{
  const points = [...lineOf(xml, id).matchAll(/<mxPoint x="([^"]+)" y="([^"]+)"/g)].map(function(m)
  {
    return { x: Number(m[1]), y: Number(m[2]) };
  });

  if (points.length === 0) return false;

  points.unshift({ x: 100, y: points[0].y });
  points.push({ x: 600, y: points[points.length - 1].y });

  return points.slice(1).some(function(b, i)
  {
    const a = points[i];

    return Math.max(a.x, b.x) > 280 && Math.min(a.x, b.x) < 340 && Math.max(a.y, b.y) > 300 && Math.min(a.y, b.y) < 380;
  });
}

test("the answer says that saved lines may run through a shape where the time is up before the step that tells", async function(t)
{
  const dir = mkdtempSync(join(tmpdir(), "drawio-packaged-core-"));
  const setup = "import { ROUTING_CORE } from " + JSON.stringify(new URL("../src/cdn-cache.js", import.meta.url).href) + ";" +
    "import { ROUTING_LIMIT } from " + JSON.stringify(new URL("../src/libavoid-time-limit.js", import.meta.url).href) + ";" +
    "ROUTING_CORE.url = " + JSON.stringify(ROUTING_CORE.url) + "; ROUTING_LIMIT.ms = 5000;";
  const client = new Client({ name: "packaged-core-test", version: "0.0.0" });

  t.after(async function()
  {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport(
  {
    command: process.execPath,
    args: ["--import", "data:text/javascript," + encodeURIComponent(setup), fileURLToPath(new URL("../src/index.js", import.meta.url))],
    env: Object.assign({}, process.env, { DRAWIO_BROWSER: "off" }),
    stderr: "pipe",
  }));

  async function save(name, content)
  {
    const path = join(dir, name);
    const result = await client.callTool({ name: "create_drawio_file",
      arguments: { path: path, content: content, routing: "libavoid" } }, undefined, { timeout: 30000 });

    assert.ok(!result.isError, JSON.stringify(result.content));

    return { said: JSON.stringify(result.content), xml: readFileSync(path, "utf-8") };
  }

  const NOTE = /NOTE: the last step of the libavoid routing did not finish \(it took longer than 5 s\)/;
  const edited = await editedPage();
  const first = await save("edited.drawio", edited);
  const through = Array.from({ length: 100 }, function(_, i) { return "e" + i; }).filter(function(id)
  {
    return throughWall(first.xml, id);
  });

  assert.ok(through.length > 0, "saved lines stay where the new shape is");
  assert.match(first.said, NOTE);

  // Without the mark of a routed line, as the note says, such a line is routed
  // around the shape
  const line = lineOf(edited, through[0]);
  const second = await save("again.drawio", edited.replace(line, line.replace("libavoidRouting=1;", "")));

  assert.equal(throughWall(second.xml, through[0]), false, through[0]);
  assert.match(lineOf(second.xml, through[0]), /libavoidRouting=1;.*<mxPoint/);

  // Nothing to say where the step has run or isn't needed
  assert.doesNotMatch((await save("whole.drawio", FILE)).said, /did not finish/);
});
