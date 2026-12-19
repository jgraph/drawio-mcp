import { test } from "node:test";
import assert from "node:assert/strict";
import { transformPages } from "../../shared/mx-xml.js";
import { fitEdgeLabels } from "../../shared/label-perimeter.js";
import { createIconResolver } from "../../shared/icon-resolver.js";
import { ICON_TABLE, ICON_DATA } from "../../shared/icon-table.js";
import { toDrawioFile, parseDiagrams } from "../src/pages.js";
import { expandDiagramShorthand } from "../../shared/diagram-shorthand.js";
import { repairDiagramXml } from "../../shared/repair-xml.js";
import { wellFormedError } from "../../shared/xml-check.js";

// XML allows both quotes around an attribute value, a raw line break in one
// (read as a space) and the same quote character inside the other quotes. The
// passes read and rewrite such values as an XML parser reads them.

function page(cells)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells + "</root></mxGraphModel>";
}

const doubleQuoted = page(
  '<mxCell id="a" value="Say &quot;hi&quot;" style="rounded=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="b" value="B" style="ellipse;" vertex="1" parent="1">' +
  '<mxGeometry x="240" y="40" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="e" value="go" style="endArrow=block;" edge="1" parent="1" source="a" target="b">' +
  '<mxGeometry relative="1" as="geometry"><Array as="points"><mxPoint x="200" y="70"/></Array></mxGeometry></mxCell>');

// The same diagram with every value in single quotes.
const singleQuoted = page(
  "<mxCell id='a' value='Say \"hi\"' style='rounded=1;' vertex='1' parent='1'>" +
  "<mxGeometry x='40' y='40' width='120' height='60' as='geometry'/></mxCell>" +
  "<mxCell id='b' value='B' style='ellipse;' vertex='1' parent='1'>" +
  "<mxGeometry x='240' y='40' width='120' height='60' as='geometry'/></mxCell>" +
  "<mxCell id='e' value='go' style='endArrow=block;' edge='1' parent='1' source='a' target='b'>" +
  "<mxGeometry relative='1' as='geometry'><Array as='points'><mxPoint x='200' y='70'/></Array></mxGeometry></mxCell>");

// The cells of the page as the model reads them. A transform that throws
// leaves the page alone, so the error is thrown again here.
function cellsAsRead(xml)
{
  const read = [];
  let error = null;

  transformPages(xml, function(graph)
  {
    try
    {
      readCells(graph, read);
    }
    catch (e)
    {
      error = e;
    }
  });

  if (error != null)
  {
    throw error;
  }

  return read;
}

function readCells(graph, read)
{
  const model = graph.getModel();
  const layer = model.getChildAt(model.getRoot(), 0);

  for (let i = 0; i < model.getChildCount(layer); i++)
  {
    const cell = model.getChildAt(layer, i);
    const geo = model.getGeometry(cell);
    const source = model.getTerminal(cell, true);
    const target = model.getTerminal(cell, false);

    read.push([cell.id, cell.value, model.getStyle(cell), model.getParent(cell).id,
      source && source.id, target && target.id, geo.x, geo.y, geo.width, geo.height,
      (geo.points || []).map(function(p) { return p.x + "," + p.y; }).join(" ")]);
  }
}

function count(text, part)
{
  return text.split(part).length - 1;
}

test("values in single quotes are read like values in double quotes", function()
{
  assert.equal(cellsAsRead(doubleQuoted).length, 3);
  assert.deepEqual(cellsAsRead(singleQuoted), cellsAsRead(doubleQuoted));
  assert.equal(cellsAsRead(singleQuoted)[0][1], "Say \"hi\"");
});

test("a style in single quotes is changed where it is written, not written twice", function()
{
  const xml = page(
    '<mxCell id="a" value="A" style="rounded=1;" vertex="1" parent="1">' +
    '<mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>' +
    '<mxCell id="b" value="B" style="rounded=1;" vertex="1" parent="1">' +
    '<mxGeometry x="400" y="40" width="120" height="60" as="geometry"/></mxCell>' +
    "<mxCell id=\"e\" value='go' style='endArrow=block;' edge=\"1\" parent=\"1\" source=\"a\" target=\"b\">" +
    '<mxGeometry relative="1" as="geometry"/></mxCell>');
  const out = fitEdgeLabels(xml).xml;
  const edge = /<mxCell id="e"[^>]*>/.exec(out)[0];

  assert.equal(count(edge, "style="), 1, edge);
  assert.match(edge, /style="endArrow=block;[^"]*labelBackgroundColor=default/);
});

