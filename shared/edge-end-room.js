// Room for the arrowhead where an edge turns back at its shape.
//
// An edge that goes around (the "No" of a flowchart's decision back up to an
// earlier step) leaves its shape, runs along beside the column and turns in
// again. How far out that lane lies is a constant everywhere: 10 px in
// draw.io's own router without a jettySize, 16 px in the libavoid routing for
// an end without a connection point, 20 px with one, and often about 20 px in
// waypoints a model wrote. An arrowhead with the rounded corner behind it needs
// about that much alone, so nothing of the line is left to see between them.
//
// Here the lane moves out until the first and the last piece are as long as
// their end needs (roomFor): twice the arrowhead plus the corner, at least
// 24 px. Lines next to it that turn the same way move along, so that a bundle
// keeps its spacing. It stops at shapes and at other lines: in a narrow gap the
// lane takes what is there, at most the middle of the gap or 16 px in front of
// the next shape. Lines that don't turn back at an end stay as they are, and
// so does an edge whose style names its own jettySize: the others keep off it.
//
// Only edges drawn since this exists get the room, those with an edgeVersion in
// their style (edge-version.js): the lines of an existing diagram never move.
// They count as what the others keep clear of.
//
// createEndRoom works on plain points and boxes, for the routes of the
// libavoid pass in both servers. The app server's viewer gets it as text
// (createEndRoom.toString()), so the factory refers to nothing outside itself.
// makeRoomForArrows is the pass over the XML of a diagram the model placed:
// edges with waypoints, and those that draw.io's own router will draw. These get
// a larger `jettySize`, which is draw.io's own style and all that is written:
// both routers follow it at fixed connection points. It can't replace the rest,
// since libavoid reads none at an open end, waypoints ignore it, and one number
// for every edge runs into the next shape where the gap is narrow and bends
// plain lines between neighbours.

import { transformPages } from "./mx-xml.js";
import { absoluteBounds, connectionPoint, frameOrigin } from "./edge-waypoints.js";
import { createEdgeVersions } from "./edge-version.js";

