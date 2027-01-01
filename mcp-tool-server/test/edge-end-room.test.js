import { test } from "node:test";
import assert from "node:assert/strict";
import { createEndRoom, makeRoomForArrows } from "../../shared/edge-end-room.js";
import { snapWaypoints } from "../../shared/edge-waypoints.js";
import { routeXml } from "../src/libavoid-pass.js";

// Where an edge goes around and turns back into a shape, the piece with the
// arrowhead on it was as long as the arrowhead and the rounded corner alone.
// The flowchart is the one it was seen in: "No" leaves the lower decision on
// its left, runs up beside the column and turns into the step at the top.

// DRAWIO_FUZZ_SEED and DRAWIO_FUZZ_RUNS try other generated diagrams.

const LEFT = "exitX=0;exitY=0.5;entryX=0;entryY=0.5;";
const RIGHT = "exitX=1;exitY=0.5;entryX=1;entryY=0.5;";
const TOP = "exitX=0.5;exitY=0;entryX=0.5;entryY=0;";
const BOTTOM = "exitX=0.5;exitY=1;entryX=0.5;entryY=1;";

function vertex(id, x, y, w, h, style, parent)
{
  return '<mxCell id="' + id + '" value="' + id + '" style="' + (style || "rounded=1;whiteSpace=wrap;html=1;") +
    '" vertex="1" parent="' + (parent || "1") + '"><mxGeometry x="' + x + '" y="' + y + '" width="' + w +
    '" height="' + h + '" as="geometry"/></mxCell>';
}

// Edges as a model writes them today: edgeVersion=v3 asks for the room
// (shared/edge-version.js).
function edge(id, source, target, style, points, parent)
{
  return '<mxCell id="' + id + '" value="" style="edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;edgeVersion=v3;' + (style || "") +
    '" edge="1" parent="' + (parent || "1") + '" source="' + source + '" target="' + target +
    '"><mxGeometry relative="1" as="geometry">' + (points == null ? "" : '<Array as="points">' +
    points.map(function(p) { return '<mxPoint x="' + p[0] + '" y="' + p[1] + '"/>'; }).join("") + "</Array>") +
    "</mxGeometry></mxCell>";
}

function model(cells)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells + "</root></mxGraphModel>";
}

function cellOf(xml, id)
{
  return xml.match(new RegExp('<mxCell id="' + id + '"[\\s\\S]*?</mxCell>'))[0];
}

function pointsOf(xml, id)
{
  return Array.from(cellOf(xml, id).matchAll(/<mxPoint x="([^"]*)" y="([^"]*)"/g), function(m)
  {
    return [parseFloat(m[1]), parseFloat(m[2])];
  });
}

function jettyOf(xml, id)
{
  const all = Array.from(cellOf(xml, id).match(/style="([^"]*)"/)[1].matchAll(/(?:^|;)jettySize=([^;]*)/g));

  assert.ok(all.length < 2, "one jettySize at most");

  return all.length === 0 ? null : all[0][1];
}

// The column of the flowchart, 160 px wide with its left side at x = 100
function column(cells)
{
  return model(vertex("choose", 100, 120, 160, 60) + vertex("ripe", 100, 220, 160, 90, "rhombus;html=1;") +
    vertex("pick", 100, 350, 160, 60) + vertex("full", 100, 550, 160, 90, "rhombus;html=1;") + cells);
}

function unchanged(xml, why)
{
  assert.deepEqual(makeRoomForArrows(xml), { xml: xml, changed: 0 }, why);
}

test("the loop back to an earlier step gets a first and a last piece of 24 px", function()
{
  const after = makeRoomForArrows(column(edge("no", "full", "choose", LEFT, [[82, 595], [82, 150]])));

  assert.deepEqual(pointsOf(after.xml, "no"), [[76, 595], [76, 150]], "out from 18 px beside the column");
  assert.equal(after.changed, 1);
});

test("without waypoints the loop gets the jettySize for it, in place of auto", function()
{
  ["", "jettySize=auto;", "sourceJettySize=auto;targetJettySize=auto;"].forEach(function(own)
  {
    const after = makeRoomForArrows(column(edge("no", "full", "choose", LEFT + own)));

    assert.equal(jettyOf(after.xml, "no"), "24", own);
    assert.doesNotMatch(after.xml, /auto/, "which would win over it");
    assert.deepEqual(pointsOf(after.xml, "no"), [], "draw.io's router goes on drawing it");
  });
});

test("the routes of libavoid have the room too, from connection points and from open ends", async function()
{
  // Beside a wide shape in between, so that the open ends go around as well
  const wide = vertex("wide", 60, 420, 240, 60);

  for (const ends of [LEFT, ""])
  {
    const points = pointsOf(await routeXml(column(wide + edge("no", "full", "choose", ends))), "no");
    const lane = points[Math.floor(points.length / 2)][0];

    assert.ok(points.length >= 2, "goes around");
    assert.ok(Math.max(100 - lane, lane - 260) >= 24, "at x = " + lane + (ends === "" ? " with open ends" : ""));
  }

  const open = pointsOf(await routeXml(column(edge("no", "full", "choose", ""))), "no");

  assert.ok(open.length >= 2, "goes around: " + JSON.stringify(open));
  open.forEach(function(p)
  {
    assert.ok(p[0] <= 76 || p[0] >= 284, "at x = " + p[0]);
  });
});

