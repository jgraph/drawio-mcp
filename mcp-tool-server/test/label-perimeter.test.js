import { test } from "node:test";
import assert from "node:assert/strict";
import { addLabelPerimeters, fitEdgeLabels, isLabelOutsideOnSide, makeRoomForEdgeLabels } from "../../shared/label-perimeter.js";

function vertex(id, value, style)
{
  return '<mxCell id="' + id + '" value="' + value + '" style="' + style +
    '" vertex="1" parent="1"><mxGeometry x="0" y="0" width="60" height="60" as="geometry"/></mxCell>';
}

function model(cells)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells +
    "</root></mxGraphModel>";
}

function styleOf(xml, id)
{
  var m = xml.match(new RegExp('<mxCell id="' + id + '"[^>]*style="([^"]*)"'));

  return (m != null) ? m[1] : null;
}

test("labels outside the shape on one side get labelPerimeter", function()
{
  var xml = model(
    vertex("s3", "Amazon S3", "shape=mxgraph.aws4.resourceIcon;verticalLabelPosition=bottom;verticalAlign=top;html=1;") +
    vertex("top", "Top", "verticalLabelPosition=top;verticalAlign=bottom") +
    vertex("left", "Left", "labelPosition=left;align=right;html=1;") +
    vertex("right", "Right", "labelPosition=right;verticalLabelPosition=middle;align=left;"));
  var r = addLabelPerimeters(xml);

  assert.equal(r.changed, 4);
  assert.equal(styleOf(r.xml, "s3"), "shape=mxgraph.aws4.resourceIcon;verticalLabelPosition=bottom;verticalAlign=top;html=1;labelPerimeter=1;");
  assert.equal(styleOf(r.xml, "top"), "verticalLabelPosition=top;verticalAlign=bottom;labelPerimeter=1;");
  assert.equal(styleOf(r.xml, "left"), "labelPosition=left;align=right;html=1;labelPerimeter=1;");
  assert.equal(styleOf(r.xml, "right"), "labelPosition=right;verticalLabelPosition=middle;align=left;labelPerimeter=1;");
});

test("other cells are left byte-identical", function()
{
  var xml = model(
    vertex("inside", "Inside", "rounded=1;html=1;") +
    vertex("corner", "Corner", "labelPosition=right;verticalLabelPosition=bottom;") +
    vertex("kept", "Kept", "verticalLabelPosition=bottom;labelPerimeter=0;") +
    vertex("empty", "", "verticalLabelPosition=bottom;") +
    '<mxCell id="e" style="verticalLabelPosition=bottom;" edge="1" parent="1" source="inside" target="kept">' +
    '<mxGeometry relative="1" as="geometry"/></mxCell>');
  var r = addLabelPerimeters(xml);

  assert.equal(r.changed, 0);
  assert.equal(r.xml, xml);
});

test("children of containers are covered, and the pass is idempotent", function()
{
  var xml = model(
    '<mxCell id="vpc" value="VPC" style="swimlane;html=1;" vertex="1" parent="1">' +
    '<mxGeometry x="0" y="0" width="300" height="200" as="geometry"/></mxCell>' +
    '<mxCell id="ec2" value="EC2" style="verticalLabelPosition=bottom;verticalAlign=top;html=1;" vertex="1" parent="vpc">' +
    '<mxGeometry x="40" y="60" width="60" height="60" as="geometry"/></mxCell>');
  var once = addLabelPerimeters(xml);
  var twice = addLabelPerimeters(once.xml);

  assert.equal(once.changed, 1);
  assert.match(styleOf(once.xml, "ec2"), /labelPerimeter=1;$/);
  assert.equal(styleOf(once.xml, "vpc"), "swimlane;html=1;");
  assert.equal(twice.changed, 0);
  assert.equal(twice.xml, once.xml);
});

