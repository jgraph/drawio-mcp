import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { transformPages } from "../../shared/mx-xml.js";
import { assertWellFormed, wellFormedError } from "../../shared/xml-check.js";
import { repairDiagramXml } from "../../shared/repair-xml.js";
import { expandDiagramShorthand } from "../../shared/diagram-shorthand.js";
import { createIconResolver } from "../../shared/icon-resolver.js";
import { ICON_TABLE, ICON_DATA } from "../../shared/icon-table.js";
import { parseDiagrams } from "../src/pages.js";

// Our readers and writers of diagram XML scan the text with regular
// expressions instead of parsing it. This test writes random diagrams the way
// XML allows them (either quote, entities and character references, a raw `>`
// or line break in a value, white space around `=`, comments between cells)
// and checks every reader against a real XML parser, jsdom's (from
// shape-search's dependencies): the cells the model reads, the values a pass
// writes back, the verdict of the well-formedness check on broken copies, and
// the pages of an mxfile. The documents come from a fixed seed, so a failure
// repeats; DRAWIO_PARITY_SEED and DRAWIO_PARITY_RUNS try others. Without
// jsdom, or on a Node it doesn't load on, the tests are skipped, unless
// DRAWIO_PARITY_REQUIRED=1 (CI's Node 22 job) says they must run.

let jsdomError = null;

function loadJsdom()
{
  try
  {
    const require = createRequire(new URL("../../shape-search/package.json", import.meta.url));

    return require("jsdom").JSDOM;
  }
  catch (e)
  {
    jsdomError = e;

    return null;
  }
}

const JSDOM = loadJsdom();
const skip = (JSDOM == null) ? "jsdom isn't installed (npm ci in shape-search) or doesn't load on this Node" : false;
const SEED = Number(process.env.DRAWIO_PARITY_SEED || 20261219);
const RUNS = Number(process.env.DRAWIO_PARITY_RUNS || 200);

let parser = null;

// The document as an XML parser reads it, or null when it isn't well-formed.
function parse(xml)
{
  if (parser == null)
  {
    parser = new (new JSDOM("").window.DOMParser)();
  }

  // jsdom 31 reads half a surrogate pair as U+FFFD; XML doesn't allow it.
  if (/\p{Surrogate}/u.test(xml))
  {
    return null;
  }

  const doc = parser.parseFromString(xml, "application/xml");

  return (doc.getElementsByTagName("parsererror").length > 0) ? null : doc;
}

