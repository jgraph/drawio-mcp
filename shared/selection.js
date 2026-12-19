// The cells a user has selected in a draw.io diagram, described for the
// model. The shape is the one the tool server's get_editor_selection gives
// for a live editor (#130, draft PR #131), so a model reads a selection the
// same way wherever it comes from: per cell its id, type ("node" or "edge"),
// current label, whether the user selected it (false for a cell that is only
// there because a container around it is selected), the container it sits in
// (not a layer), the ends of a connector and the attributes of a UserObject
// (metadata). Here each cell also has its style and its own XML, which the
// editor's JSON export lacks.
//
// The MCP App's viewer runs these functions in the browser on draw.io's
// mxGraphModel (inlined with toString(), so each one holds all it needs);
// Node runs them on the headless model of shared/mx-model.js.

/**
 * Describes the selected cells and the cells inside them.
 *
 * @param {object} model - an mxGraphModel: getParent, getTerminal, isEdge,
 *   getChildCount, getChildAt, getStyle
 * @param {Array} cells - the selected cells, in the order they were selected
 * @param {object} [options] - label(cell): the label as plain text (default:
 *   the value, or the label attribute of a UserObject); xml(cell): the cell's
 *   own XML (default: none); limit: at most this many cells (default 200),
 *   the selected ones first, the rest counted in omittedCells
 * @returns {{selection: Array, omittedCells?: number}}
 */
export function describeSelection(model, cells, options)
{
  var opts = options || {};
  var limit = (opts.limit != null) ? opts.limit : 200;
  var entries = [];
  // Keyed by cell id, without a prototype: an id such as "constructor" is a
  // key like any other.
  var seen = Object.create(null);
  var chosen = Object.create(null);
  var i;

  function labelOf(cell)
  {
    var label;

    if (typeof opts.label === "function")
    {
      label = opts.label(cell);
    }
    else if (cell.value != null && typeof cell.value === "object" &&
      typeof cell.value.getAttribute === "function")
    {
      label = cell.value.getAttribute("label");
    }
    else
    {
      label = cell.value;
    }

    return (label != null) ? String(label) : "";
  }

  // A layer is a child of the root, which has no parent
  function isLayer(cell)
  {
    var parent = model.getParent(cell);

    return parent != null && model.getParent(parent) == null;
  }

  function ref(cell)
  {
    var result = { id: String(cell.id) };
    var label = labelOf(cell);

    if (label !== "")
    {
      result.label = label;
    }

    return result;
  }

  // The attributes of a UserObject other than its id, label and placeholders
  function metadataOf(cell)
  {
    var value = cell.value;

    if (value == null || typeof value !== "object" || value.attributes == null)
    {
      return null;
    }

    var data = {};
    var count = 0;

    for (var j = 0; j < value.attributes.length; j++)
    {
      var attr = value.attributes[j];

      if (attr.name !== "id" && attr.name !== "label" && attr.name !== "placeholders")
      {
        data[attr.name] = attr.value;
        count++;
      }
    }

    return (count > 0) ? data : null;
  }

  function add(cell, selected)
  {
    if (cell == null || cell.id == null || seen[cell.id] ||
      model.getParent(cell) == null || isLayer(cell))
    {
      return;
    }

    seen[cell.id] = true;

    var edge = model.isEdge(cell);
    var entry = { id: String(cell.id), type: edge ? "edge" : "node", label: labelOf(cell), selected: selected };
    var parent = model.getParent(cell);

    if (!isLayer(parent))
    {
      entry.parent = ref(parent);
    }

    if (edge)
    {
      var source = model.getTerminal(cell, true);
      var target = model.getTerminal(cell, false);

      entry.source = (source != null) ? ref(source) : null;
      entry.target = (target != null) ? ref(target) : null;
    }

    var metadata = metadataOf(cell);

    if (metadata != null)
    {
      entry.metadata = metadata;
    }

    var style = model.getStyle(cell);

    if (style != null && style !== "")
    {
      entry.style = String(style);
    }

    if (typeof opts.xml === "function")
    {
      var xml = opts.xml(cell);

      if (xml != null && xml !== "")
      {
        entry.xml = String(xml);
      }
    }

    entries.push(entry);

    // The cells inside a selected container come with it, as in the editor
    for (var k = 0; k < model.getChildCount(cell); k++)
    {
      var child = model.getChildAt(cell, k);

      add(child, child != null && chosen[child.id] === true);
    }
  }

  for (i = 0; i < cells.length; i++)
  {
    if (cells[i] != null)
    {
      chosen[cells[i].id] = true;
    }
  }

  for (i = 0; i < cells.length; i++)
  {
    add(cells[i], true);
  }

  var result = { selection: entries };

  if (entries.length > limit)
  {
    var ordered = entries.filter(function(entry) { return entry.selected; }).concat(
      entries.filter(function(entry) { return !entry.selected; }));

    result.selection = ordered.slice(0, limit);
    result.omittedCells = entries.length - limit;
  }

  return result;
}

/**
 * Makes a selection result fit into maxChars of JSON: drops the XML of the
 * cells that are only there because their container is selected, then the
 * XML of every cell (xmlOmitted: true), then the styles longer than 1,000
 * characters, the longest first (styleOmitted: true on the cell; an image's
 * style can hold a data URI longer than the whole budget), then cells from
 * the end, unselected ones first (counted in omittedCells). Changes and
 * returns the result.
 *
 * @param {{selection: Array, omittedCells?: number}} result
 * @param {number} maxChars
 * @returns {object} the result
 */
export function fitSelection(result, maxChars)
{
  function fits()
  {
    return JSON.stringify(result).length <= maxChars;
  }

  function dropXml(all)
  {
    for (var i = 0; i < result.selection.length; i++)
    {
      var entry = result.selection[i];

      if (entry.xml != null && (all || !entry.selected))
      {
        delete entry.xml;
        result.xmlOmitted = true;
      }
    }
  }

  function dropLongStyles()
  {
    var long = result.selection.filter(function(entry)
    {
      return entry.style != null && entry.style.length > 1000;
    });

    long.sort(function(a, b)
    {
      return b.style.length - a.style.length;
    });

    for (var i = 0; i < long.length && !fits(); i++)
    {
      delete long[i].style;
      long[i].styleOmitted = true;
    }
  }

  function dropCells(selected)
  {
    for (var i = result.selection.length - 1; i >= 0 && !fits(); i--)
    {
      if (result.selection[i].selected === selected)
      {
        result.selection.splice(i, 1);
        result.omittedCells = (result.omittedCells || 0) + 1;
      }
    }
  }

  if (!fits())
  {
    dropXml(false);
  }

  if (!fits())
  {
    dropXml(true);
  }

  dropLongStyles();
  dropCells(false);
  dropCells(true);

  return result;
}
