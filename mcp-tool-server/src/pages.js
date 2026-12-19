import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, statSync, openSync, closeSync, linkSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { randomBytes } from "crypto";
import pako from "pako";
import { embeddedFormat, readEmbeddedDiagram } from "./embedded-diagram.js";

// The attributes of the opening tag may hold a `>` in a quoted value
// (name="A > B" is valid XML), so the tag ends at the first `>` outside one.
const DIAGRAM_RE = /<diagram\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/diagram>)/g;
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITY_RE = /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

// Cap on decompressed page size so a crafted deflate bomb in a local file
// can't OOM the server process.
const MAX_INFLATED_BYTES = 64 * 1024 * 1024;

export function assertPagePath(filePath)
{
  const lower = String(filePath).toLowerCase();

  if (!lower.endsWith(".drawio") && !lower.endsWith(".xml") && embeddedFormat(filePath) == null)
  {
    throw new Error(`Only .drawio, .xml, .drawio.png and .drawio.svg files are supported: ${filePath}`);
  }
}

/**
 * The text of the <mxfile> in a diagram file: a .drawio or .xml file as it
 * is, the copy of the diagram draw.io stores in a .drawio.png or .drawio.svg
 * read out of the image (which stays unchanged).
 */
export function readDiagramFile(filePath)
{
  assertPagePath(filePath);

  const format = embeddedFormat(filePath);

  if (format == null)
  {
    return readFileSync(filePath, "utf8");
  }

  const text = readEmbeddedDiagram(readFileSync(filePath), format, filePath);

  try
  {
    assertWellFormed(text);
  }
  catch (e)
  {
    throw new Error(`The draw.io diagram in ${filePath} can't be read: it is ${e.message}`);
  }

  if (parseDiagrams(text).length === 0)
  {
    throw new Error(`The draw.io diagram in ${filePath} can't be read: its <mxfile> holds no pages`);
  }

  return text;
}

// An attribute value as XML reads it, so that a page is found by the name
// draw.io shows ("R&D", written R&amp;D). One pass: &amp;lt; stays &lt;.
function decodeAttr(value)
{
  return value.replace(ENTITY_RE, function (match, entity)
  {
    if (entity.charAt(0) !== "#")
    {
      return ENTITIES[entity];
    }

    const code = (entity.charAt(1) === "x") ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);

    return (code <= 0x10FFFF) ? String.fromCodePoint(code) : match;
  });
}

function parseAttrs(rawAttrs)
{
  const attrs = {};
  let match;

  ATTR_RE.lastIndex = 0;
  while ((match = ATTR_RE.exec(rawAttrs)) !== null)
  {
    attrs[match[1]] = decodeAttr((match[2] != null) ? match[2] : match[3]);
  }

  return attrs;
}

export function parseDiagrams(mxfileText)
{
  const diagrams = [];
  let match;
  let index = 0;

  DIAGRAM_RE.lastIndex = 0;
  while ((match = DIAGRAM_RE.exec(mxfileText)) !== null)
  {
    const end = match.index + match[0].length;

    diagrams.push({
      index: index++,
      attrs: parseAttrs(match[1]),
      body: match[2] || "",
      start: match.index,
      end: end,
      // Where the body starts and ends: after the opening tag's `>`, before
      // `</diagram>` (both at the end for a self-closing page).
      bodyStart: (match[2] != null) ? match.index + "<diagram".length + match[1].length + 1 : end,
      bodyEnd: (match[2] != null) ? end - "</diagram>".length : end,
    });
  }

  return diagrams;
}

export function listPageMeta(mxfileText)
{
  return parseDiagrams(mxfileText).map(function (diagram)
  {
    return {
      index: diagram.index,
      id: diagram.attrs.id || null,
      name: diagram.attrs.name || null,
      approxSizeBytes: Buffer.byteLength(diagram.body, "utf8"),
    };
  });
}

export function isLikelyCompressed(body)
{
  const trimmed = body.trim();
  return trimmed.length > 0 && !trimmed.startsWith("<");
}

