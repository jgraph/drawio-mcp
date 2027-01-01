/**
 * The mark of newly drawn edges (shared/edge-version.js): which edges have it,
 * that taking it out leaves the rest of a diagram as written, and unusual and
 * malicious input. What the mark does to a diagram is in
 * existing-diagrams.test.js.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createEdgeVersions } from "../../shared/edge-version.js";

const versions = createEdgeVersions();

/** A model with the given cells after its two root cells. */
function model(cells)
{
  return "<mxGraphModel><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/>" + cells + "</root></mxGraphModel>";
}

/** An edge with the given id and style. */
function edge(id, style)
{
  return "<mxCell id=\"" + id + "\" style=\"" + style + "\" edge=\"1\" parent=\"1\" source=\"a\" target=\"b\"><mxGeometry relative=\"1\" as=\"geometry\"/></mxCell>";
}

/** The versions of a diagram as a plain object. */
function taken(xml)
{
  return Object.assign({}, versions.take(xml).versions);
}

test("only a whole number is a version, and never more than the newest one", function()
{
  const styles = {
    "": 0,
    "rounded=1;": 0,
    "edgeVersion=1": 1,
    "edgeVersion=1;": 1,
    "rounded=1;edgeVersion=1;html=1;": 1,
    " edgeVersion = 1 ;": 1,
    "edgeVersion=01;": 1,
    "edgeVersion=2;": 2,
    "edgeVersion=v3;": 3,
    "edgeVersion= v3 ;": 3,
    // The releases with version 2 read a higher number as 2, and it stays that
    "edgeVersion=3;": 2,
    "edgeVersion=03;": 2,
    "edgeVersion=4;": 2,
    "edgeVersion=99;": 2,
    "edgeVersion=99999999999999999999999999999999;": 2,
    // Only what a version is written as counts
    "edgeVersion=v1;": 0,
    "edgeVersion=v2;": 0,
    "edgeVersion=v4;": 0,
    "edgeVersion=V3;": 0,
    "edgeVersion=v3x;": 0,
    "edgeVersion=v03;": 0,
    "edgeVersion=constructor;": 0,
    "edgeVersion=0;": 0,
    "edgeVersion=-1;": 0,
    "edgeVersion=1.5;": 0,
    "edgeVersion=1e3;": 0,
    "edgeVersion=0x1;": 0,
    "edgeVersion=abc;": 0,
    "edgeVersion=Infinity;": 0,
    "edgeVersion=;": 0,
    "edgeVersion;": 0,
    "edgeVersion=1=1;": 0,
    "edgeversion=1;": 0,
    "EDGEVERSION=1;": 0,
    "myedgeVersion=1;": 0,
    "edgeVersions=1;": 0,
    "label=edgeVersion=1;": 0,
    // The last one counts, as in draw.io
    "edgeVersion=1;edgeVersion=0;": 0,
    "edgeVersion=0;edgeVersion=1;": 1,
    "edgeVersion=2;edgeVersion=1;": 1
  };

  for (const style of Object.keys(styles))
  {
    assert.equal(versions.versionOf(style), styles[style], JSON.stringify(style));
  }
});

test("a style that is no text has no version", function()
{
  [undefined, null, 1, true, {}, [], ["edgeVersion=1"], { edgeVersion: 1 }].forEach(function(style)
  {
    assert.equal(versions.versionOf(style), 0);
  });
});

test("the key comes out and the rest of the diagram stays as written", function()
{
  const rest = "<!-- a > b --><mxCell id='q' value='x > \"y\" edgeVersion=1;' style='rounded=1;' vertex='1' parent='1'  />";
  const xml = model(rest + edge("e", "rounded=1;edgeVersion=1;html=1;") + edge("old", "html=1;"));
  const result = versions.take(xml);

  assert.equal(result.xml, xml.replace("rounded=1;edgeVersion=1;html=1;", "rounded=1;html=1;"));
  assert.deepEqual(Object.assign({}, result.versions), { e: 1, old: 0 });
  assert.equal(versions.take(result.xml).xml, result.xml);
});

