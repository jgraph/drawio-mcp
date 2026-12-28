import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRouteChoice } from "../../shared/route-choice.js";
import { createEndRoom } from "../../shared/edge-end-room.js";
import { createEdgeVersions } from "../../shared/edge-version.js";
import { createKeptRoutes } from "../../shared/kept-routes.js";
import { MxGeometry, MxPoint } from "../../shared/mx-model.js";
import { transformPages } from "../../shared/mx-xml.js";

// How the viewer's routing pass (routeWithLibavoid) uses the choice between
// two routings, without a browser: the pass and the code that writes the
// routes are taken from the source of the template and run on the headless
// model, with a stand-in for the router that says which routes it finds. The
// real router and view are in route-choice-browser.test.js.

const source = readFileSync(new URL("../src/shared.js", import.meta.url), "utf-8");

function extract(name)
{
  const m = source.match(new RegExp("\\nfunction " + name + "\\([^)]*\\)\\n\\{\\n[\\s\\S]*?\\n\\}\\n"));

  assert.ok(m, name + " not found in src/shared.js");

  return m[0];
}

function setStyle(style, key, value)
{
  const kept = style.split(";").filter(function(part) { return part !== "" && part.split("=")[0] !== key; });

  return kept.concat(value == null ? [] : [key + "=" + value]).join(";") + ";";
}

const SIDES = [{ x: 0.5, y: 0, dir: 1 }, { x: 0.5, y: 1, dir: 2 }, { x: 0, y: 0.5, dir: 4 }, { x: 1, y: 0.5, dir: 8 }];