test("the room grows with the arrowhead, the line and the corner", function()
{
  const room = createEndRoom();
  const cases = [
    ["", 24, 24], // (6 + 1) * 2 + 10 at the arrow, never less than 24
    ["endSize=12;strokeWidth=2;", 24, 38],
    ["startArrow=block;startSize=14;", 40, 24],
    ["startArrow=block;endArrow=none;endSize=30;", 24, 24],
    ["endSize=12;arcSize=40;", 24, 46],
    ["endSize=9;rounded=0;", 24, 24],
    ["endSize=1000000;", 24, 120],
  ];

  cases.forEach(function(c)
  {
    const after = makeRoomForArrows(column(edge("no", "full", "choose", LEFT + c[0], [[80, 595], [80, 150]])));
    const need = Math.max(c[1], c[2]);

    assert.deepEqual(pointsOf(after.xml, "no"), [[100 - need, 595], [100 - need, 150]], c[0]);

    const free = makeRoomForArrows(column(edge("no", "full", "choose", LEFT + c[0])));

    assert.equal(jettyOf(free.xml, "no"), String(need), c[0]);
  });

  assert.equal(room.roomFor({ endSize: "-50", strokeWidth: "-3" }, false), 24);
  assert.equal(room.roomFor({ endSize: "Infinity", strokeWidth: "NaN", arcSize: "x" }, false, true), 24);
});

test("a large arrowhead has its room in the routes of libavoid", async function()
{
  const xml = column(edge("no", "full", "choose", LEFT + "endArrow=block;endSize=16;strokeWidth=2;"));

  assert.deepEqual(pointsOf(await routeXml(xml), "no"), [[64, 595], [64, 150]]);
});

test("on every side of the shapes, in both directions", function()
{
  // Two shapes one above the other and two side by side, 200 px apart
  const stacked = vertex("a", 100, 100, 160, 60) + vertex("b", 100, 360, 160, 60);
  const beside = vertex("a", 100, 100, 160, 60) + vertex("b", 460, 100, 160, 60);
  const cases = [
    [stacked, LEFT, [[82, 130], [82, 390]], [[76, 130], [76, 390]]],
    [stacked, RIGHT, [[278, 130], [278, 390]], [[284, 130], [284, 390]]],
    [beside, TOP, [[180, 82], [540, 82]], [[180, 76], [540, 76]]],
    [beside, BOTTOM, [[180, 178], [540, 178]], [[180, 184], [540, 184]]],
  ];

  cases.forEach(function(c)
  {
    const down = makeRoomForArrows(model(c[0] + edge("e", "a", "b", c[1], c[2]))).xml;
    const up = makeRoomForArrows(model(c[0] + edge("e", "b", "a", c[1], c[2].slice().reverse()))).xml;

    assert.deepEqual(pointsOf(down, "e"), c[3]);
    assert.deepEqual(pointsOf(up, "e"), c[3].slice().reverse());

    ["a,b", "b,a"].forEach(function(way)
    {
      const ends = way.split(",");

      assert.equal(jettyOf(makeRoomForArrows(model(c[0] + edge("e", ends[0], ends[1], c[1]))).xml, "e"), "24");
    });
  });
});

test("between shapes of different widths the shorter end counts", function()
{
  const xml = model(vertex("top", 100, 100, 160, 60) + vertex("low", 80, 360, 200, 60) +
    edge("e", "low", "top", LEFT, [[64, 390], [64, 130]]) + edge("f", "low", "top", RIGHT));
  const after = makeRoomForArrows(xml).xml;

  assert.deepEqual(pointsOf(after, "e"), [[56, 390], [56, 130]], "24 px from the wide one, 44 px from the other");
  assert.equal(jettyOf(after, "f"), "24", "which the router measures from the wide one");
});

test("several loops beside one column keep their distance", function()
{
  const xml = column(edge("one", "ripe", "choose", LEFT, [[82, 265], [82, 150]]) +
    edge("two", "pick", "choose", "exitX=0;exitY=0.5;entryX=0;entryY=0.25;", [[68, 380], [68, 135]]) +
    edge("three", "full", "choose", LEFT + "entryY=0.1;", [[40, 595], [40, 126]]));
  const after = makeRoomForArrows(xml).xml;

  assert.deepEqual(pointsOf(after, "one"), [[76, 265], [76, 150]]);
  assert.deepEqual(pointsOf(after, "two"), [[62, 380], [62, 135]], "along with the first");
  assert.deepEqual(pointsOf(after, "three"), [[40, 595], [40, 126]], "far enough out already");

  // On top of each other they stay on top of each other
  const same = makeRoomForArrows(column(edge("one", "ripe", "choose", LEFT, [[82, 265], [82, 150]]) +
    edge("two", "full", "choose", LEFT, [[82, 595], [82, 150]]))).xml;

  assert.deepEqual(pointsOf(same, "one"), [[76, 265], [76, 150]]);
  assert.deepEqual(pointsOf(same, "two"), [[76, 595], [76, 150]]);
});

