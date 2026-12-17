import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, copyFileSync } from "node:fs";
import { deflateSync, deflateRawSync } from "node:zlib";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import pako from "pako";
import { embeddedFormat, readEmbeddedDiagram } from "../src/embedded-diagram.js";
import { assertPagePath, listPageMeta, readDiagramFile, readPageXml, writePageXml } from "../src/pages.js";

// The images draw.io exports with "Include a copy of my diagram" hold the
// diagram: a .drawio.png in a text chunk, a .drawio.svg in the content
// attribute of its root element. The page tools read it from there.

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));

const MODEL = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  '<mxCell id="a" value="Café &amp; A + B" vertex="1" parent="1"><mxGeometry width="80" height="40" as="geometry"/></mxCell>' +
  "</root></mxGraphModel>";
const MXFILE = `<mxfile><diagram id="p1" name="Only page">${MODEL}</diagram></mxfile>`;

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// The reader, like draw.io's, doesn't check CRCs, so these are left zero.
function chunk(type, data)
{
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");

  return Buffer.concat([head, data, Buffer.alloc(4)]);
}

const IHDR = chunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]));
const IDAT = chunk("IDAT", deflateSync(Buffer.from([0, 0])));
const IEND = chunk("IEND", Buffer.alloc(0));

function png(...chunks)
{
  return Buffer.concat([SIGNATURE, IHDR, ...chunks, IDAT, IEND]);
}

function text(keyword, value)
{
  return chunk("tEXt", Buffer.concat([Buffer.from(keyword + "\0", "latin1"), Buffer.from(value, "latin1")]));
}

function ztxt(keyword, compressed)
{
  return chunk("zTXt", Buffer.concat([Buffer.from(keyword + "\0\0", "latin1"), compressed]));
}

function itxt(keyword, value, compressed)
{
  const body = compressed ? deflateSync(Buffer.from(value, "utf8")) : Buffer.from(value, "utf8");

  return chunk("iTXt", Buffer.concat([Buffer.from(keyword + "\0", "latin1"),
    Buffer.from([compressed ? 1 : 0, 0]), Buffer.from("en\0\0", "latin1"), body]));
}

function fromPng(buffer)
{
  return readEmbeddedDiagram(buffer, "png", "test.drawio.png");
}

function fromSvg(svgText)
{
  return readEmbeddedDiagram(Buffer.from(svgText, "utf8"), "svg", "test.drawio.svg");
}

function svg(attrs)
{
  return `<svg xmlns="http://www.w3.org/2000/svg" width="10px" height="10px" ${attrs}><rect width="10" height="10"/></svg>`;
}

