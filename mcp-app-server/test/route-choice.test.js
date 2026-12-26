import { test } from "node:test";
import assert from "node:assert/strict";
import { createRouteChoice } from "../../shared/route-choice.js";

// shared/route-choice.js: the measures of a routing, the rule that takes the
// routing with a connection point per open end only where it is worse in
// nothing, and the search for the points. The router is a stand-in here (lines
// drawn from point to point); route-choice-browser.test.js runs the real one
// in the viewer.

const choice = createRouteChoice();

function box(id, x, y, w, h, more)
{
  return Object.assign({ id: id, x: x, y: y, w: w, h: h, parents: [], container: false, text: false, inset: 0,
    label: null }, more);
}

function line(id, source, target, points, labels)
{
  return { id: id, source: source, target: target, labels: labels || [],
    points: points.map(function(p) { return { x: p[0], y: p[1] }; }) };
}

function measure(lines, boxes, issues)
{
  return choice.measure({ lines: lines, boxes: boxes || [], issues: issues });
}

function counts(over)
{
  return Object.assign({ through: 1, near: 1, overlaps: 1, trunks: 1, crossings: 1, hidden: 1, issues: 1, bends: 5, length: 1000 }, over);
}

test("the second routing is taken only when it is worse in nothing and better in something", function()
{
  assert.equal(choice.accepts(counts(), counts()), false, "the same is no reason to change");
  assert.equal(choice.accepts(counts({ bends: 4 }), counts()), true);
  assert.equal(choice.accepts(counts({ length: 500 }), counts()), false, "shorter alone is no reason");
  assert.equal(choice.accepts(counts({ bends: 4, length: 1021 }), counts()), false, "more than 2% longer");
  assert.equal(choice.accepts(counts({ bends: 4, length: 1019 }), counts()), true);

  for (const key of ["through", "near", "overlaps", "trunks", "crossings", "hidden", "issues"])
  {
    assert.equal(choice.accepts(counts({ [key]: 0 }), counts()), true, "one less in " + key);
    assert.equal(choice.accepts(counts({ [key]: 2, bends: 0 }), counts()), false, "one more in " + key);
    assert.equal(choice.accepts(counts({ [key]: 0, bends: 6 }), counts()), false, "one less in " + key + ", a bend more");
  }
});

test("crossings, lines on top of each other, bends and length are counted", function()
{
  const m = measure([
    line("a", "x", "y", [[0, 0], [100, 0]]),
    line("b", "x", "y", [[50, -50], [50, 50]]),
    line("c", "x", "y", [[0, 100], [60, 100], [60, 200]]),
    line("d", "z", "y", [[20, 100], [90, 100]]),
    line("e", "v", "w", [[60, 180], [60, 210]])
  ]);

  assert.deepEqual([m.crossings, m.bends, m.length], [1, 1, 460]);
  assert.deepEqual([m.trunks, m.overlaps], [1, 1], "c and d end at the same shape, c and e have none in common");
  assert.equal(measure([line("a", "x", "y", [[0, 0], [100, 0]]), line("b", "y", "z", [[100, 0], [100, 80]])]).crossings, 0,
    "lines that meet at their ends don't cross");
});

test("a line that turns back on itself has bends, one with points on its way has none", function()
{
  assert.equal(measure([line("a", "x", "y", [[0, 0], [30, 0], [10, 0], [40, 0]])]).bends, 2);
  assert.equal(measure([line("a", "x", "y", [[0, 0], [30, 0], [30, 0.2], [60, 0], [90, 0]])]).bends, 0);
});

test("a line through a foreign shape, along its border or through a text counts, one to its own shape doesn't", function()
{
  const a = box("a", 0, 0, 80, 40), b = box("b", 300, 0, 80, 40);
  const straight = [line("e", "a", "b", [[80, 20], [300, 20]])];

  assert.equal(measure(straight, [a, b]).through, 0);
  assert.equal(measure(straight, [a, b, box("c", 150, 0, 60, 40)]).through, 1);
  assert.equal(measure(straight, [a, b, box("c", 150, 0, 60, 40, { container: true })]).through, 0, "into a container");
  assert.deepEqual([measure(straight, [a, b, box("c", 150, 23, 60, 40)]).through,
    measure(straight, [a, b, box("c", 150, 23, 60, 40)]).near], [0, 1]);
  assert.equal(measure(straight, [a, b, box("t", 150, 0, 60, 40, { text: true, label: { x: 160, y: 10, w: 40, h: 20 } })]).through, 1);
  // The title of the container that holds both ends
  assert.equal(measure(straight, [Object.assign(a, { parents: ["p"] }), Object.assign(b, { parents: ["p"] }),
    box("p", -20, -20, 500, 100, { container: true, label: { x: 150, y: 10, w: 60, h: 20 } })]).through, 1);
  // Beside a diamond, inside its bounds
  assert.equal(measure([line("e", "a", "b", [[80, 5], [300, 5]])], [a, b, box("d", 150, 0, 60, 40, { inset: 0.25 })]).through, 0);
});

