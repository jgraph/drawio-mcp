import { test } from "node:test";
import assert from "node:assert/strict";
import { MxCell, MxGraphModel } from "../../shared/mx-model.js";
import { describeSelection, fitSelection } from "../../shared/selection.js";
import { buildHtml } from "../src/shared.js";

// The user selects cells in the inline diagram and the model gets them, with
// the next message (ui/update-model-context) and from the app's own tool
// get_selection. The selection has the shape of the tool server's
// get_editor_selection (#130, draft PR #131), plus each cell's style and XML.

// Three connected boxes, a lane with a task in it and a connector with a
// loose end, on one layer
function diagram()
{
  const root = new MxCell("0");
  const layer = new MxCell("1");
  const model = new MxGraphModel(root);

  model.add(root, layer);

  function vertex(id, label, style, parent)
  {
    const cell = new MxCell(id, label, style);

    cell.vertex = true;
    model.add(parent || layer, cell);

    return cell;
  }

  function edge(id, label, source, target)
  {
    const cell = new MxCell(id, label, "edgeStyle=orthogonalEdgeStyle;");

    cell.edge = true;
    cell.source = source;
    cell.target = target;
    model.add(layer, cell);

    return cell;
  }

  const a = vertex("a", "Cart", "rounded=1;");
  const b = vertex("b", "Payment", "rounded=1;fillColor=#dae8fc;");
  const c = vertex("c", "Receipt", "rounded=1;");
  const e1 = edge("e1", "", a, b);
  const e2 = edge("e2", "ok", b, c);
  const lane = vertex("lane", "Support", "swimlane;startSize=30;");
  const t = vertex("t", "Triage", "rounded=1;", lane);
  const x = vertex("x", "Outside", "");
  const loose = edge("loose", "", null, x);

  return { model, a, b, c, e1, e2, lane, t, x, loose };
}

function xmlOf(cell)
{
  return '<mxCell id="' + cell.id + '"/>';
}

// The entries without the two keys this selection adds, to compare with
// get_editor_selection's
function withoutStyleAndXml(selection)
{
  return selection.map(function(entry)
  {
    const copy = Object.assign({}, entry);

    delete copy.style;
    delete copy.xml;

    return copy;
  });
}

test("a selected box has its id, type, label, style and XML", function()
{
  const d = diagram();
  const result = describeSelection(d.model, [d.b], { xml: xmlOf });

  assert.deepEqual(result, { selection: [{ id: "b", type: "node", label: "Payment", selected: true,
    style: "rounded=1;fillColor=#dae8fc;", xml: '<mxCell id="b"/>' }] });
});

test("connectors and boxes have the keys of get_editor_selection, in its order", function()
{
  const d = diagram();
  const selection = describeSelection(d.model, [d.a, d.e1, d.e2]).selection;

  // as get_editor_selection answers for the same selection (PR #131's test)
  assert.deepEqual(withoutStyleAndXml(selection), [
    { id: "a", type: "node", label: "Cart", selected: true },
    { id: "e1", type: "edge", label: "", selected: true, source: { id: "a", label: "Cart" },
      target: { id: "b", label: "Payment" } },
    { id: "e2", type: "edge", label: "ok", selected: true, source: { id: "b", label: "Payment" },
      target: { id: "c", label: "Receipt" } },
  ]);
  assert.deepEqual(Object.keys(selection[1]), ["id", "type", "label", "selected", "source", "target", "style"]);
});

test("a selected container brings the cells inside it, marked as not selected", function()
{
  const d = diagram();

  assert.deepEqual(withoutStyleAndXml(describeSelection(d.model, [d.lane, d.loose]).selection), [
    { id: "lane", type: "node", label: "Support", selected: true },
    { id: "t", type: "node", label: "Triage", selected: false, parent: { id: "lane", label: "Support" } },
    { id: "loose", type: "edge", label: "", selected: true, source: null, target: { id: "x", label: "Outside" } },
  ]);
});

test("a cell the user selected inside a selected container counts as selected, once", function()
{
  const d = diagram();
  const selection = describeSelection(d.model, [d.t, d.lane]).selection;

  assert.deepEqual(selection.map(function(e) { return [e.id, e.selected]; }), [["t", true], ["lane", true]]);
});

