import { test } from "node:test";
import assert from "node:assert/strict";
import { MxCell, MxGraphModel } from "../../shared/mx-model.js";
import { describeSelection } from "../../shared/selection.js";
import { composeSelection } from "../src/live-editor.js";

// The same selection, described twice: by the tool server's
// get_editor_selection, which gets the live editor's JSON export
// (composeSelection), and by the app server's inline viewer, which has the
// model (describeSelection in shared/selection.js). A model reads a selection
// the same way wherever it comes from, so both must give the same cells with
// the same keys; the viewer only adds each cell's style and XML.
//
// jsonExport below follows draw.io's own export, EditorUi.getJsonForPage and
// getJsonForExportCell (drawio-dev, src/main/webapp/js/diagramly/EditorUi.js),
// for labels without HTML: the editor writes the text of an HTML label, the
// viewer the text it shows, which only a browser can compare.

// The editor's JSON for one cell: id, type, parent, connector ends, label
// (left out when empty) and the attributes of a UserObject but label, id and
// placeholders as metadata
function exportCell(cell, isLayer)
{
  const result = { id: cell.id };

  result.type = isLayer ? "layer" : (cell.edge ? "edge" : (cell.vertex ? "node" : "group"));

  if (!isLayer && cell.parent != null)
  {
    result.parent = cell.parent.id;
  }

  if (cell.edge)
  {
    if (cell.source != null)
    {
      result.source = cell.source.id;
    }

    if (cell.target != null)
    {
      result.target = cell.target.id;
    }
  }

  const value = cell.value;

  if (value != null && typeof value === "object")
  {
    const label = value.getAttribute("label");

    if (label != null && label !== "")
    {
      result.label = label;
    }

    const metadata = {};
    let count = 0;

    for (const attr of value.attributes)
    {
      if (["label", "id", "placeholders"].indexOf(attr.name) < 0)
      {
        metadata[attr.name] = attr.value;
        count++;
      }
    }

    if (count > 0)
    {
      result.metadata = metadata;
    }
  }
  else if (typeof value === "string" && value !== "")
  {
    result.label = value;
  }

  return result;
}

function isLayer(model, cell)
{
  return cell.parent != null && cell.parent === model.root;
}

// The editor's export of the current page ({selection: false}) or of the
// selection ({selection: true}): a selected cell whose ancestor is selected
// too comes only with that ancestor, each cell with all cells inside it
function jsonExport(model, selectionCells)
{
  const cells = [];

  function addCell(cell, layer)
  {
    cells.push(exportCell(cell, layer));

    for (const child of cell.children)
    {
      addCell(child, false);
    }
  }

  if (selectionCells != null)
  {
    const selected = new Set(selectionCells.map(function(cell) { return cell.id; }));

    for (const cell of selectionCells)
    {
      let nested = false;

      for (let ancestor = cell.parent; ancestor != null; ancestor = ancestor.parent)
      {
        if (selected.has(ancestor.id))
        {
          nested = true;
          break;
        }
      }

      if (!nested)
      {
        addCell(cell, isLayer(model, cell));
      }
    }
  }
  else
  {
    for (const layer of model.root.children)
    {
      addCell(layer, true);
    }
  }

  return { version: "test", pages: [{ id: "page-1", name: "Page-1", cells }] };
}

// get_editor_selection's cells and omittedCells for a selection
function fromEditor(model, cells)
{
  const result = composeSelection(jsonExport(model, cells), jsonExport(model, null));
  const out = { selection: result.selection };

  if (result.omittedCells != null)
  {
    out.omittedCells = result.omittedCells;
  }

  return out;
}

// The viewer's, without the style it adds
function fromViewer(model, cells)
{
  const result = describeSelection(model, cells);
  const out =
  {
    selection: result.selection.map(function(entry)
    {
      const copy = Object.assign({}, entry);

      delete copy.style;
      delete copy.xml;

      return copy;
    }),
  };

  if (result.omittedCells != null)
  {
    out.omittedCells = result.omittedCells;
  }

  return out;
}

function userObject(attrs)
{
  return {
    attributes: Object.keys(attrs).map(function(name) { return { name, value: attrs[name] }; }),
    getAttribute: function(name) { return (name in attrs) ? attrs[name] : null; },
  };
}