function inflateRawCapped(input, maxBytes)
{
  const inflator = new pako.Inflate({ raw: true });
  const chunks = [];
  let total = 0;

  inflator.onData = function (chunk)
  {
    total += chunk.length;

    if (total > maxBytes)
    {
      throw new Error(`decompressed page exceeds the ${maxBytes} byte limit`);
    }

    chunks.push(Buffer.from(chunk));
  };

  inflator.push(input, true);

  if (inflator.err)
  {
    throw new Error(inflator.msg || "invalid compressed data");
  }

  return Buffer.concat(chunks).toString("utf8");
}

export function decompressDiagram(body, maxBytes = MAX_INFLATED_BYTES)
{
  const trimmed = body.trim();

  if (!isLikelyCompressed(trimmed))
  {
    return trimmed;
  }

  try
  {
    const inflated = inflateRawCapped(Buffer.from(trimmed, "base64"), maxBytes);
    return decodeURIComponent(inflated);
  }
  catch (e)
  {
    throw new Error(`Failed to decompress page content: ${e.message}`);
  }
}

function compressDiagram(xml)
{
  const encoded = encodeURIComponent(xml);
  const compressed = pako.deflateRaw(encoded);
  return Buffer.from(compressed).toString("base64");
}

export function findPage(diagrams, pageRef)
{
  const asString = String(pageRef);

  if (/^\d+$/.test(asString))
  {
    const idx = Number.parseInt(asString, 10);

    if (idx < 0 || idx >= diagrams.length)
    {
      throw new Error(`Page index ${idx} out of range (file has ${diagrams.length} page${diagrams.length === 1 ? "" : "s"})`);
    }

    return diagrams[idx];
  }

  let matches = diagrams.filter(function (diagram)
  {
    return diagram.attrs.name === asString;
  });

  if (matches.length === 0)
  {
    matches = diagrams.filter(function (diagram)
    {
      return diagram.attrs.id === asString;
    });
  }

  if (matches.length === 0)
  {
    const names = diagrams.map(function (diagram) { return diagram.attrs.name; }).join(", ");
    throw new Error(`No page with name or id "${asString}" found. Available page names: ${names}`);
  }

  if (matches.length > 1)
  {
    const indices = matches.map(function (diagram) { return diagram.index; }).join(", ");
    throw new Error(`Multiple pages named "${asString}" found (indices: ${indices}). Use an index or page id instead.`);
  }

  return matches[0];
}

/**
 * set_page changes .drawio and .xml files only: in a .drawio.png or
 * .drawio.svg the diagram is a copy beside the image, which only draw.io can
 * draw again, so a changed copy would no longer match the picture.
 */
export function assertWritablePagePath(filePath)
{
  if (embeddedFormat(filePath) != null)
  {
    throw new Error(`set_page can't change ${filePath}: the diagram in a .drawio.png or .drawio.svg is a copy ` +
      "stored beside the image, and only draw.io can draw the image again. Read the page with get_page and " +
      "save the changed diagram as a new .drawio file with create_drawio_file.");
  }
}

function writeFileAtomic(filePath, data)
{
  const tmpPath = `${filePath}.${process.pid}.tmp`;

  try
  {
    writeFileSync(tmpPath, data, "utf8");
    renameSync(tmpPath, filePath);
  }
  catch (e)
  {
    try { unlinkSync(tmpPath); } catch (e2) { /* ignore */ }
    throw e;
  }
}

export function readPageXml(filePath, pageRef)
{
  const text = readDiagramFile(filePath);
  const diagrams = parseDiagrams(text);
  const page = findPage(diagrams, pageRef);
  const xml = (embeddedFormat(filePath) != null) ? embeddedPageXml(filePath, page) : decompressDiagram(page.body);

  return { xml, index: page.index, id: page.attrs.id || null, name: page.attrs.name || null };
}