test("the attributes of a UserObject are its metadata, and its label attribute the label", function()
{
  const d = diagram();
  const attrs = { id: "b", label: "Payment", placeholders: "1", owner: "Ops" };

  d.b.value =
  {
    attributes: Object.keys(attrs).map(function(name) { return { name, value: attrs[name] }; }),
    getAttribute: function(name) { return attrs[name]; },
  };

  const entry = describeSelection(d.model, [d.b]).selection[0];

  assert.equal(entry.label, "Payment");
  assert.deepEqual(entry.metadata, { owner: "Ops" });
});

test("nothing selected is an explicit empty selection; layers and the root are never described", function()
{
  const d = diagram();

  assert.deepEqual(describeSelection(d.model, []), { selection: [] });
  assert.deepEqual(describeSelection(d.model, [d.model.root, d.model.root.children[0]]), { selection: [] });
});

test("a label function gives the label shown", function()
{
  const d = diagram();
  const entry = describeSelection(d.model, [d.a], { label: function(cell) { return cell.value.toUpperCase(); } }).selection[0];

  assert.equal(entry.label, "CART");
});

test("at most 200 cells, the selected ones first, the rest counted", function()
{
  const d = diagram();

  for (let i = 0; i < 250; i++)
  {
    const cell = new MxCell("in" + i, "Inside " + i, "");

    cell.vertex = true;
    d.model.add(d.lane, cell);
  }

  const result = describeSelection(d.model, [d.lane, d.a]);

  assert.equal(result.selection.length, 200);
  // the lane, its task and 250 more, and the box
  assert.equal(result.omittedCells, 53);
  assert.deepEqual(result.selection.slice(0, 2).map(function(e) { return e.id; }), ["lane", "a"]);
});

test("a selection too long for the model drops the XML inside containers first, then all XML, then cells", function()
{
  const d = diagram();
  const big = function(cell) { return '<mxCell id="' + cell.id + '" value="' + "x".repeat(400) + '"/>'; };
  const full = describeSelection(d.model, [d.lane, d.a], { xml: big });
  const size = JSON.stringify(full).length;

  // room for all but the XML of the task inside the lane
  const inner = fitSelection(describeSelection(d.model, [d.lane, d.a], { xml: big }), size - 100);

  assert.equal(inner.xmlOmitted, true);
  assert.deepEqual(inner.selection.map(function(e) { return [e.id, e.xml != null]; }),
    [["lane", true], ["t", false], ["a", true]]);

  const noXml = fitSelection(describeSelection(d.model, [d.lane, d.a], { xml: big }), size - 1000);

  assert.ok(noXml.selection.every(function(e) { return e.xml == null; }));
  assert.equal(noXml.selection.length, 3);

  const fewer = fitSelection(describeSelection(d.model, [d.lane, d.a], { xml: big }), 250);

  assert.deepEqual(fewer.selection.map(function(e) { return e.id; }), ["lane", "a"]);
  assert.equal(fewer.omittedCells, 1);
  assert.ok(JSON.stringify(fewer).length <= 250);
});

test("a selected cell whose style alone is over the budget stays, without its style", function()
{
  const d = diagram();

  // An image with a data URI longer than the selection may be
  d.a.style = "shape=image;image=data:image/png," + "A".repeat(25000) + ";";

  const fitted = fitSelection(describeSelection(d.model, [d.a, d.b], { xml: xmlOf }), 20000);

  assert.deepEqual(fitted.selection.map(function(e) { return e.id; }), ["a", "b"]);
  assert.equal(fitted.selection[0].style, undefined);
  assert.equal(fitted.selection[0].styleOmitted, true);
  assert.equal(fitted.selection[1].style, "rounded=1;fillColor=#dae8fc;", "the short style stays");
  assert.equal(fitted.selection[1].styleOmitted, undefined);
  assert.equal(fitted.omittedCells, undefined);
  assert.ok(JSON.stringify(fitted).length <= 20000);
});

// --- The viewer ---
//
// Its code runs in the app's HTML, so the functions are taken from the HTML
// the server builds.

const html = buildHtml("", "", null, {});

function viewerFunction(name, deps)
{
  return new Function((deps || "") + "\n" + viewerFunction.source(name) + "\nreturn " + name + ";")();
}