test("isLabelOutsideOnSide matches draw.io's Graph.isLabelOutsideOnSide", function()
{
  assert.equal(isLabelOutsideOnSide({verticalLabelPosition: "bottom"}), true);
  assert.equal(isLabelOutsideOnSide({verticalLabelPosition: "top", labelPosition: "center"}), true);
  assert.equal(isLabelOutsideOnSide({labelPosition: "left"}), true);
  assert.equal(isLabelOutsideOnSide({labelPosition: "right", verticalLabelPosition: "middle"}), true);
  assert.equal(isLabelOutsideOnSide({}), false);
  assert.equal(isLabelOutsideOnSide({labelPosition: "left", verticalLabelPosition: "top"}), false);
  assert.equal(isLabelOutsideOnSide({labelPosition: "right", verticalLabelPosition: "bottom"}), false);
});

function box(id, x, style, w, h)
{
  return '<mxCell id="' + id + '" value="' + id + '" style="' + style + '" vertex="1" parent="1"><mxGeometry x="' +
    x + '" y="40" width="' + w + '" height="' + h + '" as="geometry"/></mxCell>';
}

function edge(id, value, style, source, target, geometry)
{
  return '<mxCell id="' + id + '" value="' + value + '" style="' + style + '" edge="1" parent="1" source="' + source +
    '" target="' + target + '">' + (geometry || '<mxGeometry relative="1" as="geometry"/>') + "</mxCell>";
}

test("edges and the labels of edges get the label gap", function()
{
  var xml = model(box("a", 40, "rounded=1;", 140, 60) + box("b", 400, "rounded=1;", 140, 60) +
    edge("plain", "reads", "html=1;", "a", "b") +
    edge("dflt", "writes", "html=1;labelBackgroundColor=default;", "a", "b") +
    edge("unlabeled", "", "html=1;", "a", "b") +
    '<mxCell id="m" value="1..*" style="edgeLabel;html=1;" vertex="1" connectable="0" parent="unlabeled">' +
    '<mxGeometry x="-0.8" relative="1" as="geometry"><mxPoint as="offset"/></mxGeometry></mxCell>');
  var r = fitEdgeLabels(xml);

  assert.equal(r.changed, 4);
  // Side by side: the labels also move above the line.
  assert.equal(styleOf(r.xml, "plain"), "html=1;labelBackgroundColor=default;defaultLabelBackgroundColor=page;verticalAlign=bottom;labelPlacement=auto;");
  assert.equal(styleOf(r.xml, "dflt"), "html=1;labelBackgroundColor=default;defaultLabelBackgroundColor=page;verticalAlign=bottom;labelPlacement=auto;");
  // Unlabeled edges get the gap for labels added later in draw.io, but no placement.
  assert.equal(styleOf(r.xml, "unlabeled"), "html=1;labelBackgroundColor=default;defaultLabelBackgroundColor=page;");
  assert.equal(styleOf(r.xml, "m"), "edgeLabel;html=1;labelBackgroundColor=default;defaultLabelBackgroundColor=page;");
});

test("unlabeled edges get the gap once, other children of edges are left alone", function()
{
  var xml = model(box("a", 40, "rounded=1;", 140, 60) + box("b", 400, "rounded=1;", 140, 60) +
    edge("u", "", "endArrow=none;", "a", "b") +
    edge("white", "", "labelBackgroundColor=#ffffff;", "a", "b") +
    '<mxCell id="sym" value="" style="ellipse;html=1;" vertex="1" parent="white">' +
    '<mxGeometry x="0" y="0" width="10" height="10" relative="1" as="geometry"><mxPoint x="-5" y="-5" as="offset"/></mxGeometry></mxCell>');
  var r = fitEdgeLabels(xml);

  assert.equal(r.changed, 1);
  assert.equal(styleOf(r.xml, "u"), "endArrow=none;labelBackgroundColor=default;defaultLabelBackgroundColor=page;");
  assert.equal(styleOf(r.xml, "white"), "labelBackgroundColor=#ffffff;");
  assert.equal(styleOf(r.xml, "sym"), "ellipse;html=1;");
  assert.equal(fitEdgeLabels(r.xml).xml, r.xml);
});

