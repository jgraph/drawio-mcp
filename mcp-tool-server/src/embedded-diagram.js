import pako from "pako";

// Reads the copy of the diagram that draw.io stores in the images it exports
// with "Include a copy of my diagram": a text chunk of a PNG, the content
// attribute of an SVG's root element. The result is the text of an <mxfile>,
// so the page tools read it like a .drawio file. The image is never changed.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// draw.io writes "mxfile"; older versions and other writers "mxGraphModel".
const KEYWORDS = ["mxfile", "mxGraphModel"];

// Cap on inflated data so a crafted deflate bomb in a local file can't OOM
// the server process (the same cap as for compressed pages).
const MAX_INFLATED_BYTES = 64 * 1024 * 1024;

// The opening tag ends at the first `>` outside a quoted attribute value.
const SVG_ROOT_RE = /<svg\b((?:[^>"']|"[^"]*"|'[^']*')*)>/y;
// An internal subset in a DOCTYPE ends at its first `]`.
const PROLOG_RE = /\s*(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE\b(?:[^>\["']|"[^"]*"|'[^']*'|\[[^\]]*\])*>)/iy;
// One attribute of the root <svg> element at a time, from where the last
// one ended.
const ATTR_RE = /\s*([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
const ENTITY_RE = /&(?:#(\d+)|#x([0-9a-fA-F]+)|(lt|gt|amp|quot|apos));/g;
const NAMED_ENTITIES = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" };
const BASE64_RE = /^[A-Za-z0-9+/=\s]+$/;

/**
 * "png" or "svg" for a path of an image draw.io stores a diagram in
 * (.drawio.png, .drawio.svg), null for any other path.
 */
export function embeddedFormat(filePath)
{
  const lower = String(filePath).toLowerCase();

  if (lower.endsWith(".drawio.png"))
  {
    return "png";
  }

  if (lower.endsWith(".drawio.svg"))
  {
    return "svg";
  }

  return null;
}

/**
 * Inflates zlib (raw: false) or raw deflate data into a Buffer, failing once
 * the output passes maxBytes.
 */
function inflateCapped(input, raw, maxBytes = MAX_INFLATED_BYTES)
{
  const inflator = new pako.Inflate({ raw: raw });
  const chunks = [];
  let total = 0;

  inflator.onData = function(chunk)
  {
    total += chunk.length;

    if (total > maxBytes)
    {
      throw new Error(`decompressed data exceeds the ${maxBytes} byte limit`);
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

  return Buffer.concat(chunks);
}

function brokenData(filePath, reason)
{
  return new Error(`The draw.io diagram in ${filePath} can't be read: ${reason}`);
}

function noDiagram(filePath, reason)
{
  return new Error(`No draw.io diagram in ${filePath}: ${reason}. ` +
    "draw.io stores one in an exported image only with \"Include a copy of my diagram\" turned on.");
}

// Text as UTF-8 where it is valid UTF-8, else as Latin-1, the encoding of a
// PNG tEXt chunk. draw.io writes URI-encoded ASCII, the same in both.
function bytesToText(bytes)
{
  try
  {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  catch (e)
  {
    return Buffer.from(bytes).toString("latin1");
  }
}

// A zlib stream starts with deflate as its method and a header that is a
// multiple of 31 (RFC 1950).
function hasZlibHeader(bytes)
{
  return bytes.length >= 2 && (bytes[0] & 0x0f) === 8 && ((bytes[0] << 8) | bytes[1]) % 31 === 0;
}

function inflateEither(bytes, filePath)
{
  // A zTXt or compressed iTXt chunk holds a zlib stream. draw.io's desktop
  // CLI once wrote raw deflate there, which draw.io still reads, so this does
  // too.
  const zlib = hasZlibHeader(bytes);

  try
  {
    return inflateCapped(bytes, !zlib);
  }
  catch (e)
  {
    // Raw deflate can start with what looks like a zlib header (a stored
    // block); the error named is the one of the format the header suggests.
    if (zlib && !/byte limit/.test(e.message))
    {
      try
      {
        return inflateCapped(bytes, true);
      }
      catch (e2)
      {
        // falls through to the zlib error
      }
    }

    throw brokenData(filePath, /byte limit/.test(e.message) ? e.message :
      `its compressed text chunk doesn't inflate (${e.message})`);
  }
}

// draw.io URI-encodes the diagram, some versions twice. Java's URL encoder,
// which wrote the old zTXt chunks, writes a space as "+".
function decodeUri(text, plusIsSpace, filePath)
{
  let result = text.trim();

  for (let i = 0; i < 2 && result.charAt(0) === "%"; i++)
  {
    try
    {
      result = decodeURIComponent((plusIsSpace && i === 0) ? result.replace(/\+/g, " ") : result);
    }
    catch (e)
    {
      throw brokenData(filePath, "its URI-encoded text is malformed");
    }
  }

  return result;
}

/**
 * The text chunks of a PNG, up to the first problem in its structure: the
 * chunks before a cut-off or garbled part are still read, as draw.io does,
 * since its chunk comes before the image data.
 */
function pngTextChunks(buffer)
{
  const chunks = [];
  let pos = PNG_SIGNATURE.length;
  let problem = null;

  while (true)
  {
    if (pos + 12 > buffer.length)
    {
      problem = (pos === buffer.length) ? "it ends without an IEND chunk" : `it is cut off at byte ${pos}`;
      break;
    }

    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString("latin1", pos + 4, pos + 8);

    if (!/^[A-Za-z]{4}$/.test(type))
    {
      problem = `it has no valid chunk at byte ${pos}`;
      break;
    }

    const dataStart = pos + 8;
    const dataEnd = dataStart + length;

    if (dataEnd + 4 > buffer.length)
    {
      problem = `its ${type} chunk at byte ${pos} runs past the end of the file`;
      break;
    }

    if (type === "tEXt" || type === "zTXt" || type === "iTXt")
    {
      chunks.push({ type: type, data: buffer.subarray(dataStart, dataEnd) });
    }

    pos = dataEnd + 4;

    if (type === "IEND")
    {
      break;
    }
  }

  return { chunks: chunks, problem: problem };
}

// The keyword of a text chunk and the bytes after its NUL, or null.
function splitKeyword(data)
{
  const nul = data.indexOf(0);

  if (nul <= 0)
  {
    return null;
  }

  return { keyword: data.toString("latin1", 0, nul), rest: data.subarray(nul + 1) };
}

function pngChunkText(chunk, filePath)
{
  const split = splitKeyword(chunk.data);

  if (chunk.type === "tEXt")
  {
    return decodeUri(bytesToText(split.rest), false, filePath);
  }

  if (chunk.type === "zTXt")
  {
    // One byte for the compression method, then the compressed text.
    return decodeUri(bytesToText(inflateEither(split.rest.subarray(1), filePath)), true, filePath);
  }

  // iTXt: compression flag, compression method, language tag NUL, translated
  // keyword NUL, then UTF-8 text, compressed if the flag is 1.
  const rest = split.rest;

  if (rest.length < 2)
  {
    throw brokenData(filePath, "its iTXt chunk is cut off");
  }

  const compressed = rest[0] === 1;
  const languageEnd = rest.indexOf(0, 2);
  const translatedEnd = (languageEnd < 0) ? -1 : rest.indexOf(0, languageEnd + 1);

  if (translatedEnd < 0)
  {
    throw brokenData(filePath, "its iTXt chunk is cut off");
  }

  const body = rest.subarray(translatedEnd + 1);
  const bytes = compressed ? inflateEither(body, filePath) : body;

  return decodeUri(bytesToText(bytes), false, filePath);
}

/**
 * The diagram text in a PNG's mxfile (or mxGraphModel) text chunk: tEXt,
 * zTXt or iTXt, compressed and URI-encoded or not.
 */
export function diagramFromPng(buffer, filePath)
{
  if (buffer.length < PNG_SIGNATURE.length || !buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))
  {
    throw new Error(`${filePath} is not a PNG file: it doesn't start with the PNG signature`);
  }

  const scan = pngTextChunks(buffer);
  const chunk = scan.chunks.find(function(candidate)
  {
    const split = splitKeyword(candidate.data);

    return split != null && KEYWORDS.indexOf(split.keyword) >= 0;
  });

  if (chunk == null)
  {
    if (scan.problem != null)
    {
      throw new Error(`${filePath} is a broken PNG file: ${scan.problem}`);
    }

    throw noDiagram(filePath, "the PNG has no mxfile text chunk");
  }

  return pngChunkText(chunk, filePath);
}

function decodeXmlEntities(value, filePath)
{
  // An XML parser turns a literal tab or line break in an attribute value
  // into a space; only &#10; and its kin stay line breaks.
  const normalized = value.replace(/\r\n|[\r\n\t]/g, " ");

  try
  {
    return normalized.replace(ENTITY_RE, function(match, decimal, hex, named)
    {
      if (named != null)
      {
        return NAMED_ENTITIES[named];
      }

      return String.fromCodePoint(Number.parseInt(decimal != null ? decimal : hex, decimal != null ? 10 : 16));
    });
  }
  catch (e)
  {
    throw brokenData(filePath, "its content attribute has an invalid character reference");
  }
}

// The attributes of the root <svg> element, after the XML declaration,
// comments and a DOCTYPE, or null if the document doesn't start with one.
function svgRootAttributes(text)
{
  let pos = (text.charCodeAt(0) === 0xfeff) ? 1 : 0;

  while (true)
  {
    PROLOG_RE.lastIndex = pos;

    if (PROLOG_RE.exec(text) == null)
    {
      break;
    }

    pos = PROLOG_RE.lastIndex;
  }

  while (pos < text.length && /\s/.test(text.charAt(pos)))
  {
    pos++;
  }

  SVG_ROOT_RE.lastIndex = pos;
  const match = SVG_ROOT_RE.exec(text);

  return (match != null) ? match[1] : null;
}

function attributeValue(rawAttrs, name, filePath)
{
  let value = null;
  let pos = 0;

  while (true)
  {
    ATTR_RE.lastIndex = pos;
    const match = ATTR_RE.exec(rawAttrs);

    if (match == null)
    {
      break;
    }

    if (match[1] === name && value == null)
    {
      value = (match[2] != null) ? match[2] : match[3];
    }

    pos = ATTR_RE.lastIndex;
  }

  const rest = rawAttrs.slice(pos).trim();

  if (rest !== "" && rest !== "/")
  {
    throw new Error(`${filePath} is a broken SVG file: its <svg> element has a malformed attribute`);
  }

  return value;
}

/**
 * The diagram text in the content attribute of an SVG's root element:
 * entity-encoded XML, URI-encoded or base64 as older draw.io versions wrote.
 */
export function diagramFromSvg(text, filePath)
{
  const attrs = svgRootAttributes(text);

  if (attrs == null)
  {
    throw new Error(`${filePath} is not an SVG file: it has no <svg> root element`);
  }

  const raw = attributeValue(attrs, "content", filePath);

  if (raw == null || raw.trim() === "")
  {
    throw noDiagram(filePath, "its <svg> element has no content attribute");
  }

  let content = decodeXmlEntities(raw, filePath).trim();

  if (content.charAt(0) !== "<" && content.charAt(0) !== "%")
  {
    if (!BASE64_RE.test(content))
    {
      throw brokenData(filePath, "its content attribute is neither XML nor base64");
    }

    // Older draw.io versions wrote base64 of the escape()d XML.
    content = unescape(Buffer.from(content, "base64").toString("latin1"));
  }

  return decodeUri(content, false, filePath);
}

/**
 * The embedded diagram as the text of an <mxfile>: as it is when it holds
 * pages, a single <mxGraphModel> or compressed model (older versions) as
 * the file's one page.
 */
export function embeddedMxfile(text, filePath)
{
  const trimmed = text.trim();

  if (trimmed === "")
  {
    throw noDiagram(filePath, "its diagram data is empty");
  }

  if (/^(?:<\?xml[\s\S]*?\?>\s*)?<mxfile\b/.test(trimmed))
  {
    return trimmed;
  }

  if (/^<mxGraphModel\b/.test(trimmed) || BASE64_RE.test(trimmed))
  {
    return `<mxfile><diagram name="Page-1">${trimmed}</diagram></mxfile>`;
  }

  throw brokenData(filePath, "its embedded data is not a draw.io diagram");
}

/**
 * Reads the diagram stored in a .drawio.png (data: a Buffer) or .drawio.svg,
 * as the text of an <mxfile>. Throws an error naming the file when it is
 * broken or holds no diagram.
 */
export function readEmbeddedDiagram(data, format, filePath)
{
  const text = (format === "png") ? diagramFromPng(data, filePath) : diagramFromSvg(data.toString("utf8"), filePath);

  return embeddedMxfile(text, filePath);
}
