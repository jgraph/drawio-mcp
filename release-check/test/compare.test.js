import { test } from "node:test";
import assert from "node:assert/strict";
import { compareXml, pages } from "../lib/compare.js";

function model(cells)
{
  return '<mxGraphModel dx="10"><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells + "</root></mxGraphModel>";
}

const A = '<mxCell id="a" value="A" style="rounded=1;html=1;" vertex="1" parent="1"><mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>';
const B = '<mxCell id="b" value="B" style="ellipse;html=1;" vertex="1" parent="1"><mxGeometry x="240" width="120" height="60" as="geometry"/></mxCell>';
const E = '<mxCell id="e" value="to" style="edgeStyle=orthogonalEdgeStyle;" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry">' +
  '<Array as="points"><mxPoint x="200" y="70"/><mxPoint x="200" y="30"/></Array></mxGeometry></mxCell>';
const XML = model(A + B + E);

function what(after, before = XML)
{
  return compareXml(before, after).map(function(d) { return d.what + " " + d.cell; });
}

test("the same drawing written another way is no difference", function()
{
  assert.deepEqual(what(XML), []);
  assert.deepEqual(what(XML.replace('style="rounded=1;html=1;"', 'style="html=1;rounded=1"')), [], "order of the style keys");
  assert.deepEqual(what(XML.replace("rounded=1;", "rounded=0;rounded=1;")), [], "the last entry of a key counts");
  assert.deepEqual(what(XML.replace('x="40" y="40"', 'y="40.0" x="40"')), [], "order of the attributes, 40.0");
  assert.deepEqual(what(XML.replace('x="240" width', 'x="240" y="0" width')), [], "a coordinate of 0");
  assert.deepEqual(what(XML.replace(/></g, ">\n  <")), [], "white space");
  assert.deepEqual(what(XML.replace('value="A"', "value='&#65;'")), [], "quotes and entities");
  assert.deepEqual(what('<mxfile host="x" modified="today"><diagram id="p" name="">' + XML.replace('dx="10"', 'dx="99"') + "</diagram></mxfile>"), [],
    "what the file says about itself, the scroll position");
});

test("whatever is drawn differently is found, with its cell", function()
{
  assert.deepEqual(what(XML.replace('x="40"', 'x="41"')), ["shape a"]);
  assert.deepEqual(what(XML.replace('<mxPoint x="200" y="30"/>', '<mxPoint x="200" y="30.5"/>')), ["line e"]);
  assert.deepEqual(what(XML.replace('<mxPoint x="200" y="30"/>', "")), ["line e"]);
  assert.deepEqual(what(XML.replace('<mxPoint x="200" y="30"/>', '<mxPoint x="200" y="30"/><mxPoint/>')), ["line e"], "a point at 0,0");
  assert.deepEqual(what(XML.replace("edgeStyle=orthogonalEdgeStyle;", "edgeStyle=orthogonalEdgeStyle;jettySize=30;")), ["style e"]);
  assert.deepEqual(what(XML.replace("ellipse;", "")), ["style b"]);
  assert.deepEqual(what(XML.replace('value="to"', 'value="To"')), ["cell e"]);
  assert.deepEqual(what(XML.replace(' target="b"', "")), ["cell e"]);
  assert.deepEqual(what(model(A + E)), ["missing b"]);
  assert.deepEqual(what(XML.replace("</root>", B.replace('id="b"', 'id="c"') + "</root>")), ["new c"]);
  assert.deepEqual(what(model(B + A + E)), ["order the page"]);
  assert.deepEqual(what("<mxfile><diagram>" + XML + "</diagram><diagram>" + XML + "</diagram></mxfile>"), ["pages "]);
  assert.deepEqual(what(""), ["XML the diagram", "missing 0", "missing 1", "missing a", "missing b", "missing e"], "nothing left");
});

