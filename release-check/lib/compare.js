// What of a diagram's XML decides how it is drawn, cell by cell, so that two
// versions of it can be compared: every attribute and style of a cell and its
// geometry. Left out is only what draws nothing: the order of attributes and
// style keys, how a number is written (40.0 and 40), a coordinate of 0 that is
// written or not, the white space between elements, the scroll position of a
// page and what the file says about itself.
//
// It has its own small reader on purpose: with the readers in shared/, a
// mistake there would be on both sides of the comparison, or hide itself.

// One token from where the one before ended. No name holds a <, so a tag that
// isn't one is given up at the next.
const TOKEN = /<\/([^\s<>]+)\s*>|<([^\s<\/>!?]+)((?:\s+[^\s<=\/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|[^<]+|</y;
// What ends at the first place its end is found, whatever is in it
const SPANS = [["<!--", "-->"], ["<![CDATA[", "]]>"], ["<?", "?>"]];
// XML 1.0, [23]: the version first, then the encoding, then standalone
const DECLARATION = new RegExp("^<\\?xml[ \\t\\n]+version" + quoted("1\\.\\d+") + "(?:[ \\t\\n]+encoding" + quoted("[A-Za-z][\\w.\\-]*") +
  ")?(?:[ \\t\\n]+standalone" + quoted("(?:yes|no)") + ")?[ \\t\\n]*\\?>$");
const ATTRIBUTE = /([^\s=\/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const PAGE_NOISE = new Set(["dx", "dy"]);
const DEEPEST = 200;
const NAME = /^[\p{L}_:][\p{L}\p{N}_:.\-]*$/u;
const REFERENCE = /&(?:#(\d+)|#x([0-9a-fA-F]+)|(lt|gt|amp|quot|apos));/g;
const NOT_XML = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u;
const NUMBERS = new Set(["mxGeometry", "mxPoint", "mxRectangle"]);

function quoted(value)
{
  return "[ \\t\\n]*=[ \\t\\n]*(?:\"" + value + "\"|'" + value + "')";
}

/**
 * The tokens of the XML, as { index, all, span, end, name, attributes, empty }:
 * span is the start of a comment, a CDATA section or an instruction. Each kind
 * of end is looked for once where there is none, so that starts without an end
 * don't have the rest read again and again.
 */
function* tokensOf(xml)
{
  const missing = new Set();
  let index = 0;

  while (index < xml.length)
  {
    const span = SPANS.find(function([start, end]) { return !missing.has(end) && xml.startsWith(start, index); });

    if (span != null)
    {
      const at = xml.indexOf(span[1], index + span[0].length);

      if (at >= 0)
      {
        const all = xml.slice(index, at + span[1].length);

        yield { index: index, all: all, span: span[0] };
        index += all.length;
        continue;
      }

      missing.add(span[1]);
    }

    TOKEN.lastIndex = index;

    const [all, end, name, attributes, empty] = TOKEN.exec(xml);

    yield { index: index, all: all, end: end, name: name, attributes: attributes, empty: empty === "/" };
    index += all.length;
  }
}

/**
 * The first <mxGraphModel> of a diagram, as it is written: nothing in it is
 * taken out, and one in a comment, a CDATA section or an attribute is none.
 *
 * @param {string} xml
 * @returns {?{file: boolean, xml: string}} file: it is a page of an <mxfile>; null where there is none that ends
 */
export function firstPage(xml)
{
  let root = null;
  let start = -1;
  let depth = 0;

  for (const m of tokensOf(xml))
  {
    root = root ?? m.name;

    if (m.name === "mxGraphModel")
    {
      start = (start < 0) ? m.index : start;
      depth += m.empty ? 0 : 1;
    }
    else if (m.end === "mxGraphModel" && start >= 0)
    {
      depth--;
    }

    if (start >= 0 && depth === 0)
    {
      return { file: root === "mxfile", xml: xml.slice(start, m.index + m.all.length) };
    }
  }

  return null;
}

function decode(text)
{
  return text.replace(REFERENCE, function(all, dec, hex, name)
  {
    if (name != null)
    {
      return ENTITIES[name];
    }

    const code = (dec != null) ? parseInt(dec, 10) : parseInt(hex, 16);

    return (code <= 0x10ffff) ? String.fromCodePoint(code) : all;
  });
}

// A browser shows nothing of XML that isn't well-formed, however much of it
// can be read here
function badText(text)
{
  if (text.replace(REFERENCE, "").includes("&"))
  {
    return "a & that is no entity";
  }

  return NOT_XML.test(decode(text)) ? "a character XML can't hold" : null;
}

/**
 * @param {string} xml
 * @returns {{name: string, attributes: Map<string, string>, children: Array, text: string, problem: ?string}} the
 * document, whose children are its root elements, and the first reason why it is not well-formed. Throws where it is
 * nested too deeply to be a diagram.
 */
export function parse(xml)
{
  const top = { name: "", attributes: new Map(), children: [], text: "", problem: null };
  const open = [top];

  function problem(what)
  {
    top.problem = top.problem ?? what;
  }

  // Line ends as a parser reads them, without the byte order mark of a file
  for (const m of tokensOf(xml.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n")))
  {
    const parent = open[open.length - 1];

    if (m.end != null)
    {
      // An end tag closes the nearest element of its name, if there is one
      const at = open.findLastIndex(function(element) { return element.name === m.end; });

      if (at !== open.length - 1 || at < 1)
      {
        problem("</" + m.end + "> closes nothing, or not the last element");
      }

      if (at > 0)
      {
        open.length = at;
      }
    }
    else if (m.name != null)
    {
      const element = { name: m.name, attributes: new Map(), children: [], text: "" };

      for (const a of m.attributes.matchAll(ATTRIBUTE))
      {
        const raw = a[2] ?? a[3];

        if (element.attributes.has(a[1]) || !NAME.test(a[1]) || raw.includes("<") || badText(raw) != null)
        {
          problem("the attribute " + a[1] + " of <" + m.name + ">: " + (element.attributes.has(a[1]) ? "there twice" :
            raw.includes("<") ? "a raw <" : badText(raw) ?? "its name"));
        }

        // A line break or tab as written is a space there, &#10; is a line break
        element.attributes.set(a[1], decode(raw.replace(/[\n\t]/g, " ")));
      }

      if (!NAME.test(m.name) || (parent === top && top.children.length > 0))
      {
        problem("<" + m.name + ">: " + (NAME.test(m.name) ? "a second root" : "its name"));
      }

      parent.children.push(element);

      if (!m.empty)
      {
        // No diagram is nested like this, and the functions below recurse
        if (open.push(element) > DEEPEST)
        {
          throw new Error("the XML is nested more than " + DEEPEST + " deep");
        }
      }
    }
    else if (m.span === "<![CDATA[")
    {
      const text = m.all.slice(9, -3);

      parent.text += text;

      if (parent === top || NOT_XML.test(text))
      {
        problem("a CDATA section outside the diagram, or a character XML can't hold in it");
      }
    }
    else if (m.span === "<!--")
    {
      if (/--|-$/.test(m.all.slice(4, -3)))
      {
        problem("-- in a comment");
      }
    }
    else if (m.span === "<?")
    {
      const target = m.all.slice(2, -2).split(/[ \t\n]/)[0];

      if (target.toLowerCase() === "xml")
      {
        if (m.index > 0 || !DECLARATION.test(m.all))
        {
          problem((m.index > 0) ? "an XML declaration that is not at the start" : "an XML declaration that is none");
        }
      }
      else if (!NAME.test(target) || NOT_XML.test(m.all))
      {
        problem("an instruction without a name, or a character XML can't hold in it");
      }
    }
    else
    {
      parent.text += decode(m.all);

      if (m.all === "<" || m.all.includes("]]>") || badText(m.all) != null || (parent === top && /[^ \t\n]/.test(m.all)))
      {
        problem((m.all === "<") ? "a < that starts no element" : badText(m.all) ?? "text outside the diagram, or ]]>");
      }
    }
  }

  if (open.length > 1 || top.children.length === 0)
  {
    problem((open.length > 1) ? "<" + open[open.length - 1].name + "> is never closed" : "no element");
  }

  return top;
}

// Whether a style has a name somewhere after a key
function nameAfterKey(entries)
{
  const firstKey = entries.findIndex(function(entry) { return entry.trim().indexOf("=") > 0; });

  return firstKey >= 0 && entries.some(function(entry, i)
  {
    return i > firstKey && entry.trim() !== "" && entry.trim().indexOf("=") <= 0;
  });
}

// The last of several entries for a key counts, as in draw.io; names without a
// value (stylesheet names such as ellipse) keep their order. A name is written
// over the keys before it, and a style that starts with a semicolon has no
// default style under it: there the order counts, so the text is a fact too.
function addStyle(facts, style)
{
  const names = [];

  if (style.startsWith(";") || nameAfterKey(style.split(";")))
  {
    facts.set("style as written", style.replace(/;+$/, ""));
  }

  for (const entry of style.split(";"))
  {
    const at = entry.indexOf("=");

    if (at > 0)
    {
      facts.set("style " + entry.slice(0, at), entry.slice(at + 1));
    }
    else if (entry.trim() !== "")
    {
      names.push(entry.trim());
    }
  }

  if (names.length > 0)
  {
    facts.set("style", names.join(";"));
  }
}

function addFacts(facts, element, path)
{
  const numeric = NUMBERS.has(element.name);

  for (const [name, value] of element.attributes)
  {
    if (element.name === "mxCell" && name === "style")
    {
      addStyle(facts, value);
    }
    else if (name === "as" && path !== "")
    {
      // In the path already
    }
    else if (numeric && value.trim() !== "" && Number.isFinite(Number(value)))
    {
      if (Number(value) !== 0)
      {
        facts.set(path + name, String(Number(value)));
      }
    }
    else
    {
      facts.set(path + name, value);
    }
  }

  if (element.text.trim() !== "")
  {
    facts.set(path + "text", element.text);
  }

  element.children.forEach(function(child, i)
  {
    // The mxCell in an <object> is the same cell
    if (child.name === "mxCell")
    {
      addFacts(facts, child, path);
      return;
    }

    // Such as "geometry points 0 x"; the element itself is a fact as well, as
    // one at 0,0 has no other
    const step = path + (child.attributes.get("as") ?? ((child.name === "mxPoint") ? i : child.name + " " + i));

    facts.set(step, child.name);
    addFacts(facts, child, step + " ");
  });
}

function find(element, name, found)
{
  for (const child of element.children)
  {
    if (child.name === name)
    {
      found.push(child);
    }
    else
    {
      find(child, name, found);
    }
  }

  return found;
}

/**
 * @param {string|object} xml - an mxfile or an mxGraphModel, or what parse makes of it
 * @returns {Array<{facts: Map, order: string[], cells: Map<string, Map<string, string>>}>} one entry per page
 */
export function pages(xml)
{
  const top = (typeof xml === "string") ? parse(xml) : xml;
  const diagrams = find(top, "diagram", []);

  return ((diagrams.length > 0) ? diagrams : [top]).map(function(diagram)
  {
    const page = { facts: new Map(), order: [], cells: new Map() };

    // A page that is compressed or not a graph is compared as it is
    page.facts.set("name", diagram.attributes.get("name") ?? "");
    page.facts.set("text", diagram.text.trim());

    for (const model of find(diagram, "mxGraphModel", []))
    {
      for (const [name, value] of model.attributes)
      {
        if (!PAGE_NOISE.has(name))
        {
          page.facts.set("page " + name, value);
        }
      }

      for (const root of find(model, "root", []))
      {
        for (const element of root.children)
        {
          const facts = new Map();
          let id = element.attributes.get("id") ?? element.name;

          addFacts(facts, element, "");

          while (page.cells.has(id))
          {
            id += "'";
          }

          page.cells.set(id, facts);
          page.order.push(id);
        }
      }
    }

    return page;
  });
}

function differing(a, b)
{
  return Array.from(new Set([...a.keys(), ...b.keys()])).filter(function(key)
  {
    return a.get(key) !== b.get(key);
  });
}

function shown(facts, keys)
{
  return keys.filter(function(key)
  {
    // An element that is new or gone says it with what it holds
    return !keys.some(function(other) { return other.startsWith(key + " "); });
  }).map(function(key)
  {
    return key + ": " + (facts.has(key) ? JSON.stringify(facts.get(key)) : "none");
  }).join(", ").slice(0, 300);
}

/**
 * Whether a fact of a line says only which way it runs between its ends:
 * waypoints, the length of its first piece (jettySize), the connection point
 * at an end that had none, and where a connected end was last. A fixed
 * connection point and an end at no shape are the author's.
 *
 * @param {string} key
 * @param {Map<string, string>} line - the facts of the line
 */
function isRoute(key, line)
{
  const [, exit] = /^style (exit|entry)(X|Y|Dx|Dy|Perimeter)$/.exec(key) ?? [];
  const [, end] = /^geometry (source|target)Point( |$)/.exec(key) ?? [];

  return /^geometry points( |$)/.test(key) || /^style (jettySize|sourceJettySize|targetJettySize)$/.test(key) ||
    (exit != null && !line.has("style " + exit + "X") && !line.has("style " + exit + "Y")) ||
    (end != null && line.has(end));
}

/**
 * The facts of a line without its route, as isRoute has it for `line`: the one
 * that was given. The order of its style is a fact of what is left only: an
 * entry of the route that stood before a name decided nothing else. The point
 * of an end is drawn where that end is at no shape of the page, whatever it was
 * at in the XML that was given, so it is no route there.
 *
 * @param {Map<string, string>} facts
 * @param {Map<string, string>} line - its facts as it was given
 * @param {Map<string, Map<string, string>>} cells - the cells of the page that `facts` is from
 */
function withoutRoute(facts, line, cells)
{
  const loose = ["source", "target"].filter(function(end) { return !cells.has(facts.get(end)); });
  const rest = new Map(Array.from(facts).filter(function([key])
  {
    return !isRoute(key, line) || loose.some(function(end) { return (key + " ").startsWith("geometry " + end + "Point "); });
  }));

  if (rest.has("style as written"))
  {
    const written = rest.get("style as written");
    const entries = written.split(";").filter(function(entry)
    {
      // Only a key: a name can be the same word, as a style of the stylesheet
      return entry.trim().indexOf("=") <= 0 || !isRoute("style " + entry.split("=")[0].trim(), line);
    });

    // Empty: a style of semicolons only, which has no default style either
    if (written === "" || written.startsWith(";") || nameAfterKey(entries))
    {
      rest.set("style as written", entries.join(";"));
    }
    else
    {
      rest.delete("style as written");
    }
  }

  return rest;
}

/**
 * The lines of a diagram that a release drew anew: those whose route isn't as
 * it was in the XML the release got.
 *
 * @param {string} given - the XML it got
 * @param {string} made - what it made of it
 * @returns {{redrawn: Map<string, Map<string, string>>, left: number}} the page and ID of each with its facts in the XML
 *   the release got (for compareXml), and how many lines it left
 */
export function redrawnLines(given, made)
{
  const a = pages(given);
  const b = pages(made);
  const redrawn = new Map();
  let left = 0;

  a.forEach(function(page, i)
  {
    for (const [id, facts] of page.cells)
    {
      const other = b[i]?.cells.get(id);

      if (facts.get("edge") !== "1" || other == null)
      {
        continue;
      }

      if (differing(facts, other).some(function(key) { return isRoute(key, facts); }))
      {
        redrawn.set(i + " " + id, facts);
      }
      else
      {
        left++;
      }
    }
  });

  return { redrawn: redrawn, left: left };
}

/**
 * @param {string} before - the XML of the last release
 * @param {string} after - the XML of what would be released
 * @param {Map<string, Map<string, string>>} [anew] - lines that may take another route, and differ in nothing else
 *   (redrawnLines), as they were given: a connection point that was in none of it, but that a release chose, is of its route
 * @returns {Array<{cell: string, what: string, before: string, after: string}>} empty when both are drawn alike
 */
export function compareXml(before, after, anew = new Map())
{
  if (before === after)
  {
    return [];
  }

  const [from, to] = [parse(before), parse(after)];
  const a = pages(from);
  const b = pages(to);
  const found = [];

  if ((from.problem == null) !== (to.problem == null))
  {
    found.push({ cell: "the diagram", what: "XML", before: from.problem ?? "well-formed", after: to.problem ?? "well-formed" });
  }

  if (a.length !== b.length)
  {
    found.push({ cell: "", what: "pages", before: String(a.length), after: String(b.length) });
  }

  for (let i = 0; i < Math.min(a.length, b.length); i++)
  {
    const where = (a.length > 1) ? "page " + (i + 1) + ", " : "";
    const changed = differing(a[i].facts, b[i].facts);

    if (changed.length > 0)
    {
      found.push({ cell: where + "the page", what: "page", before: shown(a[i].facts, changed), after: shown(b[i].facts, changed) });
    }

    for (const id of new Set([...a[i].order, ...b[i].order]))
    {
      let from = a[i].cells.get(id);
      let to = b[i].cells.get(id);

      if (from == null || to == null)
      {
        found.push({ cell: where + id, what: (to == null) ? "missing" : "new", before: (from == null) ? "none" : "there",
          after: (to == null) ? "none" : "there" });
        continue;
      }

      const given = anew.get(i + " " + id);

      if (given != null)
      {
        [from, to] = [withoutRoute(from, given, a[i].cells), withoutRoute(to, given, b[i].cells)];
      }

      const keys = differing(from, to);

      if (keys.length > 0)
      {
        const line = from.get("edge") === "1";
        const moved = keys.some(function(key) { return key.startsWith("geometry"); });

        found.push({ cell: where + id, what: moved ? (line ? "line" : "shape") : keys.every(function(key) { return key.startsWith("style"); }) ?
          "style" : "cell", before: shown(from, keys), after: shown(to, keys) });
      }
    }

    // Which cell is drawn over which
    const [order, orderAfter] = [a[i].order, b[i].order];

    if (order.length === orderAfter.length && order.join("\n") !== orderAfter.join("\n") &&
      order.every(function(id) { return b[i].cells.has(id); }))
    {
      found.push({ cell: where + "the page", what: "order", before: order.join(",").slice(0, 200), after: orderAfter.join(",").slice(0, 200) });
    }
  }

  return found;
}