test("explicit label backgrounds and existing gaps are kept", function()
{
  // The value gap of draw.io 32.5.6 to 32.5.8 is read as page and left alone.
  // Stacked, so no label moves above a line either; placement is the only addition.
  var xml = model(box("a", 40, "rounded=1;", 140, 60) + box("b", 40, "rounded=1;", 140, 60).replace('y="40"', 'y="240"') +
    edge("none", "No", "labelBackgroundColor=none;", "a", "b") +
    edge("color", "No", "labelBackgroundColor=#0F172A;", "a", "b") +
    edge("gap", "No", "labelBackgroundColor=default;defaultLabelBackgroundColor=gap;labelPlacement=auto;", "a", "b"));
  var r = fitEdgeLabels(xml);

  assert.equal(r.changed, 2);
  assert.equal(styleOf(r.xml, "none"), "labelBackgroundColor=none;labelPlacement=auto;");
  assert.equal(styleOf(r.xml, "color"), "labelBackgroundColor=#0F172A;labelPlacement=auto;");
  assert.equal(styleOf(r.xml, "gap"), "labelBackgroundColor=default;defaultLabelBackgroundColor=gap;labelPlacement=auto;");
});

test("a label wider than a short edge between diamonds moves above the line", function()
{
  // Diamonds 160 wide in columns 180 apart: a 20 px edge, "Yes" is about 24 px.
  var xml = model(box("a", 40, "rhombus;", 160, 90) + box("b", 220, "rhombus;", 160, 90) +
    box("c", 40, "rounded=1;", 140, 60).replace('y="40"', 'y="240"') +
    box("d", 220, "rounded=1;", 140, 60).replace('y="40"', 'y="240"') +
    edge("yes", "Yes", "edgeStyle=orthogonalEdgeStyle;", "a", "b") +
    edge("rect", "Retry payment", "edgeStyle=orthogonalEdgeStyle;", "c", "d") +
    edge("placed", "Yes", "edgeStyle=orthogonalEdgeStyle;verticalAlign=top;", "a", "b"));
  var r = fitEdgeLabels(xml);

  assert.equal(styleOf(r.xml, "yes"),
    "edgeStyle=orthogonalEdgeStyle;labelBackgroundColor=default;defaultLabelBackgroundColor=page;verticalAlign=bottom;labelPlacement=auto;");
  // Rectangles leave no room above the line, and a placed label stays where the diagram put it.
  assert.equal(styleOf(r.xml, "rect"), "edgeStyle=orthogonalEdgeStyle;labelBackgroundColor=default;defaultLabelBackgroundColor=page;labelPlacement=auto;");
  assert.equal(styleOf(r.xml, "placed"),
    "edgeStyle=orthogonalEdgeStyle;verticalAlign=top;labelBackgroundColor=default;defaultLabelBackgroundColor=page;");
  assert.equal(fitEdgeLabels(r.xml).xml, r.xml);
});

test("labels on vertical and bent edges stay on the line", function()
{
  var xml = model(box("a", 40, "rhombus;", 160, 90) + box("b", 400, "rhombus;", 160, 90) +
    box("c", 40, "rhombus;", 160, 90).replace('y="40"', 'y="240"') +
    box("d", 400, "rounded=1;", 140, 60).replace('y="40"', 'y="400"') +
    edge("long", "Yes", "edgeStyle=orthogonalEdgeStyle;", "a", "b") +
    edge("down", "No", "edgeStyle=orthogonalEdgeStyle;", "a", "c") +
    edge("bent", "Later", "edgeStyle=orthogonalEdgeStyle;", "c", "d") +
    edge("ports", "Up", "edgeStyle=orthogonalEdgeStyle;exitX=0.5;exitY=0;entryX=0.5;entryY=1;", "c", "a"));
  var r = fitEdgeLabels(xml);

  assert.match(styleOf(r.xml, "long"), /verticalAlign=bottom;labelPlacement=auto;$/);
  // draw.io finds the segment of bent edges when it paints them
  assert.match(styleOf(r.xml, "bent"), /labelPlacement=auto;$/);
  assert.doesNotMatch(styleOf(r.xml, "down"), /verticalAlign/);
  assert.doesNotMatch(styleOf(r.xml, "bent"), /verticalAlign/);
  assert.equal(fitEdgeLabels(r.xml).xml, r.xml);
  assert.doesNotMatch(styleOf(r.xml, "ports"), /verticalAlign/);
});

