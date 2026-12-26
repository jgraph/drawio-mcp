/**
 * Two ways to route the edges of a diagram around its shapes, and the choice
 * between them. The routing pass of both servers gives an edge whose ends the
 * author left open no connection point of its own: every edge on a side of a
 * shape starts from the same place, and the router pulls them apart
 * afterwards. That leaves edges on top of each other, small steps in lines
 * that could be straight and arrows that turn back where two shapes are close.
 * The other way gives each of these ends its own point on the side where the
 * first routing meets the shape, in the order that crosses least.
 *
 * Neither is better for every diagram, so both are drawn and measured, and the
 * second is taken only when it is worse in nothing and better in something:
 * lines through shapes and labels, lines along the border of a shape, lines on
 * top of each other, crossings, covered edge labels, what the caller's own
 * layout check finds on the lines, bends and length (see accepts). A diagram
 * for which that doesn't hold keeps the routes it had.
 *
 * Everything here works on plain points and boxes: the app server's viewer
 * reads them from what it drew, the tool server from the model. The viewer
 * gets this module as text (createRouteChoice.toString()), so the factory
 * refers to nothing outside itself.
 *
 * A scene is
 *   lines: [{ id, source, target, points: [{x, y}], labels: [{x, y, w, h}] }]
 *   boxes: [{ id, x, y, w, h, parents: [id], container, text, inset, label }]
 *   issues: how much the caller's layout check finds on the lines, if it has one
 * with every coordinate absolute. `parents` are the ids of the shapes a box is
 * in, `text` marks a text without a shape around it, `inset` is the part of a
 * diamond (0.25) or an ellipse (0.15) to leave out on each side, and `label`
 * is the box of its text, for a text, a label outside its shape and the title
 * of a container; null for a label inside its shape.
 */
