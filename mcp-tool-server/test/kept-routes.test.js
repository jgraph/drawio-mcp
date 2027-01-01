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

// As @drawio/mcp 1.15.5 and app server 1.16.3 did: a saved diagram has nothing
// that says which release drew it, so keeping such a line would change it
test("a line with its first or last waypoint on the border of its shape is routed again", function()
{
  assert.equal(keeps([{ x: 100, y: 30 }, { x: 150, y: 30 }, { x: 150, y: 230 }]), false, "away from the shape");
  assert.equal(keeps([{ x: 150, y: 30 }, { x: 150, y: 230 }, { x: 300, y: 230 }]), false, "at its end");
  assert.equal(keeps([{ x: 50, y: 60 }, { x: 50, y: 230 }]), false);
  assert.equal(keeps([{ x: 100, y: 30 }, { x: 100, y: 230 }]), false, "along the side");
  assert.equal(keeps([{ x: 150, y: 30 }, { x: 150, y: 230 }]), true, "any other line stays");
});

test("a saved file with such a line gets the route the release gave it", async function()
{
  const saved = page(shape("a", 0, 0) + shape("b", 300, 200) +
    '<mxCell id="e" style="edgeStyle=orthogonalEdgeStyle;libavoidRouting=1;" edge="1" parent="1" source="a" target="b">' +
    '<mxGeometry relative="1" as="geometry"><Array as="points"><mxPoint x="100" y="30"/><mxPoint x="150" y="30"/>' +
    '<mxPoint x="150" y="230"/></Array></mxGeometry></mxCell>');
  const fresh = page(shape("a", 0, 0) + shape("b", 300, 200) + edge("e", "a", "b", "edgeStyle=orthogonalEdgeStyle;"));

  assert.deepEqual(waypoints(await routeXml(saved), "e"), waypoints(await routeXml(fresh), "e"));
});

test("a line through a shape stays only where a new one runs through as many", function()
{
  assert.equal(keeps([{ x: 350, y: 30 }], {}, { e: [{ x: 50, y: 230 }] }), false);
  assert.equal(keeps([{ x: 350, y: 30 }], {}, { e: [{ x: 200, y: 30 }, { x: 200, y: 230 }] }), true);
  assert.equal(keeps([{ x: 350, y: 30 }], {}, {}), true, "no new route");
});

// A shape was moved, so that the old line no longer meets it, and the new route
// can't be measured either
test("a line that doesn't fit its shapes never stays, also where the new one can't be measured", function()
{
  const boxes = [{ id: "a", x: 0, y: 0, w: 100, h: 60 }, { id: "b", x: 50, y: 30, w: 100, h: 60 }];
  const edge = { id: "e", source: "a", target: "b", sourceConstraint: null, targetConstraint: null,
    line: [{ x: 300, y: 300 }, { x: 420, y: 310 }] };

  assert.deepEqual(Object.keys(kept.keep(boxes, [edge], { e: [] })), [], "overlapping shapes");
  assert.deepEqual(Object.keys(kept.keep(boxes, [edge], {})), [], "no new route");
});

test("a line between a container and a shape in it stays while it fits both", function()
{
  const boxes = [{ id: "box", x: 0, y: 0, w: 400, h: 300 }, { id: "in", x: 200, y: 100, w: 100, h: 60 }];
  const edge = { id: "e", source: "box", target: "in", sourceConstraint: null, targetConstraint: null,
    line: [{ x: 40, y: 130 }] };
  const routes = { e: [{ x: 60, y: 130 }] };

  assert.deepEqual(Object.keys(kept.keep(boxes, [edge], routes)), ["e"]);
  boxes[1].y = 200;
  assert.deepEqual(Object.keys(kept.keep(boxes, [edge], routes)), [], "the shape was moved");
});

// Two edges at one connection point: the viewer's router spreads them off it
test("a line a few pixels off its connection point stays only where a new one is off it as well", function()
{
  const pins = { sourceConstraint: { x: 1, y: 0.5 }, targetConstraint: { x: 0, y: 0.5 } };
  const at = function(y) { return [{ x: 150, y: y }, { x: 150, y: 230 }]; };

  assert.equal(keeps(at(30), pins), true);
  assert.equal(keeps(at(37), pins), false, "nothing to compare with");
  assert.equal(keeps(at(37), pins, { e: at(37) }), true);
  assert.equal(keeps(at(37), pins, { e: at(23) }), true);
  assert.equal(keeps(at(37), pins, { e: at(30) }), false, "the shape was moved");
  assert.equal(keeps(at(55), pins, { e: at(37) }), false, "the shape was moved further");
});

test("a line may stay by some routing where it runs at right angles from shape to shape", function()
{
  const pins = { sourceConstraint: { x: 1, y: 0.5 }, targetConstraint: { x: 0, y: 0.5 } };

  function may(line, more)
  {
    return kept.mayStay(SHAPES, [Object.assign({ id: "e", source: "a", target: "b", sourceConstraint: null,
      targetConstraint: null, line: line }, more)]).e === true;
  }

  assert.equal(may([{ x: 50, y: 230 }]), true, "fits");
  assert.equal(may([{ x: 350, y: 30 }]), true, "through a shape");
  assert.equal(may([{ x: 150, y: 37 }, { x: 150, y: 230 }], pins), true, "off its connection point");
  assert.equal(may([{ x: 150, y: 90 }, { x: 150, y: 230 }]), false, "beside its shape");
  assert.equal(may([{ x: 150, y: 30 }, { x: 160, y: 230 }]), false, "slanted");
  assert.equal(may([{ x: NaN, y: 230 }]), false, "no number");
  assert.equal(may(null), false, "never routed");
  assert.equal(may([{ x: 50, y: 230 }], { source: "gone" }), false, "no shape");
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
    edge("n", "b", "c", "edgeStyle=orthogonalEdgeStyle;edgeVersion=v3;") + "</root>"));

  assert.equal(cell(after, "e"), cell(drawn, "e"));
  assert.match(cell(after, "n"), /libavoidRouting=1/);
});

