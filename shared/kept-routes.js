// Which lines of a diagram that libavoid has routed before stay as they are
// when the diagram is routed again.
//
// Routing marks its edges with libavoidRouting=1 (draw.io's own key) and writes
// their waypoints. A file saved with these and sent through a tool again is an
// existing diagram, whatever rules drew it (edge-version.js): its edges have no
// edgeVersion any more, and the rules for edges without one would draw some of
// them elsewhere. So such an edge keeps its line as long as the line fits the
// shapes: only right angles, both ends at their shapes or at their connection
// points, and through no more shapes than a new route would run (where shapes
// overlap, the router has no way around them either). A line that doesn't fit, as
// a shape was moved, resized or put in its way, is routed like any other. The
// router spreads the lines it routes and can't be told of a line that is fixed,
// so where others are routed beside kept lines, apart() moves them off these.
//
// The app server's viewer gets the factory as text
// (createKeptRoutes.toString()), so it refers to nothing outside itself.

export function createKeptRoutes()
{
  // How far a point may lie off a line and still count as on it, and how deep
  // a line may run into a shape along its border
  var SLACK = 1;

  // For lines routed beside kept ones: the distance they get (the router's
  // own), the one below which they move, the smallest worth moving for, the
  // room to shapes and to the corners of the shape a line ends at, how far a
  // piece may move, and how many comparisons a page gets
  var SPACING = 14, CLOSE = 8, LEAST = 5, PAD = 8, CORNER = 4, REACH = 100, MAX_WORK = 5e7;

  /**
   * Whether an edge with this style was routed by libavoid before. The last
   * key counts, as in draw.io.
   *
   * @param {string} style
   * @returns {boolean}
   */
  function wasRouted(style)
  {
    var routed = false;

    if (typeof style === "string" && style.indexOf("libavoidRouting") >= 0)
    {
      style.split(";").forEach(function(entry)
      {
        if (/^\s*libavoidRouting\s*=/.test(entry))
        {
          routed = entry.slice(entry.indexOf("=") + 1).trim() === "1";
        }
      });
    }

    return routed;
  }

  function near(a, b)
  {
    return Math.abs(a - b) <= SLACK;
  }

  function encloses(outer, inner)
  {
    return inner.x >= outer.x - SLACK && inner.y >= outer.y - SLACK &&
      inner.x + inner.w <= outer.x + outer.w + SLACK && inner.y + inner.h <= outer.y + outer.h + SLACK;
  }

  // Whether the straight piece from a to b runs through the inside of a box
  function runsThrough(a, b, box)
  {
    return Math.max(a.x, b.x) > box.x + SLACK && Math.min(a.x, b.x) < box.x + box.w - SLACK &&
      Math.max(a.y, b.y) > box.y + SLACK && Math.min(a.y, b.y) < box.y + box.h - SLACK;
  }

  // The connection point of an end, null for a floating one
  function pinOf(box, constraint)
  {
    return (constraint == null) ? null :
      { x: box.x + constraint.x * box.w, y: box.y + constraint.y * box.h };
  }

  // Where a line whose next point is `next` meets its shape: at the connection
  // point, or straight across from `next`, also at the label outside the shape
  // (draw.io ends a line there). Null where it doesn't meet it at a right angle.
  // A line whose first point lies in its shape starts right there: from a
  // container to a shape in it, or where the router led it from the middle.
  // Where several lines share a connection point, the viewer's router spreads
  // them a few pixels off it: `miss` then says how far the line is off.
  function endAt(box, pin, next)
  {
    if (pin != null)
    {
      if (near(pin.x, next.x) || near(pin.y, next.y))
      {
        return pin;
      }

      var end = endAt(box, null, next);
      var dx = Math.abs(next.x - pin.x), dy = Math.abs(next.y - pin.y);

      return (end == null) ? null : { x: (dx < dy) ? next.x : pin.x, y: (dx < dy) ? pin.y : next.y, miss: Math.min(dx, dy) };
    }

    if (next.x > box.x && next.x < box.x + box.w &&
      next.y > box.y && next.y < box.y + box.h)
    {
      return { x: next.x, y: next.y };
    }

    var boxes = (box.label != null) ? [box, box.label] : [box];

    for (var i = 0; i < boxes.length; i++)
    {
      var b = boxes[i];
      var x = Math.min(Math.max(next.x, b.x), b.x + b.w), y = Math.min(Math.max(next.y, b.y), b.y + b.h);

      if (near(x, next.x) !== near(y, next.y))
      {
        return { x: x, y: y };
      }
    }

    return null;
  }

  // The ends of a line without waypoints, null where it can't be straight
  function straight(source, from, target, to)
  {
    if (from != null || to != null)
    {
      from = from || endAt(source, null, to);
      to = to || ((from != null) ? endAt(target, null, from) : null);

      return (from != null && to != null && (near(from.x, to.x) || near(from.y, to.y))) ? [from, to] : null;
    }

    var left = Math.max(source.x, target.x), right = Math.min(source.x + source.w, target.x + target.w);
    var top = Math.max(source.y, target.y), bottom = Math.min(source.y + source.h, target.y + target.h);
    var first;

    if (right > left && bottom < top)
    {
      first = source.y < target.y;

      return [{ x: (left + right) / 2, y: first ? source.y + source.h : source.y },
        { x: (left + right) / 2, y: first ? target.y : target.y + target.h }];
    }

    if (bottom > top && right < left)
    {
      first = source.x < target.x;

      return [{ x: first ? source.x + source.w : source.x, y: (top + bottom) / 2 },
        { x: first ? target.x : target.x + target.w, y: (top + bottom) / 2 }];
    }

    return null;
  }

  // The points of a line with these waypoints from shape to shape, null where
  // it isn't at right angles or doesn't meet them
  function pathOf(source, target, edge, line)
  {
    var from = pinOf(source, edge.sourceConstraint), to = pinOf(target, edge.targetConstraint);

    if (line.length === 0)
    {
      line = straight(source, from, target, to);
    }
    else
    {
      from = endAt(source, from, line[0]);
      to = endAt(target, to, line[line.length - 1]);
      line = (from != null && to != null) ? [from].concat(line, [to]) : null;
    }

    for (var i = 1; line != null && i < line.length; i++)
    {
      // Not finite: no number, or a point that isn't there
      if (!isFinite(line[i].x + line[i].y + line[i - 1].x + line[i - 1].y) ||
        !(near(line[i].x, line[i - 1].x) || near(line[i].y, line[i - 1].y)))
      {
        return null;
      }
    }

    return line;
  }

  // How many shapes a line with these waypoints runs through, Infinity where it
  // isn't at right angles from shape to shape, and how far it is off its
  // connection points
  function crossed(vertices, source, target, edge, waypoints)
  {
    var line = pathOf(source, target, edge, waypoints);
    var count = 0;
    var i, j;

    if (line == null)
    {
      return { count: Infinity, miss: Infinity };
    }

    for (j = 0; j < vertices.length; j++)
    {
      for (i = 1; i < line.length; i++)
      {
        // Shapes drawn around an end (a container, a band behind it) are no
        // obstacles, as for the router
        if (runsThrough(line[i - 1], line[i], vertices[j]) &&
          !(vertices[j] !== source && encloses(vertices[j], source)) &&
          !(vertices[j] !== target && encloses(vertices[j], target)))
        {
          count++;
          break;
        }
      }
    }

    return { count: count, miss: Math.max(line[0].miss || 0, line[line.length - 1].miss || 0) };
  }

  function isSame(a, b)
  {
    return a.length === b.length && a.every(function(p, i)
    {
      return p.x === b[i].x && p.y === b[i].y;
    });
  }

  /**
   * The edges that keep their line.
   *
   * @param {Array} vertices - the shapes as they are drawn, { id, x, y, w, h, label? }
   * @param {Array} edges - { id, source, target, sourceConstraint, targetConstraint, line }
   *   with the connection points as shares of the shape as drawn, and in `line`
   *   the waypoints of an edge that was routed before, null for any other
   * @param {Object} [routes] - the waypoints of a new routing by edge id. Without
   *   it only the lines stay that run through no shape
   * @returns {Object} true by the id of each edge that stays
   */
  function keep(vertices, edges, routes)
  {
    var kept = Object.create(null);
    var shapes = Object.create(null);

    vertices.forEach(function(v)
    {
      shapes[v.id] = v;
    });

    edges.forEach(function(e)
    {
      var source = shapes[e.source], target = shapes[e.target];

      if (e.line == null || source == null || target == null)
      {
        return;
      }

      var old = crossed(vertices, source, target, e, e.line);
      // Drawn by the router just as it is, there is nothing to change. Else a
      // line that doesn't fit its shapes never stays, also where the new one
      // can't be measured either
      var stays = (old.count === 0 && old.miss === 0) || (routes != null &&
        Object.prototype.hasOwnProperty.call(routes, e.id) && isSame(e.line, routes[e.id]));

      if (!stays && old.count < Infinity && routes != null)
      {
        if (Object.prototype.hasOwnProperty.call(routes, e.id))
        {
          var fresh = crossed(vertices, source, target, e, routes[e.id]);

          // Off its connection point only about as far as the new one is
          stays = old.count <= fresh.count && (old.miss === 0 || (fresh.miss > 0 && old.miss <= fresh.miss + LEAST));
        }
        else
        {
          stays = old.miss === 0;
        }
      }

      if (stays)
      {
        kept[e.id] = true;
      }
    });

    return kept;
  }

  /**
   * The edges whose line some new routing may let stay: those routed before
   * that run at right angles from shape to shape, through others or not. Where
   * the routing to compare with isn't known, these stay.
   *
   * @param {Array} vertices - as for keep()
   * @param {Array} edges - as for keep()
   * @returns {Object} true by the id of each such edge
   */
  function mayStay(vertices, edges)
  {
    var result = Object.create(null);
    var shapes = Object.create(null);

    vertices.forEach(function(v)
    {
      shapes[v.id] = v;
    });

    edges.forEach(function(e)
    {
      var source = shapes[e.source], target = shapes[e.target];

      if (e.line != null && source != null && target != null && pathOf(source, target, e, e.line) != null)
      {
        result[e.id] = true;
      }
    });

    return result;
  }

  /**
   * Whether a routing can have drawn these waypoints: the router turns at right
   * angles, so a line with a slanted piece between two of them is none of its
   * lines, and no new routing lets it stay. The pieces at the ends don't count,
   * as where they meet their shapes isn't written.
   *
   * @param {Array} line - the waypoints
   * @returns {boolean}
   */
  function isRouted(line)
  {
    return line.every(function(p, i)
    {
      return isFinite(p.x + p.y) && (i === 0 || near(p.x, line[i - 1].x) || near(p.y, line[i - 1].y));
    });
  }

  // The straight pieces of a line: { axis (the coordinate its points share),
  // along, at, lo, hi }
  function piecesOf(points)
  {
    return points.slice(1).map(function(b, i)
    {
      var a = points[i];
      var axis = (Math.abs(a.x - b.x) <= Math.abs(a.y - b.y)) ? "x" : "y", along = (axis === "x") ? "y" : "x";

      return { axis: axis, along: along, at: (a[axis] + b[axis]) / 2,
        lo: Math.min(a[along], b[along]), hi: Math.max(a[along], b[along]) };
    });
  }

  // The points of a line without those it runs straight through
  function corners(points)
  {
    var out = [];

    points.forEach(function(p)
    {
      var a = out[out.length - 2], b = out[out.length - 1];

      if (b != null && near(b.x, p.x) && near(b.y, p.y))
      {
        return;
      }

      if (a != null && ((near(a.x, b.x) && near(b.x, p.x)) || (near(a.y, b.y) && near(b.y, p.y))))
      {
        out.pop();
      }

      out.push({ x: p.x, y: p.y });
    });

    return out;
  }

  // Whether a waypoint is the very end of its line: endAt() gives it back where
  // it lies in the shape of a floating end
  function isPoint(waypoint, end)
  {
    return waypoint != null && waypoint.x === end.x && waypoint.y === end.y;
  }

  // How far two pieces that run side by side are apart, Infinity for others
  function distance(a, b)
  {
    return (a.axis === b.axis && Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo) > SLACK) ? Math.abs(a.at - b.at) : Infinity;
  }

  function crosses(a, b)
  {
    return a.axis !== b.axis && a.at > b.lo && a.at < b.hi && b.at > a.lo && b.at < a.hi;
  }

  /**
   * The routes with the kept lines in the place of their new ones, and the
   * others moved off these: the router spread them from lines that aren't
   * drawn. A piece moves sideways, only where a kept line is closer than CLOSE
   * and only where it meets no more shapes. Where the router itself laid the
   * two on one line (they leave a shape at the same point), it stays.
   *
   * @param {Array} vertices - the shapes as the router has them, { id, x, y, w, h }
   * @param {Array} edges - { id, source, target, sourceConstraint, targetConstraint, line }
   * @param {Object} routes - the waypoints of the new routing by edge id; not changed
   * @param {Object} kept - what keep() returned for these routes
   * @returns {Object} the waypoints by edge id
   */
  function apart(vertices, edges, routes, kept)
  {
    var out = Object.create(null);
    var shapes = Object.create(null);
    var fixed = [], free = [];
    var work = 0;

    Object.keys(routes).forEach(function(id)
    {
      out[id] = routes[id];
    });

    vertices.forEach(function(v)
    {
      shapes[v.id] = v;
    });

    edges.forEach(function(e)
    {
      var source = shapes[e.source], target = shapes[e.target];
      var isKept = kept[e.id] === true;
      var route = Object.prototype.hasOwnProperty.call(routes, e.id) ? routes[e.id] : null;

      if (source == null || target == null || (!isKept && route == null))
      {
        return;
      }

      var points = pathOf(source, target, e, isKept ? e.line : route);

      if (isKept)
      {
        var drawn = (route != null) ? pathOf(source, target, e, route) : null;

        out[e.id] = e.line;

        if (points != null)
        {
          fixed.push({ pieces: piecesOf(corners(points)), solved: (drawn != null) ? piecesOf(corners(drawn)) : [] });
        }
      }
      else if (points != null)
      {
        points = corners(points);
        free.push({ edge: e, source: source, target: target, points: points, pieces: piecesOf(points),
          startsInside: e.sourceConstraint == null && isPoint(route[0], points[0]),
          endsInside: e.targetConstraint == null && isPoint(route[route.length - 1], points[points.length - 1]) });
      }
    });

    if (fixed.length === 0)
    {
      return out;
    }

    // Whether piece k may lie where it does in `points`, for the line and the shapes
    function fits(line, k, points)
    {
      var before = line.points, last = points.length - 2;
      var axis = line.pieces[k].axis;
      var piece = piecesOf(points)[k];

      function onSide(box, constraint)
      {
        return constraint == null && piece.at >= box[axis] + CORNER &&
          piece.at <= box[axis] + ((axis === "x") ? box.w : box.h) - CORNER;
      }

      // An end stays on the side of its shape, at a connection point it can't move
      if ((k === 0 && !onSide(line.source, line.edge.sourceConstraint)) ||
        (k === last && !onSide(line.target, line.edge.targetConstraint)))
      {
        return false;
      }

      // The pieces beside it keep their direction and some length
      if ([k - 1, k + 1].some(function(i)
      {
        if (i < 0 || i > last) return false;

        var was = before[i + 1][axis] - before[i][axis], is = points[i + 1][axis] - points[i][axis];

        return is * was <= 0 || Math.abs(is) < Math.min(Math.abs(was), (i === 0 || i === last) ? SPACING : PAD);
      }))
      {
        return false;
      }

      work += vertices.length;

      return vertices.every(function(v)
      {
        if ((v !== line.source && encloses(v, line.source)) || (v !== line.target && encloses(v, line.target)))
        {
          return true;
        }

        var wide = { x: v.x - PAD, y: v.y - PAD, w: v.w + 2 * PAD, h: v.h + 2 * PAD };

        return [k - 1, k, k + 1].every(function(i)
        {
          return i < 0 || i > last || ((!runsThrough(points[i], points[i + 1], v) || runsThrough(before[i], before[i + 1], v)) &&
            (i !== k || !runsThrough(points[i], points[i + 1], wide) || runsThrough(before[i], before[i + 1], wide)));
        });
      });
    }

    // How crowded a line with these pieces is: what it lacks of the distance to
    // the lines beside it, and what it crosses
    function crowding(line, pieces)
    {
      var result = { lacks: 0, crossings: 0 };

      fixed.concat(free).forEach(function(other, o)
      {
        if (other === line) return;

        work += pieces.length * other.pieces.length;

        pieces.forEach(function(piece, k)
        {
          other.pieces.forEach(function(p)
          {
            if (o >= fixed.length || !line.shared[k][o])
            {
              result.lacks += Math.max(0, SPACING - distance(piece, p));
            }

            result.crossings += crosses(piece, p) ? 1 : 0;
          });
        });
      });

      return result;
    }

    // Moves piece k of a line to the best place beside the lines around it
    function move(line, k)
    {
      var piece = line.pieces[k];
      var places = Object.create(null);
      var now = null, best = null;

      fixed.concat(free).forEach(function(other)
      {
        work += other.pieces.length;

        (other === line ? [] : other.pieces).forEach(function(p)
        {
          if (p.axis === piece.axis && Math.abs(p.at - piece.at) <= REACH)
          {
            [SPACING, CLOSE, LEAST].forEach(function(d)
            {
              places[Math.round(p.at - d)] = true;
              places[Math.round(p.at + d)] = true;
            });
          }
        });
      });

      Object.keys(places).map(Number).sort(function(a, b)
      {
        return Math.abs(a - piece.at) - Math.abs(b - piece.at) || a - b;
      }).forEach(function(at)
      {
        if (work > MAX_WORK || Math.abs(at - piece.at) > REACH) return;

        var points = line.points.map(function(p, i)
        {
          var copy = { x: p.x, y: p.y };

          if (i === k || i === k + 1)
          {
            copy[piece.axis] = at;
          }

          return copy;
        });

        if (!fits(line, k, points)) return;

        now = now || crowding(line, line.pieces);

        var pieces = piecesOf(points);
        var then = crowding(line, pieces);
        var score = then.lacks + SPACING * then.crossings + Math.abs(at - piece.at) / 10;

        if (then.lacks < now.lacks - SLACK && (best == null || score < best.score))
        {
          best = { score: score, points: points, pieces: pieces };
        }
      });

      if (best != null)
      {
        line.points = best.points;
        line.pieces = best.pieces;
        line.moved = true;
      }

      return best != null;
    }

    free.forEach(function(line)
    {
      // Which pieces the router laid on one line with a kept edge
      line.shared = line.pieces.map(function(piece)
      {
        return fixed.map(function(other)
        {
          work += other.solved.length;

          return other.solved.some(function(p) { return distance(piece, p) <= SLACK; });
        });
      });

      for (var round = 0, again = true; again && round < 3; round++)
      {
        again = false;

        for (var k = 0; k < line.pieces.length && work <= MAX_WORK; k++)
        {
          var close = fixed.some(function(other, o)
          {
            work += other.pieces.length;

            return !line.shared[k][o] && other.pieces.some(function(p) { return distance(line.pieces[k], p) < CLOSE; });
          });

          again = (close && move(line, k)) || again;
        }
      }

      if (line.moved)
      {
        var a = line.points[0], b = line.points[1];

        // An end in its shape is a waypoint of the route: draw.io starts the line there
        var waypoints = line.points.slice(line.startsInside ? 0 : 1, line.points.length - (line.endsInside ? 0 : 1));

        // A straight line needs points on it to stay off the middle
        out[line.edge.id] = (waypoints.length > 0) ? waypoints : [1 / 3, 2 / 3].map(function(share)
        {
          return { x: Math.round(a.x + share * (b.x - a.x)), y: Math.round(a.y + share * (b.y - a.y)) };
        });
      }
    });

    return out;
  }

  return { wasRouted: wasRouted, keep: keep, mayStay: mayStay, isRouted: isRouted, apart: apart };
}