test("a whole diagram in single quotes gets the same passes as in double quotes", function()
{
  const fromDouble = fitEdgeLabels(doubleQuoted).xml;
  const fromSingle = fitEdgeLabels(singleQuoted).xml;

  assert.notEqual(fromDouble, doubleQuoted);
  assert.deepEqual(cellsAsRead(fromSingle), cellsAsRead(fromDouble));
});

test("waypoints in single quotes stay when the geometry is written again", function()
{
  const out = transformPages(singleQuoted, function(graph)
  {
    const model = graph.getModel();
    const layer = model.getChildAt(model.getRoot(), 0);
    const edge = model.getChildAt(layer, 2);
    const geo = model.getGeometry(edge).clone();

    geo.sourcePoint = null;
    geo.offset = null;
    geo.x = 5;
    model.setGeometry(edge, geo);
  }).xml;

  assert.equal(count(out, "<mxPoint"), 1, out);
  assert.deepEqual(cellsAsRead(out)[2].slice(10), ["200,70"]);
});

test("a geometry attribute in single quotes holding a quote is written back escaped", function()
{
  const xml = page(
    "<mxCell id='a' value='A' vertex='1' parent='1'>" +
    "<mxGeometry x='40' y='40' width='120' height='60' note='say \"hi\"' as='geometry'/></mxCell>");
  const out = transformPages(xml, function(graph)
  {
    const model = graph.getModel();
    const cell = model.getChildAt(model.getChildAt(model.getRoot(), 0), 0);
    const geo = model.getGeometry(cell).clone();

    geo.x = 80;
    model.setGeometry(cell, geo);
  }).xml;

  assert.match(out, /note="say &quot;hi&quot;"/);
});

test("a line break written in a value is read as a space, a character reference as a line break", function()
{
  const xml = page(
    '<mxCell id="a" value="one\r\ntwo&#xa;three" style="rounded=1;\tshadow=1;" vertex="1" parent="1">' +
    '<mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>');
  const cell = cellsAsRead(xml)[0];

  assert.equal(cell[1], "one two\nthree");
  assert.equal(cell[2], "rounded=1; shadow=1;");
});

test("an icon name in a single-quoted style is resolved, and a style inside a label is left alone", function()
{
  const resolver = createIconResolver(ICON_TABLE, ICON_DATA);
  const xml = page(
    "<mxCell id='a' value='&lt;span style=\"color:red\"&gt;Fn&lt;/span&gt;' style='icon=aws lambda;html=1;' vertex='1' parent='1'>" +
    "<mxGeometry x='40' y='40' width='60' height='60' as='geometry'/></mxCell>");
  const out = resolver.applyToXml(xml).xml;
  const cell = /<mxCell id='a'[^>]*>/.exec(out)[0];

  assert.equal(count(cell, "style="), 2, cell);
  assert.match(cell, /value='&lt;span style="color:red"&gt;Fn&lt;\/span&gt;'/);
  assert.doesNotMatch(cell, /icon=aws lambda/);
  assert.match(cell, /resIcon=mxgraph\.aws4\.lambda/);
});

// ─── Characters XML doesn't allow ───────────────────────────────

test("a file with a character XML doesn't allow is refused before it is written", function()
{
  const cells = function(label)
  {
    return page('<mxCell id="a" value="' + label + '" vertex="1" parent="1">' +
      '<mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>');
  };

  for (const label of ["tab\u000bstop", "form\ffeed", "nul\u0000", "esc\u001b[0m", "\ufffe", "half \ud83d pair",
    "&#x1b;", "&#0;", "&#xFFFF;", "&#xD800;"])
  {
    assert.throws(function() { toDrawioFile(cells(label)); }, /not well-formed: the (character|character reference)/, JSON.stringify(label));
  }

  for (const label of ["tab\there", "line&#xa;break", "emoji \ud83d\ude00", "&#x1F600; &#9; &#xD;", "\u00e4\u4e2d"])
  {
    assert.doesNotThrow(function() { toDrawioFile(cells(label)); }, JSON.stringify(label));
  }
});

// ─── End tags with white space ──────────────────────────────────

// XML allows white space between an end tag's name and its `>`
// (`</mxCell >`). The same diagram written that way reads and changes alike.
const spacedEnds = doubleQuoted.replace(/<\/(\w+)>/g, "</$1\n >");

test("cells, geometry and waypoints closed by end tags with white space are read", function()
{
  assert.ok(spacedEnds.indexOf("</mxCell\n >") > 0);
  assert.deepEqual(cellsAsRead(spacedEnds), cellsAsRead(doubleQuoted));
});