function at(id, x, y, w, h, style, parent)
{
  return '<mxCell id="' + id + '" value="' + id + '" style="' + (style || "rounded=1;") + '" vertex="1" parent="' +
    (parent || "1") + '"><mxGeometry x="' + x + '" y="' + y + '" width="' + w + '" height="' + h +
    '" as="geometry"/></mxCell>';
}

function geometryOf(xml, id)
{
  var m = xml.match(new RegExp('<mxCell id="' + id + '"[^>]*>\\s*<mxGeometry([^>]*)'));
  var g = {};

  ["x", "y", "width", "height"].forEach(function(key)
  {
    var v = new RegExp("\\s" + key + '="([^"]*)"').exec(m[1]);

    g[key] = (v != null) ? Number(v[1]) : 0;
  });

  return g;
}

// An edge drawn for the rules there are today: labels get room only on a page
// whose edges all are (shared/edge-version.js).
function newEdge(id, value, style, source, target, geometry)
{
  return edge(id, value, style + "edgeVersion=v3;", source, target, geometry);
}

// The flowchart of the report: a decision 160x90 between two steps 140x60 in
// columns 180 px apart, so its edges are 40 px and 20 px long, and "Timeout"
// and "Abgelehnt" are about 50 and 63 px wide.
function payment()
{
  return model(at("retry", 40, 55, 140, 60) + at("ok", 220, 40, 160, 90, "rhombus;") +
    at("cancel", 400, 55, 140, 60) + at("ship", 230, 160, 140, 60) +
    newEdge("timeout", "Timeout", "edgeStyle=orthogonalEdgeStyle;html=1;", "ok", "retry") +
    newEdge("declined", "Abgelehnt", "edgeStyle=orthogonalEdgeStyle;html=1;", "ok", "cancel") +
    newEdge("yes", "Ja", "edgeStyle=orthogonalEdgeStyle;html=1;", "ok", "ship"));
}

test("labeled edges between shapes side by side get room for the label", function()
{
  var r = makeRoomForEdgeLabels(payment());

  // Room for the text plus 8 px on each side, in steps of 10: the columns
  // right of each gap move, the column left of it stays.
  assert.equal(geometryOf(r.xml, "retry").x, 40);
  assert.equal(geometryOf(r.xml, "ok").x, 250);
  assert.equal(geometryOf(r.xml, "ship").x, 260);
  assert.equal(geometryOf(r.xml, "cancel").x, 490);
  // "Ja" below the decision already has room: the rows stay.
  assert.equal(geometryOf(r.xml, "ship").y, 160);
  assert.equal(r.changed, 3);

  // Then the labels fit above the line, clear of both shapes.
  var fitted = fitEdgeLabels(r.xml).xml;

  assert.match(styleOf(fitted, "timeout"), /verticalAlign=bottom;/);
  assert.match(styleOf(fitted, "declined"), /verticalAlign=bottom;/);
  assert.equal(makeRoomForEdgeLabels(r.xml).xml, r.xml);
});