export function createRouteChoice()
{
  // Above this many edges only today's routes are computed: measuring compares
  // every pair of them.
  var MAX_EDGES = 200;
  // Solves of the router per diagram: fewer for large ones, where each is slow.
  var MAX_SOLVES = 40;
  var EDGE_SOLVES = 1600;
  var MAX_MS = 1000;
  // The comparisons one measurement of a scene may take (work), about half a
  // second: a scene has the lines of edges that aren't routed too.
  var MAX_WORK = 3000000;
  // How much longer the lines of the second routing may be in total.
  var LENGTH_TOLERANCE = 1.02;

  var FAULTS = ["through", "near", "overlaps", "trunks", "crossings", "hidden", "issues"];

  /**
   * A line without repeated points and without points on the way between
   * their neighbours. A point where the line turns back stays: that is the
   * fold an arrow gets that has no room for its first and last piece.
   */
  function simplify(points)
  {
    var out = [];

    for (var i = 0; i < points.length; i++)
    {
      var p = points[i];

      if (p == null || !isFinite(p.x) || !isFinite(p.y))
      {
        continue;
      }

      while (out.length > 1)
      {
        var a = out[out.length - 2];
        var b = out[out.length - 1];
        var off = Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x));

        if (off < 0.6 * Math.hypot(p.x - a.x, p.y - a.y) &&
          (b.x - a.x) * (p.x - b.x) + (b.y - a.y) * (p.y - b.y) >= 0)
        {
          out.pop();
        }
        else
        {
          break;
        }
      }

      if (out.length == 0 || Math.hypot(out[out.length - 1].x - p.x, out[out.length - 1].y - p.y) > 0.5)
      {
        out.push({ x: p.x, y: p.y });
      }
    }

    return out;
  }

  /** The length of the segment p-q inside the box r, grown by d on each side. */
  function inside(p, q, r, d)
  {
    var x0 = r.x - d, y0 = r.y - d, x1 = r.x + r.w + d, y1 = r.y + r.h + d;
    var dx = q.x - p.x, dy = q.y - p.y, from = 0, to = 1;
    var step = [-dx, dx, -dy, dy];
    var room = [p.x - x0, x1 - p.x, p.y - y0, y1 - p.y];

    if (x1 <= x0 || y1 <= y0)
    {
      return 0;
    }

    for (var i = 0; i < 4; i++)
    {
      if (step[i] == 0)
      {
        if (room[i] <= 0) return 0;
      }
      else if (step[i] < 0)
      {
        from = Math.max(from, room[i] / step[i]);
      }
      else
      {
        to = Math.min(to, room[i] / step[i]);
      }
    }

    return (to > from) ? (to - from) * Math.hypot(dx, dy) : 0;
  }

  function overlap(a, b)
  {
    return a.x + 2 < b.x + b.w && b.x + 2 < a.x + a.w && a.y + 2 < b.y + b.h && b.y + 2 < a.y + a.h;
  }

  function encloses(a, b)
  {
    return b != null && a.x <= b.x && a.y <= b.y && a.x + a.w >= b.x + b.w && a.y + a.h >= b.y + b.h;
  }

  /** How often two lines cross, and how long they run on top of each other. */
  function compare(a, b)
  {
    var crossings = 0, shared = 0;

    for (var i = 1; i < a.length; i++)
    {
      for (var j = 1; j < b.length; j++)
      {
        var p = a[i - 1], u = b[j - 1];
        var dx = a[i].x - p.x, dy = a[i].y - p.y, ex = b[j].x - u.x, ey = b[j].y - u.y;
        var la = Math.hypot(dx, dy), lb = Math.hypot(ex, ey), d = dx * ey - dy * ex;
        var ux = u.x - p.x, uy = u.y - p.y;

        if (Math.abs(d) < 0.05 * la * lb)
        {
          if (Math.abs(ux * dy - uy * dx) / la < 2.5)
          {
            var k0 = (ux * dx + uy * dy) / la;
            var k1 = ((b[j].x - p.x) * dx + (b[j].y - p.y) * dy) / la;
            shared += Math.max(0, Math.min(la, Math.max(k0, k1)) - Math.max(0, Math.min(k0, k1)));
          }
        }
        else
        {
          var s = (ux * ey - uy * ex) / d, t = (ux * dy - uy * dx) / d;

          if (s * la > 1 && (1 - s) * la > 1 && t * lb > 1 && (1 - t) * lb > 1)
          {
            crossings++;
          }
        }
      }
    }

    return { crossings: crossings, shared: shared };
  }

  /**
   * Counts what a reader notices in the lines of a scene. Lines on top of each
   * other are `trunks` when they have a shape in common, which still reads as a
   * tree, and `overlaps` when they have none, where one is taken for the other.
   *
   * @returns {{through: number, near: number, overlaps: number, trunks: number, crossings: number,
   *   hidden: number, issues: number, bends: number, length: number}}
   */
  function measure(scene)
  {
    var m = { through: 0, near: 0, overlaps: 0, trunks: 0, crossings: 0, hidden: 0, issues: scene.issues || 0,
      bends: 0, length: 0 };
    var byId = Object.create(null);
    var lines = [];
    var i, j, k;

    for (i = 0; i < scene.boxes.length; i++)
    {
      byId[scene.boxes[i].id] = scene.boxes[i];
    }

    for (i = 0; i < scene.lines.length; i++)
    {
      var points = simplify(scene.lines[i].points);

      if (points.length > 1)
      {
        lines.push({ points: points, source: byId[scene.lines[i].source], target: byId[scene.lines[i].target],
          ends: [scene.lines[i].source, scene.lines[i].target], labels: scene.lines[i].labels || [] });
      }
    }

    function meet(a, b)
    {
      return a.ends.some(function(id) { return id != null && b.ends.indexOf(id) >= 0; });
    }

    function own(box, end)
    {
      return end != null && (box === end || box.parents.indexOf(end.id) >= 0 || end.parents.indexOf(box.id) >= 0 ||
        encloses(box, end));
    }

    for (i = 0; i < lines.length; i++)
    {
      var line = lines[i];
      m.bends += line.points.length - 2;

      for (k = 1; k < line.points.length; k++)
      {
        m.length += Math.hypot(line.points[k].x - line.points[k - 1].x, line.points[k].y - line.points[k - 1].y);
      }

      for (j = 0; j < scene.boxes.length; j++)
      {
        var box = scene.boxes[j];
        var foreign = !own(box, line.source) && !own(box, line.target);
        var hit = 0, along = 0, text = 0;

        for (k = 1; k < line.points.length; k++)
        {
          var p = line.points[k - 1], q = line.points[k];

          if (foreign && !box.container && !box.text)
          {
            if (box.inset > 0)
            {
              hit += inside(p, q, { x: box.x + box.inset * box.w, y: box.y + box.inset * box.h,
                w: box.w * (1 - 2 * box.inset), h: box.h * (1 - 2 * box.inset) }, 0);
            }
            else
            {
              hit += inside(p, q, box, -2);
              along += Math.max(0, inside(p, q, box, 5) - 5);
            }
          }

          if (box.label != null && (foreign || !box.text))
          {
            text += inside(p, q, box.label, -3);
          }
        }

        m.through += ((hit > 1) ? 1 : 0) + ((text > 1) ? 1 : 0);
        m.near += (hit <= 1 && along > 12) ? 1 : 0;
      }

      for (j = 0; j < i; j++)
      {
        var pair = compare(line.points, lines[j].points);
        m.crossings += pair.crossings;

        if (pair.shared >= 10)
        {
          m[meet(line, lines[j]) ? "trunks" : "overlaps"]++;
        }
      }
    }

    function covered(label, line)
    {
      for (var b = 0; b < scene.boxes.length; b++)
      {
        var box = scene.boxes[b];

        if ((!box.container && !box.text && overlap(label, box)) || (box.label != null && overlap(label, box.label)))
        {
          return true;
        }
      }

      for (var o = 0; o < lines.length; o++)
      {
        // (its own line is under a label, the line's other labels aren't)
        for (var s = 1; lines[o] !== line && s < lines[o].points.length; s++)
        {
          if (inside(lines[o].points[s - 1], lines[o].points[s], label, -2) > 1)
          {
            return true;
          }
        }

        for (var l = 0; l < lines[o].labels.length; l++)
        {
          if (lines[o].labels[l] !== label && overlap(label, lines[o].labels[l]))
          {
            return true;
          }
        }
      }

      return false;
    }

    for (i = 0; i < lines.length; i++)
    {
      for (j = 0; j < lines[i].labels.length; j++)
      {
        m.hidden += covered(lines[i].labels[j], lines[i]) ? 1 : 0;
      }
    }

    return m;
  }

  /**
   * How many comparisons `measure` makes for a scene: every segment with every
   * other and with every shape, every label with all of them. Of the labels
   * only their number counts, so it can be asked before they are placed.
   */
  function work(scene)
  {
    var segments = 0, labels = 0;

    for (var i = 0; i < scene.lines.length; i++)
    {
      segments += Math.max(0, scene.lines[i].points.length - 1);
      labels += (scene.lines[i].labels || []).length;
    }

    return segments * segments / 2 + segments * scene.boxes.length + labels * (segments + scene.boxes.length + labels);
  }

  /** Whether a scene is small enough to place its labels and to measure it. */
  function fits(scene)
  {
    return work(scene) <= MAX_WORK;
  }

  /**
   * The rule: the second routing replaces the first when none of its counts is
   * higher and its lines are at most 2% longer, and when a fault less or a
   * bend less makes it better.
   */
  function accepts(second, first)
  {
    var better = second.bends < first.bends;

    for (var i = 0; i < FAULTS.length; i++)
    {
      if (second[FAULTS[i]] > first[FAULTS[i]])
      {
        return false;
      }

      better = better || second[FAULTS[i]] < first[FAULTS[i]];
    }

    return better && second.bends <= first.bends && second.length <= first.length * LENGTH_TOLERANCE;
  }

  /**
   * One number to order the candidates of the search by, a fault before a
   * bend, and first of all what makes one worse than today's routes.
   */
  function cost(m, today)
  {
    var worse = 0;

    FAULTS.forEach(function(key)
    {
      worse += Math.max(0, m[key] - today[key]);
    });

    return 20 * worse + 10 * m.through + 5 * (m.overlaps + m.near) + 3 * (m.trunks + m.crossings) +
      2 * (m.hidden + m.issues) + 0.3 * m.bends + m.length / 1000;
  }

  /**
   * The open ends of the drawn lines, grouped by the side of the shape they
   * meet: [[{ edge, source, side, at, straight, other }]]. `at` is where on
   * the side, 0 to 1, `other` where the other shape lies along it.
   */
  function sidesOf(scene, edges)
  {
    var lines = Object.create(null), boxes = Object.create(null), sides = Object.create(null);
    var i;

    for (i = 0; i < scene.lines.length; i++)
    {
      lines[scene.lines[i].id] = simplify(scene.lines[i].points);
    }

    for (i = 0; i < scene.boxes.length; i++)
    {
      boxes[scene.boxes[i].id] = scene.boxes[i];
    }

    edges.forEach(function(edge)
    {
      var points = lines[edge.id];

      if (points == null || points.length < 2)
      {
        return;
      }

      [true, false].forEach(function(source)
      {
        var box = boxes[source ? edge.source : edge.target];
        var other = boxes[source ? edge.target : edge.source];

        if (box == null || other == null || !(source ? edge.openSource : edge.openTarget))
        {
          return;
        }

        var p = points[source ? 0 : points.length - 1];
        var q = points[source ? 1 : points.length - 2];
        var flat = Math.abs(q.x - p.x) > Math.abs(q.y - p.y);
        var side = flat ? (q.x > p.x ? "E" : "W") : (q.y > p.y ? "S" : "N");
        var at = flat ? (p.y - box.y) / box.h : (p.x - box.x) / box.w;
        var key = box.id + " " + side;

        (sides[key] = sides[key] || []).push({ edge: edge.id, source: source, side: side,
          at: isFinite(at) ? Math.max(0, Math.min(1, Math.round(at * 1000) / 1000)) : 0.5, straight: points.length == 2,
          other: flat ? other.y + other.h / 2 : other.x + other.w / 2 });
      });
    });

    return Object.keys(sides).map(function(key) { return sides[key]; });
  }

  /**
   * Where the ends on one side go, in the order given: alone where today's
   * line meets the side, else spread evenly. With `keep`, an end of a straight
   * line stays where it is and the others share the room beside it.
   */
  function places(side, keep)
  {
    var at = [], n = side.length, from = 0, last = -1;

    if (n == 1)
    {
      return [side[0].at];
    }

    for (var i = 0; i <= n; i++)
    {
      var to = (i == n) ? 1 : (keep && side[i].straight && side[i].at > from && side[i].at < 1) ? side[i].at : null;

      if (to != null)
      {
        for (var j = last + 1; j < i; j++)
        {
          at[j] = from + (to - from) * (j - last) / (i - last);
        }

        if (i < n)
        {
          at[i] = to;
        }

        from = to;
        last = i;
      }
    }

    return at;
  }

  var DIRECTIONS = { N: 1, S: 2, W: 4, E: 8 };

  /** The connection points of an order as { edge id: { source, target } }. */
  function pinsOf(order, keep)
  {
    var pins = Object.create(null);

    order.forEach(function(side)
    {
      var at = places(side, keep);

      side.forEach(function(end, i)
      {
        var pin = { x: (end.side == "W") ? 0 : (end.side == "E") ? 1 : at[i],
          y: (end.side == "N") ? 0 : (end.side == "S") ? 1 : at[i], dir: DIRECTIONS[end.side] };
        var entry = pins[end.edge] = pins[end.edge] || { source: null, target: null };
        entry[end.source ? "source" : "target"] = pin;
      });
    });

    return pins;
  }

  /**
   * The waypoints of the straight route between the connection points `from`
   * on the box s and `to` on the box t: two on the line, so that its floating
   * ends meet the shapes where the route does, whatever their outline. With
   * none they would connect centre to centre, and between shapes closer than
   * the line's two jetties it would fold back on itself; after a single one an
   * orthogonal line turns towards the centre of the target. `fixed` says which
   * ends the author placed; the line runs through these.
   */
  function straight(s, from, t, to, fixed)
  {
    var a = { x: s.x + from.x * s.w, y: s.y + from.y * s.h };
    var b = { x: t.x + to.x * t.w, y: t.y + to.y * t.h };
    var across = Math.abs(b.x - a.x) > Math.abs(b.y - a.y);
    var key = across ? "y" : "x";
    var at = fixed.source ? a[key] : (fixed.target ? b[key] : (a[key] + b[key]) / 2);

    return [1 / 3, 2 / 3].map(function(k)
    {
      var p = { x: a.x + k * (b.x - a.x), y: a.y + k * (b.y - a.y) };
      p[key] = at;

      return p;
    });
  }

  /**
   * Routes twice and says which routing to keep.
   *
   * @param {Array<{id: string, source: string, target: string, openSource: boolean,
   *   openTarget: boolean}>} edges - the edges the pass routes; an end is open when it has no
   *   connection point of its own and may get one anywhere on a side
   * @param {function(Object|null): Object} draw - routes with the given connection points
   *   ({ edge id: { source, target } }, each { x, y, dir } or null), or as today for null, and
   *   returns the scene; null, or an error, stands for no routes with these points
   * @param {{now: function(): number}} [clock]
   * @returns {{pins: Object|null, today: Object, chosen: Object, solves: number}} `pins` is null when
   *   today's routes stay; the last call of draw may have been for another candidate
   */
  function choose(edges, draw, clock)
  {
    var now = (clock != null) ? clock.now : Date.now;
    var start = now();
    var scene = draw(null);

    if (scene == null || edges.length > MAX_EDGES || !fits(scene))
    {
      return { pins: null, today: null, chosen: null, solves: 1 };
    }

    var today = measure(scene);
    var solves = 1;
    var best = null, taken = null;
    var limit = Math.max(4, Math.min(MAX_SOLVES, Math.floor(EDGE_SOLVES / Math.max(1, edges.length))));
    var sides = sidesOf(scene, edges);

    function done()
    {
      return solves > limit || now() - start > MAX_MS;
    }

    function attempt(order, keep)
    {
      var pins = pinsOf(order, keep);
      var drawn = null;
      solves++;

      try
      {
        drawn = draw(pins);
      }
      catch (e)
      {
        // Today's routing stands, a failed attempt changes nothing
      }

      if (drawn == null || !fits(drawn))
      {
        return false;
      }

      var m = measure(drawn);
      var found = { order: order, keep: keep, pins: pins, measured: m, cost: cost(m, today) };
      var better = best == null || found.cost < best.cost - 1e-6;

      if (accepts(m, today) && (taken == null || found.cost < taken.cost - 1e-6))
      {
        taken = found;
      }

      if (better)
      {
        best = found;
      }

      return better;
    }

    // First the order that follows the shapes at the other ends, then the one
    // today's lines have
    ["other", "at"].forEach(function(key)
    {
      var order = sides.map(function(side)
      {
        return side.slice().sort(function(a, b) { return a[key] - b[key]; });
      });

      [true, false].forEach(function(keep)
      {
        if (sides.length > 0 && !done())
        {
          attempt(order, keep);
        }
      });
    });

    // Then neighbours on a side trade places while that helps
    for (var again = best != null; again && !done();)
    {
      again = false;

      for (var i = 0; i < sides.length && !done(); i++)
      {
        for (var j = 0; j < sides[i].length - 1 && !done(); j++)
        {
          var order = best.order.slice();
          order[i] = order[i].slice();
          var end = order[i][j];
          order[i][j] = order[i][j + 1];
          order[i][j + 1] = end;
          again = attempt(order, best.keep) || again;
        }
      }
    }

    return { pins: (taken != null) ? taken.pins : null, today: today,
      chosen: (taken != null) ? taken.measured : today, solves: solves };
  }

  return { choose: choose, straight: straight, measure: measure, accepts: accepts, simplify: simplify, fits: fits,
    maxEdges: MAX_EDGES };
}