test("an edge label on another line, a shape or another label is hidden", function()
{
  const at = { x: 40, y: -8, w: 30, h: 16 };
  const e = line("e", "a", "b", [[0, 0], [100, 0]], [at]);

  assert.equal(measure([e]).hidden, 0);
  assert.equal(measure([e, line("f", "a", "b", [[50, -60], [50, 60]])]).hidden, 1);
  assert.equal(measure([e], [box("c", 45, -30, 80, 60)]).hidden, 1);
  assert.equal(measure([e, line("f", "a", "b", [[0, 30], [100, 30]], [{ x: 50, y: 0, w: 30, h: 16 }])]).hidden, 2);
});

test("two labels of one edge on top of each other are hidden, apart from each other they aren't", function()
{
  const middle = { x: 40, y: -8, w: 30, h: 16 };

  assert.equal(measure([line("e", "a", "b", [[0, 0], [100, 0]], [middle, { x: 5, y: -8, w: 30, h: 16 }])]).hidden, 0);
  assert.equal(measure([line("e", "a", "b", [[0, 0], [100, 0]], [middle, { x: 20, y: -8, w: 30, h: 16 }])]).hidden, 2);
});

// Four boxes on the right, each with an edge from one box on the left. Today
// all four start from the middle of its side; with points of their own they
// are drawn as [start, across, end].
const LEFT = box("l", 0, 0, 100, 200);
const RIGHT = ["r0", "r1", "r2", "r3"].map(function(id, i) { return box(id, 300, i * 50 + 5, 100, 40); });

function edges(open)
{
  return RIGHT.map(function(r, i)
  {
    return { id: "e" + i, source: "l", target: r.id, openSource: open !== false, openTarget: open !== false };
  });
}

function fan(seen, change)
{
  return function(pins)
  {
    seen.push(pins);

    const lines = RIGHT.map(function(r, i)
    {
      const own = (pins != null) ? pins["e" + i] : null;
      const from = 200 * ((own != null && own.source != null) ? own.source.y : 0.5);
      const to = r.y + r.h * ((own != null && own.target != null) ? own.target.y : 0.5);
      const x = 200 + ((own != null) ? 8 * i : 0);

      return line("e" + i, "l", r.id, (Math.abs(from - to) < 0.5) ? [[100, from], [300, to]] :
        [[100, from], [x, from], [x, to], [300, to]]);
    });
    const scene = { lines: lines, boxes: [LEFT].concat(RIGHT) };

    return (change != null) ? change(scene, pins) : scene;
  };
}

test("edges from one place get points of their own, in the order of the shapes they go to", function()
{
  const seen = [];
  const result = choice.choose(edges(), fan(seen));

  assert.equal(seen[0], null, "today's routing comes first");
  assert.ok(result.today.trunks > 0 && result.chosen.trunks === 0, JSON.stringify(result));
  assert.ok(choice.accepts(result.chosen, result.today));

  const at = [0, 1, 2, 3].map(function(i) { return result.pins["e" + i].source; });

  assert.deepEqual(at.map(function(p) { return p.x; }), [1, 1, 1, 1], "on the right side");
  assert.deepEqual(at.map(function(p) { return p.dir; }), [8, 8, 8, 8]);
  assert.ok(at[0].y > 0 && at[0].y < at[1].y && at[1].y < at[2].y && at[2].y < at[3].y && at[3].y < 1, JSON.stringify(at));
});

test("today's routing stays where the other one is worse in anything", function()
{
  const worse = {
    through: function(s) { s.boxes.push(box("c", 120, -300, 60, 800)); },
    hidden: function(s) { s.lines[0].labels = [{ x: 90, y: -300, w: 400, h: 800 }]; },
    issues: function(s) { s.issues = 1; },
    length: function(s) { s.lines.push(line("z", "", "", [[1000, 0], [9000, 0]])); }
  };

  for (const key of Object.keys(worse))
  {
    const result = choice.choose(edges(), fan([], function(scene, pins)
    {
      if (pins != null)
      {
        worse[key](scene);
      }

      return scene;
    }));

    assert.equal(result.pins, null, key);
    assert.deepEqual(result.chosen, result.today);
  }
});