export function createEndRoom()
{
  // The first or last piece of a line that turns back is never shorter
  var MIN_ROOM = 24;
  // Nor longer than this on account of an arrow size nobody can mean
  var MAX_ROOM = 120;
  // What a lane that moves leaves in front of a shape, and beside a line
  var CLEARANCE = 16;
  var SPACING = 14;
  // How far beyond its corners a lane still counts as beside something
  var PAD = 8;
  // Comparisons one diagram may take: the lanes not reached keep their place
  var MAX_WORK = 20000000;
  // How many shorter ways are tried one by one (`every` of widen)
  var MAX_TRIES = 400;

  function number(value, fallback)
  {
    var n = parseFloat(value);

    return isFinite(n) ? n : fallback;
  }

  /**
   * How long the first (source) or last piece of an edge has to be where the
   * edge turns back: twice the arrowhead, as draw.io draws it (its size plus
   * the line's width), plus the radius of the corner. 0 for an edge with a
   * jettySize of its own: that one is the author's.
   *
   * @param {Object} style - the edge's style; without endArrow it has draw.io's
   *   default, the classic arrow
   * @param {boolean} source
   * @param {boolean} [rounded] - whether the corners will be round, if the style doesn't tell
   * @returns {number}
   */
  function roomFor(style, source, rounded)
  {
    var jetty = style[source ? "sourceJettySize" : "targetJettySize"];

    jetty = (jetty != null) ? jetty : style.jettySize;

    if (jetty != null && isFinite(parseFloat(jetty)))
    {
      return 0;
    }

    var type = style[source ? "startArrow" : "endArrow"];
    var arrow = 0;

    if (type == null ? !source : type !== "none")
    {
      arrow = Math.max(0, number(style[source ? "startSize" : "endSize"], 6)) +
        Math.max(0, number(style.strokeWidth, 1));
    }

    var round = (rounded != null) ? rounded : style.rounded == 1;
    var radius = round ? Math.max(0, number(style.arcSize, 20)) / 2 : 0;

    return Math.min(MAX_ROOM, Math.max(MIN_ROOM, Math.ceil(2 * arrow + radius)));
  }

  /**
   * The two ends of a line without waypoints that runs straight across from
   * one shape to the other, from their connection points or their middles.
   * Null where it doesn't: the router then draws bends of its own.
   */
  function straight(a, pointA, b, pointB)
  {
    if (a == null || b == null)
    {
      return null;
    }

    var p = endAt(a, pointA || { x: 0.5, y: 0.5 }), q = endAt(b, pointB || { x: 0.5, y: 0.5 });
    var axis = (Math.abs(p.y - q.y) < 0.5) ? "x" : (Math.abs(p.x - q.x) < 0.5) ? "y" : null;

    if (axis == null || Math.abs(p[axis] - q[axis]) < 0.5)
    {
      return null;
    }

    var size = (axis === "x") ? "w" : "h", ahead = p[axis] < q[axis];

    // From the side that faces the other shape
    p[axis] = (pointA != null) ? p[axis] : ahead ? a[axis] + a[size] : a[axis];
    q[axis] = (pointB != null) ? q[axis] : ahead ? b[axis] : b[axis] + b[size];

    return ((q[axis] - p[axis]) * (ahead ? 1 : -1) > 0) ? [p, q] : null;
  }

  /**
   * Where a line whose next point is p ends at a shape: at its connection
   * point {x, y} (0 to 1), or else straight across from p. Null where p is
   * not beside the shape.
   */
  function endAt(box, point, p)
  {
    if (box == null)
    {
      return null;
    }

    if (point != null)
    {
      return { x: box.x + point.x * box.w, y: box.y + point.y * box.h };
    }

    var besideX = p.x <= box.x || p.x >= box.x + box.w;
    var besideY = p.y <= box.y || p.y >= box.y + box.h;

    if (besideX === besideY)
    {
      return null;
    }

    return besideX ? { x: (p.x <= box.x) ? box.x : box.x + box.w, y: p.y } :
      { x: p.x, y: (p.y <= box.y) ? box.y : box.y + box.h };
  }

  // The points without repetitions and without those on the way between their
  // neighbours, so that every piece is one straight run.
  function pieces(points)
  {
    var out = [];

    points.forEach(function(p)
    {
      var a = out[out.length - 2], b = out[out.length - 1];

      if (b != null && Math.abs(p.x - b.x) < 0.5 && Math.abs(p.y - b.y) < 0.5)
      {
        return;
      }

      if (a != null && ((Math.abs(a.x - b.x) < 0.5 && Math.abs(p.x - b.x) < 0.5 && (b.y - a.y) * (p.y - b.y) > 0) ||
        (Math.abs(a.y - b.y) < 0.5 && Math.abs(p.y - b.y) < 0.5 && (b.x - a.x) * (p.x - b.x) > 0)))
      {
        out.pop();
      }

      out.push({ x: p.x, y: p.y });
    });

    return out;
  }

  // The lanes of a line by the index of the piece: pieces whose neighbours
  // both leave to the same side, so that moving the lane to the other one only
  // makes them longer.
  function lanesOf(line)
  {
    var pts = line.pts;
    var lanes = Object.create(null);

    for (var k = 1; k < pts.length - 2; k++)
    {
      var a = pts[k], b = pts[k + 1];
      var upright = Math.abs(a.x - b.x) < 0.5;
      var axis = upright ? "x" : "y", along = upright ? "y" : "x";

      if ((!upright && Math.abs(a.y - b.y) >= 0.5) || Math.abs(pts[k - 1][along] - a[along]) >= 0.5 ||
        Math.abs(pts[k + 2][along] - b[along]) >= 0.5)
      {
        continue;
      }

      var before = pts[k - 1][axis] - a[axis], after = pts[k + 2][axis] - a[axis];

      if (before * after > 0)
      {
        lanes[k] = { line: line, k: k, axis: axis, along: along, out: (before > 0) ? -1 : 1, start: a[axis],
          lo: Math.min(a[along], b[along]), hi: Math.max(a[along], b[along]),
          first: k === 1 && !line.openSource, last: k === pts.length - 3 && !line.openTarget };
      }
    }

    return lanes;
  }

  // Whether the author of the edge says how far out a lane is, at an end it
  // has or at both ends of the line: it keeps its place
  function isPinned(lane)
  {
    var room = lane.line.room;

    return (room.source === 0 && (lane.first || room.target === 0)) || (room.target === 0 && lane.last);
  }

  /**
   * Moves lanes out until the first and last pieces have their room.
   *
   * @param {Array} lines - every line on the page: { id, points: [{x, y}] from
   *   the source to the target, room: {source, target} (0: leave this end as
   *   it is; both 0: no lane of the line moves, the others keep off it),
   *   openSource, openTarget (the first or last point is not where the line
   *   ends), most (how far its lanes may move), fixed (the line stays as it is) }
   * @param {Array} boxes - every shape, absolute: { x, y, w, h }
   * @param {boolean} [second] - whether the page has what edgeVersion=2 has:
   *   a lane goes as far as it can without pushing the next one onto a shape
   * @param {boolean} [every] - whether the page has what edgeVersion=v3 has:
   *   the shorter ways are tried one by one where the search may have missed
   *   one. On the servers only: in the viewer a lane goes as far as the search
   *   takes it
   * @returns {Object} by the id of a line the lanes that moved:
   *   [{ axis, along, from, to, lo, hi }], for moved()
   */
  function widen(lines, boxes, second, every)
  {
    var out = Object.create(null);
    var work = 0;

    function isPoint(p)
    {
      return p != null && isFinite(p.x) && isFinite(p.y);
    }

    lines = lines.filter(function(line)
    {
      return line.points.every(isPoint);
    }).map(function(line)
    {
      var copy = { id: line.id, pts: pieces(line.points), room: line.room || {}, openSource: line.openSource,
        openTarget: line.openTarget, most: (line.most != null) ? line.most : Infinity };

      copy.lanes = line.fixed ? Object.create(null) : lanesOf(copy);

      return copy;
    });

    boxes = boxes.filter(function(b)
    {
      return b != null && isPoint(b) && isFinite(b.w) && isFinite(b.h);
    });

    function at(lane)
    {
      return lane.line.pts[lane.k][lane.axis];
    }

    // The shortest first or last piece at a lane, and what its ends are short of
    function lengths(lane)
    {
      var pts = lane.line.pts, room = lane.line.room;
      var first = lane.first ? Math.abs(pts[0][lane.axis] - at(lane)) : Infinity;
      var last = lane.last ? Math.abs(pts[pts.length - 1][lane.axis] - at(lane)) : Infinity;

      return { shortest: Math.min(first, last),
        missing: Math.max(0, lane.first ? (room.source || 0) - first : 0, lane.last ? (room.target || 0) - last : 0) };
    }

    // From where to where a lane runs now: the lanes next to it may have moved
    function span(lane)
    {
      var a = lane.line.pts[lane.k][lane.along], b = lane.line.pts[lane.k + 1][lane.along];

      return { lo: Math.min(a, b), hi: Math.max(a, b) };
    }

    // Whether the pieces on both sides of a lane start within a shape too
    function holds(b, lane)
    {
      var pts = lane.line.pts;

      return [pts[lane.k - 1], pts[lane.k + 2]].every(function(p)
      {
        return p.x >= b.x - 0.5 && p.x <= b.x + b.w + 0.5 && p.y >= b.y - 0.5 && p.y <= b.y + b.h + 0.5;
      });
    }

    // Whether the shapes let a lane move out by d: 0 where they do, 1 where
    // that is too far, -1 where it is not far enough to get off one
    function shapesRefuse(lane, d)
    {
      var beside = span(lane), refused = 0;
      var here = at(lane), size = (lane.axis === "x") ? "w" : "h", length = (lane.axis === "x") ? "h" : "w";
      var shortest = lengths(lane).shortest;

      work += boxes.length;

      boxes.every(function(b)
      {
        if (b[lane.along] > beside.hi + PAD || b[lane.along] + b[length] < beside.lo - PAD)
        {
          return true;
        }

        var one = (b[lane.axis] - here) * lane.out, other = (b[lane.axis] + b[size] - here) * lane.out;
        var near = Math.min(one, other), far = Math.max(one, other);

        if (far <= 0.5)
        {
          return true; // behind it
        }

        if (near < -0.5 && !holds(b, lane))
        {
          refused = (d >= far + PAD) ? 0 : -1; // across it already: only to get out of it

          return refused === 0;
        }

        // The side of the shape ahead, or of the container the line is in
        var gap = (near >= -0.5) ? near : far;

        refused = (d <= Math.max(gap - CLEARANCE, (gap - shortest) / 2) + 1e-6) ? 0 : 1;

        return refused === 0;
      });

      return refused;
    }

    // The lanes that have to move for one to move out by d, with how far each
    // does: null where a shape or a line that can't move is in the way, and
    // `tooShort` says whether a longer way might get past it, `pushed` whether
    // that is so for a lane that a shorter way might leave where it is.
    var tooShort = false, pushed = false;

    function moves(lane, d)
    {
      var plan = [{ lane: lane, by: d }];

      tooShort = false;
      pushed = false;

      for (var i = 0; i < plan.length; i++)
      {
        var step = plan[i];
        var own = step.lane;
        var here = at(own), beside = span(own);

        if (work > MAX_WORK || Math.abs(here - own.start) + step.by > own.line.most + 1e-6)
        {
          return null;
        }

        var refused = shapesRefuse(own, step.by);

        if (refused !== 0)
        {
          tooShort = refused < 0;
          pushed = tooShort && i > 0;

          return null;
        }

        for (var l = 0; l < lines.length; l++)
        {
          var pts = lines[l].pts;

          work += pts.length;

          for (var k = 0; k + 1 < pts.length; k++)
          {
            if (lines[l] === own.line && Math.abs(k - own.k) <= 1)
            {
              continue;
            }

            var a = pts[k], b = pts[k + 1];
            var one = (a[own.axis] - here) * own.out, other = (b[own.axis] - here) * own.out;
            var near = Math.min(one, other), far = Math.max(one, other);

            if (Math.max(a[own.along], b[own.along]) < beside.lo - PAD || Math.min(a[own.along], b[own.along]) > beside.hi + PAD ||
              near < -0.5 || near >= step.by + SPACING)
            {
              continue; // beside it, behind it, across it or far enough
            }

            var free = near - Math.min(near, SPACING);

            if (step.by <= free)
            {
              continue;
            }

            var next = (far - near < 0.5) ? lines[l].lanes[k] : null;

            if (next == null || next.axis !== own.axis || next.out !== own.out || isPinned(next))
            {
              if (near <= 0.5)
              {
                continue; // it starts here, or lies on top already
              }

              return null;
            }

            var known = plan.filter(function(s) { return s.lane === next; })[0];

            work += plan.length;

            if (known == null)
            {
              plan.push({ lane: next, by: step.by - free });
            }
            else if (known.by < step.by - free - 1e-6)
            {
              // Asked for more than before: looked at again with that
              var before = plan.indexOf(known);

              plan.splice(before, 1);
              i -= (before < i) ? 1 : 0;
              plan.push({ lane: next, by: step.by - free });
            }
          }
        }
      }

      return plan;
    }

    // Everything that moves for a lane to get d, or the most it can get
    function best(lane, d)
    {
      var plan = moves(lane, d);
      var stopped = pushed;

      // Looks for the longest way below d. Where a lane next to it would come to
      // lie on a shape, a longer way may get it past that one, and a shorter one
      // (stay) may not reach the lane at all
      function search(stay)
      {
        var low = 1, high = Math.ceil(d) - 1;

        while (low <= high)
        {
          var middle = Math.floor((low + high) / 2);
          var tried = moves(lane, middle);

          stopped = stopped || pushed;

          if (tried != null)
          {
            plan = tried;
            low = middle + 1;
          }
          else if (tooShort && !(stay && pushed))
          {
            low = middle + 1;
          }
          else
          {
            high = middle - 1;
          }
        }
      }

      if (plan == null)
      {
        search(false);
      }

      if (plan == null && stopped && second)
      {
        search(true);
      }

      // Each lane next to it can rule out ways of its own, so those that are
      // left may lie between others, where halving misses them
      if (stopped && every)
      {
        var found = (plan != null) ? plan[0].by : 0;

        for (var by = Math.ceil(Math.min(d, lane.line.most)) - 1, tries = 0; by > found && tries < MAX_TRIES && work <= MAX_WORK; by--, tries++)
        {
          var longer = moves(lane, by);

          if (longer != null)
          {
            return longer;
          }
        }
      }

      return plan;
    }

    lines.forEach(function(line)
    {
      Object.keys(line.lanes).forEach(function(k)
      {
        var missing = isPinned(line.lanes[k]) ? 0 : lengths(line.lanes[k]).missing;
        var plan = (missing >= 0.5) ? best(line.lanes[k], missing) : null;

        (plan || []).forEach(function(step)
        {
          var lane = step.lane, pts = lane.line.pts;

          pts[lane.k][lane.axis] += lane.out * step.by;
          pts[lane.k + 1][lane.axis] += lane.out * step.by;
        });
      });
    });

    lines.forEach(function(line)
    {
      var changed = Object.keys(line.lanes).map(function(k)
      {
        var lane = line.lanes[k];

        return { axis: lane.axis, along: lane.along, from: lane.start, to: at(lane), lo: lane.lo, hi: lane.hi };
      }).filter(function(c)
      {
        return c.from !== c.to;
      });

      if (changed.length > 0)
      {
        out[line.id] = changed;
      }
    });

    return out;
  }

  /** The points of a line after its lanes moved (what widen returned for it). */
  function moved(points, changes)
  {
    return points.map(function(p)
    {
      var copy = { x: p.x, y: p.y };

      changes.forEach(function(c)
      {
        if (Math.abs(p[c.axis] - c.from) < 0.5 && p[c.along] >= c.lo - 0.5 && p[c.along] <= c.hi + 0.5)
        {
          copy[c.axis] = Math.round((p[c.axis] + c.to - c.from) * 100) / 100;
        }
      });

      return copy;
    });
  }

  /**
   * The routes of the libavoid pass with room at their ends.
   *
   * @param {Array} vertices - the shapes as drawn: { id, x, y, w, h }
   * @param {Array} edges - { id, source, target, sourceConstraint,
   *   targetConstraint, room: {source, target}, fixed (its route stays as it is) }
   * @param {Object} routes - the waypoints by the id of the edge; not changed
   * @param {boolean} [second] - as for widen
   * @param {boolean} [every] - as for widen
   * @returns {Object} the routes, with new points where a lane moved
   */
  function widenRoutes(vertices, edges, routes, second, every)
  {
    var shapes = Object.create(null);
    var result = Object.create(null);

    vertices.forEach(function(v)
    {
      shapes[v.id] = v;
    });

    Object.keys(routes).forEach(function(id)
    {
      result[id] = routes[id];
    });

    var changes = widen(edges.map(function(e)
    {
      var route = result[e.id];

      if (route == null)
      {
        return null;
      }

      // Straight across, without waypoints: only in the way of the others
      if (route.length === 0)
      {
        var ends = straight(shapes[e.source], e.sourceConstraint, shapes[e.target], e.targetConstraint);

        return (ends != null) ? { id: e.id, points: ends } : null;
      }

      var from = endAt(shapes[e.source], e.sourceConstraint, route[0]);
      var to = endAt(shapes[e.target], e.targetConstraint, route[route.length - 1]);

      return { id: e.id, points: (from != null ? [from] : []).concat(route, to != null ? [to] : []),
        openSource: from == null, openTarget: to == null, room: (e.source === e.target) ? null : e.room,
        fixed: e.fixed };
    }).filter(Boolean), vertices, second, every);

    Object.keys(changes).forEach(function(id)
    {
      result[id] = moved(result[id], changes[id]);
    });

    return result;
  }

  return { roomFor: roomFor, widen: widen, moved: moved, widenRoutes: widenRoutes, endAt: endAt,
    straight: straight };
}