test("a loop with a large arrowhead takes the ones further out along", function()
{
  const after = makeRoomForArrows(column(
    edge("one", "ripe", "choose", LEFT + "endSize=20;", [[80, 265], [80, 150]]) +
    edge("two", "pick", "choose", LEFT + "entryY=0.25;", [[66, 380], [66, 135]]) +
    edge("three", "full", "choose", LEFT + "entryY=0.1;", [[52, 595], [52, 126]]))).xml;

  assert.deepEqual(["one", "two", "three"].map(function(id) { return pointsOf(after, id)[0][0]; }), [48, 34, 20]);
});

test("several loops of libavoid beside one column stay apart", async function()
{
  const after = await routeXml(column(edge("one", "ripe", "choose", LEFT) + edge("two", "full", "choose", LEFT + "entryY=0.2;")));
  const lanes = ["one", "two"].map(function(id) { return pointsOf(after, id)[0][0]; });

  assert.ok(Math.max(lanes[0], lanes[1]) <= 76, "at x = " + lanes);
  assert.ok(Math.abs(lanes[0] - lanes[1]) >= 8, "at x = " + lanes);
});

test("in a narrow gap the lane takes what is there and never touches the next shape", function()
{
  // [the right side of the shape beside the column, where the lane goes]
  const cases = [[20, 76], [58, 76], [60, 76], [63, 79], [66, 82], [70, 82], [80, 82], [81, 82]];

  cases.forEach(function(c)
  {
    const neighbour = vertex("next", c[0] - 60, 300, 60, 120);
    const after = makeRoomForArrows(column(neighbour + edge("no", "full", "choose", LEFT, [[82, 595], [82, 150]]))).xml;

    assert.deepEqual(pointsOf(after, "no"), [[c[1], 595], [c[1], 150]], "beside a shape that ends at x = " + c[0]);
  });

  // draw.io's router, 10 px out: 100 - 60 = 40 px of gap, of which 24 are taken, then half of 30
  [[60, "24"], [70, "15"], [80, null], [95, null]].forEach(function(c)
  {
    const neighbour = vertex("next", c[0] - 60, 300, 60, 120);

    assert.equal(jettyOf(makeRoomForArrows(column(neighbour + edge("no", "full", "choose", LEFT))).xml, "no"), c[1],
      "beside a shape that ends at x = " + c[0]);
  });
});

test("beside a wider shape in between the lane moves off it, not further over it", function()
{
  // [the left side of the wide shape, where the lane goes from x = 90]
  [[95, 76], [86, 76], [84, 76], [80, 90], [0, 90]].forEach(function(c)
  {
    const wide = vertex("wide", c[0], 440, 360 - 2 * c[0], 60);

    assert.deepEqual(pointsOf(makeRoomForArrows(column(wide + edge("no", "full", "choose", LEFT, [[90, 595], [90, 150]]))).xml, "no"),
      [[c[1], 595], [c[1], 150]], "beside a shape that starts at x = " + c[0]);
  });
});

test("a line in the way is not run over", function()
{
  // Down on the outside, turning the other way: it doesn't move along
  const other = vertex("far", -200, 100, 100, 60) + vertex("low", -200, 500, 100, 60);
  const xml = column(other + edge("still", "far", "low", RIGHT, [[70, 130], [70, 530]]) +
    edge("no", "full", "choose", LEFT, [[90, 595], [90, 150]]));
  const after = makeRoomForArrows(xml).xml;

  assert.deepEqual(pointsOf(after, "still"), [[70, 130], [70, 530]]);
  assert.deepEqual(pointsOf(after, "no"), [[84, 595], [84, 150]], "14 px beside it");
});

test("inside a container the lane stays 16 px in front of its side", function()
{
  function boxed(x)
  {
    return model(vertex("box", 300, 200, 300, 400, "swimlane;") + vertex("a", x, 50, 120, 60, "", "box") +
      vertex("b", x, 300, 120, 60, "", "box") +
      edge("e", "b", "a", LEFT, [[x - 10, 330], [x - 10, 80]], "box"));
  }

  assert.deepEqual(pointsOf(makeRoomForArrows(boxed(80)).xml, "e"), [[56, 330], [56, 80]], "in the frame of the box");
  assert.deepEqual(pointsOf(makeRoomForArrows(boxed(34)).xml, "e"), [[16, 330], [16, 80]]);
  assert.deepEqual(pointsOf(makeRoomForArrows(boxed(26)).xml, "e"), [[13, 330], [13, 80]], "the middle of a narrow one");
});

test("an edge with a jettySize of its own keeps it", function()
{
  ["jettySize=12;", "targetJettySize=5;sourceJettySize=8;"].forEach(function(own)
  {
    unchanged(column(edge("no", "full", "choose", LEFT + own)), own);
    unchanged(column(edge("no", "full", "choose", LEFT + own, [[82, 595], [82, 150]])), own);
  });
});

