// Checks that a text is a well-formed XML document, as draw.io's parser needs
// it, without an XML parser (so it runs in Node, the Worker and the viewer
// alike). The tool server refuses to write a file or open a page that fails
// it; the app server tells the model what is wrong with a diagram that fails
// it after its repairs, since the viewer can't draw it.

// A tag or attribute name, with the characters XML 1.0 allows in one (a
// letter, `_` or `:` first; then also digits, `-`, `.` and combining marks).
const NAME_START = ":A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF" +
  "\\u200C\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD";
const NAME_CHAR = NAME_START + "\\-.0-9\\u00B7\\u0300-\\u036F\\u203F\\u2040";
const ASTRAL = "[\\uD800-\\uDB7F][\\uDC00-\\uDFFF]";
const XML_NAME_RE = new RegExp("(?:[" + NAME_START + "]|" + ASTRAL + ")(?:[" + NAME_CHAR + "]|" + ASTRAL + ")*", "y");

// White space as XML has it: space, tab, carriage return and line feed only.
const SPACE_RE = /^[ \t\r\n]*$/;
const SPACE_CHAR_RE = /[ \t\r\n]/;

// `&` starts an entity: one of XML's five or a character reference. A file
// has no DTD, so &nbsp; and the other HTML names are errors to a parser.
const BAD_ENTITY_RE = /&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)/;

// Characters XML 1.0 doesn't allow anywhere in a document, written as such or
// as a character reference: control characters other than tab, line feed and
// carriage return, U+FFFE and U+FFFF, and a surrogate that isn't half of a
// pair. A parser stops at them.
const BAD_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CHAR_REF_RE = /&#(x[0-9a-fA-F]+|[0-9]+);/g;

function allowedCode(code)
{
  return code === 0x9 || code === 0xA || code === 0xD || (code >= 0x20 && code <= 0xD7FF) ||
    (code >= 0xE000 && code <= 0xFFFD) || (code >= 0x10000 && code <= 0x10FFFF);
}

/**
 * Checks that `text` is a well-formed XML document, as draw.io's parser
 * needs it: tags that close in order, quoted attribute values without `<`,
 * entities XML knows, one root element and no text outside it. Returns the
 * name of the root element; throws naming the first problem and its line.
 * Comments, CDATA sections and processing instructions are skipped; a
 * DOCTYPE is refused, as it could define entities.
 */