function random(seed)
{
  let a = seed >>> 0;

  return function()
  {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rand, list)
{
  return list[Math.floor(rand() * list.length)];
}

// ─── Writing a random diagram ───────────────────────────────────

const PIECES = ["a", "Z", "Start", " ", "\"", "'", "&", "<", ">", "\n", "\t", "\r\n", "ä", "中", "😀",
  "=", ";", "id=\"x\"", "style='y'", "/>", "<b>", "&amp;", "rounded=1", "&#10;"];

function text(rand, most)
{
  let out = "";
  const n = Math.floor(rand() * (most + 1));

  for (let i = 0; i < n; i++)
  {
    out += pick(rand, PIECES);
  }

  return out;
}

// `value` written in an attribute between `quote`s, each character in one of
// the ways XML allows.
function encode(rand, value, quote)
{
  let out = "";

  for (const c of value)
  {
    const code = c.codePointAt(0);

    if (c === "&")
    {
      out += pick(rand, ["&amp;", "&#38;", "&#x26;"]);
    }
    else if (c === "<")
    {
      out += pick(rand, ["&lt;", "&#60;", "&#x3c;"]);
    }
    else if (c === ">")
    {
      out += pick(rand, [">", "&gt;", "&#62;"]);
    }
    else if (c === "\"")
    {
      out += pick(rand, (quote === "\"") ? ["&quot;", "&#34;"] : ["\"", "&quot;"]);
    }
    else if (c === "'")
    {
      out += pick(rand, (quote === "'") ? ["&apos;", "&#39;"] : ["'", "&apos;"]);
    }
    else if (c === "\n" || c === "\t" || c === "\r")
    {
      out += pick(rand, [c, "&#" + code + ";", "&#x" + code.toString(16) + ";"]);
    }
    else if (code > 0x7f)
    {
      out += pick(rand, [c, "&#" + code + ";", "&#x" + code.toString(16).toUpperCase() + ";"]);
    }
    else
    {
      out += c;
    }
  }

  return out;
}

function attrs(rand, list)
{
  let out = "";

  for (const [name, value] of list)
  {
    const quote = pick(rand, ["\"", "'"]);

    out += pick(rand, [" ", " ", "\n  ", "\t"]) + name + pick(rand, ["", "", " ", "\n"]) + "=" +
      pick(rand, ["", "", " "]) + quote + encode(rand, value, quote) + quote;
  }

  return out;
}

function shuffle(rand, list)
{
  for (let i = list.length - 1; i > 0; i--)
  {
    const j = Math.floor(rand() * (i + 1));
    const t = list[i];
    list[i] = list[j];
    list[j] = t;
  }

  return list;
}

function element(rand, name, list, body)
{
  const open = "<" + name + attrs(rand, shuffle(rand, list.slice())) + pick(rand, ["", "", " "]);

  if (body == null || body === "")
  {
    return open + (rand() < 0.7 ? "/>" : "></" + name + ">");
  }

  return open + ">" + body + "</" + name + pick(rand, ["", " "]) + ">";
}

function number(rand)
{
  return String(pick(rand, [0, 40, 120, 12.5, -30, 1e3]));
}

function comment(rand)
{
  return (rand() < 0.2) ? "<!-- " + pick(rand, ["note", "a > b", "say \"hi\" & 'bye'", "id=\"z\""]) + " -->" : "";
}

const ID_PREFIXES = ["v", "n-", "a&b", "\"q\"", "<x>", "ä", "x y", "it's"];

// A diagram of a few shapes, some inside others, and edges between them.
function diagram(rand, extraStyle)
{
  const ids = [];
  let cells = element(rand, "mxCell", [["id", "0"]]) + comment(rand) + element(rand, "mxCell", [["id", "1"], ["parent", "0"]]);
  const shapes = 2 + Math.floor(rand() * 4);

  for (let i = 0; i < shapes; i++)
  {
    const id = pick(rand, ID_PREFIXES) + i;
    const parent = (ids.length > 0 && rand() < 0.3) ? pick(rand, ids) : "1";
    const style = text(rand, 3) + ((extraStyle != null) ? extraStyle(rand, i) : "");
    const list = [["id", id], ["value", text(rand, 6)], ["style", style], ["vertex", "1"], ["parent", parent]];

    if (rand() < 0.2)
    {
      list.splice(1, 1);
    }

    cells += comment(rand) + element(rand, "mxCell", list,
      element(rand, "mxGeometry", [["x", number(rand)], ["y", number(rand)], ["width", number(rand)], ["height", number(rand)], ["as", "geometry"]]));
    ids.push(id);
  }

  const edges = 1 + Math.floor(rand() * 3);

  for (let i = 0; i < edges; i++)
  {
    const list = [["id", "e" + pick(rand, ID_PREFIXES) + i], ["value", text(rand, 4)], ["style", text(rand, 3)],
      ["edge", "1"], ["parent", "1"], ["source", pick(rand, ids)], ["target", pick(rand, ids)]];
    let points = "";
    const count = Math.floor(rand() * 3);

    for (let p = 0; p < count; p++)
    {
      points += element(rand, "mxPoint", [["x", number(rand)], ["y", number(rand)]]);
    }

    const geometry = element(rand, "mxGeometry", [["relative", "1"], ["as", "geometry"]],
      (count > 0) ? element(rand, "Array", [["as", "points"]], points) : "");

    cells += comment(rand) + element(rand, "mxCell", list, geometry);
  }

  return element(rand, "mxGraphModel", [["dx", "800"], ["grid", "1"]], element(rand, "root", [], cells + comment(rand)));
}

// ─── Reading it back ────────────────────────────────────────────

function cellOf(id, value, style, parent, source, target, geometry, points)
{
  return { id: id, value: value, style: style, parent: parent, source: source, target: target, geometry: geometry, points: points };
}

// The cells as the model of mx-xml.js reads them, by id.
function modelCells(xml)
{
  const cells = new Map();
  let error = null;
  let pages = 0;

  transformPages(xml, function(graph)
  {
    pages++;

    try
    {
      walk(graph.getModel(), graph.getModel().getRoot(), cells);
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

  assert.equal(pages, 1, "one page read");

  return cells;
}

function walk(model, cell, cells)
{
  const geo = model.getGeometry(cell);
  const parent = model.getParent(cell);
  const source = model.getTerminal(cell, true);
  const target = model.getTerminal(cell, false);

  cells.set(cell.id, cellOf(cell.id, (cell.value == null) ? null : cell.value, model.getStyle(cell) || null,
    (parent != null) ? parent.id : null, (source != null) ? source.id : null, (target != null) ? target.id : null,
    (geo != null) ? { x: geo.x, y: geo.y, width: geo.width, height: geo.height } : null,
    (geo != null && geo.points != null) ? geo.points.map(function(p) { return [p.x, p.y]; }) : []));

  for (let i = 0; i < model.getChildCount(cell); i++)
  {
    walk(model, model.getChildAt(cell, i), cells);
  }
}

// The cell with this id, searched from the root (the headless model has no
// lookup by id).
function cellById(model, id, cell)
{
  cell = (cell === undefined) ? model.getRoot() : cell;

  if (cell.id === id)
  {
    return cell;
  }

  for (let i = 0; i < model.getChildCount(cell); i++)
  {
    const found = cellById(model, id, model.getChildAt(cell, i));

    if (found != null)
    {
      return found;
    }
  }

  return null;
}

function childElements(element, name)
{
  return Array.from(element.children).filter(function(child)
  {
    return child.tagName === name;
  });
}

// The cells as the XML parser reads them, by id.
function domCells(doc)
{
  const cells = new Map();

  for (const el of Array.from(doc.getElementsByTagName("mxCell")))
  {
    const geoEl = childElements(el, "mxGeometry")[0];
    let geometry = null;
    let points = [];

    if (geoEl != null)
    {
      geometry = {};

      for (const key of ["x", "y", "width", "height"])
      {
        if (geoEl.hasAttribute(key))
        {
          geometry[key] = Number(geoEl.getAttribute(key));
        }
      }

      for (const array of childElements(geoEl, "Array"))
      {
        if (array.getAttribute("as") === "points")
        {
          points = childElements(array, "mxPoint").map(function(p)
          {
            return [Number(p.getAttribute("x")), Number(p.getAttribute("y"))];
          });
        }
      }
    }

    cells.set(el.getAttribute("id"), cellOf(el.getAttribute("id"), el.getAttribute("value"),
      el.getAttribute("style") || null, el.getAttribute("parent"), el.getAttribute("source"),
      el.getAttribute("target"), geometry, points));
  }

  return cells;
}

function sameCells(model, dom, label)
{
  assert.deepEqual(Array.from(model.keys()).sort(), Array.from(dom.keys()).sort(), label + ": ids");

  for (const [id, expected] of dom)
  {
    const actual = model.get(id);
    const where = label + ", cell " + JSON.stringify(id);

    assert.equal(actual.value, (expected.value == null && actual.value === "") ? "" : expected.value, where + ": value");
    assert.equal(actual.style, expected.style, where + ": style");
    assert.equal(actual.parent, expected.parent, where + ": parent");
    assert.equal(actual.source, expected.source, where + ": source");
    assert.equal(actual.target, expected.target, where + ": target");

    if (expected.geometry != null)
    {
      for (const key of Object.keys(expected.geometry))
      {
        assert.equal(actual.geometry[key], expected.geometry[key], where + ": " + key);
      }

      assert.deepEqual(actual.points, expected.points, where + ": points");
    }
  }
}

function documents(seed, extraStyle)
{
  const rand = random(seed);
  const list = [];

  for (let i = 0; i < RUNS; i++)
  {
    list.push(diagram(rand, extraStyle));
  }

  return list;
}

// ─── The tests ──────────────────────────────────────────────────

test("jsdom loads where the parity tests must run", { skip: process.env.DRAWIO_PARITY_REQUIRED !== "1" }, function()
{
  assert.ifError(jsdomError);
  assert.notEqual(JSDOM, null);
});

test("the generated diagrams are well-formed to the XML parser and to our check", { skip }, function()
{
  for (const xml of documents(SEED))
  {
    assert.ok(parse(xml) != null, xml);
    assert.equal(wellFormedError(xml), null, xml);
    assert.equal(assertWellFormed(xml), "mxGraphModel");
  }
});

test("the model reads every cell as the XML parser reads it", { skip }, function()
{
  for (const xml of documents(SEED))
  {
    sameCells(modelCells(xml), domCells(parse(xml)), xml);
  }
});

test("a style and a geometry written back are read back as set, the rest unchanged", { skip }, function()
{
  const rand = random(SEED + 1);

  for (const xml of documents(SEED))
  {
    const before = domCells(parse(xml));
    const ids = Array.from(before.keys()).filter(function(id) { return id !== "0" && id !== "1"; });
    const styled = pick(rand, ids);
    const moved = pick(rand, ids);
    const style = text(rand, 8) + "x";
    let error = null;
    const out = transformPages(xml, function(graph)
    {
      try
      {
        const model = graph.getModel();
        const geo = model.getGeometry(cellById(model, moved)).clone();

        model.setStyle(cellById(model, styled), style);
        geo.x += 7;
        geo.y = 33.5;
        model.setGeometry(cellById(model, moved), geo);
      }
      catch (e)
      {
        error = e;
      }
    }).xml;

    assert.equal(error, null);
    const doc = parse(out);

    assert.ok(doc != null, "well-formed after the change: " + out);
    assert.equal(wellFormedError(out), null, out);

    const after = domCells(doc);
    const expected = new Map(before);
    const movedBefore = before.get(moved);

    expected.set(styled, Object.assign({}, expected.get(styled), { style: style }));
    expected.set(moved, Object.assign({}, expected.get(moved), {
      geometry: Object.assign({}, movedBefore.geometry, { x: (movedBefore.geometry.x || 0) + 7, y: 33.5 }) }));

    assert.deepEqual(Array.from(after.keys()), Array.from(expected.keys()), out);

    for (const [id, cell] of expected)
    {
      assert.deepEqual(after.get(id), cell, "cell " + JSON.stringify(id) + " in " + out);
    }
  }
});

// Copies of a diagram broken in one place, or changed so that it may still be
// well-formed.
function broken(rand, xml)
{
  const at = Math.floor(rand() * xml.length);
  const values = [];
  const valueStart = /=\s*["']/g;
  let match;

  while ((match = valueStart.exec(xml)) !== null)
  {
    values.push(match.index + match[0].length);
  }

  const inValue = pick(rand, values);
  const insert = function(pos, part)
  {
    return xml.slice(0, pos) + part + xml.slice(pos);
  };

  switch (Math.floor(rand() * 9))
  {
    case 0: return insert(inValue, "<");
    case 1: return insert(inValue, pick(rand, ["&nbsp;", "&", "&#0;", "&#xFFFE;", "&#xD800;", "\u0001", "￿", "\uDC00"]));
    case 2: return xml.replace(pick(rand, ["</mxCell>", "</mxGeometry>", "</root>", "</Array>"]), "");
    case 3: return xml.replace("<mxGeometry", "<mxGeometry as=\"x\" as=\"y\"");
    case 4: return xml.slice(0, at);
    case 5: return insert(at, pick(rand, ["<", ">", "&", "\"", "'", "/", "=", " ", "!", "?", "-", "<!--", "-->", "]]>", "<![CDATA[", "\u0000"]));
    case 6: return xml.slice(0, at) + xml.slice(at + 1);
    case 7: return xml.slice(0, at) + pick(rand, ["<", ">", "&", "\"", "'", "/", "=", " ", "x"]) + xml.slice(at + 1);
    default: return xml + pick(rand, ["<x/>", " ", "\n", "text", "<!-- end -->", "<?pi x?>"]);
  }
}

test("the well-formedness check agrees with the XML parser on broken copies", { skip }, function()
{
  const rand = random(SEED + 2);

  for (const xml of documents(SEED))
  {
    for (let i = 0; i < 4; i++)
    {
      const copy = broken(rand, xml);
      const ours = wellFormedError(copy);
      const theirs = parse(copy) != null;

      assert.equal(ours == null, theirs, "check says " + JSON.stringify(ours) + " where the parser says " +
        (theirs ? "well-formed" : "broken") + ": " + JSON.stringify(copy));
    }
  }
});

test("the repair leaves every well-formed diagram as it is", { skip }, function()
{
  for (const xml of documents(SEED))
  {
    const result = repairDiagramXml(xml);

    assert.deepEqual(result.repairs, [], xml);
    assert.equal(result.xml, xml);
  }
});

test("roles, table rows and icon names expand to well-formed XML, keeping every value", { skip }, function()
{
  const resolver = createIconResolver(ICON_TABLE, ICON_DATA);
  const extra = function(rand, i)
  {
    return pick(rand, ["", ";role=step;", ";role=decision;", ";icon=aws lambda;", ";icon=azure functions;"]);
  };

  for (const xml of documents(SEED + 3, extra))
  {
    const before = domCells(parse(xml));
    const expanded = expandDiagramShorthand(xml).xml;
    const resolved = resolver.applyToXml(expanded).xml;

    for (const out of [expanded, resolved])
    {
      const doc = parse(out);

      assert.ok(doc != null, out);
      assert.equal(wellFormedError(out), null, out);

      const after = domCells(doc);

      for (const [id, cell] of before)
      {
        assert.equal(after.get(id).value, cell.value, JSON.stringify(id) + ": " + out);
        assert.equal(after.get(id).parent, cell.parent, JSON.stringify(id) + ": " + out);
      }
    }

    assert.doesNotMatch(resolved, /role=(step|decision)/, resolved);

    // A service icon is resolved on every cell but a container, which only
    // takes a group's icon and keeps the name as written.
    const after = domCells(parse(resolved));
    const parents = new Set(Array.from(after.values()).map(function(cell) { return cell.parent; }));

    for (const [id, cell] of after)
    {
      if (/icon=(aws lambda|azure functions)/.test(cell.style || ""))
      {
        assert.ok(parents.has(id), JSON.stringify(id) + ": " + resolved);
      }
    }
  }
});

test("the pages of an mxfile are found as the XML parser finds them", { skip }, function()
{
  const rand = random(SEED + 4);
  const pages = documents(SEED + 5);

  for (let i = 0; i < pages.length; i += 3)
  {
    let file = "";
    const count = 1 + Math.floor(rand() * 3);

    for (let p = 0; p < count; p++)
    {
      const body = (rand() < 0.15) ? "" : pages[(i + p) % pages.length];

      file += element(rand, "diagram", [["name", text(rand, 4) + p], ["id", "p" + p]], body);
    }

    file = "<mxfile" + attrs(rand, [["host", "x"]]) + ">" + file + "</mxfile>";

    const doc = parse(file);

    assert.ok(doc != null, file);

    const expected = Array.from(doc.getElementsByTagName("diagram"));
    const found = parseDiagrams(file);

    assert.equal(found.length, expected.length, file);

    for (let p = 0; p < found.length; p++)
    {
      const ids = Array.from(expected[p].getElementsByTagName("mxCell")).map(function(el)
      {
        return el.getAttribute("id");
      });
      const body = (found[p].body.trim() === "") ? [] : Array.from(domCells(parse(found[p].body)).keys());

      assert.deepEqual(body, ids, file);
      assert.equal(file.slice(found[p].bodyStart, found[p].bodyEnd), found[p].body);
    }
  }
});
