import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { routeXml } from "../src/libavoid-pass.js";
import { createScene } from "../src/route-scene.js";
import { createRouteChoice } from "../../shared/route-choice.js";
import { ROUTING_CORE } from "../src/cdn-cache.js";
import { transformPages } from "../../shared/mx-xml.js";
import { blockWidth } from "../../shared/semantic/text-width.js";
import { wellFormedError } from "../../shared/xml-check.js";

// The pass routes a page twice, as before and with a connection point of its
// own for every open end, and keeps the second where it is worse in nothing
// (shared/route-choice.js, whose own tests are in the app server). With the
// vendored core, like libavoid-pass.test.js.
ROUTING_CORE.url = fileURLToPath(new URL("../vendor/libavoid/libavoid-routing.js", import.meta.url));

const BOX = "rounded=1;whiteSpace=wrap;html=1;";
// Edges drawn for the rules there are today (shared/edge-version.js): others
// keep the first routing.
const EDGE = "edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;edgeVersion=v3;";

function vertex(id, x, y, w, h, style, label)
{
  return '<mxCell id="' + id + '" value="' + (label ?? id) + '" style="' + (style ?? BOX) + '" vertex="1" parent="1">' +
    '<mxGeometry x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" as="geometry"/></mxCell>';
}

function edge(id, source, target, style, label)
{
  return '<mxCell id="' + id + '" value="' + (label ?? "") + '" style="' + EDGE + (style ?? "") + '" edge="1" parent="1"' +
    (source != null ? ' source="' + source + '"' : "") + (target != null ? ' target="' + target + '"' : "") +
    '><mxGeometry relative="1" as="geometry"/></mxCell>';
}

function model(cells)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells.join("") + "</root></mxGraphModel>";
}

function cellOf(xml, id)
{
  const start = xml.indexOf('<mxCell id="' + id + '"');

  return xml.substring(start, xml.indexOf("</mxCell>", start));
}

// The cells of a graph by id, which the headless model doesn't keep
function cellsOf(graph)
{
  const cells = Object.create(null);

  (function add(cell)
  {
    cells[cell.id] = cell;
    cell.children.forEach(add);
  })(graph.getModel().root);

  return cells;
}

// The waypoints of an edge as [x, y] pairs, none for an edge without
function points(xml, id)
{
  return [...cellOf(xml, id).matchAll(/<mxPoint x="([^"]*)" y="([^"]*)"\s*\/>/g)].map(function(m)
  {
    return [Number(m[1]), Number(m[2])];
  });
}

// A tall box and three on its right, two of them with an edge back
function fan(style, hub)
{
  return model([vertex("hub", 0, 0, 120, 360, hub), vertex("r0", 320, 0, 120, 60), vertex("r1", 320, 150, 120, 60),
    vertex("r2", 320, 300, 120, 60), edge("e0", "hub", "r0", style), edge("e1", "hub", "r1", style),
    edge("e2", "hub", "r2", style), edge("b0", "r0", "hub", "dashed=1;"), edge("b2", "r2", "hub", "dashed=1;")]);
}

test("edges that share a side of a shape leave it at points of their own", async function()
{
  const xml = await routeXml(fan());
  const from = ["e0", "b0", "e1", "b2", "e2"].map(function(id)
  {
    const p = points(xml, id);

    // (a straight line without a waypoint leaves at the middle)
    return (p[id.startsWith("b") ? p.length - 1 : 0] ?? [0, 180])[1];
  });

  assert.equal(new Set(from).size, 5, "five heights at the hub: " + from);
  from.forEach(function(y) { assert.ok(y > 0 && y < 360, "on its right side: " + from); });
  assert.doesNotMatch(xml, /exitX|entryX/, "the ends stay floating");
});

test("two edges between the same two shapes get two straight lines", async function()
{
  const xml = await routeXml(model([vertex("a", 0, 0, 120, 60), vertex("b", 240, 0, 120, 60), edge("ask", "a", "b"),
    edge("answer", "b", "a")]));
  const ask = points(xml, "ask"), answer = points(xml, "answer");

  assert.equal(ask.length, 2, "two waypoints on a straight line");
  assert.equal(answer.length, 2);
  assert.deepEqual([ask[0][1], answer[0][1]], [ask[1][1], answer[1][1]], "both level");
  assert.ok(Math.abs(ask[0][1] - answer[0][1]) >= 10, "apart from each other");
});