function boundsOf(graph, cell)
{
  const geo = graph.getModel().getGeometry(cell);

  return (geo == null) ? null : { x: geo.x, y: geo.y, w: geo.width, h: geo.height };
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

// Every line from the right side of its source to the left side of its target
function sceneOf(graph)
{
  const model = graph.getModel();
  const scene = { lines: [], boxes: [], issues: 0 };

  Object.values(model.cells).forEach(function(cell)
  {
    if (cell.edge && (model.getTerminal(cell, true) == null || model.getTerminal(cell, false) == null))
    {
      return; // a loose one
    }

    if (cell.edge)
    {
      const s = boundsOf(graph, model.getTerminal(cell, true)), t = boundsOf(graph, model.getTerminal(cell, false));

      scene.lines.push({ id: cell.id, source: model.getTerminal(cell, true).id, target: model.getTerminal(cell, false).id,
        points: [{ x: s.x + s.w, y: s.y + s.h / 2 }].concat(model.getGeometry(cell).points || [],
          [{ x: t.x, y: t.y + t.h / 2 }]), labels: [] });
    }
    else if (cell.vertex)
    {
      scene.boxes.push(Object.assign({ id: cell.id, parents: [], container: false, text: false, inset: 0, label: null },
        boundsOf(graph, cell)));
    }
  });

  return scene;
}

// Runs the pass with the routes computeRoutes gives and returns each edge's
// style and waypoints as the view then has them. choose is what the viewer
// passes for a chat whose diagrams were shown with the choice before edges had
// a version (choseRoutingUnmarked), keep what it passes for a result with
// keepRoutes.
function run(xml, computeRoutes, choose, keep)
{
  const taken = createEdgeVersions().take(xml);
  const names = ["mxGeometry", "mxPoint", "mxConstants", "mxUtils", "AvoidRouting", "createRouteChoice", "getAbsoluteModelBounds",
    "getAbsoluteParentOffset", "libavoidShapeFrame", "libavoidOutsideLabel", "libavoidRoutesEdge", "libavoidFixedConstraint",
    "libavoidJettyFor", "libavoidIsTableRow", "libavoidFacingPins", "libavoidScene", "LIBAVOID_SIDE_MIDPOINTS", "console",
    "createEndRoom", "createKeptRoutes"];
  const none = function() { return null; };
  const pass = new Function(...names, extract("libavoidOffMidPin") + extract("writeLibavoidRoutes") +
    extract("routeWithLibavoid") + "return routeWithLibavoid;");
  const edges = {};

  let graph = null;

  // Run outside of transformPages, which leaves a page whose transform throws as it is
  transformPages(taken.xml, function(g) { graph = g; });

  const model = graph.getModel();

  model.cells = cellsOf(graph);
  model.getCell = function(id) { return model.cells[id]; };
  graph.view = { validate: function() {} };
  pass(MxGeometry, MxPoint, { STYLE_EDGE: "edgeStyle" }, { setStyle: setStyle },
    { computeRoutes: computeRoutes }, createRouteChoice, boundsOf, function() { return { x: 0, y: 0 }; }, none, none,
    function() { return true; }, none, none, function() { return false; },
    function() { return { source: SIDES, target: SIDES }; }, sceneOf, SIDES, { log: function() {} }, createEndRoom, createKeptRoutes)(graph, {},
    { versions: taken.versions, choose: choose === true, keep: keep === true });

  Object.values(model.cells).forEach(function(cell)
  {
    if (cell.edge)
    {
      const points = model.getGeometry(cell).points || [];

      edges[cell.id] = { style: model.getStyle(cell), points: points.length, at: points.map(function(p) { return [p.x, p.y]; }) };
    }
  });

  return edges;
}

function box(id, x, y)
{
  return '<mxCell id="' + id + '" value="" style="html=1;" vertex="1" parent="1"><mxGeometry x="' + x + '" y="' + y +
    '" width="100" height="40" as="geometry"/></mxCell>';
}

// Edges drawn for the rules there are today (shared/edge-version.js)
function edge(id, from, to, style)
{
  return '<mxCell id="' + id + '" value="" style="edgeStyle=orthogonalEdgeStyle;edgeVersion=1;' + (style || "") + '" edge="1" parent="1" source="' + from +
    '" target="' + to + '"><mxGeometry relative="1" as="geometry"/></mxCell>';
}

const TWO = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + box("a", 0, 0) + box("b", 300, 100) +
  box("c", 0, 300) + box("d", 300, 400) + edge("ab", "a", "b") + edge("cd", "c", "d") + "</root></mxGraphModel>";

// Two bends half way between the shapes
const BENT = { ab: [{ x: 200, y: 20 }, { x: 200, y: 120 }], cd: [{ x: 200, y: 320 }, { x: 200, y: 420 }] };

function isPinned(edges)
{
  return edges.some(function(e) { return e.sourceConstraint != null || e.targetConstraint != null; });
}

test("an attempt in which an edge loses its route is not taken, however short the author's line is", function()
{
  let attempts = 0;
  const edges = run(TWO, function(Avoid, vertices, solve)
  {
    attempts += isPinned(solve) ? 1 : 0;

    return isPinned(solve) ? { ab: BENT.ab } : { ab: BENT.ab, cd: BENT.cd };
  });

  assert.ok(attempts > 0, "tried with points of its own");

  ["ab", "cd"].forEach(function(id)
  {
    assert.match(edges[id].style, /libavoidRouting=1/, id + " is routed");
    assert.equal(edges[id].points, 2, id + " has its waypoints");
  });
});

test("an edge without a route today doesn't keep the others from a better attempt", function()
{
  const edges = run(TWO, function(Avoid, vertices, solve)
  {
    return isPinned(solve) ? { ab: [{ x: 200, y: 70 }] } : { ab: BENT.ab };
  });

  assert.equal(edges.ab.points, 1, "the attempt with fewer bends is taken");
  assert.doesNotMatch(edges.cd.style, /libavoidRouting/, "stays as the author wrote it");
});

// The router leaves 16 px beside a shape where a line turns back at it, less
// than an arrowhead and a bit of line take (shared/edge-end-room.js)
test("where a route turns back at its shape, the lane goes out until the arrowhead has room", function()
{
  function lane(style)
  {
    const loop = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + box("a", 0, 0) + box("b", 0, 300) +
      edge("ba", "b", "a", style) + "</root></mxGraphModel>";

    return run(loop, function() { return { ba: [{ x: -16, y: 320 }, { x: -16, y: 20 }] }; }).ba.at;
  }

  assert.deepEqual(lane(""), [[-24, 320], [-24, 20]]);
  assert.deepEqual(lane("endArrow=block;endSize=16;strokeWidth=2;"), [[-36, 320], [-36, 20]], "by the size of the arrow");
  assert.deepEqual(lane("endArrow=none;endSize=30;"), [[-24, 320], [-24, 20]], "without an arrow");
  assert.deepEqual(lane("jettySize=10;"), [[-16, 320], [-16, 20]], "the author's own distance");
});

// Edges of a diagram that existed before: no edgeVersion in their style
function existing(xml)
{
  return xml.replaceAll("edgeVersion=1;", "");
}

test("an existing diagram is routed once, and its routes stay as the router gives them", function()
{
  const solves = [];
  const edges = run(existing(TWO), function(Avoid, vertices, solve)
  {
    solves.push(isPinned(solve));

    return { ab: BENT.ab, cd: BENT.cd };
  });

  assert.deepEqual(solves, [false], "no second routing");
  assert.deepEqual(edges.ab.at, [[200, 20], [200, 120]]);
  assert.deepEqual(edges.cd.at, [[200, 320], [200, 420]]);

  const loop = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + box("a", 0, 0) + box("b", 0, 300) +
    edge("ba", "b", "a") + "</root></mxGraphModel>";
  const lane = [{ x: -16, y: 320 }, { x: -16, y: 20 }];

  assert.deepEqual(run(existing(loop), function() { return { ba: lane }; }).ba.at, [[-16, 320], [-16, 20]], "the lane too");
});

test("one existing edge on the page keeps the first routing for all, but not the arrowhead's room of the new ones", function()
{
  const solves = [];
  const page = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + box("a", 0, 0) + box("b", 0, 300) +
    box("c", 600, 0) + box("d", 600, 300) + edge("new", "b", "a") + existing(edge("old", "d", "c")) + "</root></mxGraphModel>";
  const edges = run(page, function(Avoid, vertices, solve)
  {
    solves.push(isPinned(solve));

    return { new: [{ x: -16, y: 320 }, { x: -16, y: 20 }], old: [{ x: 584, y: 320 }, { x: 584, y: 20 }] };
  });

  assert.deepEqual(solves, [false]);
  assert.deepEqual(edges.new.at, [[-24, 320], [-24, 20]]);
  assert.deepEqual(edges.old.at, [[584, 320], [584, 20]]);
});

test("a chat that was shown the better of two routings keeps it, without the room for the arrowhead", function()
{
  let attempts = 0;
  const edges = run(existing(TWO), function(Avoid, vertices, solve)
  {
    attempts += isPinned(solve) ? 1 : 0;

    return isPinned(solve) ? { ab: [{ x: 200, y: 70 }], cd: [{ x: 200, y: 370 }] } : { ab: BENT.ab, cd: BENT.cd };
  }, true);

  assert.ok(attempts > 0);
  assert.equal(edges.ab.points, 1);

  const loop = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + box("a", 0, 0) + box("b", 0, 300) +
    edge("ba", "b", "a") + "</root></mxGraphModel>";

  assert.deepEqual(run(existing(loop), function() { return { ba: [{ x: -16, y: 320 }, { x: -16, y: 20 }] }; }, true).ba.at,
    [[-16, 320], [-16, 20]]);
});

// The line e was routed before and stays at x = 200. The router, which can't be
// told so, has it at x = 230 now and the new line n beside that.
function besideKept(route, keep)
{
  const kept = '<mxCell id="e" value="" style="edgeStyle=orthogonalEdgeStyle;libavoidRouting=1;" edge="1" parent="1" source="a" target="b">' +
    '<mxGeometry relative="1" as="geometry"><Array as="points"><mxPoint x="200" y="20"/><mxPoint x="200" y="320"/></Array></mxGeometry></mxCell>';

  return run('<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + box("a", 0, 0) + box("b", 300, 300) +
    box("c", 0, 100) + box("d", 300, 200) + kept + edge("n", "c", "d") + "</root></mxGraphModel>", function()
  {
    return { e: [{ x: 230, y: 20 }, { x: 230, y: 320 }], n: [{ x: route, y: 120 }, { x: route, y: 220 }] };
  }, false, keep);
}

test("a new line keeps its distance to a line that stays, not to the route that isn't drawn", function()
{
  const edges = besideKept(201, true);

  assert.deepEqual(edges.e.at, [[200, 20], [200, 320]]);
  assert.equal(edges.n.at.length, 2);
  assert.equal(edges.n.at[0][0], edges.n.at[1][0]);
  assert.ok(Math.abs(edges.n.at[0][0] - 200) >= 10, "at x = " + edges.n.at[0][0]);

  // Far enough from it already, and in a chat from before keepRoutes
  assert.deepEqual(besideKept(216, true).n.at, [[216, 120], [216, 220]]);
  assert.deepEqual(besideKept(201, false).n.at, [[201, 120], [201, 220]]);
});

test("an existing edge that isn't routed, straight, curved or loose, keeps the first routing for all as well", function()
{
  const loose = '<mxCell id="old" value="" style="html=1;STYLE" edge="1" parent="1" source="a"><mxGeometry relative="1" as="geometry">' +
    '<mxPoint x="500" y="500" as="targetPoint"/></mxGeometry></mxCell>';

  function solves(style)
  {
    const pinned = [];

    run(TWO.replace("</root>", loose.replace("STYLE", style) + "</root>"), function(Avoid, vertices, solve)
    {
      pinned.push(isPinned(solve));

      return BENT;
    });

    return pinned;
  }

  assert.deepEqual(solves(""), [false], "no second routing");
  assert.deepEqual(solves("curved=1;"), [false]);
  assert.ok(solves("edgeVersion=1;").includes(true), "a new one is no reason");
});