// The model of a page in a .drawio.png or .drawio.svg, checked before it is
// returned: the image shows nothing of a broken copy beside it.
function embeddedPageXml(filePath, page)
{
  const prefix = `The draw.io diagram in ${filePath} can't be read: its ${pageLabel(page)}`;
  let xml;

  try
  {
    xml = decompressDiagram(page.body);
  }
  catch (e)
  {
    throw new Error(`${prefix} holds compressed data that can't be read (${e.message})`);
  }

  if (xml.trim() === "")
  {
    if (page.body.trim() !== "")
    {
      throw new Error(`${prefix} holds compressed data that can't be read`);
    }

    return xml;
  }

  if (!/^<mxGraphModel\b/.test(xml.trim()))
  {
    throw new Error(`${prefix} holds no <mxGraphModel>`);
  }

  try
  {
    assertWellFormed(xml);
  }
  catch (e)
  {
    throw new Error(`${prefix} is ${e.message}`);
  }

  return xml;
}

export function writePageXml(filePath, pageRef, newXml)
{
  assertPagePath(filePath);
  assertWritablePagePath(filePath);

  const text = readFileSync(filePath, "utf8");
  const diagrams = parseDiagrams(text);
  const page = findPage(diagrams, pageRef);

  const trimmedXml = newXml.trim();

  if (!trimmedXml.startsWith("<mxGraphModel"))
  {
    throw new Error("set_page content must be plain <mxGraphModel> XML for a single page, not a full <mxfile> or non-XML content");
  }

  // A raw <diagram> tag in the content would escape the target page's body
  // and rewrite the file's page structure (escaped &lt;diagram&gt; is fine).
  if (/<\/?diagram\b/i.test(trimmedXml))
  {
    throw new Error("set_page content must not contain <diagram> tags — pass the inner mxGraphModel XML of a single page");
  }

  // Checked before anything is written: one malformed page would keep draw.io
  // from opening the whole file, the other pages included.
  try
  {
    assertWellFormed(trimmedXml);
  }
  catch (e)
  {
    throw new Error(`set_page content is ${e.message}`);
  }

  const compressed = isLikelyCompressed(page.body);
  const newBody = compressed ? compressDiagram(trimmedXml) : trimmedXml;

  const fullOriginal = text.slice(page.start, page.end);
  let replacement;

  if (fullOriginal.endsWith("/>"))
  {
    replacement = `${fullOriginal.slice(0, -2)}>${newBody}</diagram>`;
  }
  else
  {
    replacement = text.slice(page.start, page.bodyStart) + newBody + text.slice(page.bodyEnd, page.end);
  }

  const result = text.slice(0, page.start) + replacement + text.slice(page.end);
  writeFileAtomic(filePath, result);

  return { index: page.index, id: page.attrs.id || null, name: page.attrs.name || null, compressed };
}

// New files are native .drawio files only. The page tools still read and
// change .xml files, which older draw.io versions saved, but a new .xml file
// could be one another program reads (a pom.xml or web.xml that isn't there
// yet).
export function assertNewFilePath(filePath)
{
  if (!String(filePath).toLowerCase().endsWith(".drawio"))
  {
    throw new Error(`New diagram files must end in .drawio: ${filePath}`);
  }
}

// Checked before the passes run, which can take seconds with a layout, so a
// path that can't be written fails at once. createDiagramFile checks again
// as it writes.
export function assertCanCreate(filePath)
{
  assertNewFilePath(filePath);

  const absolute = resolve(String(filePath));

  if (existsSync(absolute))
  {
    throw new Error(`File already exists: ${absolute}. Choose another path, or change its pages with get_page and set_page.`);
  }

  const folder = dirname(absolute);

  if (!existsSync(folder) || !statSync(folder).isDirectory())
  {
    throw new Error(`Folder not found: ${folder}`);
  }

  return absolute;
}

