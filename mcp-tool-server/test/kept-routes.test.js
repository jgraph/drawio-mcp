import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { routeXml } from "../src/libavoid-pass.js";
import { ROUTING_CORE } from "../src/cdn-cache.js";
import { createKeptRoutes } from "../../shared/kept-routes.js";

// Lines that were routed before (shared/kept-routes.js). That whole diagrams
// keep them is in existing-diagrams.test.js; here is where a line stays and
// where it doesn't.

ROUTING_CORE.url = fileURLToPath(new URL("../vendor/libavoid/libavoid-routing.js", import.meta.url));

const kept = createKeptRoutes();

const SHAPES = [{ id: "a", x: 0, y: 0, w: 100, h: 60 }, { id: "b", x: 300, y: 200, w: 100, h: 60 },
  { id: "wall", x: 180, y: 0, w: 40, h: 100 }];

function keeps(line, more, routes)
{
  const edge = Object.assign({ id: "e", source: "a", target: "b", sourceConstraint: null, targetConstraint: null,
    line: line }, more);

  return kept.keep(SHAPES, [edge], routes).e === true;
}

test("only the last libavoidRouting of a style counts, as in draw.io", function()
{
  assert.equal(kept.wasRouted("html=1;libavoidRouting=1;"), true);
  assert.equal(kept.wasRouted("libavoidRouting=0;libavoidRouting=1"), true);
  assert.equal(kept.wasRouted("libavoidRouting=1;libavoidRouting=0"), false);

  for (const style of ["", "html=1", "xlibavoidRouting=1", "libavoidRouting", "libavoidRouting=2", null, undefined, 1, {}])
  {
    assert.equal(kept.wasRouted(style), false, String(style));
  }
});

test("a line stays where it fits its shapes", function()
{
  assert.equal(keeps([{ x: 50, y: 230 }]), true, "down, then right");
  assert.equal(keeps([{ x: 150, y: 30 }, { x: 150, y: 230 }]), true);
  assert.equal(keeps(null), false, "an edge that was never routed");
  assert.equal(keeps([{ x: 50, y: 120 }, { x: 250, y: 230 }]), false, "a slanted piece");
  assert.equal(keeps([{ x: 150, y: 90 }, { x: 150, y: 230 }]), false, "an end beside its shape");
  assert.equal(keeps([{ x: 350, y: 30 }]), false, "through the wall");
  assert.equal(keeps([]), false, "no straight line from a to b");
  assert.equal(keeps([{ x: 50, y: 230 }], { sourceConstraint: { x: 0.5, y: 1 }, targetConstraint: { x: 0, y: 0.5 } }), true);
  assert.equal(keeps([{ x: 50, y: 230 }], { sourceConstraint: { x: 0.2, y: 1 } }), false, "away from its connection point");
});

test("a line through a shape stays only where a new one runs through as many", function()
{
  assert.equal(keeps([{ x: 350, y: 30 }], {}, { e: [{ x: 50, y: 230 }] }), false);
  assert.equal(keeps([{ x: 350, y: 30 }], {}, { e: [{ x: 200, y: 30 }, { x: 200, y: 230 }] }), true);
  assert.equal(keeps([{ x: 350, y: 30 }], {}, {}), true, "no new route");
});

test("points and ids that aren't what they should be keep nothing and throw nothing", function()
{
  for (const p of [{ x: NaN, y: 30 }, { x: Infinity, y: 30 }, { x: 50, y: -Infinity }, {}, { x: undefined, y: 230 }])
  {
    assert.equal(keeps([p]), false, JSON.stringify(p));
  }

  const odd = kept.keep([{ id: "__proto__", x: 0, y: 0, w: 100, h: 60 }, SHAPES[1]],
    [{ id: "constructor", source: "__proto__", target: "b", line: [{ x: 50, y: 230 }] },
      { id: "toString", source: "hasOwnProperty", target: "b", line: [{ x: 50, y: 230 }] }]);

  assert.deepEqual(Object.keys(odd), ["constructor"]);
  assert.equal({}.x, undefined);
});

test("the factory refers to nothing outside itself, as the viewer gets it as text", function()
{
  const text = createKeptRoutes.toString();
  const own = new Function("return (" + text + ")();")();

  assert.deepEqual(Object.assign({}, own.keep(SHAPES, [{ id: "e", source: "a", target: "b", line: [{ x: 50, y: 230 }] }])), { e: true });
  assert.ok(!/<\/script/i.test(text));
});

function shape(id, x, y)
{
  return '<mxCell id="' + id + '" value="' + id + '" vertex="1" parent="1"><mxGeometry x="' + x + '" y="' + y +
    '" width="100" height="60" as="geometry"/></mxCell>';
}

function edge(id, source, target, style)
{
  return '<mxCell id="' + id + '" edge="1" parent="1" source="' + source + '" target="' + target + '" style="' + style +
    '"><mxGeometry relative="1" as="geometry"/></mxCell>';
}

function page(cells)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells + "</root></mxGraphModel>";
}

function cell(xml, id)
{
  return new RegExp('<mxCell id="' + id + '"[\\s\\S]*?</mxCell>').exec(xml)[0];
}

test("a line whose shape moved is routed again, the others stay to the byte", async function()
{
  const drawn = await routeXml(page(shape("a", 0, 0) + shape("b", 300, 200) + shape("c", 0, 400) + shape("d", 300, 600) +
    edge("e", "a", "b", "edgeStyle=orthogonalEdgeStyle;") + edge("f", "c", "d", "edgeStyle=orthogonalEdgeStyle;")));

  assert.match(cell(drawn, "e"), /libavoidRouting=1/);
  assert.equal(await routeXml(drawn), drawn);

  const after = await routeXml(drawn.replace('x="300" y="200"', 'x="400" y="290"'));

  assert.notEqual(cell(after, "e"), cell(drawn, "e"));
  assert.equal(cell(after, "f"), cell(drawn, "f"));
});

test("a line added to a routed page gets its route and moves no other", async function()
{
  const drawn = await routeXml(page(shape("a", 0, 0) + shape("b", 300, 200) + edge("e", "a", "b", "edgeStyle=orthogonalEdgeStyle;")));
  const after = await routeXml(drawn.replace("</root>", shape("c", 0, 400) +
    edge("n", "b", "c", "edgeStyle=orthogonalEdgeStyle;edgeVersion=1;") + "</root>"));

  assert.equal(cell(after, "e"), cell(drawn, "e"));
  assert.match(cell(after, "n"), /libavoidRouting=1/);
});

test("thousands of routed lines are looked through within seconds", function()
{
  const shapes = [], edges = [];

  for (let i = 0; i < 4000; i++)
  {
    shapes.push({ id: "s" + i, x: (i % 60) * 200, y: Math.floor(i / 60) * 120, w: 100, h: 60 });

    if (i % 60 > 0)
    {
      edges.push({ id: "e" + i, source: "s" + (i - 1), target: "s" + i, line: [] });
    }
  }

  const start = Date.now();

  assert.equal(Object.keys(kept.keep(shapes, edges)).length, edges.length);
  assert.ok(Date.now() - start < 5000, (Date.now() - start) + " ms");
});
