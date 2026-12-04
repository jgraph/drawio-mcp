import { randomUUID } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { parseDrawio, parseXml, render } from "@dskripchenko/drawio";
import { escapeXml } from "../../shared/semantic/xml-writer.js";
import { assertPagePath, getPageXml, replacePageXml } from "../src/pages.js";
import { embedPngDiagram, readPngDiagram } from "./png.js";

const EMPTY_PAGE = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>';
const XML_LIMITS = { maxLength: 64 * 1024 * 1024 };

function imageFormat(path)
{
  return /\.drawio\.(svg|png)$/i.exec(path)?.[1].toLowerCase();
}

function assertPath(path)
{
  if (typeof path !== "string" || path.trim() === "") throw new Error("path must be a non-empty string");
  if (imageFormat(path) == null) assertPagePath(path);
}

function asMxfile(xml)
{
  const { root } = parseXml(xml, XML_LIMITS);

  if (root.name === "mxGraphModel")
  {
    const model = xml.trim().replace(/^<\?xml\s[^?]*\?>\s*/i, "");
    return '<mxfile><diagram id="page-1" name="Page-1">' + model + "</diagram></mxfile>";
  }

  if (root.name !== "mxfile" || !root.children.some(function(child)
  {
    return child.kind === "element" && child.name === "diagram";
  }))
  {
    throw new Error("Expected draw.io XML with an mxGraphModel or an mxfile containing pages");
  }

  return xml;
}

function readSvgDiagram(svg)
{
  // Some draw.io exporters include the SVG 1.1 public declaration.
  const text = svg.replace(/<!DOCTYPE\s+svg\s+PUBLIC\s+"[^"[\]]*"\s+"[^"[\]]*"\s*>/i, "");
  const { root } = parseXml(text, XML_LIMITS);
  const content = root.local === "svg"
    ? root.attributes.find(function(attr) { return attr.name === "content"; })?.value.trim()
    : null;

  if (!content) throw new Error("SVG has no embedded draw.io diagram");
  if (content.startsWith("<")) return content;

  const value = content.startsWith("%") ? content : Buffer.from(content, "base64").toString("utf8");
  return value.startsWith("%") ? decodeURIComponent(value) : value;
}

function readDiagram(path, bytes = readFileSync(path))
{
  switch (imageFormat(path))
  {
    case "svg": return asMxfile(readSvgDiagram(bytes.toString("utf8")));
    case "png": return asMxfile(readPngDiagram(bytes));
    default: return asMxfile(bytes.toString("utf8"));
  }
}

function renderPreview(xml)
{
  // Decode just the preview's page, using the existing capped decompressor.
  const file = parseDrawio(getPageXml(xml, "0").xml || EMPTY_PAGE, { limits: XML_LIMITS });
  const page = file.pages[0];
  const seen = new Set();

  // The renderer walks parent chains to find layer visibility and offsets.
  for (const cell of page.order)
  {
    const chain = new Set();
    let parent = cell;

    while (parent != null && !seen.has(parent.id))
    {
      if (chain.has(parent.id)) throw new Error(`Diagram has a parent cycle at cell "${parent.id}"`);
      chain.add(parent.id);
      parent = page.cells.get(parent.parent);
    }

    for (const id of chain) seen.add(id);
  }

  return render(file, { page: 0, allowExternalImages: false });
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

export function diagramFiles(rasterize)
{
  async function encode(path, xml)
  {
    const format = imageFormat(path);
    if (format == null) return { data: xml, warnings: [] };

    const preview = renderPreview(xml);
    const data = format === "svg"
      ? preview.svg.replace(/<svg\b/, function()
      {
        return '<svg content="' + escapeXml(xml).replace(/\r/g, "&#13;").replace(/\t/g, "&#9;") + '"';
      })
      : embedPngDiagram(await rasterize(preview), xml);
    return { data, warnings: [...new Set(preview.warnings)] };
  }

  return {
    assertPath,
    read: readDiagram,
    getPage: function(path, page) { return getPageXml(readDiagram(path), page); },
    create: async function(path, content)
    {
      if (typeof path !== "string" || path.trim() === "" || /[\\/]$/.test(path))
      {
        throw new Error("path must name a diagram file");
      }

      if (extname(basename(path)) === "") path += ".drawio.svg";
      if (imageFormat(path) == null && !/\.drawio$/i.test(path))
      {
        throw new Error("Choose a path ending in .drawio, .drawio.svg or .drawio.png");
      }

      const target = resolve(path);
      const { data, warnings } = await encode(target, asMxfile(content));
      mkdirSync(dirname(target), { recursive: true });

      try
      {
        writeAtomic(target, data);
      }
      catch (error)
      {
        if (error.code === "EEXIST") throw new Error(`Diagram already exists: ${path}`);
        throw error;
      }

      return { path: relative(process.cwd(), target) || target, warnings };
    },
    setPage: async function(path, page, content)
    {
      if (typeof content !== "string" || parseXml(content, XML_LIMITS).root.name !== "mxGraphModel")
      {
        throw new Error("set_page content must be a single mxGraphModel element");
      }

      const target = realpathSync(path);
      const original = readFileSync(target);
      const { text, ...result } = replacePageXml(readDiagram(path, original), page, content.trim());
      const { data, warnings } = await encode(path, text);
      writeAtomic(target, data, original);
      return { ...result, warnings };
    },
  };
}