test("diagrams with room for their labels come back byte-identical", function()
{
  var xml = model(at("a", 40, 40, 160, 90, "rhombus;") + at("b", 400, 55, 140, 60) +
    at("c", 50, 200, 140, 60) + at("d", 400, 300, 140, 60) +
    newEdge("wide", "Abgelehnt", "edgeStyle=orthogonalEdgeStyle;html=1;", "a", "b") +
    newEdge("down", "Ja", "html=1;", "a", "c") +
    // Placed by the diagram: an offset, a vertical alignment, a waypoint, a bend.
    newEdge("placed", "Abgelehnt", "html=1;verticalAlign=top;", "c", "d") +
    newEdge("routed", "Abgelehnt", "html=1;", "a", "d",
      '<mxGeometry relative="1" as="geometry"><Array as="points"><mxPoint x="300" y="330"/></Array></mxGeometry>') +
    newEdge("bent", "Abgelehnt", "edgeStyle=orthogonalEdgeStyle;html=1;", "c", "d") +
    newEdge("empty", "", "html=1;", "a", "b"));
  var r = makeRoomForEdgeLabels(xml);

  assert.equal(r.changed, 0);
  assert.equal(r.xml, xml);
});

test("labeled edges between stacked shapes get room for the label", function()
{
  // Rows 70 px apart for shapes 60 tall: a 10 px edge for a line of text.
  var xml = model(at("a", 40, 40, 140, 60) + at("b", 40, 110, 140, 60) + at("side", 300, 90, 140, 60) +
    newEdge("e", "Weiter", "html=1;", "a", "b"));
  var r = makeRoomForEdgeLabels(xml);

  // 11 px text is about 17 px tall, plus 4 px above and below.
  assert.equal(geometryOf(r.xml, "a").y, 40);
  assert.equal(geometryOf(r.xml, "b").y, 130);
  // A shape beside the gap that reaches past its middle moves with the rows below it.
  assert.equal(geometryOf(r.xml, "side").y, 110);
  assert.equal(makeRoomForEdgeLabels(r.xml).xml, r.xml);
});

test("containers across the gap grow, shapes and waypoints beyond it move", function()
{
  var xml = model(
    at("pool", 20, 20, 560, 300, "swimlane;html=1;") +
    at("a", 20, 40, 140, 60, "rounded=1;", "pool") + at("b", 180, 40, 140, 60, "rounded=1;", "pool") +
    at("c", 380, 200, 140, 60, "rounded=1;", "pool") + at("left", 20, 200, 140, 60, "rounded=1;", "pool") +
    at("icon", 150, 200, 48, 48, "shape=image;aspect=fixed;", "pool") +
    at("outside", 600, 40, 100, 60) +
    newEdge("e", "Bestellung", "html=1;", "a", "b") +
    '<mxCell id="w" value="" style="html=1;edgeVersion=v3;" edge="1" parent="pool" source="left" target="c">' +
    '<mxGeometry relative="1" as="geometry"><Array as="points"><mxPoint x="100" y="280"/><mxPoint x="400" y="280"/></Array>' +
    "</mxGeometry></mxCell>");
  var r = makeRoomForEdgeLabels(xml);

  // "Bestellung" is about 70 px wide: the 20 px gap at x 180..200 grows by 70.
  assert.deepEqual(geometryOf(r.xml, "pool"), { x: 20, y: 20, width: 630, height: 300 });
  assert.equal(geometryOf(r.xml, "a").x, 20);
  assert.equal(geometryOf(r.xml, "b").x, 250);
  assert.equal(geometryOf(r.xml, "c").x, 450);
  assert.equal(geometryOf(r.xml, "left").x, 20);
  // An icon keeps its size and goes with the side its middle is on.
  assert.deepEqual(geometryOf(r.xml, "icon"), { x: 220, y: 200, width: 48, height: 48 });
  assert.equal(geometryOf(r.xml, "outside").x, 670);
  assert.match(r.xml, /<mxPoint x="100" y="280" ?\/><mxPoint x="470" y="280" ?\/>/);
  assert.equal(makeRoomForEdgeLabels(r.xml).xml, r.xml);
});