test("lines that don't turn back, and loops with room, come back byte-identical", function()
{
  const right = vertex("right", 460, 330, 160, 60);
  const cases = {
    "straight down": edge("e", "choose", "ripe"),
    "a Z between two columns": right + edge("e", "choose", "right", "exitX=1;exitY=0.5;entryX=0;entryY=0.5;",
      [[450, 150], [450, 360]]),
    "an L into the top": right + edge("e", "choose", "right", "exitX=1;exitY=0.5;entryX=0.5;entryY=0;", [[540, 150]]),
    "a Z without waypoints": right + edge("e", "choose", "right", "exitX=1;exitY=0.5;entryX=0;entryY=0.5;"),
    "open ends without waypoints": edge("e", "full", "choose"),
    "24 px out": edge("e", "full", "choose", LEFT, [[76, 595], [76, 150]]),
    "30 px out": edge("e", "full", "choose", LEFT, [[70, 595], [70, 150]]),
    "a loop on the shape itself": edge("e", "full", "full", "exitX=0;exitY=0.5;entryX=0;entryY=0.2;", [[90, 595], [90, 570]]),
    "a curved loop": edge("e", "full", "choose", LEFT + "curved=1;", [[90, 595], [90, 150]]),
    "a loop of straight pieces": edge("e", "full", "choose", LEFT + "edgeStyle=none;", [[90, 595], [90, 150]]),
    "a turned shape": vertex("turned", 100, 700, 160, 60, "rotation=30;") +
      edge("e", "turned", "choose", LEFT, [[90, 730], [90, 400], [80, 380]]),
    "ends too close for the router": vertex("under", 100, 180, 160, 30) + edge("e", "under", "choose",
      "exitX=0;exitY=0;entryX=0;entryY=1;"),
  };

  Object.keys(cases).forEach(function(name)
  {
    unchanged(column(cases[name]), name);
  });
});

test("open ends across from their waypoints count, and one waypoint stands for the lane", function()
{
  const open = makeRoomForArrows(column(edge("no", "full", "choose", "", [[90, 595], [90, 150]]))).xml;
  const single = makeRoomForArrows(column(edge("no", "full", "choose", LEFT, [[90, 400]]))).xml;

  assert.deepEqual(pointsOf(open, "no"), [[76, 595], [76, 150]]);
  assert.deepEqual(pointsOf(single, "no"), [[76, 400]]);
});

test("only the lane moves of a line that goes around a corner first", function()
{
  // Out below the shape, up on the left and in from there
  const xml = column(edge("no", "full", "choose", "exitX=0.5;exitY=1;entryX=0;entryY=0.5;",
    [[180, 670], [86, 670], [86, 150]]));

  assert.deepEqual(pointsOf(makeRoomForArrows(xml).xml, "no"), [[180, 670], [76, 670], [76, 150]]);
});

test("a second run changes nothing, on pages of a file neither", function()
{
  const page = column(edge("one", "ripe", "choose", LEFT, [[82, 265], [82, 150]]) + edge("two", "full", "choose", RIGHT) +
    edge("three", "full", "choose", LEFT + "entryY=0.25;", [[68, 595], [68, 135]]));
  const file = '<mxfile><diagram name="A">' + page + '</diagram><diagram name="B">' + page + "</diagram></mxfile>";
  const once = makeRoomForArrows(file);

  assert.equal(once.changed, 6);
  unchanged(once.xml);
  assert.equal(snapWaypoints(once.xml).changed, 0);
});

// Shapes in two loose columns and loops at both sides of them
function generated(seed)
{
  var state = seed >>> 0;

  function next(n)
  {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * n);
  }

  const boxes = [], lines = [];
  const second = 180 + next(12) * 10; // where the second column starts

  for (let i = 0; i < 4 + next(8); i++)
  {
    boxes.push({ id: "s" + i, x: (i % 2) * second + next(4) * 10, y: Math.floor(i / 2) * 110, w: 100 + next(5) * 10, h: 40 + next(5) * 10 });
  }

  for (let i = 0; i < 1 + next(6); i++)
  {
    const from = boxes[next(boxes.length)], to = boxes[next(boxes.length)];
    const right = next(2);
    const a = [from.x + right * from.w, from.y + from.h * 0.25 * (1 + next(3))];
    const b = [to.x + right * to.w, to.y + to.h * 0.25 * (1 + next(3))];
    const lane = right ? Math.max(a[0], b[0]) + 2 + next(40) : Math.min(a[0], b[0]) - 2 - next(40);

    if (from !== to && a[1] !== b[1])
    {
      lines.push({ id: "e" + i, from: a, to: b, lane: lane, out: right ? 1 : -1, need: next(3) ? 24 : 42,
        style: "exitX=" + right + ";exitY=" + (a[1] - from.y) / from.h + ";entryX=" + right + ";entryY=" + (b[1] - to.y) / to.h + ";",
        source: from.id, target: to.id });
    }
  }

  return { boxes: boxes, lines: lines, xml: model(boxes.map(function(b) { return vertex(b.id, b.x, b.y, b.w, b.h); }).join("") +
    lines.map(function(l)
    {
      return edge(l.id, l.source, l.target, l.style + (l.need === 42 ? "endArrow=block;endSize=14;strokeWidth=2;" : ""),
        [[l.lane, l.from[1]], [l.lane, l.to[1]]]);
    }).join("")) };
}

