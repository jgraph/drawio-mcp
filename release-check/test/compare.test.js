import { test } from "node:test";
import assert from "node:assert/strict";
import { compareXml, pages, redrawnLines } from "../lib/compare.js";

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

test("of a line that is drawn anew only the route may differ", function()
{
  const before = XML.replace('<mxPoint x="200" y="30"/>', '<mxPoint x="210" y="30"/>');
  const anew = redrawnLines(XML, before).redrawn;
  const whatAnew = function(after, from = before) { return compareXml(from, after, anew).map(function(d) { return d.what + " " + d.cell; }); };
  const styled = function(xml, entries) { return xml.replace("edgeStyle=orthogonalEdgeStyle;", "edgeStyle=orthogonalEdgeStyle;" + entries); };
  const open = function(x) { return before.replace(' target="b"', "").replace("</Array>", '</Array><mxPoint x="' + x + '" y="9" as="targetPoint"/>'); };

  assert.deepEqual(Array.from(anew.keys()), ["0 e"]);

  for (const [name, after] of Object.entries({
    "other waypoints": before.replace('x="210"', 'x="220"'),
    "one waypoint more": before.replace("</Array>", '<mxPoint x="230" y="30"/></Array>'),
    "no waypoints": before.replace(/<Array.*<\/Array>/, ""),
    "room for the arrowhead": styled(before, "jettySize=30;"),
    "a connection point at an end that had none": styled(before, "exitX=1;exitY=0.5;exitDx=0;exitDy=0;entryX=0;entryY=0.5;"),
    "where a connected end was last": before.replace("</Array>", '</Array><mxPoint x="9" y="9" as="targetPoint"/>')
  }))
  {
    assert.deepEqual(whatAnew(after), [], name);
  }

  for (const [name, after, expected] of [
    ["label", before.replace('value="to"', 'value=""'), "cell e"],
    ["place of the label", before.replace('relative="1"', 'relative="1" x="0.5"'), "line e"],
    ["other end", before.replace('target="b"', 'target="a"'), "cell e"],
    ["parent", before.replace(/(id="e".*?parent=)"1"/, '$1"a"'), "cell e"],
    ["arrowhead", styled(before, "endArrow=none;"), "style e"],
    ["color, with another route", styled(before.replace('x="210"', 'x="220"'), "strokeColor=#FF0000;"), "style e"],
    ["order", before.replace(E.replace('x="200" y="30"', 'x="210" y="30"'), "").replace(A, E + A), "order the page"]
  ])
  {
    assert.deepEqual(whatAnew(after), [expected], name);
  }

  // What is fixed, the XML says that the release got: a point that the release
  // chose itself is of its route
  const whatOf = function(given, from, to) { return compareXml(from, to, redrawnLines(given, from).redrawn).map(function(d) { return d.what + " " + d.cell; }); };
  const fixed = styled(XML, "exitX=1;exitY=0.5;");
  const moved = fixed.replace('y="30"', 'y="31"');

  assert.deepEqual(whatOf(fixed, moved, moved.replace("exitX=1;", "exitX=0;")), ["style e"], "a fixed connection point");
  assert.deepEqual(whatOf(fixed, moved.replace("exitX=1;", "exitX=0;"), moved.replace("exitX=1;", "exitX=0;exitDx=5;")), ["style e"],
    "a fixed connection point that the release moved itself");
  assert.deepEqual(whatOf(XML, styled(before, "exitX=1;exitY=0.5;"), styled(before, "exitX=0;exitY=0.5;")), [], "a point that both chose");
  assert.deepEqual(whatOf(XML, styled(before, "exitX=1;exitY=0.5;"), before), [], "a point that only the last release chose");
  assert.deepEqual(whatOf(open(6), open(7), open(8)), ["line e"], "an end at no shape");

  // An end that is at no shape any more, or at one that isn't there, is drawn at its point
  const gone = XML.replace('target="b"', 'target="gone"');
  const at = function(xml, x) { return xml.replace('x="200" y="30"', 'x="210" y="30"').replace("</Array>", '</Array><mxPoint x="' + x + '" y="9" as="targetPoint"/>'); };

  for (const [given, end] of [[gone, ""], [gone, ' target="gone"'], [XML, ""]])
  {
    const made = given.replace(/ target="\w+"/, end);

    assert.deepEqual(whatOf(given, at(made, 7), at(made, 8)), ["line e"], "an end at no shape in what was made");
    assert.deepEqual(whatOf(given, at(made, 7), at(made, 7).replace('x="210"', 'x="220"')), [], "and another route to the same point");
  }

  // A name after a key, where the order counts
  assert.deepEqual(whatAnew(styled(before, "jettySize=30;named;"), styled(before, "jettySize=auto;named;")), []);
  assert.deepEqual(whatAnew(styled(before, "named;jettySize=30;a=1;"), styled(before, "a=1;named;")), ["style e"]);
});