test("a diagram without the key comes back byte-identical", function()
{
  const xml = "\ufeff" + model("<mxCell id='e'\r\n\tstyle='a=1;;b' edge='1'\tparent='1' ></mxCell >") + "\r\n";

  assert.equal(versions.take(xml).xml, xml);
  assert.deepEqual(taken(xml), {});
});

test("the key comes out of a shape too, which has no version", function()
{
  const result = versions.take(model("<mxCell id=\"v\" style=\"edgeVersion=1;rounded=1;\" vertex=\"1\" parent=\"1\"/>"));

  assert.ok(!result.xml.includes("edgeVersion"));
  assert.ok(result.xml.includes("style=\"rounded=1;\""));
  assert.deepEqual(Object.assign({}, result.versions), {});
});

test("an edge in a wrapper has the wrapper's id", function()
{
  ["object", "UserObject"].forEach(function(name)
  {
    const wrapped = function(id, style)
    {
      return "<" + name + " label=\"a &gt; b\" id=\"" + id + "\"><mxCell style=\"" + style + "\" edge=\"1\" parent=\"1\"/></" + name + ">";
    };

    // The cell after a wrapper doesn't take the wrapper's id
    assert.deepEqual(taken(model(wrapped("w", "edgeVersion=1;") + "<mxCell style=\"\" edge=\"1\" parent=\"1\"/>" +
      wrapped("x", "") + "<" + name + " id=\"empty\"/><mxCell style=\"edgeVersion=1\" edge=\"1\"/>")), { w: 1, x: 0 });
  });
});

test("an id is read as a parser reads it", function()
{
  assert.deepEqual(taken(model(edge("a&amp;b", "edgeVersion=1;") + edge("&#99;&#x64;", "edgeVersion=1;") + edge("&lt;x&gt;&quot;&apos;", "edgeVersion=1;") +
    "<mxCell id='e > f' style='edgeVersion=1;' edge='1'/>")), { "a&b": 1, "cd": 1, "<x>\"'": 1, "e > f": 1 });
  // Numbers no character has stay as they are instead of throwing
  assert.deepEqual(taken(model(edge("&#x110000;&#9999999;", "edgeVersion=1;"))), { "&#x110000;&#9999999;": 1 });
});

test("ids named like an object's own members are ids like any other", function()
{
  const result = versions.take(model(edge("__proto__", "edgeVersion=1;") + edge("constructor", "") + edge("toString", "edgeVersion=1;")));

  assert.equal(Object.getPrototypeOf(result.versions), null);
  assert.deepEqual(Object.keys(result.versions).sort(), ["__proto__", "constructor", "toString"]);
  assert.equal(result.versions["__proto__"], 1);
  assert.equal(result.versions.constructor, 0);
  assert.equal({}.edgeVersion, undefined);
});

test("where two pages have an edge of the same id, the lower version counts", function()
{
  const page = function(style)
  {
    return "<diagram name=\"p\">" + model(edge("e", style)) + "</diagram>";
  };

  assert.deepEqual(taken("<mxfile>" + page("edgeVersion=1;") + page("") + "</mxfile>"), { e: 0 });
  assert.deepEqual(taken("<mxfile>" + page("") + page("edgeVersion=1;") + "</mxfile>"), { e: 0 });
  assert.deepEqual(taken("<mxfile>" + page("edgeVersion=1;") + page("edgeVersion=1;") + "</mxfile>"), { e: 1 });
});