test("connection points of the author stay, and so do the ends of a turned shape", async function()
{
  const fixed = await routeXml(fan("exitX=1;exitY=0.25;exitDx=0;exitDy=0;"));

  ["e0", "e1", "e2"].forEach(function(id)
  {
    assert.match(cellOf(fixed, id), /exitX=1;exitY=0\.25;/);
    assert.equal((points(fixed, id)[0] ?? [0, 90])[1], 90, id);
  });

  // A shape turned by a quarter is drawn lying, 360 wide and 120 high, and its
  // points turn with it: its edges leave where it is drawn
  const turned = await routeXml(fan("", BOX + "rotation=90;"));

  assert.doesNotMatch(turned, /exitX|entryX/);
  ["e0", "e2"].forEach(function(id)
  {
    const p = points(turned, id)[0];

    assert.ok((p[0] > -120 && p[0] < 240) || (p[1] > 120 && p[1] < 240), id + " leaves at " + p);
  });
});

test("a page no other points make better keeps its routes", async function()
{
  const xml = await routeXml(model([vertex("a", 0, 0, 100, 60), vertex("wall", 200, -60, 60, 180), vertex("b", 360, 0, 100, 60),
    edge("ab", "a", "b", "exitX=1;exitY=0.5;")]));

  assert.deepEqual(points(xml, "ab"), [[150, 30], [150, 136], [410, 136]]);
});

