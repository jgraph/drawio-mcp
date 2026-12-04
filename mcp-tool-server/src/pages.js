import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, statSync } from "fs";
import { dirname, resolve } from "path";
import { randomBytes } from "crypto";
import pako from "pako";

const DIAGRAM_RE = /<diagram\b([^>]*?)(?:\/>|>([\s\S]*?)<\/diagram>)/g;
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*"([^"]*)"/g;

// Cap on decompressed page size so a crafted deflate bomb in a local file
// can't OOM the server process.
const MAX_INFLATED_BYTES = 64 * 1024 * 1024;

export function assertPagePath(filePath)
{
  const lower = String(filePath).toLowerCase();

  if (!lower.endsWith(".drawio") && !lower.endsWith(".xml"))
  {
    throw new Error(`Only .drawio and .xml files are supported: ${filePath}`);
  }
}

function parseAttrs(rawAttrs)
{
  const attrs = {};
  let match;

  ATTR_RE.lastIndex = 0;
  while ((match = ATTR_RE.exec(rawAttrs)) !== null)
  {
    attrs[match[1]] = match[2];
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
    diagrams.push({
      index: index++,
      attrs: parseAttrs(match[1]),
      body: match[2] || "",
      start: match.index,
      end: match.index + match[0].length,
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
  assertPagePath(filePath);

  const text = readFileSync(filePath, "utf8");
  const diagrams = parseDiagrams(text);
  const page = findPage(diagrams, pageRef);
  const xml = decompressDiagram(page.body);

  return { xml, index: page.index, id: page.attrs.id || null, name: page.attrs.name || null };
}

export function writePageXml(filePath, pageRef, newXml)
{
  assertPagePath(filePath);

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
    const bodyStartOffset = fullOriginal.indexOf(">") + 1;
    const bodyEndOffset = fullOriginal.lastIndexOf("</diagram>");
    replacement = fullOriginal.slice(0, bodyStartOffset) + newBody + fullOriginal.slice(bodyEndOffset);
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

/**
 * The text of a .drawio file for diagram XML: an <mxfile> as it is, a single
 * <mxGraphModel> as the one page of a new <mxfile>, uncompressed, as draw.io
 * saves files by default. An XML declaration in front is dropped.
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

    return trimmed + "\n";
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

  return "<mxfile>\n" +
    `  <diagram id="${newPageId()}" name="Page-1">\n` +
    `    ${trimmed}\n` +
    "  </diagram>\n" +
    "</mxfile>\n";
}

/**
 * Writes diagram XML to a new .drawio file. Never replaces a file: the write
 * itself fails when one appeared at the path since assertCanCreate.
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
    writeFileSync(absolute, text, { encoding: "utf8", flag: "wx" });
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