test("on generated diagrams a lane only moves out, never onto a shape or closer to one than it has to", function()
{
  const seed = Number(process.env.DRAWIO_FUZZ_SEED) || 20261226;
  const runs = Number(process.env.DRAWIO_FUZZ_RUNS) || 400;
  let moved = 0;

  for (let i = 0; i < runs; i++)
  {
    const d = generated(seed + i);
    const after = makeRoomForArrows(d.xml).xml;

    unchanged(after, "a second run, seed " + (seed + i));

    d.lines.forEach(function(l)
    {
      const at = pointsOf(after, l.id);
      const lane = at[0][0];
      const why = "seed " + (seed + i) + ", " + l.id + " from " + l.lane + " to " + lane;
      const short = Math.max(24 - Math.abs(l.from[0] - l.lane), l.need - Math.abs(l.to[0] - l.lane));

      assert.deepEqual(at, [[lane, l.from[1]], [lane, l.to[1]]], why);
      assert.ok((lane - l.lane) * l.out >= 0, "not in, " + why);
      moved += (lane !== l.lane) ? 1 : 0;

      d.boxes.forEach(function(b)
      {
        const beside = b.y < Math.max(l.from[1], l.to[1]) && b.y + b.h > Math.min(l.from[1], l.to[1]);

        function within(x)
        {
          return x > b.x && x < b.x + b.w;
        }

        assert.ok(!beside || !within(lane) || within(l.lane), "across " + b.id + ", " + why);
      });

      // On its own on the page it gets all it needs
      if (d.lines.length === 1 && short > 0 && d.boxes.every(function(b)
      {
        return (b.x - l.lane) * l.out <= 0 && (b.x + b.w - l.lane) * l.out <= 0;
      }))
      {
        assert.equal(Math.round((lane - l.lane) * l.out), short, "all of it, " + why);
      }
    });
  }

  assert.ok(moved > runs / 4, moved + " lanes moved");
});

test("unusual ids, geometries and styles are survived, and the rest of the page still gets its room", function()
{
  const loop = edge("no", "full", "choose", LEFT, [[82, 595], [82, 150]]);
  const cases = {
    "ids of Object.prototype": vertex("__proto__", -300, 0, 50, 50) + vertex("constructor", -300, 200, 50, 50) +
      edge("toString", "__proto__", "constructor", LEFT, [[-310, 25], [-310, 225]]),
    "no numbers": vertex("nan", "NaN", "x", "Infinity", "1e999") + edge("odd", "nan", "choose", LEFT, [["NaN", "1e999"], [90, "x"]]),
    "a point without coordinates": edge("odd", "full", "ripe", LEFT).replace("</mxGeometry>",
      '<Array as="points"><mxPoint/><mxPoint x="90"/></Array></mxGeometry>'),
    "huge": vertex("huge", 1e300, -1e300, 1e300, 1e300) + edge("odd", "huge", "choose", LEFT, [[1e300, 1e300], [-1e300, 150]]),
    "ends that don't exist": edge("odd", "nobody", "nothing", LEFT, [[90, 595], [90, 150]]),
    "an edge as the end of an edge": edge("odd", "no", "choose", LEFT, [[90, 400], [90, 150]]),
    "a style that isn't one": edge("odd", "ripe", "pick", LEFT + ";;=;=5;endSize;startSize=;jettySize=;__proto__=1;constructor=2;"),
    "its own parent": vertex("ring", 0, 0, 10, 10, "", "ring"),
    "a ring of parents": vertex("r1", 0, 0, 10, 10, "", "r2") + vertex("r2", 0, 0, 10, 10, "", "r1"),
    "an id twice": vertex("choose", 100, 120, 160, 60),
  };

  Object.keys(cases).forEach(function(name)
  {
    const after = makeRoomForArrows(column(cases[name] + loop)).xml;

    assert.deepEqual(pointsOf(after, "no"), [[76, 595], [76, 150]], name);
  });

  ["", "<mxGraphModel>", "<mxGraphModel><root></root></mxGraphModel>", "not xml", "<mxfile><diagram>7V1bc6M4</diagram></mxfile>",
    column(loop).slice(0, 700)].forEach(function(xml)
  {
    unchanged(xml, JSON.stringify(xml.slice(0, 40)));
  });
});