// A page id in the form draw.io gives new pages: 20 characters.
function newPageId()
{
  return randomBytes(15).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

// A tag or attribute name: anything up to the characters that end one.
const XML_NAME_RE = /[^\s<>\/="'!?&]+/y;

// `&` starts an entity: one of XML's five or a character reference. A file
// has no DTD, so &nbsp; and the other HTML names are errors to a parser.
const BAD_ENTITY_RE = /&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)/;

/**
 * Checks that `text` is a well-formed XML document, as draw.io's parser
 * needs it: tags that close in order, quoted attribute values without `<`,
 * entities XML knows, one root element and no text outside it. Returns the
 * name of the root element; throws naming the first problem and its line.
 * Comments, CDATA sections and processing instructions are skipped; a
 * DOCTYPE is refused, as it could define entities.
 */
function assertWellFormed(text)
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
  }

  while (i < text.length)
  {
    const lt = text.indexOf("<", i);
    const chunk = text.slice(i, (lt === -1) ? text.length : lt);

    if (stack.length === 0 && chunk.trim() !== "")
    {
      fail("text outside the root element", i);
    }

    checkEntities(chunk, i);

    if (lt === -1)
    {
      break;
    }

    if (text.startsWith("<!--", lt) || text.startsWith("<![CDATA[", lt) || text.startsWith("<?", lt))
    {
      const marker = text.startsWith("<!--", lt) ? "-->" : (text.startsWith("<?", lt) ? "?>" : "]]>");
      const end = text.indexOf(marker, lt + 2);

      if (end === -1)
      {
        fail("a comment, CDATA section or processing instruction that never ends", lt);
      }

      if (marker === "]]>" && stack.length === 0)
      {
        fail("text outside the root element", lt);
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
      const close = (tag != null) ? /^\s*>/.exec(text.slice(lt + 2 + tag.length, lt + 2 + tag.length + 200)) : null;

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

        while (j < text.length && /\s/.test(text.charAt(j)))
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

        const equals = /^\s*=\s*(["'])/.exec(text.slice(j, j + 200));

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

function pageLabel(page)
{
  return `page ${page.index}` + (page.attrs.name != null ? ` ("${page.attrs.name}")` : "");
}

/**
 * Writes every compressed page of an <mxfile> out as plain XML, so that the
 * passes, which read only plain pages, see it and the file is saved as
 * draw.io saves by default. Other text is returned as it is.
 */
export function expandPages(xml)
{
  const text = String(xml);
  const diagrams = parseDiagrams(text);
  let out = text;

  for (let k = diagrams.length - 1; k >= 0; k--)
  {
    const page = diagrams[k];

    if (isLikelyCompressed(page.body))
    {
      let inflated;

      try
      {
        inflated = decompressDiagram(page.body);
      }
      catch (e)
      {
        throw new Error(`${pageLabel(page)} is neither an <mxGraphModel> nor a compressed one: ${e.message}`);
      }

      // pako inflates text that is no deflate data to nothing, without an
      // error: such a page held text, not a diagram.
      if (inflated.trim() === "")
      {
        throw new Error(`${pageLabel(page)} is neither an <mxGraphModel> nor a compressed one`);
      }

      out = out.slice(0, page.bodyStart) + inflated + out.slice(page.bodyEnd);
    }
  }

  return out;
}

/**
 * The text of a .drawio file for diagram XML: an <mxfile> as it is, a single
 * <mxGraphModel> as the one page of a new <mxfile>, uncompressed, as draw.io
 * saves files by default (compressed pages are written out as plain XML). An
 * XML declaration in front is dropped. Throws for XML draw.io couldn't open,
 * before anything is written: such a file would also block the path for the
 * corrected diagram, as files are never replaced.
 */
export function toDrawioFile(xml)
{
  const trimmed = String(xml).trim().replace(/^<\?xml[^>]*\?>\s*/, "");

  if (/^<mxfile\b/.test(trimmed))
  {
    if (!/<\/mxfile>$/.test(trimmed) || parseDiagrams(trimmed).length === 0)
    {
      throw new Error("content is an <mxfile> without <diagram> pages: pass one <diagram> element per page, or a single <mxGraphModel>");
    }

    try
    {
      assertWellFormed(trimmed);
    }
    catch (e)
    {
      throw new Error(`content is ${e.message}`);
    }

    const text = expandPages(trimmed);

    for (const page of parseDiagrams(text))
    {
      const body = page.body.trim();

      if (body === "")
      {
        continue;
      }

      if (!/^<mxGraphModel\b/.test(body))
      {
        throw new Error(`${pageLabel(page)} holds no <mxGraphModel>: each <diagram> holds one, plain or compressed`);
      }

      try
      {
        assertWellFormed(body);
      }
      catch (e)
      {
        throw new Error(`${pageLabel(page)} is ${e.message}`);
      }
    }

    return text + "\n";
  }

  if (!/^<mxGraphModel\b/.test(trimmed) || !/<\/mxGraphModel>$/.test(trimmed))
  {
    throw new Error("content must be draw.io XML: a single <mxGraphModel> element, or an <mxfile> with one <diagram> per page");
  }

  // As in set_page: a raw <diagram> tag would end the page early.
  if (/<\/?diagram\b/i.test(trimmed))
  {
    throw new Error("an <mxGraphModel> must not contain <diagram> tags: pass an <mxfile> for several pages");
  }

  try
  {
    assertWellFormed(trimmed);
  }
  catch (e)
  {
    throw new Error(`content is ${e.message}`);
  }

  return "<mxfile>\n" +
    `  <diagram id="${newPageId()}" name="Page-1">\n` +
    `    ${trimmed}\n` +
    "  </diagram>\n" +
    "</mxfile>\n";
}

/**
 * Writes `text` to a file that must not exist yet, and removes it again when
 * the write fails part-way, so nothing incomplete stays at the path.
 */
function writeNewFile(filePath, text)
{
  // Fails with EEXIST before anything is created.
  const fd = openSync(filePath, "wx");
  let open = true;

  try
  {
    writeFileSync(fd, text, "utf8");
    open = false;
    closeSync(fd);
  }
  catch (e)
  {
    // Closed once only: a second close could hit a descriptor reused since.
    if (open)
    {
      try { closeSync(fd); } catch (e2) { /* ignore */ }
    }

    try { unlinkSync(filePath); } catch (e2) { /* ignore */ }
    throw e;
  }
}

/**
 * Puts a new file at `absolute`, complete or not at all, and never in place
 * of a file. The text goes to a temporary file in the same folder, which is
 * then hard-linked to the path: link() fails with EEXIST when the path is
 * taken, and the path only ever shows the whole file, so a write that fails
 * part-way (a full disk, a quota) leaves nothing that would block the retry.
 * Where the file system has no hard links (FAT, exFAT, some network shares)
 * the file is created exclusively instead and removed if the write fails.
 */
function createFileExclusive(absolute, text)
{
  const temp = join(dirname(absolute), `.${basename(absolute)}.${randomBytes(6).toString("hex")}.tmp`);

  writeNewFile(temp, text);

  try
  {
    linkSync(temp, absolute);
  }
  catch (e)
  {
    if (e.code === "EEXIST")
    {
      throw e;
    }

    writeNewFile(absolute, text);
  }
  finally
  {
    try { unlinkSync(temp); } catch (e) { /* ignore */ }
  }
}

/**
 * Writes diagram XML to a new .drawio file. Never replaces a file: the write
 * itself fails when one appeared at the path since assertCanCreate. A write
 * that fails part-way leaves no file behind (createFileExclusive).
 *
 * @returns {{path: string, pages: number}} the absolute path and the number
 *   of pages in the file
 */
export function createDiagramFile(filePath, xml)
{
  const absolute = assertCanCreate(filePath);
  const text = toDrawioFile(xml);

  try
  {
    createFileExclusive(absolute, text);
  }
  catch (e)
  {
    if (e.code === "EEXIST")
    {
      throw new Error(`File already exists: ${absolute}. Choose another path, or change its pages with get_page and set_page.`);
    }

    throw e;
  }

  return { path: absolute, pages: parseDiagrams(text).length };
}