test("a diagram cut off anywhere is read up to there", function()
{
  const xml = model("<object id=\"w\" label=\"a\"><mxCell style=\"edgeVersion=1;\" edge=\"1\" parent=\"1\"/></object>" + edge("e", "edgeVersion=1;html=1;"));

  for (let i = 0; i <= xml.length; i++)
  {
    const result = versions.take(xml.slice(0, i));

    Object.keys(result.versions).forEach(function(id)
    {
      assert.ok(id === "w" || id === "e", id);
    });
    assert.ok(xml.replaceAll("edgeVersion=1;", "").startsWith(result.xml.replaceAll("edgeVersion=1;", "").replace(/<[^<>]*$/, "")), "cut at " + i);
  }
});

test("what is no text comes back as it is", function()
{
  [undefined, null, 5, {}, []].forEach(function(xml)
  {
    const result = versions.take(xml);

    assert.equal(result.xml, xml);
    assert.deepEqual(Object.keys(result.versions), []);
  });
});

test("marking adds the key to every edge without it, once", function()
{
  const xml = model("<mxCell id=\"v\" style=\"rounded=1;\" vertex=\"1\" parent=\"1\"/>" + edge("a", "") + edge("b", "html=1") + edge("c", "html=1; ") +
    edge("d", "edgeVersion=0;") + "<mxCell id=\"n\" edge=\"1\"/><mxCell id='q' style='x=1' edge='1'/>");
  const marked = versions.mark(xml);

  assert.deepEqual(taken(marked), { a: 1, b: 1, c: 1, d: 0, n: 1, q: 1 });
  assert.ok(marked.includes("id=\"v\" style=\"rounded=1;\" vertex"));
  assert.ok(marked.includes("style=\"html=1;edgeVersion=1;\""));
  assert.ok(marked.includes("<mxCell style=\"edgeVersion=1;\" id=\"n\" edge=\"1\"/>"));
  assert.ok(marked.includes("style='x=1;edgeVersion=1;'"));
  assert.equal(versions.mark(marked), marked);
});

test("text with $ signs in a style survives", function()
{
  const xml = model(edge("e", "a=$&amp;$1$$;edgeVersion=1;b=$'"));

  assert.ok(versions.take(xml).xml.includes("style=\"a=$&amp;$1$$;b=$'\""));
});

test("thousands of cells, long styles and quotes that don't close take no time", { timeout: 20000 }, function()
{
  const many = [];

  for (let i = 0; i < 20000; i++)
  {
    many.push(edge("e" + i, "html=1;edgeVersion=1;"));
  }

  const inputs = [
    model(many.join("")),
    model(edge("e", "a=1;".repeat(200000) + "edgeVersion=1;")),
    model(edge("e", "edgeVersion=1;".repeat(100000))),
    "edgeVersion" + "<mxCell ".repeat(100000),
    "edgeVersion" + "<mxCell '".repeat(100000),
    "edgeVersion" + "<mxCell \"'".repeat(100000),
    "edgeVersion<mxCell " + "a='".repeat(200001),
    "edgeVersion<mxCell " + "a".repeat(500000),
    "edgeVersion<mxCell " + "\"a\"".repeat(200000) + "\"",
    "edgeVersion<mxCell " + " =".repeat(200000) + ">",
    "edgeVersion<mxCell a" + " ".repeat(200000) + ">",
    "edgeVersion<mxCell " + "a".repeat(200000) + ">"
  ];

  inputs.forEach(function(xml, i)
  {
    const start = Date.now();

    versions.mark(versions.take(xml).xml);
    assert.ok(Date.now() - start < 3000, "input " + i + " took " + (Date.now() - start) + " ms");
  });
});