// The function's code as the viewer has it
viewerFunction.source = function(name)
{
  const fn = html.match(new RegExp("\\nfunction " + name + "\\([^)]*\\)\\n\\{\\n[\\s\\S]*?\\n\\}\\n"));

  assert.ok(fn, name + " not found in the viewer's HTML");

  return fn[0];
};

test("the viewer runs the shared description of the selection", function()
{
  assert.ok(html.includes(describeSelection.toString()), "describeSelection is not inlined");
  assert.ok(html.includes(fitSelection.toString()), "fitSelection is not inlined");
});

test("in the cursor tool a click toggles the cell under the pointer and a click on the background clears", function()
{
  const selectionAfterClick = viewerFunction("selectionAfterClick");

  assert.deepEqual(selectionAfterClick([], "a"), ["a"]);
  assert.deepEqual(selectionAfterClick(["a"], "b"), ["a", "b"], "a second cell is added, without a modifier");
  assert.deepEqual(selectionAfterClick(["a", "b"], "a"), ["b"], "a selected cell is unmarked");
  assert.deepEqual(selectionAfterClick(["a"], "a"), []);
  assert.deepEqual(selectionAfterClick(["a", "b"], null), []);
  assert.deepEqual(selectionAfterClick([], null), []);
});

test("the rubberband takes every shape and line it touches, containers only when it holds them whole, and adds them", function()
{
  const deps = viewerFunction.source("segmentHitsRect") + "\n" + viewerFunction.source("rectsOverlap") + "\n" +
    viewerFunction.source("rectInside");
  const cellsInRubberband = viewerFunction("cellsInRubberband", deps);
  const selectionAfterRubberband = viewerFunction("selectionAfterRubberband");
  // Two boxes side by side, a line between them, one far away, a lane
  // around a task below them, a diagonal line beside the band
  const cells = [
    { id: "a", x: 0, y: 0, width: 100, height: 50 },
    { id: "b", x: 200, y: 0, width: 100, height: 50 },
    { id: "far", x: 600, y: 0, width: 100, height: 50 },
    { id: "ab", points: [{ x: 100, y: 25 }, { x: 200, y: 25 }] },
    { id: "lane", x: 0, y: 100, width: 400, height: 200, container: true },
    { id: "t", x: 150, y: 180, width: 100, height: 50 },
    { id: "diagonal", points: [{ x: 320, y: 0 }, { x: 420, y: 100 }] },
    { id: "labelled", points: [{ x: 500, y: 300 }, { x: 600, y: 300 }], label: { x: 330, y: 30, width: 20, height: 10 } }
  ];

  // From the middle of a to the middle of b: both only half inside
  assert.deepEqual(cellsInRubberband(cells, { x: 50, y: 10, width: 200, height: 30 }), ["a", "b", "ab"]);
  // The diagonal's bounds overlap this band, the line itself doesn't
  assert.deepEqual(cellsInRubberband(cells, { x: 380, y: 0, width: 30, height: 20 }), []);
  // A line's label counts as the line
  assert.deepEqual(cellsInRubberband(cells, { x: 330, y: 5, width: 10, height: 30 }), ["diagonal", "labelled"]);
  // Inside the lane: the task, not the lane around the band
  assert.deepEqual(cellsInRubberband(cells, { x: 100, y: 200, width: 80, height: 50 }), ["t"]);
  // Across the lane's edge: the task, and still not the lane, which isn't whole in the band
  assert.deepEqual(cellsInRubberband(cells, { x: 100, y: 80, width: 80, height: 120 }), ["t"]);
  // Across the lane from side to side: the lane's top and bottom are outside
  assert.deepEqual(cellsInRubberband(cells, { x: -10, y: 150, width: 420, height: 100 }), ["t"]);
  // Around the whole lane, its edges included: the lane and what is in it
  assert.deepEqual(cellsInRubberband(cells, { x: 0, y: 100, width: 400, height: 200 }), ["lane", "t"]);
  assert.deepEqual(cellsInRubberband(cells, { x: -10, y: 95, width: 415, height: 210 }), ["lane", "t"]);
  // A container's label doesn't count by touch either
  assert.deepEqual(cellsInRubberband([{ id: "group", x: 0, y: 0, width: 200, height: 100, container: true,
    label: { x: 50, y: 110, width: 100, height: 20 } }], { x: 60, y: 105, width: 20, height: 20 }), []);

  assert.deepEqual(selectionAfterRubberband(["far"], ["a", "far", "b"]), ["far", "a", "b"]);
  assert.deepEqual(selectionAfterRubberband([], []), []);
});

