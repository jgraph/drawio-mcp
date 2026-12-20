// Repairs the mechanical slips LLMs make in draw.io XML, before anything parses
// it. In LLM tests of open_drawio_xml these three caused all 15 broken
// diagrams out of 473, whatever the tool description said:
//
//   1. Text around the diagram — a leaked tool-call parameter tag after it
//      (`…</mxGraphModel></content>`), a duplicated closing tag, a code fence
//      or a sentence. Everything outside the diagram's <mxfile> /
//      <mxGraphModel> element is dropped (a leading XML declaration is kept):
//      the first one whose content starts with its child element, so a
//      sentence before it that names the element ("Here is the
//      <mxGraphModel> diagram:") or a tag such as <mxfile-notes> is not taken
//      for it; one cut off before its end tag leaves the text as it was. The
//      dropped
//      tail is returned, since it can hold arguments the model meant to pass
//      (see leakedArguments).
//   2. `<` or a stray `&` inside an attribute value — unescaped HTML labels
//      (`value="<b>API</b>"`), "R&D", `&nbsp;` (not an XML entity). Escaped to
//      `&lt;` / `&amp;`, which is what draw.io itself writes. An unescaped HTML
//      label can carry quoted attributes of its own (`value="A<br><font
//      style="font-size:11px">B</font>"`): a quote inside an HTML tag in the
//      value doesn't end the value, and it is escaped to `&quot;`.
//   3. The default layer written as its own parent (`<mxCell id="1"
//      parent="1"/>`), which hides the whole diagram. Re-parented to the root.
//
// Pure string in, string out; no XML parser needed. Every repair is a no-op on
// a well-formed diagram, which comes back byte-identical. When the markup is
// too broken to scan safely (an unbalanced quote, a stray `<` between tags),
// the attribute repairs are skipped and the text is left as it was.

// An `&` that starts neither one of XML's five entities nor a character
// reference.
var BARE_AMPERSAND = /&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)/g;

// The start of an HTML tag that labels use, inside an attribute value.
var HTML_TAG = /^<\/?(?:a|b|br|div|em|font|h[1-6]|hr|i|img|li|ol|p|small|span|strike|strong|sub|sup|table|td|th|tr|u|ul)\b/i;

/**
 * The position of the quote that ends the attribute value starting at from,
 * or -1. A quote inside an HTML tag of an unescaped label belongs to that
 * tag. A well-formed value holds no `<`, so this is the next quote there.
 */
function valueEnd(xml, from, quote)
{
  var k = from;

  while (k < xml.length)
  {
    var ch = xml.charAt(k);

    if (ch === quote)
    {
      return k;
    }

    if (ch === "<" && HTML_TAG.test(xml.substring(k, k + 12)))
    {
      var gt = xml.indexOf(">", k);

      if (gt === -1)
      {
        return -1;
      }

      k = gt + 1;
    }
    else
    {
      k++;
    }
  }

  return -1;
}

