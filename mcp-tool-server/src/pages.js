import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, statSync, openSync, closeSync, linkSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { randomBytes } from "crypto";
import pako from "pako";
import { embeddedFormat, readEmbeddedDiagram } from "./embedded-diagram.js";
// The well-formedness check every file this server writes or reads passes
// (shared/xml-check.js, copied into src/ by copy-shared; in the repository it
// is read from shared/ directly).
const { assertWellFormed } = await import("./xml-check.js")
  .catch(function() { return import("../../shared/xml-check.js"); });

// The attributes of the opening tag may hold a `>` in a quoted value
// (name="A > B" is valid XML), so the tag ends at the first `>` outside one.
const DIAGRAM_RE = /<diagram\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/diagram\s*>)/g;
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
    const bodyStart = (match[2] != null) ? match.index + "<diagram".length + match[1].length + 1 : end;

    diagrams.push({
      index: index++,
      attrs: parseAttrs(match[1]),
      body: match[2] || "",
      start: match.index,
      end: end,
      // Where the body starts and ends: after the opening tag's `>`, before
      // the end tag, which may have white space before its `>` (both at the
      // end for a self-closing page).
      bodyStart: bodyStart,
      bodyEnd: (match[2] != null) ? bodyStart + match[2].length : end,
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

  // Input that ends too early: pako 2.2 says so with Z_BUF_ERROR and no message,
  // pako 2.1 only by never getting to the end
  if (inflator.err === -5 || (!inflator.err && !inflator.ended))
  {
    throw new Error("compressed data is cut off");
  }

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

  if (!/^<mxGraphModel\b/.test(trimmed) || !/<\/mxGraphModel\s*>$/.test(trimmed))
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