test("lanes, swimlanes, groups and cells with children are containers for the rubberband", function()
{
  const isContainerCell = viewerFunction("isContainerCell");

  assert.equal(isContainerCell({ shape: "swimlane" }, 0), true, "an empty lane");
  assert.equal(isContainerCell({ shape: "rect", container: "1" }, 0), true);
  assert.equal(isContainerCell({ shape: "rect", container: 1 }, 0), true);
  assert.equal(isContainerCell({ shape: "rect" }, 2), true, "a group, or any cell with cells inside");
  assert.equal(isContainerCell({ shape: "rect" }, 0), false);
  assert.equal(isContainerCell({ shape: "rect", container: "0" }, 0), false);
  assert.equal(isContainerCell(null, 0), false);
});

test("the model is told what the selection means, with the selection as get_selection returns it", function()
{
  const selectionContextText = viewerFunction("selectionContextText");
  const d = diagram();
  const result = Object.assign({ status: "ok", page: { index: 0 } }, describeSelection(d.model, [d.lane, d.a]));
  const text = selectionContextText(result, 2);

  assert.match(text, /^The user has selected 2 cells in the draw\.io diagram shown in the chat\./);
  assert.match(text, /"this", "these"/);
  assert.match(text, /get_selection/);
  assert.deepEqual(JSON.parse(text.substring(text.indexOf("\n\n") + 2)), result);

  const one = selectionContextText(Object.assign({ status: "ok", page: { index: 0 } }, describeSelection(d.model, [d.a])), 1);

  assert.match(one, /^The user has selected one cell /);

  const none = selectionContextText({ status: "ok", page: { index: 0 }, selection: [] }, 0);

  assert.match(none, /^The user has nothing selected in the draw\.io diagram shown in the chat any more/);
  assert.deepEqual(JSON.parse(none.substring(none.indexOf("\n\n") + 2)).selection, []);
});

test("the model is told how many cells the user selected, also when the selection is too long to pass on whole", function()
{
  const selectionContextText = viewerFunction("selectionContextText");
  const d = diagram();
  const big = function(cell) { return '<mxCell id="' + cell.id + '" value="' + "x".repeat(400) + '"/>'; };
  const fitted = fitSelection(Object.assign({ status: "ok", page: { index: 0 } },
    describeSelection(d.model, [d.a, d.b, d.c], { xml: big })), 200);

  assert.ok(fitted.selection.length < 3 && fitted.omittedCells > 0, "the test needs a selection that doesn't fit");

  const text = selectionContextText(fitted, 3);

  assert.match(text, /^The user has selected 3 cells /);
  assert.match(text, new RegExp("leaves out " + fitted.omittedCells + " "));
  assert.match(text, /omittedCells/);

  // Not even one fits: still selected, not cleared
  const none = selectionContextText({ status: "ok", page: { index: 0 }, selection: [], omittedCells: 1 }, 1);

  assert.match(none, /^The user has selected one cell /);
  assert.doesNotMatch(none, /nothing selected/);
});

test("the selection is added to the diagram's own context, which the host would otherwise replace", function()
{
  const modelContextWithSelection = viewerFunction("modelContextWithSelection");
  const base = [{ type: "text", text: "picture" }, { type: "image", data: "AAAA", mimeType: "image/png" },
    { type: "text", text: "the XML" }];
  const content = modelContextWithSelection(base, "the selection");

  assert.deepEqual(content, base.concat([{ type: "text", text: "the selection" }]));
  assert.equal(base.length, 3, "the base is not changed");
  assert.deepEqual(modelContextWithSelection(null, "the selection"), [{ type: "text", text: "the selection" }]);
  assert.deepEqual(modelContextWithSelection(base, null), base);
});

test("get_selection is a read-only tool of the app, declared before it connects", function()
{
  const registered = html.indexOf("app.registerTool('get_selection'");
  const connect = html.indexOf("app.connect()");

  assert.ok(registered > 0, "get_selection is not registered");
  assert.ok(registered < connect, "registered after connect, when the SDK no longer declares the tools");
  assert.match(html.substring(registered, registered + 1200), /readOnlyHint: true/);

  const selectionToolResult = viewerFunction("selectionToolResult");
  const result = { status: "ok", page: { index: 0 }, selection: [] };
  const answer = selectionToolResult(result);

  assert.deepEqual(answer.structuredContent, result);
  assert.deepEqual(JSON.parse(answer.content[0].text), result);
});