// The keys of a style as written, the last one counting. Unlike getCellStyle
// this keeps `none`, which there looks like a key that was never set.
function written(style)
{
  var map = Object.create(null);

  String(style || "").split(";").forEach(function(entry)
  {
    var pos = entry.indexOf("=");

    if (pos > 0)
    {
      map[entry.slice(0, pos).trim()] = entry.slice(pos + 1).trim();
    }
  });

  return map;
}

// How far out draw.io's own router turns at one end of an edge without
// waypoints (mxEdgeStyle.getJettySize): 10 px without a jettySize, and with
// "auto" 20 px or more, by the size of the arrow there.
function routerJetty(style, source)
{
  var end = source ? "start" : "end";
  var jetty = style[source ? "sourceJettySize" : "targetJettySize"];

  jetty = (jetty != null) ? jetty : style.jettySize;

  if (jetty == null)
  {
    return 10;
  }

  if (isFinite(parseFloat(jetty)))
  {
    return Math.max(0, parseFloat(jetty));
  }

  var type = style[end + "Arrow"];
  var size = parseFloat(style[end + "Size"]);

  return (type === "none" || (type == null && source)) ? 20 :
    Math.max(20, Math.ceil(((isFinite(size) ? size : 6) + 10) / 10) * 10);
}

/**
 * Gives the arrows of a diagram the model placed itself room where their line
 * turns back at the shape. A line with waypoints gets them moved out. A line
 * without, leaving and entering on the same side, gets the jettySize that puts
 * draw.io's router there, so that it goes on routing itself when a shape moves.
 * Only edges with an edgeVersion change. Idempotent, and a diagram without such
 * lines comes back byte-identical.
 *
 * @param {string} xml - mxGraphModel or mxfile XML
 * @returns {{xml: string, changed: number}} the XML and the number of cells
 *   that were rewritten
 */
