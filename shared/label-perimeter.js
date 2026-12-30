// Edges that end at labels outside the shape, for generated diagrams.
//
// draw.io ends an edge that meets a vertex on the side of a label placed
// outside the shape at the label's far edge, instead of letting it cross the
// label to the shape, when the vertex has labelPerimeter=1: the convention of
// cloud architecture diagrams, where a connection from below ends under the
// icon's name. The editor sets the key on new shapes from its sidebar and when
// the Position of a label is set to top, bottom, left or right; existing
// diagrams don't have it and stay as they are. Generated XML never has it, so
// this pass adds it to every vertex with a label outside the shape, centered on
// one side, whose style doesn't define the key: a diagram from the MCP servers
// then behaves like one drawn in the editor (draw.io's viewer and libavoid
// routing honor the key; older viewers ignore it).
//
// Idempotent, and a diagram without such vertices comes back byte-identical.

import { transformPages } from "./mx-xml.js";
import { createEdgeVersions } from "./edge-version.js";

/**
 * Whether a resolved cell style places the label outside the shape, centered
 * on one side: verticalLabelPosition top or bottom with labelPosition center,
 * or labelPosition left or right with verticalLabelPosition middle. The same
 * test as draw.io's Graph.isLabelOutsideOnSide.
 *
 * @param {Object<string, *>} style
 * @returns {boolean}
 */
export function isLabelOutsideOnSide(style)
{
  var lp = (style != null && style.labelPosition != null) ? style.labelPosition : "center";
  var vlp = (style != null && style.verticalLabelPosition != null) ? style.verticalLabelPosition : "middle";

  return (lp === "center" && (vlp === "top" || vlp === "bottom")) ||
    (vlp === "middle" && (lp === "left" || lp === "right"));
}

/**
 * Adds labelPerimeter=1 to the vertices of every page that have a label outside
 * the shape on one side and no labelPerimeter in their style.
 *
 * @param {string} xml - mxGraphModel or mxfile XML
 * @returns {{xml: string, changed: number}} the XML and the number of cells
 *   that were rewritten
 */
export function addLabelPerimeters(xml)
{
  return transformPages(xml, function(graph)
  {
    var model = graph.getModel();

    function visit(cell)
    {
      for (var i = 0; i < model.getChildCount(cell); i++)
      {
        var child = model.getChildAt(cell, i);

        if (model.isVertex(child) && graph.getLabel(child).trim().length > 0)
        {
          var style = graph.getCellStyle(child);

          if (style.labelPerimeter == null && isLabelOutsideOnSide(style))
          {
            var s = model.getStyle(child) || "";

            model.setStyle(child, s + ((s.length > 0 && s.charAt(s.length - 1) !== ";") ? ";" : "") +
              "labelPerimeter=1;");
          }
        }

        visit(child);
      }
    }

    visit(model.getRoot());
  });
}

// Edge labels of generated diagrams.
//
// Gap: draw.io (after 32.5.5) paints a label with labelBackgroundColor=default
// and defaultLabelBackgroundColor=page (Transparent in its Text tab)
// without a background and cuts its box out of the edge, so the line stops at
// the text and the page, a grid or a gradient shows behind it. Edge labels
// have the default background unless a color is set, so every edge, labeled
// or not, and the labeled label cells on edges whose background is default
// get the gap. New edges in draw.io have it in the default edge style, so a
// label that is added to an edge later in draw.io gets the gap too. Older
// viewers paint the page color (32.0.2 to 32.5.5) or the default background.
// The value gap of draw.io 32.5.6 to 32.5.8 is read the same way and left
// alone.
//
// Placement, the same for every diagram type: the text stays horizontal, so
// on a horizontal line it sits just above the line (verticalAlign=bottom) and
// the line stays whole, and on a vertical line it stays on the line, which
// breaks only for the height of the text (the gap). Straight horizontal edges
// between two shapes get the lift when the label fits above the line: between
// the shapes, where diamonds and ellipses narrow above their middle. Every
// labeled edge also gets labelPlacement=auto: draw.io (after 32.5.5) then
// finds the segment under the label when it paints it, so labels on bent and
// rerouted edges follow the same rule; older viewers ignore the key.
//
// Idempotent; labels the diagram places itself (an offset, a position along
// the edge, a vertical alignment) and explicit backgrounds are left alone.