test("a difference on another page and in an object's cell is found", function()
{
  const object = '<object id="o" label="O" link="x"><mxCell style="html=1;" vertex="1" parent="1"><mxGeometry x="5" y="5" width="9" height="9" as="geometry"/></mxCell></object>';
  const two = "<mxfile><diagram name=\"1\">" + XML + '</diagram><diagram name="2">' + model(object) + "</diagram></mxfile>";

  assert.deepEqual(what(two.replace('x="5"', 'x="6"'), two), ["shape page 2, o"]);
  assert.deepEqual(what(two.replace('link="x"', 'link="y"'), two), ["cell page 2, o"]);
  assert.deepEqual(what(two.replace('name="2"', 'name="3"'), two), ["page page 2, the page"]);
});

test("white space in a value is read as draw.io's parser reads it", function()
{
  const two = XML.replace('value="A"', 'value="A&#10;B"');

  assert.deepEqual(what(two.replace("&#10;", "\n"), two), ["cell a"], "a line break as written is a space");
  assert.deepEqual(what(two.replace("&#10;", "\t"), two.replace("&#10;", "&#9;")), ["cell a"]);
  assert.deepEqual(what(two.replace("&#10;", "\r\n"), two.replace("&#10;", " ")), []);
  assert.deepEqual(what(two.replace("&#10;", "&#xA;"), two), []);
});

test("the order in a style counts where it decides", function()
{
  // A named style is written over the keys before it, not over those after it
  assert.deepEqual(what(XML.replace("ellipse;html=1;", "fillColor=none;ellipse;"), XML.replace("ellipse;html=1;", "ellipse;fillColor=none;")), ["style b"]);
  assert.deepEqual(what(XML.replace("ellipse;html=1;", ";ellipse;html=1;")), ["style b"], "without the default style");
  assert.deepEqual(what(XML.replace("ellipse;html=1;", "ellipse;;html=1;")), []);
  // A style that is only a semicolon switches the default style off, none and an empty one don't
  assert.deepEqual(what(XML.replace("ellipse;html=1;", ";"), XML.replace("ellipse;html=1;", "")), ["style b"]);
  assert.deepEqual(what(XML.replace("ellipse;html=1;", ";"), XML.replace(' style="ellipse;html=1;"', "")), ["style b"]);
  assert.deepEqual(what(XML.replace("ellipse;html=1;", ""), XML.replace(' style="ellipse;html=1;"', "")), []);
});

test("XML that a browser no longer reads is a difference, whatever is left of it", function()
{
  for (const [name, broken] of Object.entries({
    "cut off at the end": XML.slice(0, XML.lastIndexOf("</root>")),
    "a raw & in a value": XML.replace('value="A"', 'value="A &amp; B"').replace("&amp;", "&"),
    "a raw < in a value": XML.replace('value="A"', 'value="<A"'),
    "an attribute twice": XML.replace('value="A"', 'value="A" value="A"'),
    "an end tag too many": XML.replace("</root>", "</mxCell></root>"),
    "a control character": XML.replace('value="A"', 'value="A\u0001"'),
    "an entity XML can't hold": XML.replace('value="A"', 'value="A&#1;"'),
    "an entity XML doesn't have": XML.replace('value="A"', 'value="A&nbsp;"'),
    "half a surrogate pair": XML.replace('value="A"', 'value="A\ud83d"'),
    "text after the diagram": XML + "</xml>"
  }))
  {
    const found = what(broken);

    assert.ok(found.includes("XML the diagram"), name + ": " + found);
    assert.deepEqual(what(broken, broken), [], name + ", on both sides");
    assert.match(compareXml(XML, broken)[0].before, /^well-formed$/, name);
  }

  for (const declaration of ['<?xml version="1.0" encoding=UTF-8?>', '<?xml version=1.0?>', "<?xml?>", '<?xml encoding="UTF-8"?>', '<?xml version="1.0"encoding="UTF-8"?>',
    '<?xml encoding="UTF-8" version="1.0"?>', '<?xml version="1.0" encoding="UTF 8"?>', '<?xml version="1.0" standalone="maybe"?>', '<?XML version="1.0"?>', "<? xml ?>",
    '<?xml version="1.0\'?>'])
  {
    assert.deepEqual(what(declaration + XML), ["XML the diagram"], declaration);
  }

  for (const declaration of ['<?xml version="1.0"?>', "<?xml version='1.0' encoding='utf-8' standalone='no' ?>", '<?xml\n version = "1.0"\tencoding = "ISO-8859-1"?>',
    '<?xml version="1.0"?><?xml-stylesheet href="a"?><?x?>'])
  {
    assert.deepEqual(what(declaration + XML), [], declaration);
  }

  assert.deepEqual(what('<?xml version="1.0" encoding="UTF-8"?>\n<!-- a & b < c -->\n' + XML + "\n"), []);
  assert.deepEqual(what(XML.replace('value="A"', 'value="A&#x1F600;"'), XML.replace('value="A"', 'value="A\u{1F600}"')), []);
});