export function assertWellFormed(text)
{
  const stack = [];
  let root = null;
  let i = 0;

  function fail(detail, at)
  {
    const line = text.slice(0, at).split("\n").length;

    throw new Error(`not well-formed: ${detail} at line ${line}`);
  }

  function name(at)
  {
    XML_NAME_RE.lastIndex = at;
    const match = XML_NAME_RE.exec(text);

    return (match != null) ? match[0] : null;
  }

  function checkEntities(chunk, at)
  {
    const bad = BAD_ENTITY_RE.exec(chunk);

    if (bad != null)
    {
      fail("& that starts no entity (write &amp;)", at + bad.index);
    }

    CHAR_REF_RE.lastIndex = 0;
    let ref;

    while ((ref = CHAR_REF_RE.exec(chunk)) != null)
    {
      const code = (ref[1].charAt(0) === "x") ? parseInt(ref[1].substring(1), 16) : parseInt(ref[1], 10);

      if (!allowedCode(code))
      {
        fail(`the character reference ${ref[0]}, a character XML doesn't allow`, at + ref.index);
      }
    }
  }

  const badChar = BAD_CHAR_RE.exec(text);

  if (badChar != null)
  {
    const at = badChar.index + badChar[0].length - 1;
    const code = text.charCodeAt(at).toString(16).toUpperCase().padStart(4, "0");

    fail(`the character U+${code}, which XML doesn't allow (leave it out)`, at);
  }

  while (i < text.length)
  {
    const lt = text.indexOf("<", i);
    const chunk = text.slice(i, (lt === -1) ? text.length : lt);

    // A byte order mark may start the text.
    if (stack.length === 0 && !SPACE_RE.test((i === 0) ? chunk.replace(/^\uFEFF/, "") : chunk))
    {
      fail("text outside the root element", i);
    }

    if (chunk.indexOf("]]>") !== -1)
    {
      fail("]]> in text (write ]]&gt;)", i + chunk.indexOf("]]>"));
    }

    checkEntities(chunk, i);

    if (lt === -1)
    {
      break;
    }

    if (text.startsWith("<!--", lt) || text.startsWith("<![CDATA[", lt) || text.startsWith("<?", lt))
    {
      const comment = text.startsWith("<!--", lt);
      const instruction = text.startsWith("<?", lt);
      const marker = comment ? "-->" : (instruction ? "?>" : "]]>");
      const from = lt + (comment ? 4 : (instruction ? 2 : 9));
      const end = text.indexOf(marker, from);

      if (end === -1)
      {
        fail("a comment, CDATA section or processing instruction that never ends", lt);
      }

      if (marker === "]]>" && stack.length === 0)
      {
        fail("text outside the root element", lt);
      }

      if (comment && (text.slice(from, end).indexOf("--") !== -1 || (end > from && text.charAt(end - 1) === "-")))
      {
        fail("-- inside a comment", lt);
      }

      if (instruction)
      {
        const target = name(from);
        const after = (target != null) ? text.charAt(from + target.length) : "";

        if (target == null || (after !== "?" && !SPACE_CHAR_RE.test(after)))
        {
          fail("a processing instruction without a name", lt);
        }

        // The XML declaration comes first, if at all.
        if (target.toLowerCase() === "xml" && text.slice(0, lt).replace(/^\uFEFF/, "") !== "")
        {
          fail("an XML declaration that isn't at the start", lt);
        }
      }

      i = end + marker.length;
    }
    else if (text.startsWith("<!", lt))
    {
      fail("a DOCTYPE or other declaration, which draw.io files don't have", lt);
    }
    else if (text.startsWith("</", lt))
    {
      const tag = name(lt + 2);
      const close = (tag != null) ? /^[ \t\r\n]*>/.exec(text.slice(lt + 2 + tag.length, lt + 2 + tag.length + 200)) : null;

      if (close == null)
      {
        fail("an end tag that isn't </name>", lt);
      }

      if (stack.length === 0)
      {
        fail(`</${tag}> without its start tag`, lt);
      }

      const open = stack.pop();

      if (open !== tag)
      {
        fail(`</${tag}> closes <${open}>`, lt);
      }

      i = lt + 2 + tag.length + close[0].length;
    }
    else
    {
      const tag = name(lt + 1);

      if (tag == null)
      {
        fail("a < that starts no tag (write &lt;)", lt);
      }

      if (stack.length === 0 && root != null)
      {
        fail(`a second root element <${tag}>`, lt);
      }

      const seen = new Set();
      let j = lt + 1 + tag.length;
      let selfClosing = false;

      while (true)
      {
        const before = j;

        while (j < text.length && SPACE_CHAR_RE.test(text.charAt(j)))
        {
          j++;
        }

        if (text.charAt(j) === ">")
        {
          j++;
          break;
        }

        if (text.startsWith("/>", j))
        {
          j += 2;
          selfClosing = true;
          break;
        }

        const attr = (j > before) ? name(j) : null;

        if (attr == null)
        {
          fail(`<${tag}> has a malformed attribute or never ends`, j);
        }

        if (seen.has(attr))
        {
          fail(`<${tag}> has the attribute ${attr} twice`, j);
        }

        seen.add(attr);
        j += attr.length;

        const equals = /^[ \t\r\n]*=[ \t\r\n]*(["'])/.exec(text.slice(j, j + 200));

        if (equals == null)
        {
          fail(`the attribute ${attr} of <${tag}> has no quoted value`, j);
        }

        const valueStart = j + equals[0].length;
        const valueEnd = text.indexOf(equals[1], valueStart);

        if (valueEnd === -1)
        {
          fail(`the value of ${attr} in <${tag}> never ends`, j);
        }

        const value = text.slice(valueStart, valueEnd);
        const lessThan = value.indexOf("<");

        if (lessThan !== -1)
        {
          fail(`a < in the value of ${attr} in <${tag}> (write &lt;)`, valueStart + lessThan);
        }

        checkEntities(value, valueStart);
        j = valueEnd + 1;
      }

      if (root == null)
      {
        root = tag;
      }

      if (!selfClosing)
      {
        stack.push(tag);
      }

      i = j;
    }
  }

  if (stack.length > 0)
  {
    fail(`<${stack[stack.length - 1]}> is never closed`, text.length);
  }

  if (root == null)
  {
    fail("no element", 0);
  }

  return root;
}

/**
 * The problem assertWellFormed finds in `text`, or null when it is
 * well-formed.
 *
 * @param {string} text
 * @returns {string|null} e.g. "not well-formed: <mxCell> is never closed at
 *   line 3"
 */
export function wellFormedError(text)
{
  try
  {
    assertWellFormed(text);

    return null;
  }
  catch (e)
  {
    return e.message;
  }
}
