// What the draw.io editor shows for a page and its routes, as far as the model
// tells without a browser: the scene shared/route-choice.js measures. It
// follows mxGraph where that decides whether a line runs through something:
// lines end at the outline of a shape or at the label beside it
// (labelPerimeter), bends inside a shape are dropped, and the label of an edge
// goes where labelPlacement=auto puts it.

// Distance of a text to the top of its area and to the other sides
// (mxCellRenderer.getTextSpacing), and of an edge label to a bend
const TOP = 7;
const SPACING = 2;
const BEND = 4;
// How far a loop reaches to each side of its middle (the editor's grid size,
// STYLE_SEGMENT's default)
const LOOP = 10;

function number(value, fallback)
{
  return Number.isFinite(Number(value)) && value != null ? Number(value) : fallback;
}

function inside(b, p)
{
  return p.x > b.x && p.x < b.x + b.w && p.y > b.y && p.y < b.y + b.h;
}

function overlap(a, b)
{
  return a.x + 1 < b.x + b.w && a.x + a.w - 1 > b.x && a.y + 1 < b.y + b.h && a.y + a.h - 1 > b.y;
}

// The size of a label, its lines wrapped between words at `width` where the
// style wraps them. Without a width, as for the label of an edge, nothing
// wraps, as in mxText.
function sizeOf(label, style, width, blockWidth)
{
  var size = number(style.fontSize, 12);
  var bold = (number(style.fontStyle, 0) & 1) === 1;
  var widest = 0, rows = 0;

  String(label).split(/<br\s*\/?>|\n/).forEach(function(line)
  {
    var text = line.replace(/<[^<>]*>/g, "").replace(/&[a-z#0-9]+;/gi, "x");
    var x = 0;

    rows++;

    (style.whiteSpace === "wrap" && width > 0 ? text.split(/\s+/) : [text]).forEach(function(word)
    {
      var w = blockWidth(word, size, bold);

      if (x > 0 && x + size * 0.278 + w > width)
      {
        rows++;
        x = 0;
      }

      x += (x > 0 ? size * 0.278 : 0) + w;
      widest = Math.max(widest, x);
    });
  });

  return { w: widest, h: rows * size * 1.2 };
}

// Whether a vertex is a text without a shape around it. The resolved style has
// no `none`, so this reads the one written.
function isText(style, written)
{
  function none(key)
  {
    var at = written.lastIndexOf(";" + key + "=");

    return (at < 0) ? /;(text|group);/.test(written) : /^none(;|$)/.test(written.slice(at + key.length + 2));
  }

  return style.shape === "text" || (none("fillColor") && none("strokeColor") && style.shape !== "image" &&
    !/^mxgraph\./.test(style.shape));
}

// The box of a vertex's label: its area is the shape, the title bar of a
// swimlane or the place beside the shape, and it sits there as aligned
function labelBox(b, style, label, blockWidth)
{
  var area = { x: b.x, y: b.y, w: b.w, h: b.h };
  var turned = style.shape === "swimlane" && style.horizontal === 0;

  if (style.shape === "swimlane")
  {
    area[turned ? "w" : "h"] = Math.min(number(style.startSize, 40), turned ? b.w : b.h);
  }

  area.x += (style.labelPosition === "left") ? -b.w : (style.labelPosition === "right") ? b.w : 0;
  area.y += (style.verticalLabelPosition === "top") ? -b.h : (style.verticalLabelPosition === "bottom") ? b.h : 0;

  if (turned)
  {
    var text = sizeOf(label, style, area.h, blockWidth);

    return { x: area.x + (area.w - text.h) / 2, y: area.y + (area.h - text.w) / 2, w: text.h, h: text.w };
  }

  var left = SPACING + number(style.spacingLeft, 0), right = SPACING + number(style.spacingRight, 0);
  var top = number(style.spacingTop, 0), bottom = SPACING + number(style.spacingBottom, 0);
  var size = sizeOf(label, style, area.w - left - right, blockWidth);

  return {
    x: (style.align === "left") ? area.x + left : (style.align === "right") ? area.x + area.w - right - size.w :
      area.x + (area.w + left - right - size.w) / 2,
    y: (style.verticalAlign === "top") ? area.y + TOP + top : (style.verticalAlign === "bottom") ?
      area.y + area.h - bottom - size.h : area.y + (area.h + top + SPACING - bottom - size.h) / 2,
    w: size.w, h: size.h };
}

// The point where a line from `from` meets the outline of the box b: straight
// on the side it faces, else on the line to the centre
function outlinePoint(b, from)
{
  var cx = b.x + b.w / 2, cy = b.y + b.h / 2;

  if (from.x >= b.x && from.x <= b.x + b.w)
  {
    return { x: from.x, y: (from.y < cy) ? b.y : b.y + b.h };
  }

  if (from.y >= b.y && from.y <= b.y + b.h)
  {
    return { x: (from.x < cx) ? b.x : b.x + b.w, y: from.y };
  }

  var k = Math.min(b.w / 2 / Math.abs(from.x - cx), b.h / 2 / Math.abs(from.y - cy));

  return { x: cx + k * (from.x - cx), y: cy + k * (from.y - cy) };
}

// Where a line that ends at `end` on b's outline stops short of it at the
// label beside the shape (labelPerimeter=1), for pieces straight at the shape
function atLabel(b, end, from)
{
  var l = b.outside;

  if (l != null && Math.abs(from.x - end.x) < 1 && end.x > l.x && end.x < l.x + l.w)
  {
    if (l.y >= b.y + b.h - 2 && from.y > l.y + l.h)
    {
      return { x: end.x, y: l.y + l.h };
    }

    if (l.y + l.h <= b.y + 2 && from.y < l.y)
    {
      return { x: end.x, y: l.y };
    }
  }

  if (l != null && Math.abs(from.y - end.y) < 1 && end.y > l.y && end.y < l.y + l.h)
  {
    if (l.x >= b.x + b.w - 2 && from.x > l.x + l.w)
    {
      return { x: l.x + l.w, y: end.y };
    }

    if (l.x + l.w <= b.x + 2 && from.x < l.x)
    {
      return { x: l.x, y: end.y };
    }
  }

  return end;
}

/**
 * The scene of a page, as a function of its routes.
 *
 * @param {MxGraph} graph
 * @param {Array<{id: string, x: number, y: number, w: number, h: number}>} vertices - the shapes as drawn
 * @param {Object} cells - every cell by id
 * @param {function(string, number, boolean): number} blockWidth - the width of a text
 * @param {function(Object): boolean} [fits] - whether a scene, its labels only counted, is small
 *   enough to place them (`fits` of the route choice)
 * @param {boolean} [second] - whether the page has what edgeVersion=2 has: the label of an edge
 *   of one point is left out of the scene
 * @returns {function(Array, Object): Object} the scene for the edges, as given to the router, and
 *   their routes; null for one that doesn't fit
 */
export function createScene(graph, vertices, cells, blockWidth, fits, second)
{
  var model = graph.getModel();
  var bounds = Object.create(null);
  var boxes = [];
  var styles = Object.create(null);

  vertices.forEach(function(v)
  {
    var cell = cells[v.id];
    var style = graph.getCellStyle(cell);
    var label = graph.getLabel(cell);
    var b = { id: v.id, x: v.x, y: v.y, w: v.w, h: v.h, parents: [], container: false, label: null, outside: null,
      text: isText(style, ";" + (model.getStyle(cell) || "") + ";"),
      inset: (style.shape === "rhombus") ? 0.25 : (/ellipse|cloud/i.test(style.shape + " " + style.perimeter) ? 0.15 : 0) };

    bounds[v.id] = b;

    if (model.isEdge(model.getParent(cell)) || !model.isVisible(cell))
    {
      return;
    }

    for (var i = 0; i < model.getChildCount(cell); i++)
    {
      b.container = b.container || model.isVertex(model.getChildAt(cell, i));
    }

    for (var p = model.getParent(cell); p != null; p = model.getParent(p))
    {
      b.parents.push(p.id);
    }

    if (label !== "")
    {
      var l = labelBox(b, style, label, blockWidth);
      var beside = l.x >= b.x + b.w - 2 || l.x + l.w <= b.x + 2 || l.y >= b.y + b.h - 2 || l.y + l.h <= b.y + 2;

      b.label = (b.container || b.text || beside) ? l : null;
      b.outside = (beside && String(style.labelPerimeter) === "1") ? l : null;
    }

    boxes.push(b);
  });

  function styleOf(cell)
  {
    return styles[cell.id] || (styles[cell.id] = graph.getCellStyle(cell));
  }

  // The line of an edge between s and t, with the bends given
  function lineOf(edge, s, t, bends)
  {
    var from = edge.sourceConstraint, to = edge.targetConstraint;
    var a = (from != null) ? { x: s.x + from.x * s.w, y: s.y + from.y * s.h } : null;
    var b = (to != null) ? { x: t.x + to.x * t.w, y: t.y + to.y * t.h } : null;

    bends = bends.slice();

    while (bends.length > 0 && inside(s, bends[0]))
    {
      bends.shift();
    }

    while (bends.length > 0 && inside(t, bends[bends.length - 1]))
    {
      bends.pop();
    }

    a = a || outlinePoint(s, bends[0] || b || { x: t.x + t.w / 2, y: t.y + t.h / 2 });
    b = b || outlinePoint(t, bends[bends.length - 1] || a);

    var gap = Math.hypot(b.x - a.x, b.y - a.y);

    // A straight line with a floating end between shapes closer than its two
    // jetties folds back on itself
    if (bends.length === 0 && (from == null || to == null) && gap > 0 && gap < edge.sourceJetty + edge.targetJetty)
    {
      var dx = (b.x - a.x) / gap, dy = (b.y - a.y) / gap;

      bends = [{ x: a.x + dx * edge.sourceJetty, y: a.y + dy * edge.sourceJetty },
        { x: b.x - dx * edge.targetJetty, y: b.y - dy * edge.targetJetty }];
    }

    return [atLabel(s, a, bends[0] || b)].concat(bends, [atLabel(t, b, bends[bends.length - 1] || a)]);
  }

  // Whether a label of the line `own` at r would cover a shape, a title,
  // another label or another line
  function taken(r, placed, lines, own)
  {
    return boxes.some(function(b)
    {
      return (!b.container && !b.text && overlap(r, b)) || (b.label != null && overlap(r, b.label));
    }) || placed.some(function(o) { return overlap(r, o); }) || lines.some(function(line)
    {
      return line !== own && line.points.some(function(p, i)
      {
        var q = line.points[i + 1];

        // (the box around a piece, as nearly all of them are straight)
        return q != null && overlap(r, { x: Math.min(p.x, q.x) - 1, y: Math.min(p.y, q.y) - 1,
          w: Math.abs(p.x - q.x) + 2, h: Math.abs(p.y - q.y) + 2 });
      });
    });
  }

  // The label of an edge on its line: in the middle of it (at = 0) or towards
  // an end (-1 to 1); with labelPlacement=auto on the nearest piece that holds
  // it, above the line where that runs across, below it where above is taken
  function labelOn(line, size, style, geo, isTaken)
  {
    var points = line.points;
    var at = number(geo != null ? geo.x : 0, 0);
    var offset = (geo != null && geo.offset != null) ? geo.offset : { x: 0, y: 0 };
    var auto = style.labelPlacement === "auto";
    var total = 0, i;
    var pieces = [];

    for (i = 1; i < points.length; i++)
    {
      var l = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);

      pieces.push({ from: total, length: l, a: points[i - 1], b: points[i],
        across: Math.abs(points[i].y - points[i - 1].y) <= 0.15 * Math.abs(points[i].x - points[i - 1].x) });
      total += l;
    }

    var middle = total * Math.max(0, Math.min(1, (1 + at) / 2));
    var on = null, best = Infinity;

    pieces.forEach(function(piece)
    {
      var need = (piece.across ? size.w : size.h) + 2 * BEND;
      var fits = auto && offset.x === 0 && offset.y === 0 && piece.length >= need;
      var place = fits ? Math.max(piece.from + need / 2, Math.min(piece.from + piece.length - need / 2, middle)) :
        Math.max(piece.from, Math.min(piece.from + piece.length, middle));
      // (a piece without room only holds the label where no piece has room)
      var away = Math.abs(place - middle) + (auto && !fits ? total : 0);

      if (away < best)
      {
        best = away;
        on = { piece: piece, k: piece.length > 0 ? (place - piece.from) / piece.length : 0 };
      }
    });

    var cx = on.piece.a.x + on.k * (on.piece.b.x - on.piece.a.x) + number(offset.x, 0);
    var cy = on.piece.a.y + on.k * (on.piece.b.y - on.piece.a.y) + number(offset.y, 0);

    function box(up)
    {
      return { x: cx - ((style.align === "left") ? 0 : (style.align === "right") ? size.w : size.w / 2), y: cy + up,
        w: size.w, h: size.h };
    }

    var above = box(-size.h - SPACING), below = box(SPACING), over = box(-size.h / 2);

    if (auto)
    {
      return !on.piece.across ? over : (!isTaken(above) ? above : (!isTaken(below) ? below : over));
    }

    return (style.verticalAlign === "bottom") ? above : (style.verticalAlign === "top") ? below : over;
  }

  // How many labels sit on the border of a container
  function onBorder(labels)
  {
    return labels.filter(function(label)
    {
      // (letters don't fill the height of their line)
      var l = { x: label.x + 2, y: label.y + 2, w: label.w - 4, h: label.h - 4 };

      return boxes.some(function(b)
      {
        return b.container && !b.text && overlap(l, b) && !(l.x >= b.x && l.y >= b.y && l.x + l.w <= b.x + b.w &&
          l.y + l.h <= b.y + b.h);
      });
    }).length;
  }

  // The authored points of an edge, on the page
  function authored(cell, geo)
  {
    var off = { x: 0, y: 0 };

    for (var p = model.getParent(cell); p != null; p = model.getParent(p))
    {
      var frame = model.getGeometry(p);

      off = { x: off.x + number(frame != null ? frame.x : 0, 0), y: off.y + number(frame != null ? frame.y : 0, 0) };
    }

    return [geo.sourcePoint].concat(geo.points || [], [geo.targetPoint]).map(function(p)
    {
      return (p != null) ? { x: number(p.x, 0) + off.x, y: number(p.y, 0) + off.y } : null;
    });
  }

  // The line of an edge from a shape to itself, as mxEdgeStyle.Loop draws it:
  // on the side its style's direction says (west, the default, is the right of
  // the shape), two segments away, or on the side of its waypoint
  function loopOf(edge, b, bends, style)
  {
    var cx = b.x + b.w / 2, cy = b.y + b.h / 2;

    bends = bends.filter(function(q) { return !inside(b, q); });

    if (bends.length < 2)
    {
      // (one on the border counts as inside, as in mxUtils.contains)
      var p = bends.filter(function(q) { return q.x < b.x || q.x > b.x + b.w || q.y < b.y || q.y > b.y + b.h; })[0];
      var segment = number(style.segment, LOOP);
      var upright = style.direction === "north" || style.direction === "south";
      var dx = segment, dy = segment;
      var beside = (p != null) ? p.x < b.x || p.x > b.x + b.w : !upright;

      if (p != null)
      {
        dx = Math.max(upright ? 0 : segment, Math.abs(cx - p.x));
        dy = Math.max(segment, Math.abs(cy - p.y));
      }
      else
      {
        p = { x: (style.direction === "east") ? b.x - 2 * segment : b.x + b.w + 2 * segment,
          y: (style.direction === "north") ? b.y - 2 * segment : b.y + b.h + 2 * segment };
      }

      bends = beside ? [{ x: p.x, y: cy - dy }, { x: p.x, y: cy + dy }] : [{ x: cx - dx, y: p.y }, { x: cx + dx, y: p.y }];
    }

    return lineOf(edge, b, b, bends);
  }

  // The lines of the edges the router leaves as they are: with a loose end,
  // from a shape to itself, or without a route
  function unroutedLines(edges, routed)
  {
    var lines = [];
    var given = Object.create(null);

    edges.forEach(function(edge) { given[edge.id] = edge; });

    for (var id in cells)
    {
      var cell = cells[id];
      var geo = model.getGeometry(cell);

      if (!model.isEdge(cell) || routed[id] || geo == null || !model.isVisible(cell))
      {
        continue;
      }

      var ends = [bounds[(model.getTerminal(cell, true) || {}).id], bounds[(model.getTerminal(cell, false) || {}).id]];
      var points = authored(cell, geo);

      if (ends[0] != null && ends[1] != null)
      {
        // (the points for loose ends don't count here)
        points = points.slice(1, -1).filter(Boolean);
        points = (ends[0] === ends[1]) ? loopOf(given[id] || {}, ends[0], points, styleOf(cell)) :
          lineOf(given[id] || {}, ends[0], ends[1], points);
      }
      else
      {
        points = points.filter(Boolean);

        if (points.length === 0)
        {
          continue;
        }

        points = (ends[0] != null ? [outlinePoint(ends[0], points[0])] : [])
          .concat(points, ends[1] != null ? [outlinePoint(ends[1], points[points.length - 1])] : []);
      }

      lines.push({ id: id, source: (ends[0] != null) ? ends[0].id : null, target: (ends[1] != null) ? ends[1].id : null,
        points: points, labels: [] });
    }

    return lines;
  }

  return function(edges, routes)
  {
    var routed = Object.create(null);
    var placed = [];

    edges.forEach(function(edge)
    {
      var s = bounds[edge.source], t = bounds[edge.target];

      if (s != null && t != null && s !== t && model.isVisible(cells[edge.id]) &&
        Object.prototype.hasOwnProperty.call(routes, edge.id))
      {
        routed[edge.id] = { id: edge.id, source: edge.source, target: edge.target,
          points: lineOf(edge, s, t, routes[edge.id]), labels: [] };
      }
    });

    var lines = Object.keys(routed).map(function(id) { return routed[id]; }).concat(unroutedLines(edges, routed));

    // The cells with the labels of each line first: placing one compares it with
    // every shape, line and label
    lines.forEach(function(line)
    {
      var cell = cells[line.id];
      var own = [cell];

      for (var i = 0; i < model.getChildCount(cell); i++)
      {
        own.push(model.getChildAt(cell, i));
      }

      // An edge of one point has no line for a label to sit on. With the labels
      // of such an edge the page keeps the first routing, as version 1 has it.
      line.labels = (line.points.length > 1 || !second) ? own.filter(function(c) { return graph.getLabel(c) !== ""; }) : [];
    });

    if (fits != null && !fits({ lines: lines, boxes: boxes }))
    {
      return null;
    }

    // An edge of one point draws nothing a label could cover
    var drawn = lines.filter(function(line) { return line.points.length > 1; });

    lines.forEach(function(line)
    {
      line.labels = line.labels.map(function(c)
      {
        var label = labelOn(line, sizeOf(graph.getLabel(c), styleOf(c), 0, blockWidth), styleOf(c),
          model.getGeometry(c), function(r) { return taken(r, placed, drawn, line); });

        placed.push(label);

        return label;
      });
    });

    return { lines: lines, boxes: boxes, issues: onBorder(placed) };
  };
}