/**
 * Absolute bounds of a vertex: its geometry plus the origins of the vertices
 * it is nested in.
 */
function absoluteBounds(model, cell)
{
  var geo = model.getGeometry(cell);

  if (geo == null || geo.relative) return null;

  var x = geo.x, y = geo.y;
  var parent = model.getParent(cell);

  while (parent != null && model.isVertex(parent))
  {
    var pg = model.getGeometry(parent);

    if (pg == null || pg.relative) return null;

    x += pg.x;
    y += pg.y;
    parent = model.getParent(parent);
  }

  return { x: x, y: y, width: geo.width, height: geo.height };
}

/**
 * How far the outline of a shape is inside its bounds at the given distance
 * above or below its middle, on the left and right: zero for rectangles,
 * growing for diamonds and ellipses.
 */
function insetAt(style, bounds, dy)
{
  var half = bounds.height / 2;
  var t = Math.min(1, Math.abs(dy) / half);
  var shape = style.shape;

  if (shape === "rhombus" || style.perimeter === "rhombusPerimeter")
  {
    return bounds.width / 2 * t;
  }
  else if (shape === "ellipse" || shape === "doubleEllipse" || style.perimeter === "ellipsePerimeter")
  {
    return bounds.width / 2 * (1 - Math.sqrt(1 - t * t));
  }

  return 0;
}

/**
 * Estimated label size, as mx-model's getSizeForString: 0.6 em per character
 * (0.64 bold), 1.2 em per line, plus the default spacing of 2 on each side.
 */