// Three connected boxes, a lane with a task, a group and a connector inside
// it, a UserObject with metadata, a connector with a loose end and a label
// of its own (a child cell), and a cell that is neither a shape nor a
// connector, on one layer
function diagram()
{
  const root = new MxCell("0");
  const layer = new MxCell("1");
  const model = new MxGraphModel(root);

  model.add(root, layer);

  function vertex(id, label, parent)
  {
    const cell = new MxCell(id, label, "rounded=1;");

    cell.vertex = true;
    model.add(parent || layer, cell);

    return cell;
  }

  function edge(id, label, source, target, parent)
  {
    const cell = new MxCell(id, label, "edgeStyle=orthogonalEdgeStyle;");

    cell.edge = true;
    cell.source = source;
    cell.target = target;
    model.add(parent || layer, cell);

    return cell;
  }

  const a = vertex("a", "Cart");
  const b = vertex("b", userObject({ id: "b", label: "Payment", placeholders: "1", owner: "Ops", tier: "2" }));
  const c = vertex("c", "Receipt");
  const e1 = edge("e1", "", a, b);
  const e2 = edge("e2", "ok", b, c);
  const lane = vertex("lane", "Support");
  const t = vertex("t", "Triage", lane);
  const group = vertex("group", "", lane);
  const g1 = vertex("g1", "Reply", group);
  const g2 = vertex("g2", "Close", group);
  const inner = edge("inner", "then", g1, g2, group);
  const x = vertex("x", "Outside");
  const loose = edge("loose", "", null, x);
  const looseLabel = vertex("looseLabel", "maybe", loose);
  const bare = new MxCell("bare", "Bare");

  model.add(layer, bare);

  return { model, layer, a, b, c, e1, e2, lane, t, group, g1, g2, inner, x, loose, looseLabel, bare };
}

function assertSame(model, cells)
{
  const editor = fromEditor(model, cells);

  assert.deepEqual(editor, fromViewer(model, cells));

  return editor;
}

test("one box: the same entry from the editor's export and from the model", function()
{
  const d = diagram();
  const result = assertSame(d.model, [d.a]);

  assert.deepEqual(result.selection, [{ id: "a", type: "node", label: "Cart", selected: true }]);
});

test("boxes and connectors: the same ends with their labels, in the order selected", function()
{
  const d = diagram();
  const result = assertSame(d.model, [d.e2, d.a, d.e1, d.c]);

  assert.deepEqual(result.selection.map(function(entry) { return entry.id; }), ["e2", "a", "e1", "c"]);
});

test("a UserObject: its label attribute and its metadata", function()
{
  const d = diagram();
  const result = assertSame(d.model, [d.b, d.e1]);

  assert.deepEqual(result.selection[0].metadata, { owner: "Ops", tier: "2" });
  assert.deepEqual(result.selection[1].target, { id: "b", label: "Payment" });
});

test("a selected lane brings everything inside it, nested group and connector included, as not selected", function()
{
  const d = diagram();
  const result = assertSame(d.model, [d.lane]);

  assert.deepEqual(result.selection.map(function(entry) { return entry.id + ":" + entry.selected; }),
    ["lane:true", "t:false", "group:false", "g1:false", "g2:false", "inner:false"]);
});

test("a cell inside a container, selected alone, names the container", function()
{
  const d = diagram();
  const result = assertSame(d.model, [d.g1, d.inner, d.t]);

  assert.deepEqual(result.selection[0].parent, { id: "group" });
  assert.deepEqual(result.selection[2].parent, { id: "lane", label: "Support" });
});

test("a connector with a loose end and a label cell of its own", function()
{
  const d = diagram();
  const result = assertSame(d.model, [d.loose]);

  assert.equal(result.selection[0].source, null);
  assert.deepEqual(result.selection[1], { id: "looseLabel", type: "node", label: "maybe", selected: false,
    parent: { id: "loose" } });
});

test("a cell that is neither a shape nor a connector is a node in both", function()
{
  const d = diagram();
  const result = assertSame(d.model, [d.bare]);

  assert.equal(result.selection[0].type, "node");
});

test("nothing selected is an empty selection in both", function()
{
  const d = diagram();

  assert.deepEqual(assertSame(d.model, []), { selection: [] });
});

test("more than 200 cells: the same 200, the selected ones first, and the same count left out", function()
{
  const d = diagram();

  for (let i = 0; i < 250; i++)
  {
    const cell = new MxCell("in" + i, "Inside " + i, "");

    cell.vertex = true;
    d.model.add(d.lane, cell);
  }

  const result = assertSame(d.model, [d.lane, d.a]);

  assert.equal(result.selection.length, 200);
  assert.equal(result.omittedCells, 57);
});

// The one difference the export can't avoid: it has no word for a cell the
// user selected inside a container they selected too, and exports it as part
// of the container. So the tool server reports it as the viewer reports the
// container selected alone: not selected, after the container.
test("a cell selected inside a selected container: the editor's export reports it as part of the container", function()
{
  const d = diagram();

  for (const cells of [[d.t, d.lane], [d.lane, d.t], [d.g1, d.lane, d.a]])
  {
    const outer = cells.filter(function(cell) { return cell !== d.t && cell !== d.g1; });

    assert.deepEqual(fromEditor(d.model, cells), fromViewer(d.model, outer));
  }

  assert.equal(fromViewer(d.model, [d.t, d.lane]).selection[0].selected, true);
});