// The waypoints of an edge, as written
function waypoints(xml, id)
{
  return Array.from(cell(xml, id).matchAll(/<mxPoint x="([^"]*)" y="([^"]*)"/g), function(m)
  {
    return { x: Number(m[1]), y: Number(m[2]) };
  });
}

test("a line added to a routed page keeps its distance to the lines that stay", async function()
{
  const drawn = await routeXml(page(shape("a", 200, 0) + shape("b", 440, 130) + shape("c", 430, 0) + shape("d", 220, 270) + shape("g", 240, 140) +
    edge("e", "b", "a", "edgeStyle=orthogonalEdgeStyle;")));
  const after = await routeXml(drawn.replace("</root>",
    edge("n", "d", "c", "edgeStyle=orthogonalEdgeStyle;edgeVersion=v3;") + "</root>"));
  const old = waypoints(after, "e"), added = waypoints(after, "n");

  assert.equal(cell(after, "e"), cell(drawn, "e"));
  assert.equal(old.length, 2);
  assert.equal(added.length, 2);
  // Both run up the gap between the two columns, side by side
  assert.equal(old[0].x, old[1].x);
  assert.equal(added[0].x, added[1].x);
  assert.ok(Math.abs(old[0].x - added[0].x) >= 10, "at x = " + old[0].x + " and " + added[0].x);
  assert.ok(added[0].x > 320 && added[0].x < 430, "still in the gap");
});

test("a line moved off a kept one still starts and ends where it did inside its shape", function()
{
  const shapes = [{ id: "box", x: 0, y: 0, w: 400, h: 300 }, { id: "in", x: 250, y: 180, w: 100, h: 60 },
    { id: "l", x: -100, y: 0, w: 60, h: 300 }, { id: "r", x: 500, y: 0, w: 60, h: 300 },
    { id: "t", x: 250, y: -100, w: 100, h: 60 }, { id: "u", x: 250, y: 400, w: 100, h: 60 }];

  // The waypoints of a line from the box to the shape in it, beside a kept one
  function moved(route, source, target, line, back)
  {
    const edges = [{ id: "old", source: source, target: target, line: line },
      { id: "new", source: back ? "in" : "box", target: back ? "box" : "in", line: null }];
    const routes = { old: line, new: back ? route.slice().reverse() : route };
    const out = kept.apart(shapes, edges, routes, { old: true }).new;

    return back ? out.slice().reverse() : out;
  }

  for (const back of [false, true])
  {
    const first = moved([{ x: 60, y: 40 }, { x: 300, y: 40 }], "l", "r", [{ x: 100, y: 43 }], back);

    assert.deepEqual(first.map(function(p) { return p.x; }), [60, 300], "the piece at the box moved");
    assert.ok(Math.abs(first[0].y - 43) >= 8 && first[0].y === first[1].y, "at y = " + first[0].y);

    const second = moved([{ x: 60, y: 40 }, { x: 300, y: 40 }], "t", "u", [{ x: 303, y: 100 }], back);

    assert.deepEqual(second[0], { x: 60, y: 40 }, "the piece at the shape in it moved");
    assert.ok(second.length === 2 && Math.abs(second[1].x - 303) >= 8, "at x = " + second[1].x);

    const straight = moved([{ x: 60, y: 210 }], "l", "r", [{ x: 100, y: 213 }], back);

    assert.ok(straight.length === 1 && straight[0].x === 60, "a straight line: " + JSON.stringify(straight));
    assert.ok(Math.abs(straight[0].y - 213) >= 8, "at y = " + straight[0].y);
  }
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

test("thousands of new lines beside kept ones are moved off them within seconds", function()
{
  const shapes = [], edges = [], routes = {};

  for (let i = 0; i < 1500; i++)
  {
    const y = i * 200;

    shapes.push({ id: "a" + i, x: 0, y: y, w: 100, h: 60 }, { id: "b" + i, x: 300, y: y + 80, w: 100, h: 60 });
    edges.push({ id: "old" + i, source: "a" + i, target: "b" + i, line: [{ x: 200, y: y + 20 }, { x: 200, y: y + 100 }] },
      { id: "new" + i, source: "a" + i, target: "b" + i, line: null });
    routes["old" + i] = [{ x: 215, y: y + 20 }, { x: 215, y: y + 100 }];
    routes["new" + i] = [{ x: 201, y: y + 40 }, { x: 201, y: y + 120 }];
  }

  const start = Date.now();
  const moved = kept.apart(shapes, edges, routes, kept.keep(shapes, edges, routes));

  assert.ok(Date.now() - start < 10000, (Date.now() - start) + " ms");
  assert.deepEqual(moved.old0, edges[0].line);
  assert.ok(Math.abs(moved.new0[0].x - 200) >= 10, "at x = " + moved.new0[0].x);
  assert.deepEqual(routes.new0[0], { x: 201, y: 40 }, "the routes given are not changed");
});