function labelSize(text, style)
{
  var size = (typeof style.fontSize === "number") ? style.fontSize : 11;
  var bold = (typeof style.fontStyle === "number" && (style.fontStyle & 1) === 1);
  var lines = String(text).split(/<br\s*\/?>|\n/);
  var longest = 0;

  for (var i = 0; i < lines.length; i++)
  {
    longest = Math.max(longest, lines[i].replace(/<[^>]*>/g, "").replace(/&[a-z#0-9]+;/gi, "x").length);
  }

  return { width: longest * size * (bold ? 0.64 : 0.6) + 4, height: lines.length * size * 1.2 + 4 };
}

function hasKey(style, key)
{
  return new RegExp("(^|;)" + key + "=").test(style || "");
}

function appendStyle(model, cell, entries)
{
  var s = model.getStyle(cell) || "";

  model.setStyle(cell, s + ((s.length > 0 && s.charAt(s.length - 1) !== ";") ? ";" : "") + entries);
}

/**
 * The point where an edge leaves or enters a vertex with a fixed connection
 * point (exitX/exitY, entryX/entryY), or null for a floating end.
 */
function fixedPoint(style, bounds, prefix)
{
  var x = style[prefix + "X"], y = style[prefix + "Y"];

  if (typeof x !== "number" || typeof y !== "number")
  {
    return null;
  }

  return { x: bounds.x + x * bounds.width, y: bounds.y + y * bounds.height, side: (x === 0 || x === 1) ? "h" : "v" };
}

/**
 * Whether the label of the given edge should sit above the line: a straight
 * horizontal edge between two vertices, side by side, with room for the
 * label above the line between them.
 */
function isLabelAboveLine(graph, edge, style)
{
  var model = graph.getModel();
  var source = model.getTerminal(edge, true);
  var target = model.getTerminal(edge, false);
  var geo = model.getGeometry(edge);
  var raw = model.getStyle(edge) || "";

  if (source == null || target == null || geo == null || !model.isVertex(source) || !model.isVertex(target) ||
    (geo.points != null && geo.points.length > 0) || (geo.offset != null && (geo.offset.x !== 0 || geo.offset.y !== 0)) ||
    hasKey(raw, "verticalAlign") || hasKey(raw, "labelPosition") || hasKey(raw, "verticalLabelPosition") ||
    style.curved == 1 || /Elbow|elbowEdgeStyle|entityRelation|segmentEdgeStyle/.test(style.edgeStyle || ""))
  {
    return false;
  }

  var a = absoluteBounds(model, source);
  var b = absoluteBounds(model, target);

  if (a == null || b == null)
  {
    return false;
  }

  // The line runs where the fixed connection points are, or between the
  // middles of the shapes, and both ends must leave from facing sides.
  var exit = fixedPoint(style, a, "exit");
  var entry = fixedPoint(style, b, "entry");

  if ((exit != null && exit.side !== "h") || (entry != null && entry.side !== "h"))
  {
    return false;
  }

  var y1 = (exit != null) ? exit.y : a.y + a.height / 2;
  var y2 = (entry != null) ? entry.y : b.y + b.height / 2;

  if (Math.abs(y1 - y2) > 2 || (exit == null && entry == null && Math.abs((a.y + a.height / 2) - (b.y + b.height / 2)) > 2))
  {
    return false;
  }

  var left = (a.x <= b.x) ? a : b;
  var right = (left === a) ? b : a;
  var gap = right.x - (left.x + left.width);

  // A label moved along the edge (geometry x) is where the diagram wants it.
  if (gap <= 0 || (geo.x != null && geo.x !== 0))
  {
    return false;
  }

  var leftStyle = graph.getCellStyle(left === a ? source : target);
  var rightStyle = graph.getCellStyle(left === a ? target : source);
  var size = labelSize(graph.getLabel(edge), style);
  var dy = Math.abs(y1 - (left.y + left.height / 2)) + size.height / 2;
  // Centered between the shapes, so the side with less room decides.
  var room = gap + 2 * Math.min(insetAt(leftStyle, left, dy), insetAt(rightStyle, right, dy));

  return size.width <= room;
}

/**
 * Adds the label gap to all edges and to the labeled label cells of edges,
 * and moves the labels of straight horizontal edges above the line where
 * they fit.
 *
 * @param {string} xml - mxGraphModel or mxfile XML
 * @returns {{xml: string, changed: number}} the XML and the number of cells
 *   that were rewritten
 */
export function fitEdgeLabels(xml)
{
  return transformPages(xml, function(graph)
  {
    var model = graph.getModel();

    // The entries that give a label the gap: none for an explicit background
    // (a color or none, which the resolved style drops) or an existing key.
    function gapEntries(cell)
    {
      var raw = model.getStyle(cell) || "";
      var bg = /(^|;)labelBackgroundColor=([^;]*)/.exec(raw);

      if (hasKey(raw, "defaultLabelBackgroundColor") || (bg != null && bg[2] !== "default"))
      {
        return "";
      }

      return ((bg == null) ? "labelBackgroundColor=default;" : "") + "defaultLabelBackgroundColor=page;";
    }

    function visit(cell)
    {
      for (var i = 0; i < model.getChildCount(cell); i++)
      {
        var child = model.getChildAt(cell, i);
        var labeled = graph.getLabel(child).trim().length > 0;
        var onEdge = model.isVertex(child) && model.isEdge(cell);

        if (model.isEdge(child) || (labeled && onEdge))
        {
          var style = graph.getCellStyle(child);
          var entries = gapEntries(child);

          if (labeled && model.isEdge(child) && isLabelAboveLine(graph, child, style))
          {
            entries += "verticalAlign=bottom;";
          }

          if (labeled && model.isEdge(child) && !hasKey(model.getStyle(child), "labelPlacement") &&
            !hasKey(model.getStyle(child), "verticalAlign") && style.horizontal != 0)
          {
            entries += "labelPlacement=auto;";
          }

          if (entries.length > 0)
          {
            appendStyle(model, child, entries);
          }
        }

        visit(child);
      }
    }

    visit(model.getRoot());
  });
}

// Room for edge labels in diagrams the model placed itself.
//
// A model that places its shapes on a grid (columns 180 px apart, rows 120 px
// apart) leaves 20 to 40 px between the shapes of a row, and the label of an
// edge between them is wider: it sticks to the shapes or hides under one. This
// pass opens the gap where a labeled straight edge between two shapes side by
// side or stacked needs it, also where their middles differ (on the grid they
// share their tops or left sides, so draw.io draws a Z or a slanted line with
// the label in the middle of the gap), as draw.io's space tool does:
// everything beyond the middle of the gap moves by the missing room, rounded
// up to 10 px, so the columns and rows of the grid stay aligned; containers
// across the middle and shapes that span both ends grow, waypoints beyond it
// move. A horizontal
// label needs its width plus 8 px on each side, measured over its whole box
// where fitEdgeLabels puts it (above a level line, else on its middle: a
// diamond or ellipse leaves more room only where its outline clears the
// label's nearest point); a label on a vertical line needs its height plus
// 4 px above and below. A name outside a shape on the side facing the gap
// takes room from it. Edges whose label the diagram places itself (as
// fitEdgeLabels), bent or routed edges, ends that share no row or column
// (the edge bends around a corner), fixed connection points facing away from
// the other end, edges with a shape on the line between their ends, and two
// cells of a stack that touch are left alone.
//
// For diagrams the model placed itself, before fitEdgeLabels; layouts that
// place the shapes or reserve room for labels themselves (ELK, the semantic
// engine) don't need it.
// Idempotent, and a diagram with room for its labels comes back byte-identical.

var ROOM_STEP = 10;
var ROOM_MARGIN_ALONG = 8;
var ROOM_MARGIN_ACROSS = 4;

/**
 * The bounds of a vertex along one axis: start and size along it, and the
 * same across it.
 */
function onAxis(bounds, horizontal)
{
  return horizontal ?
    { start: bounds.x, end: bounds.x + bounds.width, from: bounds.y, to: bounds.y + bounds.height } :
    { start: bounds.y, end: bounds.y + bounds.height, from: bounds.x, to: bounds.x + bounds.width };
}

/**
 * Where the line of an edge runs across the axis at one end: at its fixed
 * connection point, which must be on the side facing the other end (right or
 * bottom on the first vertex along the axis, left or top on the second), or
 * at the middle of the vertex. Undefined if the point is on another side: an
 * edge that leaves away from the other end runs around the shapes.
 */
function lineAt(style, bounds, prefix, horizontal, first)
{
  var x = style[prefix + "X"], y = style[prefix + "Y"];
  var facing = first ? 1 : 0;

  if (typeof x !== "number" || typeof y !== "number")
  {
    return horizontal ? bounds.y + bounds.height / 2 : bounds.x + bounds.width / 2;
  }
  else if (horizontal && x === facing)
  {
    return bounds.y + y * bounds.height;
  }
  else if (!horizontal && y === facing)
  {
    return bounds.x + x * bounds.width;
  }

  return undefined;
}

/**
 * How far a range across the axis is from a value: zero when it contains it.
 */
function distanceTo(value, from, to)
{
  return (value < from) ? from - value : ((value > to) ? value - to : 0);
}

/**
 * How far the name of a vertex reaches into the gap along the axis when it
 * is placed outside the shape on the side facing the other end (right or
 * bottom of the first vertex, left or top of the second) and lies beside the
 * edge label across the axis (from, to): the label must clear the name, and
 * draw.io ends the edge at it (labelPerimeter). Zero otherwise.
 */
function nameInGap(graph, cell, bounds, horizontal, first, from, to)
{
  var style = graph.getCellStyle(cell);
  var text = graph.getLabel(cell);
  var side = horizontal ? style.labelPosition : style.verticalLabelPosition;

  if (!isLabelOutsideOnSide(style) || text.trim().length === 0 ||
    side !== (horizontal ? (first ? "right" : "left") : (first ? "bottom" : "top")))
  {
    return 0;
  }

  var size = labelSize(text, style);
  var middle = horizontal ? bounds.y + bounds.height / 2 : bounds.x + bounds.width / 2;
  var across = (horizontal ? size.height : size.width) / 2;

  return (middle - across < to && middle + across > from) ? (horizontal ? size.width : size.height) : 0;
}

/**
 * The room a labeled straight edge between two vertices needs and has, or
 * null for edges this pass leaves alone.
 */
function labelRoom(graph, edge, style)
{
  var model = graph.getModel();
  var source = model.getTerminal(edge, true);
  var target = model.getTerminal(edge, false);
  var geo = model.getGeometry(edge);
  var raw = model.getStyle(edge) || "";

  if (source == null || target == null || geo == null || !model.isVertex(source) || !model.isVertex(target) ||
    model.isAncestor(source, target) || model.isAncestor(target, source) ||
    (geo.points != null && geo.points.length > 0) || (geo.offset != null && (geo.offset.x !== 0 || geo.offset.y !== 0)) ||
    (geo.x != null && geo.x !== 0) || style.horizontal == 0 ||
    hasKey(raw, "verticalAlign") || hasKey(raw, "labelPosition") || hasKey(raw, "verticalLabelPosition") ||
    style.curved == 1 || /Elbow|elbowEdgeStyle|entityRelation|segmentEdgeStyle/.test(style.edgeStyle || ""))
  {
    return null;
  }

  var a = absoluteBounds(model, source);
  var b = absoluteBounds(model, target);

  if (a == null || b == null)
  {
    return null;
  }

  // Side by side or stacked, with the line straight between them.
  var horizontal = a.x + a.width <= b.x || b.x + b.width <= a.x;

  if (!horizontal && !(a.y + a.height <= b.y || b.y + b.height <= a.y))
  {
    return null;
  }

  var aFirst = horizontal ? a.x <= b.x : a.y <= b.y;
  var l1 = lineAt(style, a, "exit", horizontal, aFirst);
  var l2 = lineAt(style, b, "entry", horizontal, !aFirst);

  if (l1 === undefined || l2 === undefined)
  {
    return null;
  }

  var first = aFirst ? a : b;
  var second = aFirst ? b : a;
  var firstCell = aFirst ? source : target;
  var secondCell = aFirst ? target : source;
  var p = onAxis(first, horizontal);
  var q = onAxis(second, horizontal);

  // In one row or column: shapes on a grid share their tops or left sides,
  // not their middles, so a decision's line leaves 15 px below the line into
  // the step beside it. draw.io draws such an edge as a Z (right angles) or
  // slanted (straight), with the label in the middle of the gap all the same.
  // Shapes that don't overlap across the axis get a bend around a corner.
  if (Math.min(p.to, q.to) <= Math.max(p.from, q.from))
  {
    return null;
  }

  var gap = q.start - p.end;
  var line = (l1 + l2) / 2;
  var level = Math.abs(l1 - l2) <= 2;
  var size = labelSize(graph.getLabel(edge), style);
  var across = horizontal ? size.height : size.width;
  // The label across the axis: above a level horizontal line, as
  // fitEdgeLabels places it, or centered on the middle of the line, where
  // draw.io puts it on a vertical line, a Z or a slanted line.
  var from = (horizontal && level) ? line - across : line - across / 2;
  var to = (horizontal && level) ? line : line + across / 2;
  // Names outside the shapes on the sides facing the gap take room from it.
  var firstName = nameInGap(graph, firstCell, first, horizontal, true, from, to);
  var secondName = nameInGap(graph, secondCell, second, horizontal, false, from, to);
  var room = gap - firstName - secondName, need, half;

  if (horizontal)
  {
    // Diamonds and ellipses narrow away from their middle: the label clears
    // each one at its own point nearest to that middle, where the outline
    // reaches furthest into the gap. A name in the gap is a rectangle.
    room += 2 * Math.min(
      (firstName > 0) ? 0 : insetAt(graph.getCellStyle(firstCell), first,
        distanceTo(first.y + first.height / 2, from, to)),
      (secondName > 0) ? 0 : insetAt(graph.getCellStyle(secondCell), second,
        distanceTo(second.y + second.height / 2, from, to)));
    need = size.width + 2 * ROOM_MARGIN_ALONG;
    half = size.height;
  }
  else
  {
    need = size.height + 2 * ROOM_MARGIN_ACROSS;
    half = size.width / 2 + ROOM_MARGIN_ACROSS;
  }

  // The band across the axis that the line and its label take in the gap.
  return { horizontal: horizontal, ends: [source, target], firstCell: firstCell, first: p, second: q,
    from: Math.min(l1, l2) - half, to: Math.max(l1, l2) + half, gap: gap, room: room, need: need };
}

/**
 * Whether another vertex lies on the line between the ends of an edge: a
 * vertex that is neither end, nor around or inside one of them.
 */
function isBlocked(graph, r)
{
  var model = graph.getModel();
  var blocked = false;

  function isRelated(cell)
  {
    for (var i = 0; i < r.ends.length; i++)
    {
      if (model.isAncestor(cell, r.ends[i]) || model.isAncestor(r.ends[i], cell))
      {
        return true;
      }
    }

    return false;
  }

  function visit(cell)
  {
    for (var i = 0; i < model.getChildCount(cell) && !blocked; i++)
    {
      var child = model.getChildAt(cell, i);

      if (model.isVertex(child) && !isRelated(child))
      {
        var bounds = absoluteBounds(model, child);

        if (bounds != null)
        {
          var v = onAxis(bounds, r.horizontal);
          // A shape behind one of the ends, such as a zone drawn around it.
          var around = (v.start <= r.first.start && v.end >= r.first.end && v.from <= r.first.from && v.to >= r.first.to) ||
            (v.start <= r.second.start && v.end >= r.second.end && v.from <= r.second.from && v.to >= r.second.to);

          blocked = !around && v.start < r.second.start && v.end > r.first.end &&
            v.from < r.to && v.to > r.from;
        }
      }

      if (!model.isEdge(child))
      {
        visit(child);
      }
    }
  }

  visit(model.getRoot());

  return blocked;
}

/**
 * Whether a cell is a stack or a table, whose children fill it without gaps.
 */
function isStack(graph, cell)
{
  if (cell == null || !graph.getModel().isVertex(cell))
  {
    return false;
  }

  var style = graph.getCellStyle(cell);

  return style.childLayout === "stackLayout" || style.childLayout === "tableLayout" ||
    style.shape === "table" || style.shape === "tableRow";
}

/**
 * Whether a vertex that ends on the line where the space goes in grows with
 * the stack around it instead of staying before the line (insertSpace): its
 * stack, or the stack that stack ends in, runs across the line. The cell after
 * it in the stack then stays beside it, and no gap opens.
 */
function growsWithStack(graph, cell, horizontal, at)
{
  var model = graph.getModel();
  var parent = model.getParent(cell);

  while (isStack(graph, parent))
  {
    var bounds = absoluteBounds(model, parent);

    if (bounds == null || (horizontal ? bounds.x + bounds.width : bounds.y + bounds.height) > at)
    {
      return true;
    }

    parent = model.getParent(parent);
  }

  return false;
}

/**
 * Moves everything beyond a line across the axis by the given size, as
 * draw.io's space tool: vertices beyond it move, containers across it and
 * shapes across it that span both ends of the edge grow, as do the children
 * of stacks and tables across it or ending on it, other shapes across it go
 * with the side their middle is on, and the waypoints and loose ends of edges
 * beyond it move.
 */
function insertSpace(graph, horizontal, at, size, span)
{
  var model = graph.getModel();
  var key = horizontal ? "x" : "y";
  var extent = horizontal ? "width" : "height";

  function shift(point, oldOrigin, newOrigin)
  {
    if (point == null)
    {
      return null;
    }

    var p = point.clone();
    var abs = point[key] + oldOrigin;

    p[key] = ((abs >= at) ? abs + size : abs) - newOrigin;

    return p;
  }

  function grows(cell, start, end)
  {
    var style = graph.getCellStyle(cell);

    for (var i = 0; i < model.getChildCount(cell); i++)
    {
      var child = model.getChildAt(cell, i);
      var geo = model.getGeometry(child);

      if (model.isVertex(child) && geo != null && !geo.relative)
      {
        return true;
      }
    }

    if (style.container == 1 || style.shape === "swimlane" || style.shape === "table" || style.shape === "tableRow")
    {
      return true;
    }

    return style.aspect !== "fixed" && start <= span.start && end >= span.end;
  }

  function visit(cell, oldOrigin, newOrigin, grew)
  {
    // The children of a stack or a table fill it without gaps: when it
    // grows, the one across the line, or ending on it, grows too, so no
    // hole opens.
    var stacked = grew && isStack(graph, cell);

    for (var i = 0; i < model.getChildCount(cell); i++)
    {
      var child = model.getChildAt(cell, i);
      var geo = model.getGeometry(child);

      if (model.isEdge(child))
      {
        if (geo != null)
        {
          var g = geo.clone();

          g.points = (geo.points != null) ? geo.points.map(function(point)
          {
            return shift(point, oldOrigin, newOrigin);
          }) : null;
          g.sourcePoint = shift(geo.sourcePoint, oldOrigin, newOrigin);
          g.targetPoint = shift(geo.targetPoint, oldOrigin, newOrigin);
          model.setGeometry(child, g);
        }
      }
      else if (model.isVertex(child))
      {
        if (geo != null && !geo.relative)
        {
          var start = geo[key] + oldOrigin;
          var end = start + geo[extent];
          var newStart = start, newEnd = end;

          if (start >= at)
          {
            newStart += size;
            newEnd += size;
          }
          else if (end > at || (stacked && end === at))
          {
            if (stacked || grows(child, start, end))
            {
              newEnd += size;
            }
            else if (start + (end - start) / 2 >= at)
            {
              newStart += size;
              newEnd += size;
            }
          }

          var moved = geo.clone();

          moved[key] = newStart - newOrigin;
          moved[extent] = newEnd - newStart;
          model.setGeometry(child, moved);
          visit(child, start, newStart, newEnd - newStart > end - start);
        }
      }
      else
      {
        visit(child, oldOrigin, newOrigin, false);
      }
    }
  }

  visit(model.getRoot(), 0, 0, false);
}

/**
 * Opens the gap between two shapes where the label of a straight edge
 * between them has no room.
 * Only on a page whose edges all have an edgeVersion (edge-version.js), as
 * this moves shapes: an existing diagram stays as it is.
 *
 * @param {string} xml - mxGraphModel or mxfile XML
 * @returns {{xml: string, changed: number}} the XML and the number of cells
 *   that were rewritten
 */
export function makeRoomForEdgeLabels(xml)
{
  var versions = createEdgeVersions();

  return transformPages(xml, function(graph)
  {
    var model = graph.getModel();
    var edges = [];
    var existing = false;

    function collect(cell)
    {
      for (var i = 0; i < model.getChildCount(cell); i++)
      {
        var child = model.getChildAt(cell, i);

        if (model.isEdge(child))
        {
          existing = existing || versions.versionOf(model.getStyle(child)) < 1;

          if (graph.getLabel(child).trim().length > 0)
          {
            edges.push(child);
          }
        }

        collect(child);
      }
    }

    collect(model.getRoot());

    if (existing)
    {
      return;
    }

    // One edge at a time, each measured after the room the ones before it made.
    for (var i = 0; i < edges.length; i++)
    {
      var r = labelRoom(graph, edges[i], graph.getCellStyle(edges[i]));

      // Two cells of a stack that touch can't be pulled apart: the first one
      // would grow up to the second, on every run.
      if (r != null && r.gap >= 0 && r.need > r.room && !isBlocked(graph, r) &&
        !(r.gap === 0 && growsWithStack(graph, r.firstCell, r.horizontal, r.first.end)))
      {
        var size = Math.ceil((r.need - r.room) / ROOM_STEP) * ROOM_STEP;

        insertSpace(graph, r.horizontal, r.first.end + r.gap / 2, size,
          { start: Math.min(r.first.start, r.second.start), end: Math.max(r.first.end, r.second.end) });
      }
    }
  });
}