test("the order of a style decides nothing where only an entry of the route stood before the name", function()
{
  const before = XML.replace('<mxPoint x="200" y="30"/>', '<mxPoint x="210" y="30"/>');
  const anew = redrawnLines(XML, before).redrawn;
  const whatAnew = function(after, from) { return compareXml(from, after, anew).map(function(d) { return d.what + " " + d.cell; }); };
  const style = function(xml, value) { return xml.replace("edgeStyle=orthogonalEdgeStyle;", value); };

  assert.deepEqual(whatAnew(style(before, "named;jettySize=30;a=1;"), style(before, "jettySize=30;named;a=1;")), []);
  assert.deepEqual(whatAnew(style(before, "named;b=1;a=1;"), style(before, "jettySize=30;named;a=1;b=1;")), []);
  assert.deepEqual(whatAnew(style(before, "named;a=1;"), style(before, ";jettySize=30;named;a=1;")), ["style e"], "without the default style");
  // A stylesheet can have a style by the name of a key: written over the keys before it, as any name
  assert.deepEqual(whatAnew(style(before, "strokeColor=red;jettySize;"), style(before, "jettySize;strokeColor=red;")), ["style e"]);
  assert.deepEqual(whatAnew(style(before, "strokeColor=red;exitX;"), style(before, "exitX;strokeColor=red;")), ["style e"]);
  assert.deepEqual(whatAnew(style(before, ""), style(before, ";")), ["style e"], "without the default style, and nothing else");
  assert.deepEqual(whatAnew(style(before, ";"), style(before, ";jettySize=30;")), []);
});

test("a line is drawn anew when its route is another one, not when only its look is", function()
{
  const lines = function(made)
  {
    const found = redrawnLines(XML, made);

    return { redrawn: Array.from(found.redrawn.keys()), left: found.left };
  };

  assert.deepEqual(lines(XML.replace("edgeStyle=", "endArrow=none;edgeStyle=")), { redrawn: [], left: 1 });
  assert.deepEqual(lines(XML.replace('y="30"', 'y="31"')), { redrawn: ["0 e"], left: 0 });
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

test("a byte order mark before the XML is no part of it", function()
{
  const xml = '<?xml version="1.0" encoding="UTF-8"?><mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>';

  assert.deepEqual(compareXml(xml, "\ufeff" + xml), []);
  assert.deepEqual(compareXml("\ufeff" + xml, "\ufeff" + xml), []);

  // only one, and only there
  for (const other of ["\ufeff\ufeff" + xml, " \ufeff" + xml, "\ufeff " + xml])
  {
    assert.notDeepEqual(compareXml(xml, other), [], JSON.stringify(other.slice(0, 5)));
  }

  // Nor is one between the declaration and the diagram or after it, or another
  // character that is white space in JavaScript and none in XML
  for (const space of ["\ufeff", "\u00a0", "\u2028"])
  {
    for (const other of ["\ufeff" + xml.replace("?><", "?>" + space + "<"), xml.replace("?><", "?>" + space + "<"), xml + space])
    {
      assert.notDeepEqual(compareXml(xml, other), [], JSON.stringify(other));
    }
  }

  assert.deepEqual(compareXml(xml, xml.replace("?><", "?> \t\r\n<") + " \t\r\n"), []);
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