// --- Questions about the selection ---
//
// Where the host takes messages from the app, a click on the badge opens 3
// or 4 questions made by the viewer from the marked cells, no model asked
// (selectionSuggestions). They name one cell by its label and count several,
// and differ for shapes, connectors and both, with and without labels.

function node(label, container)
{
  return { type: "node", label: label, container: container === true };
}

function connector(label, source, target)
{
  return { type: "edge", label: label, source: source, target: target };
}

test("one shape is named by its label; a container is asked what is inside it", function()
{
  const selectionSuggestions = viewerFunction("selectionSuggestions");

  assert.deepEqual(selectionSuggestions([node("Payment")]), [
    "Explain “Payment”",
    "What is “Payment” connected to?",
    "Suggest a clearer label for “Payment”"]);
  assert.deepEqual(selectionSuggestions([node("Support", true)]), [
    "Explain “Support”",
    "What is inside “Support”?",
    "Suggest a clearer label for “Support”"]);
});

test("one shape without a label is the selected shape, and gets a label suggested", function()
{
  const selectionSuggestions = viewerFunction("selectionSuggestions");

  assert.deepEqual(selectionSuggestions([node("")]), [
    "Explain the selected shape",
    "What is the selected shape connected to?",
    "Suggest a label for the selected shape"]);
  assert.deepEqual(selectionSuggestions([node(" \n ", true)]), [
    "Explain the selected shape",
    "What is inside the selected shape?",
    "Suggest a label for the selected shape"]);
});

test("one connector is named by its ends, and asked what its label means", function()
{
  const selectionSuggestions = viewerFunction("selectionSuggestions");

  assert.deepEqual(selectionSuggestions([connector("ok", "Payment", "Receipt")]), [
    "Explain the connector from “Payment” to “Receipt”",
    "What does “ok” mean on this connector?",
    "What would change without this connector?"]);
  assert.deepEqual(selectionSuggestions([connector("", "Cart", null)]), [
    "Explain the selected connector",
    "Suggest a label for the selected connector",
    "What would change without this connector?"]);
});

test("several shapes are counted: explain, summarize, what connects them, and their labels", function()
{
  const selectionSuggestions = viewerFunction("selectionSuggestions");
  const many = [];

  for (let i = 0; i < 41; i++)
  {
    many.push(node("Step " + i));
  }

  assert.deepEqual(selectionSuggestions(many), [
    "Explain the selection",
    "Summarize these 41 shapes",
    "What connects these shapes?",
    "Suggest clearer labels for these shapes"]);
  assert.deepEqual(selectionSuggestions([node("Cart"), node("Payment"), node("Receipt")]), [
    "Explain the selection",
    "Summarize these 3 shapes",
    "What connects these shapes?",
    "Compare “Cart”, “Payment” and “Receipt”"]);
  assert.equal(selectionSuggestions([node("Cart"), node("Payment")])[3], "Compare “Cart” and “Payment”");
  assert.equal(selectionSuggestions([node(""), node(""), node("")])[3], "Suggest labels for these 3 shapes");
  assert.equal(selectionSuggestions([node("Cart"), node(""), node("")])[3], "Suggest labels where they are missing");
});

test("several connectors, or shapes and connectors together, get questions of their own", function()
{
  const selectionSuggestions = viewerFunction("selectionSuggestions");

  assert.deepEqual(selectionSuggestions([connector("", "a", "b"), connector("ok", "b", "c")]), [
    "Explain the selection",
    "Summarize these 2 connectors",
    "Which shapes do these connectors join?",
    "What do the labels on these connectors mean?"]);
  assert.equal(selectionSuggestions([connector("", "a", "b"), connector("", "b", "c")])[3],
    "Suggest labels for these 2 connectors");
  assert.deepEqual(selectionSuggestions([node("Cart"), node("Payment"), connector("", "Cart", "Payment")]), [
    "Explain the selection",
    "Summarize these 3 shapes and connectors",
    "Walk me through this part of the diagram",
    "Suggest clearer labels for the selection"]);
  assert.equal(selectionSuggestions([node(""), connector("", null, null)])[3], "Suggest labels for the selection");
});

