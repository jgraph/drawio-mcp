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
// a shape was moved, resized or put in its way, is routed like any other.
//
// The app server's viewer gets the factory as text
// (createKeptRoutes.toString()), so it refers to nothing outside itself.

export function createKeptRoutes()
{
  // How far a point may lie off a line and still count as on it, and how deep
  // a line may run into a shape along its border
  var SLACK = 1;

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
  function endAt(box, pin, next)
  {
    if (pin != null)
    {
      return (near(pin.x, next.x) || near(pin.y, next.y)) ? pin : null;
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

  // How many shapes a line with these waypoints runs through, Infinity where it
  // isn't at right angles from shape to shape
  function crossed(vertices, source, target, edge, line)
  {
    var from = pinOf(source, edge.sourceConstraint), to = pinOf(target, edge.targetConstraint);
    var count = 0;
    var i, j;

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

    if (line == null)
    {
      return Infinity;
    }

    for (i = 1; i < line.length; i++)
    {
      // Not finite: no number, or a point that isn't there
      if (!isFinite(line[i].x + line[i].y + line[i - 1].x + line[i - 1].y) ||
        !(near(line[i].x, line[i - 1].x) || near(line[i].y, line[i - 1].y)))
      {
        return Infinity;
      }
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

    return count;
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

      var count = crossed(vertices, source, target, e, e.line);

      // An edge the router has no route for stays as it is anyway
      if (count === 0 || (routes != null && (!Object.prototype.hasOwnProperty.call(routes, e.id) ||
        count <= crossed(vertices, source, target, e, routes[e.id]))))
      {
        kept[e.id] = true;
      }
    });

    return kept;
  }

  return { wasRouted: wasRouted, keep: keep };
}
