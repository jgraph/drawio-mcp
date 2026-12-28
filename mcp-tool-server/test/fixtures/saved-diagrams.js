import { deflateRawSync, inflateRawSync } from "node:zlib";

// Diagrams as draw.io saves them, for the tests of both servers that a saved
// diagram sent to a tool again keeps every shape and waypoint where it is,
// whatever its labels need (saved-diagrams.test.js). In each of them a label
// is wider or higher than the gap its line runs through, which a newly drawn
// diagram gets widened (makeRoomForEdgeLabels, shared/label-perimeter.js).

const ORTHOGONAL = "edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;";
const ROUTED = ORTHOGONAL + "libavoidRouting=1;jettySize=auto;";

function shape(id, x, y, w, h, style, parent)
{
  return '<mxCell id="' + id + '" value="' + id + '" style="' + (style || "rounded=1;whiteSpace=wrap;html=1;") +
    '" vertex="1" parent="' + (parent || "1") + '"><mxGeometry x="' + x + '" y="' + y + '" width="' + w +
    '" height="' + h + '" as="geometry"/></mxCell>';
}

function line(id, label, source, target, style, points, parent)
{
  return '<mxCell id="' + id + '" value="' + label + '" style="' + (style || ORTHOGONAL) + '" edge="1" parent="' +
    (parent || "1") + '" source="' + source + '" target="' + target + '"><mxGeometry relative="1" as="geometry">' +
    ((points != null) ? '<Array as="points">' + points.map(function(p)
    {
      return '<mxPoint x="' + p[0] + '" y="' + p[1] + '"/>';
    }).join("") + "</Array>" : "") + "</mxGeometry></mxCell>";
}

function model(cells)
{
  return '<mxGraphModel dx="1100" dy="700" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" ' +
    'page="1" pageScale="1" pageWidth="850" pageHeight="1100" math="0" shadow="0"><root><mxCell id="0"/>' +
    '<mxCell id="1" parent="0"/>' + cells + "</root></mxGraphModel>";
}

function file(pages)
{
  return '<mxfile host="app.diagrams.net">' + pages.map(function(page, i)
  {
    return '<diagram name="Page-' + (i + 1) + '" id="page' + (i + 1) + '">' + page + "</diagram>";
  }).join("") + "</mxfile>";
}

function compressed(page)
{
  return deflateRawSync(encodeURIComponent(page)).toString("base64");
}

const row = shape("a", 40, 100, 160, 60) + shape("b", 220, 100, 160, 60) + shape("c", 400, 100, 160, 60);

const around = line("ab", "publishes order events", "a", "b") + line("bc", "Timeout", "b", "c") +
  line("ca", "again", "c", "a", ORTHOGONAL, [[480, 220], [120, 220]]);

const column = shape("check", 40, 40, 160, 90, "rhombus;whiteSpace=wrap;html=1;") + shape("ship", 50, 140, 140, 60) +
  shape("store", 50, 210, 140, 60) + line("ok", "Approved&lt;br&gt;by the bank", "check", "ship") +
  line("next", "Next", "ship", "store") +
  line("back", "Rejected", "store", "check", ORTHOGONAL + "exitX=1;exitY=0.5;entryX=1;entryY=0.5;", [[260, 240], [260, 85]]);

const LONG = "a label far longer than the gap ".repeat(150).trim();