export function makeRoomForArrows(xml)
{
  var room = createEndRoom();
  var versions = createEdgeVersions();

  return transformPages(xml, function(graph)
  {
    var model = graph.getModel();
    var boxes = [];
    var lines = [];
    var found = Object.create(null);
    var second = false;
    var third = false;

    function boxOf(cell)
    {
      var b = absoluteBounds(model, cell);

      return (b != null && b.width > 0 && b.height > 0) ? { x: b.x, y: b.y, w: b.width, h: b.height } : null;
    }

    // The box a shape covers on the page, turned as it is drawn
    function drawnBoxOf(cell)
    {
      var b = boxOf(cell);
      var angle = (b != null) ? (parseFloat(graph.getCellStyle(cell).rotation) || 0) * Math.PI / 180 : 0;

      if (angle === 0)
      {
        return b;
      }

      var cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle));
      var w = b.w * cos + b.h * sin, h = b.w * sin + b.h * cos;

      return { x: b.x + (b.w - w) / 2, y: b.y + (b.h - h) / 2, w: w, h: h };
    }

    // The ends of an edge that is drawn straight across, by draw.io's router or
    // without one, or null. The router leaves a shape at the side of its fixed
    // point; without one the line runs from point to point, whatever the sides
    // (up to version 2 the sides counted there too)
    function straightEnds(edge, style, routed)
    {
      var ends = [true, false].map(function(source)
      {
        var terminal = model.getTerminal(edge, source);
        var prefix = source ? "exit" : "entry";
        var fixed = connectionPoint(graph, edge, style, source);

        // A point elsewhere, or on a turned shape, is not known here
        if (!model.isVertex(terminal) || graph.getCellStyle(terminal).rotation ||
          (fixed == null && (style[prefix + "X"] != null || style[prefix + "Y"] != null)))
        {
          return null;
        }

        var box = boxOf(terminal);

        return (box == null) ? null : { box: box, side: (fixed != null) ? fixed.side : null,
          point: (fixed != null) ? { x: (fixed.x - box.x) / box.w, y: (fixed.y - box.y) / box.h } : null };
      });

      if (ends[0] == null || ends[1] == null)
      {
        return null;
      }

      var points = room.straight(ends[0].box, ends[0].point, ends[1].box, ends[1].point);

      if (points == null)
      {
        return null;
      }

      var across = Math.abs(points[0].y - points[1].y) < 0.5;
      var ahead = across ? points[0].x < points[1].x : points[0].y < points[1].y;
      var sides = across ? ["right", "left"] : ["bottom", "top"];

      return ends.every(function(end, i)
      {
        return !routed || end.side == null || end.side === sides[ahead ? i : 1 - i];
      }) ? points : null;
    }

    // Where one end meets its shape: the fixed point, or for an open end
    // across from the waypoint next to it. A turned shape is left out.
    function endOf(edge, style, source, next)
    {
      var fixed = connectionPoint(graph, edge, style, source);
      var prefix = source ? "exit" : "entry";
      var terminal = model.getTerminal(edge, source);

      if (fixed != null || next == null || style[prefix + "X"] != null || style[prefix + "Y"] != null ||
        terminal == null || !model.isVertex(terminal) || graph.getCellStyle(terminal).rotation)
      {
        return fixed;
      }

      return room.endAt(boxOf(terminal), null, next);
    }

    function add(edge)
    {
      var geo = model.getGeometry(edge);
      var style = graph.getCellStyle(edge);
      var origin = frameOrigin(model, edge);
      var source = model.getTerminal(edge, true), target = model.getTerminal(edge, false);

      if (geo == null || origin == null || source == null || target == null || source === target)
      {
        return;
      }

      // Drawn without a router: it never moves, the lanes of the others keep off it
      if (second && (style.edgeStyle == null || style.edgeStyle === "none") && (geo.points || []).length === 0)
      {
        var level = straightEnds(edge, style, !third);

        if (level != null)
        {
          lines.push({ id: String(lines.length), points: level, fixed: true });
        }

        return;
      }

      if (style.edgeStyle !== "orthogonalEdgeStyle" || style.curved == 1)
      {
        return;
      }

      var raw = written(model.getStyle(edge));
      var id = String(lines.length);
      var line = { id: id, room: { source: room.roomFor(raw, true, style.rounded == 1),
        target: room.roomFor(raw, false, style.rounded == 1) }, fixed: versions.versionOf(model.getStyle(edge)) < 1 };
      var points = (geo.points || []).map(function(p)
      {
        return (p != null) ? { x: p.x + origin.x, y: p.y + origin.y } : { x: NaN, y: NaN };
      });
      var from = endOf(edge, style, true, points[0]), to = endOf(edge, style, false, points[points.length - 1]);
      var sameSide = from != null && to != null && from.side != null && from.side === to.side;

      if (points.length === 0)
      {
        if (!sameSide)
        {
          line.points = straightEnds(edge, style, true);

          if (line.points != null)
          {
            lines.push(line);
          }

          return;
        }

        var distance = Math.hypot(from.x - to.x, from.y - to.y);
        var jettys = [routerJetty(raw, true), routerJetty(raw, false)];

        // Closer than its two jetties the router draws something else
        if (distance < jettys[0] + jettys[1])
        {
          return;
        }

        // One number is for both ends, so one the author gave keeps both
        if (line.room.source === 0 || line.room.target === 0)
        {
          line.room = { source: 0, target: 0 };
        }

        var axis = (from.side === "left" || from.side === "right") ? "x" : "y";
        var out = (from.side === "left" || from.side === "top") ? -1 : 1;
        var side = (out < 0) ? Math.min(from[axis], to[axis]) : Math.max(from[axis], to[axis]);
        var reach = Math.max((from[axis] - side) * out + jettys[0], (to[axis] - side) * out + jettys[1]);
        var lane = side + out * reach;

        line.points = [from, (axis === "x") ? { x: lane, y: from.y } : { x: from.x, y: lane },
          (axis === "x") ? { x: lane, y: to.y } : { x: to.x, y: lane }, to];
        line.most = Math.floor(distance / 2) - reach;
        found[id] = { edge: edge, side: side };
      }
      else
      {
        // One waypoint beside two ends on the same side stands for the lane
        var bends = (points.length === 1 && sameSide) ? [from, to].map(function(end)
        {
          return (end.side === "left" || end.side === "right") ? { x: points[0].x, y: end.y } : { x: end.x, y: points[0].y };
        }) : points;

        line.points = (from != null ? [from] : []).concat(bends, to != null ? [to] : []);
        line.openSource = from == null;
        line.openTarget = to == null;
        found[id] = { edge: edge, points: points, origin: origin };
      }

      lines.push(line);
    }

    var edges = [];

    (function visit(cell)
    {
      for (var i = 0; i < model.getChildCount(cell); i++)
      {
        var child = model.getChildAt(cell, i);

        if (model.isEdge(child))
        {
          edges.push(child);
        }
        else if (model.isVertex(child))
        {
          boxes.push(drawnBoxOf(child));
        }

        visit(child);
      }
    })(model.getRoot());

    var numbers = edges.map(function(edge)
    {
      return versions.versionOf(model.getStyle(edge));
    });

    second = versions.pageHas(2, numbers);
    third = versions.pageHas(3, numbers);
    edges.forEach(add);

    var changes = room.widen(lines, boxes, second, third);

    Object.keys(changes).forEach(function(id)
    {
      var edge = found[id].edge;

      if (found[id].points == null)
      {
        var size = Math.round(Math.abs(changes[id][0].to - found[id].side) * 10) / 10;
        var kept = String(model.getStyle(edge) || "").split(";").filter(function(entry)
        {
          return entry !== "" && !/^\s*(jettySize|sourceJettySize|targetJettySize)\s*=/.test(entry);
        });

        model.setStyle(edge, kept.concat("jettySize=" + size).join(";") + ";");
      }
      else
      {
        var geo = model.getGeometry(edge).clone();

        room.moved(found[id].points, changes[id]).forEach(function(p, i)
        {
          geo.points[i].x = p.x - found[id].origin.x;
          geo.points[i].y = p.y - found[id].origin.y;
        });

        model.setGeometry(edge, geo);
      }
    });
  });
}