test("thousands of loops take seconds at most", { timeout: 60000 }, function()
{
  const cells = [];

  for (let i = 0; i < 1500; i++)
  {
    const x = (i % 30) * 300, y = Math.floor(i / 30) * 400;

    cells.push(vertex("a" + i, x, y, 160, 60), vertex("b" + i, x, y + 200, 160, 60),
      edge("e" + i, "b" + i, "a" + i, LEFT, [[x - 10, y + 230], [x - 10, y + 30]]), edge("f" + i, "b" + i, "a" + i, RIGHT));
  }

  // One bundle whose lanes all push each other
  for (let k = 0; k < 400; k++)
  {
    cells.push(edge("g" + k, "b0", "a0", LEFT, [[-20 - k * 3, 230], [-20 - k * 3, 30]]));
  }

  const start = Date.now();
  const after = makeRoomForArrows(model(cells.join("")));
  const took = Date.now() - start;

  assert.ok(after.changed > 0);
  assert.ok(took < 20000, took + " ms");
});

test("a lane is checked where the lanes next to it have moved to", function()
{
  // The upright lane moves first, from x = 90 to 76, and with it the end of
  // the one across, which was clear of the small shape before
  const line = { id: "a", points: [{ x: 100, y: 0 }, { x: 90, y: 0 }, { x: 90, y: 100 }, { x: 300, y: 100 }, { x: 300, y: 90 }],
    room: { source: 24, target: 24 } };
  const shape = { x: 60, y: 110, w: 20, h: 12 };
  const lanes = createEndRoom().widen([line], [shape]).a;

  assert.deepEqual(lanes.map(function(c) { return [c.axis, c.to]; }), [["x", 76]], "the lane across stays off the shape");
  assert.deepEqual(createEndRoom().widen([line], []).a.map(function(c) { return [c.axis, c.to]; }), [["x", 76], ["y", 114]]);
});

test("a lane stays off straight lines, which have no waypoints", async function()
{
  // Straight down beside the column at x = 70, between two shapes of its own
  const small = vertex("up", 60, 60, 20, 20) + vertex("down", 60, 680, 20, 20);
  const pins = "exitX=0.5;exitY=1;entryX=0.5;entryY=0;";

  for (const ends of ["", pins])
  {
    const after = makeRoomForArrows(column(small + edge("line", "up", "down", ends) +
      edge("no", "full", "choose", LEFT, [[82, 595], [82, 150]]))).xml;

    assert.deepEqual(pointsOf(after, "no"), [[82, 595], [82, 150]], "12 px beside it: " + ends);
  }

  const room = createEndRoom();
  const vertices = [{ id: "a", x: 100, y: 0, w: 100, h: 40 }, { id: "b", x: 100, y: 200, w: 100, h: 40 },
    { id: "c", x: 66, y: -60, w: 20, h: 20 }, { id: "d", x: 66, y: 300, w: 20, h: 20 }];
  const side = { x: 0, y: 0.5 };
  const loop = { id: "loop", source: "b", target: "a", sourceConstraint: side, targetConstraint: side, room: { source: 24, target: 24 } };
  const routes = { loop: [{ x: 84, y: 220 }, { x: 84, y: 20 }], line: [] };

  [[null, null], [{ x: 0.5, y: 1 }, { x: 0.5, y: 0 }], [{ x: 0.5, y: 1 }, null]].forEach(function(c)
  {
    const line = { id: "line", source: "c", target: "d", sourceConstraint: c[0], targetConstraint: c[1], room: { source: 24, target: 24 } };

    assert.deepEqual(room.widenRoutes(vertices, [loop, line], routes).loop, routes.loop, JSON.stringify(c));
  });

  assert.equal(room.widenRoutes(vertices, [loop], routes).loop[0].x, 76, "without it the lane moves");
});

test("a line with a jettySize of its own keeps its place beside a lane that moves", function()
{
  const inner = edge("no", "full", "choose", LEFT, [[82, 595], [82, 150]]);
  const outer = edge("own", "full", "choose", LEFT + "jettySize=32;", [[68, 595], [68, 150]]);

  for (const cells of [inner + outer, outer + inner])
  {
    const after = makeRoomForArrows(column(cells)).xml;

    assert.deepEqual(pointsOf(after, "own"), [[68, 595], [68, 150]]);
    assert.ok(pointsOf(after, "no")[0][0] >= 74, "not onto it");
  }

  // drawn by draw.io's router, 24 px beside the column
  const routed = makeRoomForArrows(column(inner.replace(/82/g, "88") + edge("own", "full", "choose", LEFT + "jettySize=24;"))).xml;

  assert.ok(pointsOf(routed, "no")[0][0] > 76, "at x = " + pointsOf(routed, "no")[0][0]);
  assert.equal(jettyOf(routed, "own"), "24");
});

test("a turned shape is in the way where it is drawn", function()
{
  // 20 x 80 at x = 30, turned: drawn from x = 0 to 80
  const shape = vertex("turned", 30, 460, 20, 80, "rotation=90;html=1;");
  const loop = edge("no", "full", "choose", LEFT, [[90, 595], [90, 150]]);

  assert.deepEqual(pointsOf(makeRoomForArrows(column(shape + loop)).xml, "no"), [[90, 595], [90, 150]]);
  assert.deepEqual(pointsOf(makeRoomForArrows(column(shape.replace("rotation=90;", "") + loop)).xml, "no"), [[76, 595], [76, 150]]);
});

