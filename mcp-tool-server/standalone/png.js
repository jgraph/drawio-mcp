import { inflateSync } from "node:zlib";
import crc32 from "crc-32";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_METADATA = 64 * 1024 * 1024;
const DIAGRAM_KEYS = ["mxfile", "mxGraphModel"];

function* chunksBeforeImage(png)
{
  if (!png.subarray(0, 8).equals(SIGNATURE) || png.toString("ascii", 12, 16) !== "IHDR")
  {
    throw new Error("Invalid PNG header");
  }

  for (let offset = SIGNATURE.length; offset + 12 <= png.length;)
  {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const end = offset + length + 12;

    if (end > png.length) break;

    yield { offset, type, data: png.subarray(offset + 8, end - 4), end };

    if (type === "IDAT") return;
    offset = end;
  }

  throw new Error("PNG has no complete image data chunk");
}

export function readPngDiagram(png)
{
  for (const chunk of chunksBeforeImage(png))
  {
    if (chunk.type !== "tEXt" && chunk.type !== "zTXt") continue;

    const separator = chunk.data.indexOf(0);
    if (separator <= 0 || !DIAGRAM_KEYS.includes(chunk.data.toString("ascii", 0, separator))) continue;

    if (png.readInt32BE(chunk.end - 4) !== crc32.buf(png.subarray(chunk.offset + 4, chunk.end - 4)))
    {
      throw new Error("PNG diagram metadata has an invalid checksum");
    }

    const payload = chunk.data.subarray(separator + 1);
    if (payload.length > MAX_METADATA) throw new Error("PNG diagram metadata is too large");

    if (chunk.type === "zTXt" && payload[0] !== 0)
    {
      throw new Error("Unknown PNG diagram compression method");
    }

    const bytes = chunk.type === "zTXt"
      ? inflateSync(payload.subarray(1), { maxOutputLength: MAX_METADATA })
      : payload;
    const xml = bytes.toString("utf8").trim();
    return xml.startsWith("<") ? xml : decodeURIComponent(xml);
  }

  throw new Error("PNG has no embedded draw.io diagram");
}

export function embedPngDiagram(png, xml)
{
  const data = Buffer.from("mxfile\0" + encodeURIComponent(xml), "ascii");
  if (data.length > MAX_METADATA) throw new Error("PNG diagram metadata is too large");

  for (const { offset, type } of chunksBeforeImage(png))
  {
    if (type !== "IDAT") continue;

    const chunk = Buffer.alloc(data.length + 12);
    chunk.writeUInt32BE(data.length);
    chunk.write("tEXt", 4, "ascii");
    data.copy(chunk, 8);
    chunk.writeInt32BE(crc32.buf(chunk.subarray(4, -4)), chunk.length - 4);
    return Buffer.concat([png.subarray(0, offset), chunk, png.subarray(offset)]);
  }
}