test("lanes, stacked rows and table cells stay whole when the gap runs through them", function()
{
  // Two lanes side by side in a pool whose boundary is the middle of the gap,
  // a class whose rows the gap crosses, and a table whose cells meet there.
  var xml = model(
    at("pool", 20, 20, 400, 300, "swimlane;childLayout=stackLayout;horizontalStack=1;html=1;") +
    at("lane1", 0, 20, 200, 280, "swimlane;html=1;", "pool") + at("lane2", 200, 20, 200, 280, "swimlane;html=1;", "pool") +
    at("a", 30, 40, 140, 60, "rounded=1;", "lane1") + at("b", 30, 40, 140, 60, "rounded=1;", "lane2") +
    at("cls", 150, 360, 160, 78, "swimlane;childLayout=stackLayout;horizontalStack=0;fontStyle=1;html=1;") +
    at("f1", 0, 26, 160, 26, "text;html=1;", "cls") + at("f2", 0, 52, 160, 26, "text;html=1;", "cls") +
    at("tbl", 100, 460, 240, 60, "shape=table;startSize=0;container=1;childLayout=tableLayout;html=1;") +
    at("row", 0, 0, 240, 30, "shape=tableRow;html=1;", "tbl") +
    at("c1", 0, 0, 120, 30, "shape=partialRectangle;html=1;", "row") + at("c2", 120, 0, 120, 30, "shape=partialRectangle;html=1;", "row") +
    at("cls2", 100, 560, 120, 52, "swimlane;childLayout=stackLayout;horizontalStack=0;html=1;") +
    at("g1", 0, 26, 120, 26, "text;html=1;", "cls2") +
    newEdge("e", "Abgelehnt", "html=1;", "a", "b"));
  var r = makeRoomForEdgeLabels(xml);

  // "Abgelehnt" needs about 79 px, the gap is 60: 20 px more at x 220.
  assert.equal(geometryOf(r.xml, "pool").width, 420);
  assert.deepEqual(geometryOf(r.xml, "lane1"), { x: 0, y: 20, width: 220, height: 280 });
  assert.equal(geometryOf(r.xml, "lane2").x, 220);
  assert.equal(geometryOf(r.xml, "b").x, 30);
  assert.deepEqual(geometryOf(r.xml, "cls"), { x: 150, y: 360, width: 180, height: 78 });
  assert.deepEqual(geometryOf(r.xml, "f1"), { x: 0, y: 26, width: 180, height: 26 });
  assert.deepEqual(geometryOf(r.xml, "f2"), { x: 0, y: 52, width: 180, height: 26 });
  assert.equal(geometryOf(r.xml, "tbl").width, 260);
  assert.equal(geometryOf(r.xml, "row").width, 260);
  assert.deepEqual(geometryOf(r.xml, "c1"), { x: 0, y: 0, width: 140, height: 30 });
  assert.deepEqual(geometryOf(r.xml, "c2"), { x: 140, y: 0, width: 120, height: 30 });
  // A class that ends on the line stays as it is, rows included.
  assert.deepEqual(geometryOf(r.xml, "cls2"), { x: 100, y: 560, width: 120, height: 52 });
  assert.deepEqual(geometryOf(r.xml, "g1"), { x: 0, y: 26, width: 120, height: 26 });
  assert.equal(makeRoomForEdgeLabels(r.xml).xml, r.xml);
});

test("an edge with a shape on its line between the ends is left alone", function()
{
  var xml = model(at("a", 40, 40, 140, 60) + at("b", 240, 40, 140, 60) + at("between", 190, 60, 40, 20) +
    newEdge("e", "Abgelehnt", "html=1;", "a", "b"));
  var r = makeRoomForEdgeLabels(xml);

  assert.equal(r.changed, 0);
  assert.equal(r.xml, xml);
});

// Review of PR #153.