test("an end the author fixed gets no other point", function()
{
  const seen = [];
  const result = choice.choose(edges(false), fan(seen));

  assert.deepEqual(seen, [null], "nothing to place, nothing to try");
  assert.equal(result.pins, null);

  const half = [];
  choice.choose(edges().map(function(e) { return Object.assign(e, { openSource: false }); }), fan(half));
  assert.ok(half.length > 1);
  assert.ok(half.slice(1).every(function(pins) { return Object.keys(pins).every(function(id) { return pins[id].source == null; }); }));
});

test("a line that is straight today can keep its place, the others share the room beside it", function()
{
  // r1's edge is straight, level with a quarter of the left side
  const seen = [];

  choice.choose(edges(), function(pins)
  {
    const scene = fan(seen)(pins);

    if (pins == null)
    {
      scene.lines[1].points = [{ x: 100, y: 75 }, { x: 300, y: 75 }];
    }

    return scene;
  });

  const keep = seen[1], spread = seen[2];
  assert.equal(keep.e1.source.y, 0.375);
  assert.ok(keep.e0.source.y > 0 && keep.e0.source.y < 0.375 && keep.e2.source.y > 0.375 && keep.e3.source.y < 1);
  assert.deepEqual([0, 1, 2, 3].map(function(i) { return spread["e" + i].source.y; }), [0.2, 0.4, 0.6, 0.8]);
});

test("a router that fails with the new points leaves today's routing", function()
{
  const failing = [function() { throw new Error("out of memory"); }, function() { return null; }];

  for (const fail of failing)
  {
    const result = choice.choose(edges(), fan([], function(scene, pins) { return (pins != null) ? fail() : scene; }));

    assert.equal(result.pins, null);
    assert.deepEqual(result.chosen, result.today);
  }

  assert.throws(function() { choice.choose(edges(), function() { throw new Error("no router"); }); }, /no router/);
  assert.equal(choice.choose(edges(), function() { return null; }).pins, null);
});

test("lines without points, with NaN or endless ones, missing shapes, loops and odd ids do no harm", function()
{
  const ids = ["__proto__", "constructor", "toString", "", "a b", "e\u0000"];
  const boxes = ids.map(function(id, i) { return box(id, i * 100, 0, (i == 3) ? 0 : 60, (i == 4) ? NaN : 40); });
  const lines = [
    line("__proto__", "__proto__", "constructor", [[60, 20], [100, 20]]),
    line("constructor", "toString", "missing", [[260, 20], [NaN, 20], [Infinity, 4], [400, 20]]),
    line("toString", "a b", "a b", [[460, 20], [500, 20], [500, 80], [430, 80], [430, 40]]),
    line("none", "", "a b", []),
    line("one", "", null, [[5, 5]]),
    line("nan", "__proto__", "toString", [[NaN, NaN], [NaN, NaN]])
  ];
  lines[2].points.push(null);
  const m = measure(lines, boxes);

  Object.keys(m).forEach(function(key) { assert.ok(Number.isFinite(m[key]), key + " " + m[key]); });

  const seen = [];
  choice.choose(lines.map(function(l)
  {
    return { id: l.id, source: l.source, target: l.target, openSource: true, openTarget: true };
  }).concat({ id: "gone", source: "x", target: "y", openSource: true, openTarget: true }), function(pins)
  {
    seen.push(pins);
    return { lines: lines, boxes: boxes };
  });

  assert.ok(seen.length > 1);
  assert.equal(({}).source, undefined, "no id reaches a prototype");

  for (const pins of seen.slice(1))
  {
    assert.equal(Object.getPrototypeOf(pins), null);

    for (const id of Object.keys(pins))
    {
      [pins[id].source, pins[id].target].forEach(function(pin)
      {
        assert.ok(pin == null || (pin.x >= 0 && pin.x <= 1 && pin.y >= 0 && pin.y <= 1), id + " " + JSON.stringify(pin));
      });
    }
  }
});