test("odd ids, sizes, labels and ends are routed or left as written, never broken", async function()
{
  const odd = "&lt;b onclick=&quot;x&quot;&gt;&lt;&lt;&lt;script&gt;&amp;amp;&#10;";
  const xml = model([
    vertex("__proto__", 0, 0, 120, 60, BOX, odd), vertex("constructor", 300, 0, 120, 60, BOX + "fontSize=NaN;"),
    vertex("toString", 300, 200, 120, 60, BOX + "fontSize=1e308;spacingTop=x;"), vertex("flat", 0, 300, 120, 0),
    vertex("nan", "NaN", "x", 120, 60), vertex("far", 1e7, -1e7, 120, 60),
    vertex("lane", 600, 0, 300, 300, "swimlane;horizontal=0;startSize=-5;"),
    vertex("icon", 0, 420, 60, 60, "shape=image;verticalLabelPosition=bottom;verticalAlign=top;labelPerimeter=1;"),
    edge("hasOwnProperty", "__proto__", "constructor", "", odd), edge("valueOf", "constructor", "__proto__", "labelPlacement=auto;", "x"),
    edge("loop", "constructor", "constructor"), edge("open", "__proto__", null), edge("none", null, null),
    edge("thin", "flat", "toString"), edge("away", "toString", "far"), edge("bad", "nan", "constructor"),
    edge("missing", "__proto__", "nobody"), edge("isPrototypeOf", "toString", "constructor", "exitX=NaN;exitY=-3;", odd),
    edge("down", "__proto__", "icon"), edge("up", "icon", "__proto__"), edge("over", "constructor", "lane")]);
  const out = await routeXml(xml);

  assert.equal(wellFormedError(out), null);
  assert.notEqual(out, xml, "what can be routed is");
  assert.doesNotMatch([...out.matchAll(/<mxPoint[^>]*>/g)].join(""), /NaN|Infinity|undefined|null/);
  assert.deepEqual([...out.matchAll(/<mxCell id="([^"]*)"/g)].map(function(m) { return m[1]; }),
    [...xml.matchAll(/<mxCell id="([^"]*)"/g)].map(function(m) { return m[1]; }));
});

test("thousands of shapes and labels of any length stay within seconds", { timeout: 60000 }, async function()
{
  const cells = [];

  for (let i = 0; i < 2000; i++)
  {
    cells.push(vertex("s" + i, (i % 50) * 200, Math.floor(i / 50) * 120, 120, 60));
  }

  for (let i = 0; i < 120; i++)
  {
    cells.push(edge("e" + i, "s" + i * 13, "s" + (i * 13 + 51), "labelPlacement=auto;", "label " + i));
  }

  let start = Date.now();
  await routeXml(model(cells));
  assert.ok(Date.now() - start < 15000, (Date.now() - start) + " ms for 2000 shapes");

  // Labels of tags that never close
  const long = ["&lt;", "&lt;br ", "&amp;a", "x "].map(function(s) { return s.repeat(150000); });

  start = Date.now();
  await routeXml(model([vertex("a", 0, 0, 120, 60, BOX, long[0]), vertex("b", 300, 0, 120, 60, BOX, long[1]),
    edge("ab", "a", "b", "", long[2]), edge("ba", "b", "a", "", long[3])]));
  assert.ok(Date.now() - start < 15000, (Date.now() - start) + " ms for long labels");
});

// Generated pages: shapes on a loose grid with edges between any two
test("generated pages: every edge between two shapes is routed", async function()
{
  const seed = Number(process.env.DRAWIO_FUZZ_SEED) || 20261224;
  const runs = Number(process.env.DRAWIO_FUZZ_RUNS) || 25;

  for (let run = 0; run < runs; run++)
  {
    let state = (seed + run) >>> 0;
    const next = function(n)
    {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor(state / 4294967296 * n);
    };
    const cells = [], ends = [], n = 5 + next(8);

    for (let i = 0; i < n; i++)
    {
      cells.push(vertex("s" + i, (i % 4) * 200 + next(5) * 10, Math.floor(i / 4) * 130 + next(4) * 10, 100 + next(4) * 20,
        50 + next(3) * 10));
    }

    for (let i = 0; i < n + next(n); i++)
    {
      ends.push([next(n), next(n)]);
      cells.push(edge("e" + i, "s" + ends[i][0], "s" + ends[i][1], "", next(3) === 0 ? "label " + i : ""));
    }

    const out = await routeXml(model(cells));

    assert.equal(wellFormedError(out), null, "seed " + (seed + run));
    ends.forEach(function(e, i)
    {
      if (e[0] !== e[1])
      {
        assert.match(cellOf(out, "e" + i), /libavoidRouting=1/, "seed " + (seed + run) + ", e" + i);
      }
    });
  }
});

test("the label of an edge stays on one line with whiteSpace=wrap: it has no width to wrap at", function()
{
  function labelOf(style)
  {
    let graph = null;

    // Run outside of transformPages, which leaves a page whose transform throws as it is
    transformPages(model([vertex("a", 0, 0, 120, 60), vertex("b", 500, 0, 120, 60),
      edge("e", "a", "b", style, "sends request to")]), function(g) { graph = g; });

    const scene = createScene(graph, [{ id: "a", x: 0, y: 0, w: 120, h: 60 }, { id: "b", x: 500, y: 0, w: 120, h: 60 }],
      cellsOf(graph), blockWidth);

    return scene([{ id: "e", source: "a", target: "b" }], { e: [] }).lines[0].labels[0];
  }

  const plain = labelOf(""), wrapped = labelOf("whiteSpace=wrap;");

  assert.ok(Math.abs(plain.h - 13.2) < 0.01, "one row of 11 px text: " + plain.h);
  assert.equal(wrapped.h, plain.h, "as high as without wrap");
  assert.ok(Math.abs(wrapped.w - plain.w) < 1, "as wide as without wrap: " + wrapped.w + " and " + plain.w);
});

test("the scene has the lines the router leaves as they are: loops and connected edges without a route", function()
{
  function lineOf(cell, routes)
  {
    let graph = null;

    transformPages(model([vertex("a", 0, 0, 120, 60), vertex("b", 500, 0, 120, 60), cell]), function(g) { graph = g; });

    const cells = cellsOf(graph), e = cells.e;
    const scene = createScene(graph, [{ id: "a", x: 0, y: 0, w: 120, h: 60 }, { id: "b", x: 500, y: 0, w: 120, h: 60 }],
      cells, blockWidth);

    return scene([{ id: "e", source: e.source.id, target: e.target.id, sourceJetty: 10, targetJetty: 10 }], routes ?? {}).lines[0];
  }

  function withPoints(cell, points)
  {
    return cell.replace('as="geometry"/>', 'as="geometry"><Array as="points">' + points.map(function(p)
    {
      return '<mxPoint x="' + p[0] + '" y="' + p[1] + '"/>';
    }).join("") + "</Array></mxGeometry>");
  }

  function xy(line)
  {
    return line.points.map(function(p) { return [p.x, p.y]; });
  }

  const loop = lineOf(edge("e", "a", "a", "", "again"));

  assert.deepEqual(xy(loop).slice(1, -1), [[140, 20], [140, 40]], "on the right of the shape");
  assert.equal(loop.labels.length, 1);
  assert.ok(loop.labels[0].x < 140 && loop.labels[0].x + loop.labels[0].w > 140, "its label on it");
  assert.deepEqual(xy(lineOf(withPoints(edge("e", "a", "a"), [[60, -40]]))).slice(1, -1), [[50, -40], [70, -40]], "above it");
  assert.deepEqual(xy(lineOf(withPoints(edge("e", "a", "a"), [[60, 30]]))).slice(1, -1), [[140, 20], [140, 40]],
    "a waypoint inside the shape counts for nothing");

  const written = lineOf(withPoints(edge("e", "a", "b", "", "goes around"), [[60, 200], [560, 200]]));

  assert.deepEqual(xy(written), [[60, 60], [60, 200], [560, 200], [560, 60]], "along the waypoints as written");
  assert.equal(written.labels.length, 1);
  assert.deepEqual(xy(lineOf(edge("e", "a", "b"))), [[120, 30], [500, 30]]);
  assert.deepEqual(xy(lineOf(edge("e", "a", "b"), { e: [{ x: 300, y: 30 }, { x: 300, y: 40 }] })).length, 4,
    "an edge with a route has that one line");

  // Points no number says, or in the middle of the shape
  for (const odd of [[["x", "1e999"]], [[60, 30], [61, 31]], [["-0", ""], ["NaN", "5"]]])
  {
    for (const target of ["a", "b"])
    {
      xy(lineOf(withPoints(edge("e", "a", target), odd))).forEach(function(p)
      {
        assert.ok(Number.isFinite(p[0]) && Number.isFinite(p[1]), JSON.stringify(odd) + " to " + target + ": " + p);
      });
    }
  }
});

test("a loop is on the side its style says, as far out as its segment", function()
{
  function bends(style, waypoint)
  {
    let graph = null;
    const cell = edge("e", "a", "a", style);

    transformPages(model([vertex("a", 100, 100, 120, 60), (waypoint == null) ? cell : cell.replace('as="geometry"/>',
      'as="geometry"><Array as="points"><mxPoint x="' + waypoint[0] + '" y="' + waypoint[1] + '"/></Array></mxGeometry>')]),
      function(g) { graph = g; });

    const scene = createScene(graph, [{ id: "a", x: 100, y: 100, w: 120, h: 60 }], cellsOf(graph), blockWidth);

    return scene([{ id: "e", source: "a", target: "a", sourceJetty: 10, targetJetty: 10 }], {}).lines[0].points.slice(1, -1)
      .map(function(p) { return [p.x, p.y]; });
  }

  // mxEdgeStyle.Loop
  assert.deepEqual(bends(""), [[240, 120], [240, 140]]);
  assert.deepEqual(bends("direction=west;segment=20;"), [[260, 110], [260, 150]]);
  assert.deepEqual(bends("direction=east;"), [[80, 120], [80, 140]]);
  assert.deepEqual(bends("direction=north;"), [[150, 80], [170, 80]]);
  assert.deepEqual(bends("direction=south;segment=30;"), [[130, 220], [190, 220]]);
  assert.deepEqual(bends("segment=30;", [160, 60]), [[130, 60], [190, 60]], "above it, at its waypoint");
  assert.deepEqual(bends("segment=30;", [300, 130]), [[300, 100], [300, 160]], "beside it, at its waypoint");

  // a waypoint on the border counts as inside
  for (const waypoint of [[160, 160], [160, 100], [100, 130], [220, 130], [100, 100]])
  {
    assert.deepEqual(bends("direction=north;", waypoint), [[150, 80], [170, 80]], waypoint.join());
  }

  // values that say nothing
  for (const style of ["direction=up;segment=x;", "direction=;segment=1e999;", "direction=__proto__;segment=NaN;"])
  {
    assert.deepEqual(bends(style), [[240, 120], [240, 140]], style);
  }
});

test("a scene too large to measure places no labels", function()
{
  let graph = null, texts = 0;
  const cells = [vertex("a", 0, 0, 120, 60), vertex("b", 500, 0, 120, 60)];

  for (let i = 0; i < 1500; i++)
  {
    cells.push(edge("e" + i, "a", "b", "labelPlacement=auto;", "text"));
  }

  transformPages(model(cells), function(g) { graph = g; });

  const choice = createRouteChoice();
  const scene = createScene(graph, [{ id: "a", x: 0, y: 0, w: 120, h: 60 }, { id: "b", x: 500, y: 0, w: 120, h: 60 }],
    cellsOf(graph), function(text, size, bold)
    {
      texts += (text === "text") ? 1 : 0;

      return blockWidth(text, size, bold);
    }, choice.fits);

  assert.equal(scene([], {}), null);
  assert.equal(texts, 0, "no label was measured or placed");
});

test("a labeled edge of one point costs the other edges of its page nothing", async function()
{
  const cells = [vertex("a", 0, 0, 100, 60), vertex("wall", 200, -60, 60, 180), vertex("b", 360, 0, 100, 60),
    edge("e", "a", "b", "labelPlacement=auto;", "text")];

  for (const label of ["loose", "R&amp;D &lt;b&gt;x&lt;/b&gt;", "x".repeat(5000)])
  {
    for (const as of ["sourcePoint", "targetPoint"])
    {
      const loose = '<mxCell id="p" value="' + label + '" style="' + EDGE + 'labelPlacement=auto;" edge="1" parent="1">' +
        '<mxGeometry relative="1" as="geometry"><mxPoint x="20" y="400" as="' + as + '"/></mxGeometry></mxCell>';
      const xml = await routeXml(model(cells.concat(loose)));

      assert.ok(points(xml, "e").length > 0, as);
      assert.ok(xml.includes(loose), "the edge itself stays as written");
    }
  }
});

// The three edges of the fan get lines of their own where the page gets the
// better one of two routings
test("one labeled edge of one point doesn't keep a page from the better routing, one without a version does", async function()
{
  const page = [vertex("hub", 0, 0, 120, 360), vertex("r0", 320, 0, 120, 60), vertex("r1", 320, 150, 120, 60),
    vertex("r2", 320, 300, 120, 60), edge("e0", "hub", "r0"), edge("e1", "hub", "r1"), edge("e2", "r2", "hub")];
  const loose = function(style)
  {
    return '<mxCell id="p" value="text" style="' + style + '" edge="1" parent="1"><mxGeometry relative="1" as="geometry">' +
      '<mxPoint x="20" y="600" as="sourcePoint"/></mxGeometry></mxCell>';
  };
  const lines = async function(xml)
  {
    const routed = await routeXml(xml);

    return ["e0", "e1", "e2"].map(function(id) { return points(routed, id); });
  };
  const first = await lines(model(page).replaceAll("edgeVersion=v3;", ""));
  const better = await lines(model(page));

  assert.notDeepEqual(better, first, "the two differ, or this shows nothing");
  assert.deepEqual(await lines(model(page.concat(loose(EDGE)))), better);
  assert.deepEqual(await lines(model(page.concat(loose("html=1;")))), first, "an edge that isn't routed itself");

  // What edgeVersion=1 did stays: the other way round in both
  const released = function(style)
  {
    return lines(model(page.concat(style == null ? [] : loose(style))).replaceAll("edgeVersion=v3;", "edgeVersion=1;"));
  };

  assert.deepEqual(await released(), better);
  assert.deepEqual(await released(EDGE), first);
  assert.deepEqual(await released("html=1;"), first);
});

test("edges of one point are not looked at for every label", function()
{
  let graph = null, visits = 0;
  const cells = [vertex("a", 0, 0, 120, 60), vertex("b", 500, 0, 120, 60)];
  const some = Array.prototype.some;

  for (let i = 0; i < 1000; i++)
  {
    cells.push('<mxCell id="p' + i + '" edge="1" parent="1"><mxGeometry relative="1" as="geometry"><mxPoint x="' + i +
      '" y="900" as="sourcePoint"/></mxGeometry></mxCell>');
  }

  for (let i = 0; i < 50; i++)
  {
    cells.push(edge("e" + i, "a", "b", "labelPlacement=auto;", "text"));
  }

  transformPages(model(cells), function(g) { graph = g; });

  const scene = createScene(graph, [{ id: "a", x: 0, y: 0, w: 120, h: 60 }, { id: "b", x: 500, y: 0, w: 120, h: 60 }],
    cellsOf(graph), blockWidth, createRouteChoice().fits);

  Array.prototype.some = function(...args)
  {
    visits += (this.length === 1 && this[0] != null && this[0].y === 900) ? 1 : 0;

    return some.apply(this, args);
  };

  try
  {
    assert.equal(scene([], {}).lines.length, 1050);
  }
  finally
  {
    Array.prototype.some = some;
  }

  assert.equal(visits, 0);
});

test("connection points on a turned shape are measured where they are drawn", async function()
{
  // A box turned by 90 degrees: the middle of its left side is drawn on top,
  // the middle of its bottom on the left. Both edges to b come together there
  // on one line, unless they get points of their own.
  const xml = await routeXml(model([vertex("a", 0, 100, 160, 40, "rotation=90;"), vertex("b", -420, 0, 100, 40),
    vertex("c", -360, 100, 100, 40), edge("e0", "a", "b", "exitX=0;exitY=0.5;exitDx=0;exitDy=0;"),
    edge("e1", "a", "c", "exitX=0.5;exitY=1;exitDx=0;exitDy=0;"),
    edge("e2", "a", "b", "exitX=0.5;exitY=1;exitDx=0;exitDy=0;")]));
  const first = points(xml, "e0"), second = points(xml, "e2");

  assert.ok(first.length > 0 && second.length > 0);
  assert.ok(Math.abs(first[first.length - 1][1] - second[second.length - 1][1]) >= 10,
    "they end apart from each other: " + JSON.stringify([first, second]));
});