function escapeAttr(value)
{
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function copyFixture(name)
{
  const dir = mkdtempSync(join(tmpdir(), "drawio-embedded-"));
  const filePath = join(dir, name);
  copyFileSync(join(fixtures, name), filePath);

  return filePath;
}

function writeTemp(name, data)
{
  const filePath = join(mkdtempSync(join(tmpdir(), "drawio-embedded-")), name);
  writeFileSync(filePath, data);

  return filePath;
}

// A page body as draw.io compresses it: deflated, URI-encoded text in base64.
function compressed(xml)
{
  return deflateRawSync(Buffer.from(encodeURIComponent(xml), "utf8")).toString("base64");
}

test("only .drawio.png and .drawio.svg count as images with a diagram", function()
{
  assert.equal(embeddedFormat("/a/b/Diagram.drawio.png"), "png");
  assert.equal(embeddedFormat("C:\\docs\\Flow.DRAWIO.SVG"), "svg");
  assert.equal(embeddedFormat("photo.png"), null);
  assert.equal(embeddedFormat("icon.svg"), null);
  assert.equal(embeddedFormat("flow.drawio"), null);

  assert.doesNotThrow(function() { assertPagePath("a.drawio.png"); });
  assert.doesNotThrow(function() { assertPagePath("a.drawio.svg"); });
  assert.throws(function() { assertPagePath("photo.png"); }, /Only \.drawio, \.xml, \.drawio\.png and \.drawio\.svg/);
  assert.throws(function() { assertPagePath("icon.svg"); }, /Only \.drawio/);
});

test("the pages of a .drawio.png are listed and read, and the image stays unchanged", function()
{
  const filePath = copyFixture("sample.drawio.png");
  const before = readFileSync(filePath);

  assert.deepEqual(listPageMeta(readDiagramFile(filePath)).map(function(page)
  {
    return [page.index, page.id, page.name];
  }), [[0, "page-overview", "Overview"], [1, "page-details", "Details"]]);

  const overview = readPageXml(filePath, "Overview");
  assert.equal(overview.index, 0);
  assert.match(overview.xml, /^<mxGraphModel /);
  assert.match(overview.xml, /value="Client &amp; Café"/);
  assert.match(overview.xml, /value="A \+ B"/);
  assert.match(readPageXml(filePath, "1").xml, /value="50% done"/);

  assert.deepEqual(readFileSync(filePath), before);
});

test("the pages of a .drawio.svg are listed and read, compressed pages decompressed", function()
{
  const filePath = copyFixture("sample.drawio.svg");
  const before = readFileSync(filePath);

  assert.deepEqual(listPageMeta(readDiagramFile(filePath)).map(function(page) { return page.name; }), ["Overview", "Details"]);

  // The SVG stores the same diagram as the PNG, its pages compressed.
  const pngPath = copyFixture("sample.drawio.png");

  for (const page of ["0", "1"])
  {
    assert.equal(readPageXml(filePath, page).xml, readPageXml(pngPath, page).xml);
  }

  assert.match(readPageXml(filePath, "page-details").xml, /value="50% done"/);
  assert.deepEqual(readFileSync(filePath), before);
});

test("set_page refuses a .drawio.png or .drawio.svg and leaves it unchanged", function()
{
  for (const name of ["sample.drawio.png", "sample.drawio.svg"])
  {
    const filePath = copyFixture(name);
    const before = readFileSync(filePath);

    assert.throws(function()
    {
      writePageXml(filePath, "0", MODEL);
    }, /set_page can't change .*create_drawio_file/);
    assert.deepEqual(readFileSync(filePath), before);
  }
});

test("a PNG's tEXt chunk is read URI-encoded, twice encoded or plain", function()
{
  assert.equal(fromPng(png(text("mxfile", encodeURIComponent(MXFILE)))), MXFILE);
  assert.equal(fromPng(png(text("mxfile", encodeURIComponent(encodeURIComponent(MXFILE))))), MXFILE);
  assert.equal(fromPng(png(text("mxfile", Buffer.from(MXFILE, "utf8").toString("latin1")))), MXFILE);
});

test("a PNG's zTXt chunk is read as zlib or raw deflate, with Java's + for a space", function()
{
  const encoded = encodeURIComponent(MXFILE);

  assert.equal(fromPng(png(ztxt("mxfile", deflateSync(encoded)))), MXFILE);
  assert.equal(fromPng(png(ztxt("mxfile", deflateRawSync(encoded)))), MXFILE);
  // java.net.URLEncoder writes a space as + and a + as %2B.
  const java = encoded.replace(/%20/g, "+");
  assert.equal(fromPng(png(ztxt("mxGraphModel", deflateSync(java)))), MXFILE);
});

test("a PNG's iTXt chunk is read compressed or not", function()
{
  assert.equal(fromPng(png(itxt("mxfile", MXFILE, false))), MXFILE);
  assert.equal(fromPng(png(itxt("mxfile", encodeURIComponent(MXFILE), true))), MXFILE);
});

test("a text chunk after the image data and other text chunks before it are found", function()
{
  const buffer = Buffer.concat([SIGNATURE, IHDR, text("Software", "draw.io"), IDAT,
    text("mxfile", encodeURIComponent(MXFILE)), IEND]);

  assert.equal(fromPng(buffer), MXFILE);
});

test("an old mxGraphModel chunk becomes the file's one page", function()
{
  const plain = fromPng(png(text("mxGraphModel", encodeURIComponent(MODEL))));
  assert.deepEqual(listPageMeta(plain).map(function(page) { return page.name; }), ["Page-1"]);

  const blob = Buffer.from(pako.deflateRaw(encodeURIComponent(MODEL))).toString("base64");
  const compressed = fromPng(png(text("mxGraphModel", blob)));
  assert.equal(listPageMeta(compressed).length, 1);
});

test("an SVG's content attribute is read entity-encoded, URI-encoded or as old base64", function()
{
  assert.equal(fromSvg(svg(`content="${escapeAttr(MXFILE)}"`)), MXFILE);
  assert.equal(fromSvg(svg(`content='${escapeAttr(MXFILE)}'`)), MXFILE);
  assert.equal(fromSvg(svg(`content="${encodeURIComponent(MXFILE)}"`)), MXFILE);
  // draw.io reads base64 content as unescape(atob(content)).
  const base64 = Buffer.from(escape(MXFILE), "latin1").toString("base64");
  assert.equal(fromSvg(svg(`content="${base64}"`)), MXFILE);
});

test("the content attribute is taken from the root element only, after the prolog", function()
{
  const prolog = '<?xml version="1.0" encoding="UTF-8"?>\n<!-- <svg content="no"> -->\n' +
    '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n';
  // A title with a > and another attribute ending in "content" come first.
  const root = svg(`data-title="a > b" data-content="no" content="${escapeAttr(MXFILE)}"`);

  assert.equal(fromSvg("\ufeff" + prolog + root), MXFILE);
  assert.throws(function()
  {
    fromSvg(svg('data-content="x"').replace("<rect", `<g content="${escapeAttr(MXFILE)}"/><rect`));
  }, /No draw\.io diagram/);
});

test("a DOCTYPE with an internal subset is skipped, and a long unclosed one is refused quickly", function()
{
  const subset = '<!DOCTYPE svg [ <!ENTITY title "A > B"> ]>\n';

  assert.equal(fromSvg(subset + svg(`content="${escapeAttr(MXFILE)}"`)), MXFILE);

  const started = Date.now();
  assert.throws(function() { fromSvg("<!DOCTYPE svg " + "[]".repeat(28) + '"'); }, /is not an SVG file/);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test("a malformed attribute of the <svg> element is refused, quickly also when it is long", function()
{
  assert.throws(function() { fromSvg(svg(`width content="${escapeAttr(MXFILE)}"`)); },
    /test\.drawio\.svg is a broken SVG file: its <svg> element has a malformed attribute/);
  assert.equal(fromSvg(`<svg content="${escapeAttr(MXFILE)}"/>`), MXFILE);

  const started = Date.now();
  assert.throws(function() { fromSvg("<svg " + "a".repeat(30000) + ' content="x">'); }, /has a malformed attribute/);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test("a cut-off or malformed diagram in an image is refused, naming the file and the page", function()
{
  const cut = writeTemp("cut.drawio.png", png(text("mxfile", encodeURIComponent(MXFILE.slice(0, MXFILE.indexOf('<mxCell id="a"'))))));
  assert.throws(function() { readDiagramFile(cut); },
    /The draw\.io diagram in .*cut\.drawio\.png can't be read: it is not well-formed: <root> is never closed at line 1/);

  const empty = writeTemp("empty.drawio.png", png(text("mxfile", "<mxfile></mxfile>")));
  assert.throws(function() { readDiagramFile(empty); }, /empty\.drawio\.png can't be read: its <mxfile> holds no pages/);

  const pages = '<diagram id="a" name="Broken">' + compressed("<mxGraphModel><root>") + "</diagram>" +
    '<diagram id="b" name="Text">' + compressed("hello") + "</diagram>" +
    '<diagram id="c" name="Junk">bm90IGRlZmxhdGU=</diagram>' +
    `<diagram id="d" name="Fine">${compressed(MODEL)}</diagram>`;
  const svgPath = writeTemp("pages.drawio.svg", svg(`content="${escapeAttr(`<mxfile>${pages}</mxfile>`)}"`));

  assert.deepEqual(listPageMeta(readDiagramFile(svgPath)).map(function(page) { return page.name; }), ["Broken", "Text", "Junk", "Fine"]);
  assert.throws(function() { readPageXml(svgPath, "Broken"); },
    /pages\.drawio\.svg can't be read: its page 0 \("Broken"\) is not well-formed: <root> is never closed/);
  assert.throws(function() { readPageXml(svgPath, "Text"); }, /its page 1 \("Text"\) holds no <mxGraphModel>/);
  assert.throws(function() { readPageXml(svgPath, "Junk"); }, /its page 2 \("Junk"\) holds compressed data that can't be read/);
  assert.equal(readPageXml(svgPath, "Fine").xml, MODEL);

  // A .drawio file is read as before, as draw.io opens it to show it.
  const drawioPath = writeTemp("pages.drawio", `<mxfile>${pages}</mxfile>`);
  assert.equal(readPageXml(drawioPath, "Broken").xml, "<mxGraphModel><root>");
});

test("a line break written in the attribute is a space, &#10; a line break", function()
{
  const content = escapeAttr("<mxfile>\n<diagram name=\"A\">" + MODEL + "</diagram></mxfile>").replace("\n", "&#10;");

  assert.match(fromSvg(svg(`content="${content}"`)), /^<mxfile>\n<diagram/);
  assert.match(fromSvg(svg(`content="${content.replace("&#10;", "\n")}"`)), /^<mxfile> <diagram/);
});

test("a broken file says so, naming it", function()
{
  assert.throws(function() { readDiagramFile(copyFixture("broken.drawio.png")); },
    /broken\.drawio\.png is a broken PNG file: its tEXt chunk at byte 33 runs past the end of the file/);
  assert.throws(function() { readDiagramFile(copyFixture("broken.drawio.svg")); },
    /The draw\.io diagram in .*broken\.drawio\.svg can't be read: its URI-encoded text is malformed/);

  const notPng = join(mkdtempSync(join(tmpdir(), "drawio-embedded-")), "renamed.drawio.png");
  writeFileSync(notPng, MXFILE, "utf8");
  assert.throws(function() { readDiagramFile(notPng); }, /renamed\.drawio\.png is not a PNG file/);

  assert.throws(function() { fromSvg("<html><body><svg content=\"x\"/></body></html>"); }, /is not an SVG file: it has no <svg> root element/);
  assert.throws(function() { fromPng(png(ztxt("mxfile", Buffer.from("not deflate data")))); },
    /can't be read: its compressed text chunk doesn't inflate/);
  assert.throws(function() { fromPng(png(ztxt("mxfile", deflateSync(encodeURIComponent(MXFILE)).subarray(0, 30)))); },
    /can't be read: its compressed text chunk doesn't inflate \(compressed data is cut off\)/);
  assert.throws(function() { fromPng(png(text("mxfile", "hello world, no diagram"))); }, /can't be read: its embedded data is not a draw\.io diagram/);
  assert.throws(function() { fromSvg(svg('content="&#x110000;"')); }, /invalid character reference/);
  assert.throws(function() { fromSvg(svg('content="hello world!"')); }, /neither XML nor base64/);
});

test("a file without diagram data says how to export one", function()
{
  assert.throws(function() { readDiagramFile(copyFixture("no-diagram.drawio.png")); },
    /No draw\.io diagram in .*no-diagram\.drawio\.png: the PNG has no mxfile text chunk\. .*"Include a copy of my diagram"/);
  assert.throws(function() { readDiagramFile(copyFixture("no-diagram.drawio.svg")); },
    /No draw\.io diagram in .*no-diagram\.drawio\.svg: its <svg> element has no content attribute/);
  assert.throws(function() { fromPng(png(text("Software", "an image editor"))); }, /No draw\.io diagram/);
  assert.throws(function() { fromPng(png(text("mxfile", ""))); }, /No draw\.io diagram in test\.drawio\.png: its diagram data is empty/);
});

test("a deflate bomb in a text chunk stops at the 64 MB cap", function()
{
  const bomb = deflateSync(Buffer.alloc(65 * 1024 * 1024, 0x25));

  assert.throws(function() { fromPng(png(ztxt("mxfile", bomb))); }, /exceeds the 67108864 byte limit/);
});