test("a lane on a shape finds the few places between it and the next one", function()
{
  const line = { id: "a", points: [{ x: 100, y: 0 }, { x: 90, y: 0 }, { x: 90, y: 200 }, { x: 100, y: 200 }], room: { source: 52, target: 52 } };
  const on = { x: 85, y: 80, w: 10, h: 40 }, next = { x: 40, y: 80, w: 20, h: 40 };

  for (const boxes of [[on, next], [next, on]])
  {
    const lane = createEndRoom().widen([line], boxes).a[0];

    assert.equal(lane.to, 76, "8 px off the one, 16 off the other");
  }
});

test("a lane that would push the next one onto a shape still moves as far as it can without", function()
{
  function loop(id, x, wanted)
  {
    return { id: id, points: [{ x: 100, y: 0 }, { x: x, y: 0 }, { x: x, y: 200 }, { x: 100, y: 200 }],
      room: { source: wanted, target: wanted } };
  }

  // The outer lane runs over the small shape, beside the inner one
  const shape = { x: 35, y: 210, w: 30, h: 10 };
  const outer = loop("outer", 60, 24);

  outer.points[2].y = outer.points[3].y = 230;

  for (const wanted of [26, 44, 50])
  {
    const changes = createEndRoom().widen([loop("inner", 90, wanted), outer], [shape], true);

    assert.ok(changes.inner != null, "wanted " + wanted);
    assert.ok(changes.inner[0].to <= 76 && changes.inner[0].to > 60, wanted + ": " + changes.inner[0].to);
    assert.equal(changes.outer, undefined);

    // Diagrams with edgeVersion=1 keep what they got
    const released = createEndRoom().widen([loop("inner", 90, wanted), outer], [shape]);

    assert.deepEqual([released.inner?.[0].to, released.outer], [(wanted === 26) ? 74 : undefined, undefined], "version 1");
  }

  // Far enough, the outer one gets past the shape
  const far = createEndRoom().widen([loop("inner", 90, 100), outer], [shape]);

  assert.equal(far.inner[0].to, 0);
  assert.ok(far.outer[0].to <= 27);
});

test("a lane finds the longest way between two that would push the next lanes onto shapes", function()
{
  function loop(id, x, room, over)
  {
    return { id: id, points: [{ x: 100, y: 0 }, { x: x, y: 0 }, { x: x, y: over }, { x: 100, y: over }],
      room: { source: room, target: room } };
  }

  // Each outer lane is beside the inner one and runs on over a shape of its own
  const lines = [loop("inner", 90, 81, 200), loop("middle", 65, 24, 230), loop("outer", 10, 24, 260)];
  const boxes = [{ x: 35, y: 210, w: 35, h: 10 }, { x: -30, y: 240, w: 45, h: 10 }];

  function longest(every)
  {
    const moved = createEndRoom().widen(lines, boxes, true, every).inner;

    return (moved == null) ? 0 : 90 - moved[0].to;
  }

  // The most that is allowed, asked for on its own
  let most = 0;

  for (let d = 1; d <= 71; d++)
  {
    const own = createEndRoom().widen([{ ...lines[0], most: d }, lines[1], lines[2]].map(function(line, i)
    {
      return (i === 0) ? { ...line, room: { source: 10 + d, target: 10 + d } } : line;
    }), boxes, true, true).inner;

    most = (own != null && 90 - own[0].to === d) ? d : most;
  }

  assert.ok(most > 40, "there is a long way: " + most);
  assert.equal(longest(true), most);

  // What the app server's viewer draws again in old chats stays as it was
  assert.equal(longest(false), 11);

  // A huge room isn't tried pixel by pixel
  const start = Date.now();

  createEndRoom().widen([loop("inner", 90, 1e12, 200), lines[1], lines[2]], boxes, true, true);
  assert.ok(Date.now() - start < 5000);
});

