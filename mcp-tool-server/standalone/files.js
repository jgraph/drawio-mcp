import { randomUUID } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { SaxesParser } from "saxes";
import { assertPagePath, getPageXml, replacePageXml } from "../src/pages.js";
import { readPngDiagram } from "./png.js";

const MAX_XML_LENGTH = 64 * 1024 * 1024;

function imageFormat(path)
{
  return /\.drawio\.(svg|png)$/i.exec(path)?.[1].toLowerCase();
}

export function assertPath(path)
{
  if (typeof path !== "string" || path.trim() === "") throw new Error("path must be a non-empty string");
  if (imageFormat(path) == null) assertPagePath(path);
}

function inspectXml(xml, allowSvgDoctype = false)
{
  if (xml.length > MAX_XML_LENGTH) throw new Error("Diagram XML is too large");

  const parser = new SaxesParser();
  let root;
  let depth = 0;
  let hasPage = false;

  parser.on("doctype", function(value)
  {
    // Draw.io may write an external SVG declaration. The parser does
    // not resolve it, and draw.io models do not use document types.
    if (!allowSvgDoctype || !/^\s*svg\s+(?:PUBLIC|SYSTEM)\s+[^\[\]]+$/i.test(value))
    {
      throw new Error("Unexpected XML document type");
    }
  });
  parser.on("opentag", function(tag)
  {
    if (depth === 0) root = tag;
    if (depth === 1 && tag.name === "diagram") hasPage = true;
    depth++;
  });
  parser.on("closetag", function() { depth--; });
  parser.write(xml).close();
  return { root, hasPage };
}

function asMxfile(xml)
{
  const { root, hasPage } = inspectXml(xml);

  if (root.name === "mxGraphModel")
  {
    const model = xml.trim().replace(/^<\?xml\s[^?]*\?>\s*/i, "");
    return '<mxfile><diagram id="page-1" name="Page-1">' + model + "</diagram></mxfile>";
  }

  if (root.name !== "mxfile" || !hasPage)
  {
    throw new Error("Expected draw.io XML with an mxGraphModel or an mxfile containing pages");
  }

  return xml;
}

function readSvgDiagram(svg)
{
  const { root } = inspectXml(svg, true);
  const content = root.name.split(":").at(-1) === "svg" ? root.attributes.content?.trim() : null;

  if (!content) throw new Error("SVG has no embedded draw.io diagram");
  if (content.startsWith("<")) return content;

  const value = content.startsWith("%") ? content : Buffer.from(content, "base64").toString("utf8");
  return value.startsWith("%") ? decodeURIComponent(value) : value;
}

export function read(path)
{
  const bytes = readFileSync(path);
  switch (imageFormat(path))
  {
    case "svg": return asMxfile(readSvgDiagram(bytes.toString("utf8")));
    case "png": return asMxfile(readPngDiagram(bytes));
    default: return asMxfile(bytes.toString("utf8"));
  }
}

function writeAtomic(path, data, original)
{
  const temp = join(dirname(path), ".drawio-mcp-" + randomUUID() + ".tmp");
  const mode = original == null ? 0o666 : statSync(path).mode & 0o777;
  const fd = openSync(temp, "wx", mode);

  try
  {
    try { writeFileSync(fd, data); }
    finally { closeSync(fd); }

    if (original == null)
    {
      // Publishing with a hard link rejects a destination created concurrently.
      linkSync(temp, path);
    }
    else
    {
      if (!readFileSync(path).equals(original))
      {
        throw new Error("The file changed during the edit. Read the updated page and retry.");
      }

      renameSync(temp, path);
    }
  }
  finally
  {
    try { unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

export function getPage(path, page)
{
  return getPageXml(read(path), page);
}

export function create(path, content)
{
  if (typeof path !== "string" || path.trim() === "" || /[\\/]$/.test(path))
  {
    throw new Error("path must name a diagram file");
  }

  if (extname(basename(path)) === "") path += ".drawio";
  if (!/\.drawio$/i.test(path))
  {
    throw new Error("Use a .drawio path. For SVG or PNG, open it in VS Code and use Draw.io: Convert To…");
  }

  const target = resolve(path);
  const xml = asMxfile(content);
  mkdirSync(dirname(target), { recursive: true });

  try
  {
    writeAtomic(target, xml);
  }
  catch (error)
  {
    if (error.code === "EEXIST") throw new Error(`Diagram already exists: ${path}`);
    throw error;
  }

  return relative(process.cwd(), target) || target;
}

export function setPage(path, page, content)
{
  if (imageFormat(path) != null)
  {
    throw new Error("Use Draw.io: Export To… in VS Code to save a .drawio copy before editing it with MCP.");
  }

  if (typeof content !== "string" || inspectXml(content).root.name !== "mxGraphModel")
  {
    throw new Error("set_page content must be a single mxGraphModel element");
  }

  const target = realpathSync(path);
  const original = readFileSync(target);
  const { text, ...result } = replacePageXml(asMxfile(original.toString("utf8")), page, content.trim());
  writeAtomic(target, text, original);
  return result;
}