test("touching cells of a stack are left alone, since no gap can open between them", function()
{
  // A row of steps in a horizontal stack, and the rows of a class: the
  // stack's layout keeps its cells side by side, so the first one would grow
  // up to the second instead of a gap opening, on every run.
  var xml = model(
    at("row", 20, 20, 280, 60, "childLayout=stackLayout;horizontalStack=1;container=1;html=1;") +
    at("a", 0, 0, 140, 60, "rounded=1;", "row") + at("b", 140, 0, 140, 60, "rounded=1;", "row") +
    at("cls", 20, 200, 160, 78, "swimlane;childLayout=stackLayout;horizontalStack=0;html=1;") +
    at("f1", 0, 26, 160, 26, "text;html=1;", "cls") + at("f2", 0, 52, 160, 26, "text;html=1;", "cls") +
    newEdge("e", "Abgelehnt", "html=1;", "a", "b") +
    newEdge("down", "Weiter", "html=1;", "f1", "f2"));
  var r = makeRoomForEdgeLabels(xml);

  assert.equal(r.changed, 0);
  assert.equal(r.xml, xml);
});

test("the label is measured against the widest part of the shapes it sits beside", function()
{
  // Two flat diamonds 20 px apart: halfway up the label they are 83 px
  // narrower than at the line, where its lower edge runs, so the 80 px label
  // would overlap both corners there.
  var xml = model(at("a", 40, 40, 160, 40, "rhombus;") + at("b", 220, 40, 160, 40, "rhombus;") +
    newEdge("e", "Abgelehnt", "html=1;fontSize=14;", "a", "b"));
  var r = makeRoomForEdgeLabels(xml);

  // About 80 px of text plus 8 px on each side, against 20 px.
  assert.equal(geometryOf(r.xml, "a").x, 40);
  assert.equal(geometryOf(r.xml, "b").x, 300);
  assert.equal(makeRoomForEdgeLabels(r.xml).xml, r.xml);
});

test("a name outside a shape that faces the gap leaves less room for the label", function()
{
  // An icon with its name below it, 30 px above the next shape: the edge
  // starts under the name, about 17 px down, and the label needs 25.
  var icon = "shape=image;image=x.svg;verticalLabelPosition=bottom;verticalAlign=top;aspect=fixed;html=1;";
  var xml = model(at("Lambda", 100, 40, 48, 48, icon) + at("db", 54, 118, 140, 60) +
    at("API", 300, 40, 48, 48, "shape=image;image=x.svg;labelPosition=right;verticalLabelPosition=middle;align=left;html=1;") +
    at("queue", 390, 46, 140, 36) +
    newEdge("e", "Weiter", "html=1;", "Lambda", "db") +
    newEdge("h", "OK", "html=1;", "API", "queue"));
  var r = makeRoomForEdgeLabels(xml);

  assert.equal(geometryOf(r.xml, "Lambda").y, 40);
  assert.equal(geometryOf(r.xml, "db").y, 138);
  // Beside it, the name on the right of the icon takes about 24 of the 42 px.
  assert.equal(geometryOf(r.xml, "API").x, 300);
  assert.equal(geometryOf(r.xml, "queue").x, 410);
  assert.equal(makeRoomForEdgeLabels(r.xml).xml, r.xml);

  // A name on the far side of the shape takes nothing from the gap.
  var below = model(at("Lambda", 100, 130, 48, 48, icon) + at("db", 54, 40, 140, 60) +
    newEdge("e", "Weiter", "html=1;", "db", "Lambda"));

  assert.equal(makeRoomForEdgeLabels(below).changed, 0);
});