test("what looks like a cell in a comment or a CDATA section is text", function()
{
  const text = "<!-- " + edge("e", "rounded=1;") + " " + edge("c", "edgeVersion=2;") + " --><![CDATA[" +
    edge("e", "edgeVersion=0;") + "]]>";
  const { xml, versions: found } = versions.take(model(text + edge("e", "html=1;edgeVersion=2;") + text));

  assert.deepEqual(Object.assign({}, found), { e: 2 });
  assert.equal(xml, model(text + edge("e", "html=1;") + text));
  assert.equal(versions.mark(model(text + edge("e", "html=1;"))), model(text + edge("e", "html=1;edgeVersion=1;")));

  // Not closed (still streaming in): all that follows is part of it
  const open = "<mxGraphModel><root>" + edge("a", "edgeVersion=2;") + "<!-- " + edge("b", "edgeVersion=2;");

  assert.deepEqual(taken(open), { a: 2 });

  // Many that are not closed take no longer than one
  const start = Date.now();

  versions.take("<!-".repeat(200000) + "<!--".repeat(200000) + "edgeVersion" + "<![CDATA[".repeat(200000));
  assert.ok(Date.now() - start < 3000);
});

test("a style with character references is read as XML reads it, and keeps those of its other entries", function()
{
  const cases = [["html=1;edgeVersion=&#50;;", "html=1;"], ["edgeVersio&#110;=2;html=1;", "html=1;"],
    ["html=1&#59;edgeVersion=2&#x3b;", "html=1&#59;"], ["&#101;dgeVersion&#x3D;2", ""],
    ["fontFamily=&quot;A&amp;B&quot;;edgeVersion=&#x32;;a=&lt;&#10;;", "fontFamily=&quot;A&amp;B&quot;;a=&lt;&#10;;"]];

  for (const [style, rest] of cases)
  {
    const { xml, versions: found } = versions.take(model(edge("e", style)));

    assert.deepEqual(Object.assign({}, found), { e: 2 }, style);
    assert.equal(xml, model(edge("e", rest)), style);
    assert.equal(versions.mark(model(edge("e", style))), model(edge("e", style)), style);
  }

  // Escaped twice, it is text and no key
  assert.deepEqual(taken(model(edge("e", "edgeVersion&amp;#61;2;"))), { e: 0 });
  assert.equal(versions.mark(model(edge("e", "fontFamily=&quot;A&quot;"))),
    model(edge("e", "fontFamily=&quot;A&quot;;edgeVersion=1;")));
});

// Chats made with edgeVersion=1 are drawn from what the model sent, so it is
// read as the release that brought it read it, and only taken out as today
test("edgeVersion=1 counts as it did when it was released", function()
{
  // Written with character references it was no version
  for (const style of ["edgeVersion=&#49;;", "edgeVersio&#110;=1;", "html=1&#59;edgeVersion=1&#x3b;"])
  {
    const { xml, versions: found } = versions.take(model(edge("e", style)));

    assert.deepEqual(Object.assign({}, found), { e: 0 }, style);
    assert.doesNotMatch(xml, /edgeVersio|&#49;/, style);
  }

  // A cell of the same id in a comment or a CDATA section counted too
  for (const text of ["<!-- " + edge("e", "") + " -->", "<![CDATA[" + edge("e", "") + "]]>"])
  {
    assert.deepEqual(taken(model(text + edge("e", "edgeVersion=1;"))), { e: 0 });
    assert.deepEqual(taken(model(text + edge("e", "edgeVersion=2;"))), { e: 2 });
  }
});

test("a page has what version 2 brought where an edge asks for it and none has version 1", function()
{
  const cases = [[[], false], [[0], false], [[1], false], [[1, 0], false], [[2], true], [[2, 0], true], [[0, 2, 2], true],
    [[2, 1], false], [[1, 0, 2], false]];

  for (const [found, has] of cases)
  {
    assert.equal(versions.pageHas(2, found), has, JSON.stringify(found));
  }

  // The same for version 3, which is on a page with 2 as well what 2 was
  for (const [found, has] of [[[3], true], [[3, 0], true], [[2], false], [[3, 2], false], [[3, 1], false]])
  {
    assert.equal(versions.pageHas(3, found), has, JSON.stringify(found));
  }

  assert.equal(versions.pageHas(2, [3, 2]), true);
});