test("the search ends at its limits: tries, time and number of edges", function()
{
  function many(n)
  {
    const boxes = [], lines = [], list = [];

    for (let i = 0; i < n; i++)
    {
      boxes.push(box("s" + i, 0, i * 30, 50, 20), box("t" + i, 400, ((i * 7) % n) * 30, 50, 20));
      list.push({ id: "e" + i, source: "s" + (i % 9), target: "t" + i, openSource: true, openTarget: true });
      lines.push(line("e" + i, "s" + (i % 9), "t" + i, [[50, (i % 9) * 30 + 10], [100 + i, (i % 9) * 30 + 10],
        [100 + i, ((i * 7) % n) * 30 + 10], [400, ((i * 7) % n) * 30 + 10]]));
    }

    return { edges: list, scene: { lines: lines, boxes: boxes } };
  }

  // A clock that moves with the tries, so that the limit doesn't depend on the machine
  let time = 0, tries = 0;
  const clock = { now: function() { return time; } };
  const some = many(60);

  // Every order looks better than the last one, so that only the limits end it
  function draw()
  {
    tries++;
    return Object.assign({ issues: 1000 - tries }, some.scene);
  }

  choice.choose(some.edges, draw, clock);
  assert.equal(tries, 27, "1600 / 60 edges");

  tries = 0;
  choice.choose(some.edges, function() { time += 400; return draw(); }, clock);
  assert.equal(tries, 3, "a second");

  const large = many(3000);
  const start = Date.now();
  tries = 0;
  const result = choice.choose(large.edges, function() { tries++; return large.scene; });

  assert.equal(tries, 1, "thousands of edges are routed once, as today");
  assert.equal(result.pins, null);

  const most = many(200);
  most.scene.boxes = most.scene.boxes.concat(large.scene.boxes);
  choice.choose(most.edges, function() { return most.scene; });
  assert.ok(Date.now() - start < 15000, (Date.now() - start) + " ms");
});

test("a few edges to route among thousands of other lines, shapes or labels keep today's routing", function()
{
  const others = [];

  for (let i = 0; i < 5000; i++)
  {
    others.push(line("o" + i, null, null, [[0, i * 9 + 400], [90, i * 9 + 400], [90, i * 9 + 405]]));
  }

  const scenes = {
    lines: function(scene) { return { lines: scene.lines.concat(others), boxes: scene.boxes }; },
    points: function(scene)
    {
      return { lines: scene.lines.concat(line("long", null, null, others.map(function(o, i) { return [i * 5, i % 2 * 9 + 400]; }))),
        boxes: scene.boxes };
    },
    labels: function(scene)
    {
      return { lines: scene.lines.concat(line("many", null, null, [[0, 400], [900, 400]],
        others.map(function(o, i) { return { x: i * 40, y: 410, w: 30, h: 12 }; }))), boxes: scene.boxes };
    }
  };

  // (without them, points of their own are taken)
  assert.notEqual(choice.choose(edges(), fan([])).pins, null);

  for (const name of Object.keys(scenes))
  {
    const seen = [];
    const result = choice.choose(edges(), fan(seen, scenes[name]), { now: function() { return 0; } });

    assert.deepEqual([result.pins, result.solves, seen.length], [null, 1, 1], name + ": routed once, as today");
  }
});

test("an attempt whose scene takes too long to measure isn't measured, and today's routing stays", function()
{
  let measured = 0;
  const seen = [];
  const long = line("long", null, null, Array.from({ length: 5000 }, function(o, i) { return [i * 5, i % 2 * 9 + 4000]; }));
  const draw = fan(seen);
  const result = choice.choose(edges(), function(pins)
  {
    const scene = draw(pins);

    return (pins == null) ? scene : { lines: scene.lines.concat(long), boxes: scene.boxes,
      get issues() { measured++; return 0; } };
  }, { now: function() { return 0; } });

  assert.ok(seen.length > 1, "it was tried");
  assert.equal(measured, 0);
  assert.equal(result.pins, null);
  assert.equal(choice.fits(fan([])(null)), true);
  assert.equal(choice.fits({ lines: [long], boxes: [] }), false);
});

test("the viewer gets the module as text: the factory needs nothing outside itself", function()
{
  const make = new Function("return (" + createRouteChoice.toString() + ")();");
  const result = make().choose(edges(), fan([]));

  assert.ok(result.pins != null);
  assert.ok(!/<\/script/i.test(createRouteChoice.toString()), "nothing that ends the page's script");
});

test("a straight route gets two waypoints, level with the end the author placed, else half way between the two", function()
{
  const s = { x: 0, y: 0, w: 100, h: 200 }, t = { x: 300, y: 0, w: 100, h: 100 };
  const from = { x: 1, y: 0.25 }, to = { x: 0, y: 0.52 };

  function points(source, target)
  {
    return choice.straight(s, from, t, to, { source: source, target: target }).map(function(p) { return [Math.round(p.x), p.y]; });
  }

  assert.deepEqual(points(false, false), [[167, 51], [233, 51]]);
  assert.deepEqual(points(true, false), [[167, 50], [233, 50]]);
  assert.deepEqual(points(false, true), [[167, 52], [233, 52]]);

  // and the same for a line up
  assert.deepEqual(choice.straight({ x: 2, y: 500, w: 100, h: 100 }, { x: 0.5, y: 0 }, s, { x: 0.5, y: 1 },
    { source: false, target: true }), [{ x: 50, y: 400 }, { x: 50, y: 300 }]);
});