test("a long label is cut and its white space joined, so a question stays one short line", function()
{
  const selectionSuggestions = viewerFunction("selectionSuggestions");
  const first = selectionSuggestions([node("Check the customer's\npayment details   against the fraud rules of the shop")])[0];

  assert.equal(first, "Explain “Check the customer's payment…”");
  assert.ok(first.length <= 48, first);
});

test("a label's control and direction characters are left out, and its double quotes become single ones", function()
{
  const selectionSuggestions = viewerFunction("selectionSuggestions");

  // A right-to-left override shows the rest of a line backwards, a zero
  // width space is not seen at all: the question reads as it is sent
  assert.equal(selectionSuggestions([node("Pay‮tnem‬​\u0007")])[0], "Explain “Paytnem”");
  assert.equal(selectionSuggestions([node("⁧Kasse⁩ ‏check‎")])[0], "Explain “Kasse check”");
  // The label stays inside the quotes of the question
  assert.equal(selectionSuggestions([node("Say “yes” or \"no\"")])[0], "Explain “Say 'yes' or 'no'”");
  assert.deepEqual(selectionSuggestions([node("A"), node("B „C‟")]).slice(-1),
    ["Compare “A” and “B 'C'”"]);
  // Joiners shape some scripts and emoji, and stay
  assert.equal(selectionSuggestions([node("می‌خواهم")])[0], "Explain “می‌خواهم”");
});

test("cells whose ids are also properties of every object are selected like any other", function()
{
  const root = new MxCell("0");
  const layer = new MxCell("1");
  const model = new MxGraphModel(root);

  model.add(root, layer);

  const cells = ["constructor", "toString", "__proto__", "valueOf"].map(function(id)
  {
    const cell = new MxCell(id, "Cell " + id, "rounded=1;");

    cell.vertex = true;
    model.add(layer, cell);

    return cell;
  });

  assert.deepEqual(describeSelection(model, cells).selection.map(function(entry) { return entry.id; }),
    ["constructor", "toString", "__proto__", "valueOf"]);
});

// A streamed Mermaid update or the preview of a description removes the
// cells the new parse no longer has (removeOrphanCells), without a commit.
// Marked cells among them leave the selection there and then, so the badge
// and Share stop saying the selection: else Share's "Copy selection as link"
// took the whole diagram once none of the marked cells was left.
test("a streamed update that removes marked cells drops them from the selection, the badge and Share", function()
{
  const cells = {};

  ["0", "1", "a", "b", "c"].forEach(function(id) { cells[id] = { id: id }; });

  const model = {
    cells: cells,
    getCell: function(id) { return cells[id] || null; },
    beginUpdate: function() {},
    endUpdate: function() {},
    remove: function(cell) { delete cells[cell.id]; }
  };
  const graph = { getModel: function() { return model; } };
  const shown = [];
  const viewer = new Function("graph", "shown",
    "var streamGraph = graph; var selectedCellIds = ['a', 'b']; var selectionHighlights = [];\n" +
    "var animatedCellIds = {}, popInEndsAt = {}, pendingAnimCellIds = [], deferredAnimCellIds = [];\n" +
    "function updateSelectionBadge() { shown.push('badge ' + selectedCellIds.length); }\n" +
    "function updateExportButtons() { shown.push('share ' + selectedCellIds.length); }\n" +
    viewerFunction.source("removeOrphanCells") + viewerFunction.source("refreshSelectionHighlights") +
    "\nreturn { removeOrphanCells: removeOrphanCells, selected: function() { return selectedCellIds; } };")(graph, shown);

  // A cell that isn't marked goes: the selection stays as it is
  viewer.removeOrphanCells(graph, { a: true, b: true });
  assert.deepEqual(viewer.selected(), ["a", "b"]);
  assert.deepEqual(shown, []);

  // One of the marked cells goes
  viewer.removeOrphanCells(graph, { a: true, d: true });
  assert.deepEqual(viewer.selected(), ["a"]);
  assert.deepEqual(shown, ["badge 1", "share 1"]);

  // The last one goes: nothing is marked, Share takes the whole diagram again
  viewer.removeOrphanCells(graph, { d: true });
  assert.deepEqual(viewer.selected(), []);
  assert.deepEqual(shown, ["badge 1", "share 1", "badge 0", "share 0"]);
});