test("a geometry closed with white space is replaced, not written twice", function()
{
  const xml = doubleQuoted.replace("</Array></mxGeometry>", "</Array\t></mxGeometry >");
  const out = transformPages(xml, function(graph)
  {
    const model = graph.getModel();
    const edge = model.getChildAt(model.getChildAt(model.getRoot(), 0), 2);
    const geo = model.getGeometry(edge).clone();

    geo.points[0].x = 210;
    model.setGeometry(edge, geo);
  }).xml;

  assert.equal(count(out, "<mxGeometry"), 3, out);
  assert.equal(count(out, "<mxPoint"), 1, out);
  assert.match(out, /<mxPoint x="210" y="70"/, out);
  assert.equal(wellFormedError(out), null, out);
});

test("a page whose end tag has white space is rewritten on its own", function()
{
  const file = "<mxfile><diagram name=\"A\" id=\"a\">" + doubleQuoted.replace("</mxGraphModel>", "</mxGraphModel  >") +
    "</diagram><diagram name=\"B\" id=\"b\">" + doubleQuoted + "</diagram></mxfile>";
  let pages = 0;
  const out = transformPages(file, function(graph)
  {
    const model = graph.getModel();

    pages++;
    assert.equal(model.getChildCount(model.getChildAt(model.getRoot(), 0)), 3);
    model.setStyle(model.getChildAt(model.getChildAt(model.getRoot(), 0), 1), "ellipse;fillColor=#dae8fc;");
  }).xml;

  assert.equal(pages, 2);
  assert.equal(count(out, "style=\"ellipse;fillColor=#dae8fc;\""), 2, out);
  assert.equal(count(out, "<mxCell id=\"b\""), 2, out);
  assert.equal(wellFormedError(out), null, out);
});

test("pages closed by end tags with white space are found one by one", function()
{
  const file = "<mxfile><diagram name=\"A\" id=\"a\">" + doubleQuoted + "</diagram ><diagram name=\"B\" id=\"b\">" +
    singleQuoted + "</diagram\n></mxfile>";
  const pages = parseDiagrams(file);

  assert.deepEqual(pages.map(function(page) { return page.attrs.name; }), ["A", "B"]);
  assert.equal(file.slice(pages[0].bodyStart, pages[0].bodyEnd), doubleQuoted);
  assert.equal(file.slice(pages[1].bodyStart, pages[1].bodyEnd), singleQuoted);
});

test("roles and table rows are expanded in cells closed with white space", function()
{
  const xml = page('<mxCell id="a" value="Check" style="role=step;" vertex="1" parent="1">' +
    '<mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell >' +
    '<mxCell id="t" value="book" rows="PK id|title" vertex="1" parent="1">' +
    '<mxGeometry x="240" y="40" width="160" as="geometry"/></mxCell >').replace("</mxGraphModel>", "</mxGraphModel >");
  const out = expandDiagramShorthand(xml).xml;

  assert.doesNotMatch(out, /role=step|rows=/, out);
  assert.equal(count(out, 'parent="t"'), 2, out);
  assert.equal(wellFormedError(out), null, out);
});

test("text after a diagram closed with white space is cut off", function()
{
  const result = repairDiagramXml(doubleQuoted.replace("</mxGraphModel>", "</mxGraphModel >") + "</content>");

  assert.ok(result.xml.endsWith("</mxGraphModel >"), result.xml.slice(-30));
  assert.equal(wellFormedError(result.xml), null);
});

// ─── What else makes a file one draw.io can't open ──────────────

test("names, comments and ]]> are checked as an XML parser checks them", function()
{
  const broken = {
    "<a -y=\"1\"/>": /malformed attribute/,
    "<1a/>": /a < that starts no tag/,
    "<a>]]></a>": /\]\]> in text/,
    "<a><!-- a -- b --></a>": /-- inside a comment/,
    "<a><!-- a ---></a>": /-- inside a comment/,
    "<a><!--></a>": /never ends/,
    "<a/><?xml version=\"1.0\"?>": /XML declaration that isn't at the start/,
    "<a\u00a0b=\"1\"/>": /malformed attribute/
  };

  for (const [text, message] of Object.entries(broken))
  {
    assert.match(wellFormedError(text) || "", message, JSON.stringify(text));
  }

  for (const text of ["<a b=\"]]>\"/>", "<a><!----><!-- - --></a>", "\ufeff<?xml version=\"1.0\"?><a/>", "<a/><?pi x?>",
    "<中 x=\"1\"/>", "<a><![CDATA[<b>]]></a>", "<a></a\n>"])
  {
    assert.equal(wellFormedError(text), null, JSON.stringify(text));
  }
});