test("the difference says what it was and what it is", function()
{
  assert.deepEqual(compareXml(XML, XML.replace('x="40"', 'x="41"')), [{ cell: "a", what: "shape", before: 'geometry x: "40"', after: 'geometry x: "41"' }]);
  assert.equal(compareXml(XML, XML.replace('<mxPoint x="200" y="30"/>', ""))[0].before, 'geometry points 1 x: "200", geometry points 1 y: "30"');
});

test("unusual and broken XML is compared, not skipped", function()
{
  const cut = XML.slice(0, XML.indexOf('<mxPoint x="200" y="30"/>'));

  assert.deepEqual(what(cut, cut), []);
  assert.deepEqual(what(cut), ["XML the diagram", "line e"], "cut off");
  assert.deepEqual(what("<mxfile><diagram>7VpZc</diagram></mxfile>", "<mxfile><diagram>7VpZd</diagram></mxfile>"), ["page the page"], "a compressed page");
  assert.deepEqual(what(model(A + A.replace('x="40"', 'x="50"')), model(A + A)), ["shape a'"], "an id twice");
  assert.deepEqual(what(XML.replace('value="A"', 'value="&lt;b&gt;A > B&lt;/b&gt;"'), XML.replace('value="A"', 'value="&lt;b>A &gt; B&lt;/b>"')), []);
  assert.deepEqual(what("<!-- <mxCell id=\"z\"/> -->" + XML.replace("</root>", "</root><![CDATA[ ]]>")), []);
  assert.deepEqual(what(XML.replace('value="A"', 'value="&#1114112;"'), XML.replace('value="A"', 'value="&#1114113;"')), ["cell a"], "no such character");
  assert.deepEqual(what(XML.replace('id="a"', 'id="__proto__"'), XML.replace('id="a"', 'id="constructor"')), ["missing constructor", "new __proto__"]);
});

test("thousands of cells and deep nesting stay within seconds", { timeout: 10000 }, function()
{
  const many = Array.from({ length: 20000 }, function(_, i) { return A.replace('id="a"', 'id="a' + i + '"'); }).join("");

  assert.equal(pages(model(many))[0].order.length, 20002);
  assert.deepEqual(what(model(many).replace('id="a19999" value="A"', 'id="a19999" value="Z"'), model(many)), ["cell a19999"]);
  assert.equal(compareXml(model("<a>".repeat(100)), model("<a>".repeat(99))).length, 1);
  assert.throws(function() { compareXml(XML, model("<a>".repeat(100000))); }, /nested/);
});

// The time is taken around each call: a test's own timeout can't end one that
// blocks its timer
test("XML that opens something again and again without an end is read in one pass", function()
{
  for (const piece of ["<", "</", "<a", "<!--", "<![CDATA[", "<?", "<a b='", "<a b=\"<", "<a b='<' ", "< ", "<a "])
  {
    const start = performance.now();

    assert.equal(pages(piece.repeat(100000)).length, 1);

    const ms = performance.now() - start;

    assert.ok(ms < 2000, JSON.stringify(piece) + " took " + Math.round(ms) + " ms");
  }
});