// The start tag of an element that holds a diagram, <mxfile> or
// <mxGraphModel>: the name ends at white space or `>` (`<mxfile-notes>` is
// another element), attribute values are in either quote. A value with a `<`
// in it doesn't count, so no try reads past the next tag.
var ROOT_START = /<(mxfile|mxGraphModel)(?:[ \t\r\n]+[^\s=\/>"'<]+[ \t\r\n]*=[ \t\r\n]*(?:"[^"<]*"|'[^'<]*'))*[ \t\r\n]*>/g;

// How the content of a diagram's element starts, after white space: with its
// child element (<diagram> in an <mxfile>, also a bare <mxGraphModel>, and
// <root> in an <mxGraphModel>), a comment, or its own end tag. A sentence
// that names the element ("Here is the <mxGraphModel> diagram:") goes on
// with text.
var FIRST_CHILD =
{
  mxfile: /[ \t\r\n]*<(?:(?:diagram|mxGraphModel)[ \t\r\n\/>]|!--|\/mxfile[ \t\r\n]*>)/y,
  mxGraphModel: /[ \t\r\n]*<(?:root[ \t\r\n\/>]|!--|\/mxGraphModel[ \t\r\n]*>)/y
};

var END_TAG =
{
  mxfile: /<\/mxfile[ \t\r\n]*>/g,
  mxGraphModel: /<\/mxGraphModel[ \t\r\n]*>/g
};

/**
 * The end of the element whose start tag begins at start: the position after
 * its first end tag, or -1.
 */
function endOf(xml, name, start)
{
  var re = END_TAG[name];

  re.lastIndex = start;

  var found = re.exec(xml);

  return (found != null) ? found.index + found[0].length : -1;
}

/**
 * Finds the diagram in the text: the first <mxfile> or <mxGraphModel> element
 * whose content starts as a diagram's does. Names of the element in a
 * sentence before it, and elements whose names only start the same, are
 * passed over. A diagram cut off before its end tag is not found, so the
 * pages of a cut-off <mxfile> aren't dropped for its first one. Without such
 * an element, the first element of either name, as before. Returns
 * {start, end} or null.
 */
function findDiagram(xml)
{
  var re = new RegExp(ROOT_START.source, "g");
  var m;

  while ((m = re.exec(xml)) != null)
  {
    var child = FIRST_CHILD[m[1]];

    child.lastIndex = m.index + m[0].length;

    if (child.test(xml))
    {
      var end = endOf(xml, m[1], m.index);

      return (end !== -1) ? { start: m.index, end: end } : null;
    }
  }

  m = /<(mxfile|mxGraphModel)[ \t\r\n\/>]/.exec(xml);

  if (m != null)
  {
    var last = endOf(xml, m[1], m.index);

    if (last !== -1)
    {
      return { start: m.index, end: last };
    }
  }

  return null;
}

/**
 * Cuts the text down to the diagram's <mxfile> or <mxGraphModel> element (see
 * findDiagram). A prefix of only whitespace and an XML declaration, and a
 * suffix of only whitespace, are kept, so a clean document is returned
 * unchanged. Returns the kept text and the dropped suffix.
 */
function trimToDiagram(xml)
{
  var found = findDiagram(xml);

  if (found == null)
  {
    return { xml: xml, trailing: "" };
  }

  var start = found.start;
  var end = found.end;

  var prefix = xml.substring(0, start);
  var suffix = xml.substring(end);
  var trailing = "";

  if (!/^\s*(<\?xml[^>]*\?>\s*)?$/.test(prefix))
  {
    prefix = "";
  }

  if (!/^\s*$/.test(suffix))
  {
    trailing = suffix;
    suffix = "";
  }

  return { xml: prefix + xml.substring(start, end) + suffix, trailing: trailing };
}

/**
 * Lists the start tags of the document with the position of each attribute
 * value. Returns null when the markup can't be scanned safely.
 */
function scanTags(xml)
{
  var tags = [];
  var i = 0;

  function skipTo(marker, from)
  {
    var at = xml.indexOf(marker, from);

    return (at === -1) ? -1 : at + marker.length;
  }

  while (true)
  {
    var lt = xml.indexOf("<", i);

    if (lt === -1)
    {
      return tags;
    }

    if (xml.startsWith("<!--", lt))
    {
      i = skipTo("-->", lt + 4);
    }
    else if (xml.startsWith("<![CDATA[", lt))
    {
      i = skipTo("]]>", lt + 9);
    }
    else if (xml.startsWith("<?", lt) || xml.startsWith("</", lt) || xml.startsWith("<!", lt))
    {
      i = skipTo(">", lt + 2);
    }
    else
    {
      var name = /^[A-Za-z_][\w.:-]*/.exec(xml.substring(lt + 1, lt + 200));

      if (name == null)
      {
        return null;
      }

      var tag = { name: name[0], attrs: [] };
      var j = lt + 1 + name[0].length;

      while (true)
      {
        while (j < xml.length && /\s/.test(xml.charAt(j)))
        {
          j++;
        }

        if (xml.charAt(j) === ">" || xml.startsWith("/>", j))
        {
          break;
        }

        var attr = /^[^\s=\/>"']+/.exec(xml.substring(j, j + 200));

        if (attr == null)
        {
          return null;
        }

        j += attr[0].length;

        while (/\s/.test(xml.charAt(j)))
        {
          j++;
        }

        if (xml.charAt(j) !== "=")
        {
          return null;
        }

        j++;

        while (/\s/.test(xml.charAt(j)))
        {
          j++;
        }

        var quote = xml.charAt(j);

        if (quote !== "\"" && quote !== "'")
        {
          return null;
        }

        var close = valueEnd(xml, j + 1, quote);

        if (close === -1)
        {
          return null;
        }

        tag.attrs.push({ name: attr[0], start: j + 1, end: close, quote: quote });
        j = close + 1;
      }

      tags.push(tag);
      i = j + 1;
    }

    if (i <= 0)
    {
      return null;
    }
  }
}

/**
 * Escapes `<` and stray `&` in attribute values and re-parents a layer that
 * is its own parent. Returns the text unchanged when there is nothing to do or
 * the markup can't be scanned.
 */
function repairAttributes(xml, repairs)
{
  var tags = scanTags(xml);

  if (tags == null)
  {
    return xml;
  }

  function value(tag, name)
  {
    for (var k = 0; k < tag.attrs.length; k++)
    {
      if (tag.attrs[k].name === name)
      {
        return tag.attrs[k];
      }
    }

    return null;
  }

  var edits = [];
  var escaped = false;
  var rootId = null;

  for (var t = 0; t < tags.length; t++)
  {
    var tag = tags[t];

    for (var a = 0; a < tag.attrs.length; a++)
    {
      var span = tag.attrs[a];
      var text = xml.substring(span.start, span.end);
      var fixed = text.replace(/</g, "&lt;").replace(BARE_AMPERSAND, "&amp;")
        .replace((span.quote === "'") ? /'/g : /"/g, (span.quote === "'") ? "&apos;" : "&quot;");

      if (fixed !== text)
      {
        edits.push({ start: span.start, end: span.end, text: fixed });
        escaped = true;
      }
    }

    if (tag.name === "mxCell")
    {
      var id = value(tag, "id");
      var parent = value(tag, "parent");

      if (rootId == null && id != null && parent == null)
      {
        rootId = xml.substring(id.start, id.end);
      }
      else if (rootId != null && id != null && parent != null && value(tag, "vertex") == null &&
        value(tag, "edge") == null && xml.substring(id.start, id.end) === xml.substring(parent.start, parent.end))
      {
        edits.push({ start: parent.start, end: parent.end, text: rootId });
        repairs.push("layer re-parented to the root");
      }
    }
  }

  if (escaped)
  {
    repairs.push("attribute values escaped");
  }

  // In one pass from the front: splicing each edit into the whole text would
  // copy it once per edit, which a diagram with thousands of labels makes slow.
  // A layer's parent can come before a value of its tag that was escaped.
  edits.sort(function(x, y) { return x.start - y.start; });

  var parts = [];
  var at = 0;

  for (var e = 0; e < edits.length; e++)
  {
    parts.push(xml.substring(at, edits[e].start), edits[e].text);
    at = edits[e].end;
  }

  parts.push(xml.substring(at));

  return parts.join("");
}

/**
 * Repairs the common mechanical slips in LLM-written draw.io XML.
 *
 * @param {string} xml - mxGraphModel or mxfile XML.
 * @returns {{xml: string, repairs: string[], trailing: string}} The repaired
 *   XML, the names of the repairs applied (empty when the input was left
 *   unchanged), and the text that followed the diagram, if any was dropped.
 */
export function repairDiagramXml(xml)
{
  var repairs = [];

  if (typeof xml !== "string")
  {
    return { xml: xml, repairs: repairs, trailing: "" };
  }

  var trimmed = trimToDiagram(xml);

  if (trimmed.xml !== xml)
  {
    repairs.push("text around the diagram removed");
  }

  return { xml: repairAttributes(trimmed.xml, repairs), repairs: repairs, trailing: trimmed.trailing };
}

/**
 * Tool arguments the model wrote into the XML string instead of passing them.
 * A model that loses track of its tool-call format closes the XML argument
 * inside the string and carries on with the next one, so the text after the
 * diagram reads `</content>\n<parameter name="postLayout">elk`. Only names
 * and values listed in `allowed` are returned.
 *
 * @param {string} trailing - The text dropped after the diagram (see
 *   repairDiagramXml).
 * @param {Object<string, string[]>} allowed - Argument name → accepted values.
 * @returns {Object<string, string>} The leaked arguments, by name.
 */
export function leakedArguments(trailing, allowed)
{
  var found = {};
  var re = /<parameter name="([A-Za-z_]+)">\s*([A-Za-z_-]+)/g;
  var m;

  while ((m = re.exec(trailing || "")) != null)
  {
    if (Object.prototype.hasOwnProperty.call(allowed, m[1]) && allowed[m[1]].indexOf(m[2]) !== -1 &&
      !Object.prototype.hasOwnProperty.call(found, m[1]))
    {
      found[m[1]] = m[2];
    }
  }

  return found;
}