/** @type {{name: string, xml: string}[]} */
export const SAVED =
[
  { name: "a row with a line back below it", xml: file([model(row + around)]) },
  { name: "a column with a line back beside it", xml: file([model(column)]) },
  {
    name: "a pool with lanes",
    xml: file([model(
      shape("pool", 20, 20, 600, 300, "swimlane;horizontal=0;startSize=30;childLayout=stackLayout;resizeParent=1;html=1;") +
      shape("lane1", 30, 0, 570, 150, "swimlane;horizontal=0;startSize=30;html=1;", "pool") +
      shape("lane2", 30, 150, 570, 150, "swimlane;horizontal=0;startSize=30;html=1;", "pool") +
      shape("order", 50, 45, 140, 60, null, "lane1") + shape("pay", 210, 45, 140, 60, null, "lane1") +
      shape("pack", 370, 45, 140, 60, null, "lane2") +
      line("sent", "sends the invoice", "order", "pay", null, null, "lane1") +
      line("paid", "paid", "pay", "pack", ORTHOGONAL + "exitX=1;exitY=0.5;entryX=0.5;entryY=0;", [[470, 75]], "pool"))]),
  },
  {
    name: "lines libavoid has drawn",
    xml: file([model(row + line("ab", "publishes order events", "a", "b", ROUTED) +
      line("bc", "Timeout", "b", "c", ROUTED) + line("ca", "again", "c", "a", ROUTED, [[480, 200], [120, 200]]))]),
  },
  {
    name: "wrapped cells",
    xml: file([model(
      '<object label="Order" owner="x" id="a"><mxCell style="whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
      '<mxGeometry x="40" y="100" width="160" height="60" as="geometry"/></mxCell></object>' +
      '<UserObject label="Payment" link="https://example.com" id="b"><mxCell style="whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
      '<mxGeometry x="220" y="100" width="160" height="60" as="geometry"/></mxCell></UserObject>' +
      '<object label="publishes order events" id="ab"><mxCell style="' + ORTHOGONAL + '" edge="1" parent="1" source="a" target="b">' +
      '<mxGeometry relative="1" as="geometry"/></mxCell></object>' +
      line("ba", "again", "b", "a", ORTHOGONAL, [[300, 220], [120, 220]]))]),
  },
  { name: "two pages, one compressed", xml: file([model(row + around), compressed(model(column))]) },
  {
    name: "unusual labels",
    xml: file([model(row + shape("d", 40, 180, 160, 60) + shape("e", 220, 180, 160, 60) +
      line("ab", "&lt;b&gt;bold&lt;/b&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp;amp; &quot;more&quot;", "a", "b") +
      line("bc", LONG, "b", "c") + line("ad", "one&#10;two&#10;three", "a", "d") + line("de", "\u{1F69A} \u0637\u0644\u0628 \u6CE8\u6587", "d", "e") +
      line("be", "x &gt; y", "b", "e") + line("cd", " ", "c", "d", ORTHOGONAL, [[480, 260], [120, 260]]))]),
  },
];

/**
 * @param {string} xml
 * @returns {string} the XML with the text of every compressed page
 */
export function plain(xml)
{
  return xml.replace(/(<diagram\b[^>]*>)([^<\s][^<]*)(<\/diagram>)/g, function(all, start, body, end)
  {
    return start + decodeURIComponent(inflateRawSync(Buffer.from(body.trim(), "base64")).toString("latin1")) + end;
  });
}

/**
 * @param {string} xml
 * @returns {string[]} for each cell with a geometry its id and the geometry as
 *   it is written: the box, the waypoints and all else in it
 */
export function geometries(xml)
{
  const cells = /<(?:mxCell|object|UserObject)\b[^>]*?\sid="([^"]*)"|<mxGeometry\b[^>]*\/>|<mxGeometry\b[^>]*[^\/]>[\s\S]*?<\/mxGeometry>/g;
  const found = [];
  let id = null;

  for (const m of plain(xml).matchAll(cells))
  {
    if (m[1] != null)
    {
      id = m[1];
    }
    else
    {
      found.push(id + ": " + m[0]);
    }
  }

  return found;
}

/**
 * @param {string} xml - with its pages as text
 * @param {string} label - as it is written in an attribute
 * @returns {string} the XML with this label on every edge
 */
export function relabeled(xml, label)
{
  return xml.replace(/<mxCell\b[^>]*\sedge="1"[^>]*>/g, function(tag)
  {
    return tag.replace(/\svalue="[^"]*"/, "").replace(/^<mxCell/, function() { return '<mxCell value="' + label + '"'; });
  });
}