test("a lane stays off lines without an edge style too, where they are drawn straight across", function()
{
  const small = vertex("up", 60, 60, 20, 20) + vertex("down", 60, 680, 20, 20);
  const loop = edge("no", "full", "choose", LEFT, [[82, 595], [82, 150]]);

  function lane(style, shapes, more)
  {
    return pointsOf(makeRoomForArrows(column((shapes || small) + edge("line", "up", "down", more)
      .replace("edgeStyle=orthogonalEdgeStyle;", style) + loop)).xml, "no")[0][0];
  }

  for (const style of ["", "edgeStyle=none;"])
  {
    assert.equal(lane(style), 82, "12 px beside it: " + style);
    assert.equal(lane(style, null, "exitX=0.5;exitY=1;entryX=0.5;entryY=0;"), 82, "between fixed points");
    assert.equal(lane(style, null, "exitX=0.5;exitY=1;"), 82, "one fixed point");

    // No router leads it out of the side of its points: it is drawn from one to the other
    assert.equal(lane(style, vertex("up", 72, 60, 20, 20) + vertex("down", 72, 680, 20, 20), "exitX=0;exitY=0.5;entryX=0;entryY=0.5;"), 82, "fixed points on one side");

    // edgeVersion=2 was released without that, and a page with such an edge keeps it
    for (const old of [/edgeVersion=v3;/g, /edgeVersion=v3;/])
    {
      const released = column(vertex("up", 72, 60, 20, 20) + vertex("down", 72, 680, 20, 20) + edge("line", "up", "down", LEFT)
        .replace("edgeStyle=orthogonalEdgeStyle;", style) + loop).replace(old, "edgeVersion=2;");

      assert.equal(pointsOf(makeRoomForArrows(released).xml, "no")[0][0], 76, "version 2");
    }

    // The shapes overlap, but their middles don't line up: the line is slanted,
    // and never in the way as one straight across would be
    assert.equal(lane(style, vertex("up", 50, 60, 40, 20) + vertex("down", 65, 680, 40, 20)), 76, "slanted: " + style);
  }

  assert.equal(lane("edgeStyle=elbowEdgeStyle;"), 76, "another router's line is not known here");

  // Neither edgeVersion=1 nor a page that has some such edges keeps off them
  const page = column(small + edge("line", "up", "down").replace("edgeStyle=orthogonalEdgeStyle;", "") + loop);

  assert.equal(pointsOf(makeRoomForArrows(page.replaceAll("edgeVersion=v3", "edgeVersion=1")).xml, "no")[0][0], 76, "version 1");
  assert.equal(pointsOf(makeRoomForArrows(page.replace("edgeVersion=v3", "edgeVersion=1")).xml, "no")[0][0], 76, "both versions");
  assert.equal(pointsOf(makeRoomForArrows(page.replace("edgeVersion=v3;", "")).xml, "no")[0][0], 82, "a line without a version is in the way too");
});

test("each end has its own jettySize=auto", function()
{
  // 20 px at the source, the usual 10 at the target: 60 px apart are enough
  const near = model(vertex("a", 100, 100, 160, 40) + vertex("b", 100, 160, 160, 40) +
    edge("no", "b", "a", LEFT + "sourceJettySize=auto;endArrow=block;endSize=30;"));

  assert.equal(jettyOf(makeRoomForArrows(near).xml, "no"), "30");
});

test("the room is written as draw.io's own jettySize, which libavoid follows like an author's", async function()
{
  const cells = LEFT + "endArrow=block;endSize=14;strokeWidth=2;";
  const placed = makeRoomForArrows(column(edge("no", "full", "choose", cells))).xml;

  assert.equal(jettyOf(placed, "no"), "42", "with the round corner");
  assert.equal(placed, column(edge("no", "full", "choose", cells + "jettySize=42;")), "and with no other key");
  assert.equal(makeRoomForArrows(placed).xml, placed, "a second run changes nothing");
  assert.equal(pointsOf(await routeXml(placed), "no")[0][0], 58, "the lane draw.io's router draws");
  assert.equal(pointsOf(await routeXml(placed.replace("jettySize=42", "jettySize=60")), "no")[0][0], 40, "changed later");
});

test("lines without the version never move, whatever is beside them", async function()
{
  // The places the room is made in above, with every edge from before
  const old = function(xml) { return xml.replace(/edgeVersion=v3;/g, ""); };
  const inner = edge("no", "full", "choose", LEFT, [[82, 595], [82, 150]]);
  const outer = edge("old", "full", "choose", LEFT, [[72, 595], [72, 150]]);
  const small = vertex("up", 60, 60, 20, 20) + vertex("down", 60, 680, 20, 20);

  for (const cells of [inner, inner + outer, small + edge("line", "up", "down") + inner,
    vertex("turned", 30, 460, 20, 80, "rotation=90;html=1;") + inner, edge("no", "full", "choose", LEFT),
    edge("no", "full", "choose", LEFT + "sourceJettySize=auto;endArrow=block;endSize=30;")])
  {
    assert.ok(makeRoomForArrows(column(inner)).changed > 0);
    unchanged(old(column(cells)));
  }

  // An old line next to a new one: the new one keeps off it
  for (const cells of [inner + old(outer), old(outer) + inner])
  {
    const after = makeRoomForArrows(column(cells)).xml;

    assert.equal(cellOf(after, "old"), old(outer));
    assert.ok(pointsOf(after, "no")[0][0] >= 74, "at x = " + pointsOf(after, "no")[0][0]);
  }

  // The same for a route of libavoid
  const side = { x: 0, y: 0.5 }, room = { source: 24, target: 24 };
  const vertices = [{ id: "a", x: 100, y: 0, w: 100, h: 40 }, { id: "b", x: 100, y: 200, w: 100, h: 40 }];
  const loop = { id: "loop", source: "b", target: "a", sourceConstraint: side, targetConstraint: side, room: room };
  const routes = { loop: [{ x: 84, y: 220 }, { x: 84, y: 20 }] };

  assert.deepEqual(createEndRoom().widenRoutes(vertices, [Object.assign({ fixed: true }, loop)], routes).loop, routes.loop);
  assert.equal(createEndRoom().widenRoutes(vertices, [loop], routes).loop[0].x, 76);
});