test("fixed connection points that face away from the gap are left alone", function()
{
  // Out of the left box's left side into the right box's right side: the
  // connector runs around both boxes, and its label is nowhere near the gap.
  var away = model(at("a", 40, 40, 140, 60) + at("b", 200, 40, 140, 60) +
    newEdge("e", "Abgelehnt", "edgeStyle=orthogonalEdgeStyle;html=1;exitX=0;exitY=0.5;entryX=1;entryY=0.5;", "a", "b"));
  var r = makeRoomForEdgeLabels(away);

  assert.equal(r.changed, 0);
  assert.equal(r.xml, away);

  // Facing each other, whichever end is the source, they get the room.
  var facing = model(at("a", 40, 40, 140, 60) + at("b", 200, 40, 140, 60) + at("c", 40, 160, 140, 60) +
    at("d", 40, 240, 140, 60) +
    newEdge("e", "Abgelehnt", "edgeStyle=orthogonalEdgeStyle;html=1;exitX=0;exitY=0.5;entryX=1;entryY=0.5;", "b", "a") +
    newEdge("v", "Weiter", "edgeStyle=orthogonalEdgeStyle;html=1;exitX=0.5;exitY=0;entryX=0.5;entryY=1;", "d", "c"));

  r = makeRoomForEdgeLabels(facing);
  assert.equal(geometryOf(r.xml, "b").x, 260);
  assert.equal(geometryOf(r.xml, "d").y, 250);

  var up = model(at("c", 40, 160, 140, 60) + at("d", 40, 240, 140, 60) +
    newEdge("v", "Weiter", "edgeStyle=orthogonalEdgeStyle;html=1;exitX=0.5;exitY=1;entryX=0.5;entryY=0;", "d", "c"));

  assert.equal(makeRoomForEdgeLabels(up).changed, 0);
});

// Second review of PR #153.

test("shapes at their grid origins get room though their middles differ", function()
{
  // The report's flowchart as the reference's grid places it: every top at
  // row * 120 + 40, so the 90 px decision's middle is 15 px below the 60 px
  // steps' beside it, and 10 px right of the step below it. draw.io draws
  // each edge as a Z with its label in the middle of the gap.
  var xml = model(at("retry", 40, 40, 140, 60) + at("ok", 220, 40, 160, 90, "rhombus;") +
    at("cancel", 400, 40, 140, 60) + at("ship", 220, 160, 140, 60) +
    newEdge("timeout", "Timeout", "edgeStyle=orthogonalEdgeStyle;html=1;", "ok", "retry") +
    newEdge("declined", "Abgelehnt", "edgeStyle=orthogonalEdgeStyle;html=1;", "ok", "cancel") +
    newEdge("yes", "Ja", "edgeStyle=orthogonalEdgeStyle;html=1;", "ok", "ship"));
  var r = makeRoomForEdgeLabels(xml);

  assert.equal(geometryOf(r.xml, "retry").x, 40);
  assert.equal(geometryOf(r.xml, "ok").x, 250);
  assert.equal(geometryOf(r.xml, "ship").x, 250);
  assert.equal(geometryOf(r.xml, "cancel").x, 490);
  // "Ja" has its 30 px between the rows.
  assert.equal(geometryOf(r.xml, "ship").y, 160);
  assert.equal(makeRoomForEdgeLabels(r.xml).xml, r.xml);

  // Straight lines from middle to middle too, across and down.
  var straight = model(at("a", 40, 40, 160, 90, "rhombus;") + at("b", 220, 40, 140, 60) +
    at("c", 40, 140, 140, 60) +
    newEdge("e", "Abgelehnt", "html=1;", "a", "b") + newEdge("v", "Weiter", "html=1;", "a", "c"));

  r = makeRoomForEdgeLabels(straight);
  assert.equal(geometryOf(r.xml, "b").x, 280);
  assert.equal(geometryOf(r.xml, "c").y, 160);
});

test("shapes that don't share a row or a column are left alone", function()
{
  // Diagonal neighbours: draw.io bends the edge around a corner, and the
  // label is not between them on either axis.
  var xml = model(at("a", 40, 40, 140, 60) + at("b", 220, 160, 140, 60) +
    newEdge("e", "Abgelehnt", "edgeStyle=orthogonalEdgeStyle;html=1;", "a", "b") +
    newEdge("s", "Abgelehnt", "html=1;", "b", "a"));
  var r = makeRoomForEdgeLabels(xml);

  assert.equal(r.changed, 0);
  assert.equal(r.xml, xml);
});
