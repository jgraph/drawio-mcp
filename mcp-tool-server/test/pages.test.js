import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import pako from "pako";
import {
  assertPagePath,
  parseDiagrams,
  listPageMeta,
  decompressDiagram,
  findPage,
  readPageXml,
  writePageXml,
  assertNewFilePath,
  toDrawioFile,
  createDiagramFile,
} from "../src/pages.js";

const PAGE1_XML = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>';
const PAGE2_XML = '<mxGraphModel><root><mxCell id="0"/><mxCell id="2" parent="0" value="two"/></root></mxGraphModel>';

function compress(xml)
{
  return Buffer.from(pako.deflateRaw(encodeURIComponent(xml))).toString("base64");
}

function makeFile(name, content)
{
  const dir = mkdtempSync(join(tmpdir(), "drawio-pages-"));
  const filePath = join(dir, name);
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

const MIXED_FILE =
  '<mxfile host="app.diagrams.net" modified="2026-01-01T00:00:00.000Z">' +
  `<diagram id="id-one" name="First">${PAGE1_XML}</diagram>` +
  `<diagram id="id-two" name="2">${compress(PAGE2_XML)}</diagram>` +
  '<diagram id="id-three" name="Empty"/>' +
  "</mxfile>";

test("listPageMeta returns index, id, name, size for every page", function ()
{
  const meta = listPageMeta(MIXED_FILE);

  assert.equal(meta.length, 3);
  assert.deepEqual(meta.map(function (m) { return m.id; }), ["id-one", "id-two", "id-three"]);
  assert.deepEqual(meta.map(function (m) { return m.name; }), ["First", "2", "Empty"]);
  assert.equal(meta[0].approxSizeBytes, Buffer.byteLength(PAGE1_XML, "utf8"));
  assert.equal(meta[2].approxSizeBytes, 0);
});

test("readPageXml resolves by index, name, and id", function ()
{
  const filePath = makeFile("mixed.drawio", MIXED_FILE);

  assert.equal(readPageXml(filePath, "0").xml, PAGE1_XML);
  assert.equal(readPageXml(filePath, "First").xml, PAGE1_XML);
  assert.equal(readPageXml(filePath, "id-one").xml, PAGE1_XML);
});

test("readPageXml decompresses a compressed page", function ()
{
  const filePath = makeFile("mixed.drawio", MIXED_FILE);

  assert.equal(readPageXml(filePath, "1").xml, PAGE2_XML);
});

test("a page with a numeric name is reachable via its id", function ()
{
  const filePath = makeFile("mixed.drawio", MIXED_FILE);

  // "2" is parsed as an index (the Empty page), but id still works.
  assert.equal(readPageXml(filePath, "2").xml, "");
  assert.equal(readPageXml(filePath, "id-two").xml, PAGE2_XML);
});

test("findPage errors on out-of-range index, unknown name, duplicate names", function ()
{
  const diagrams = parseDiagrams(MIXED_FILE);

  assert.throws(function () { findPage(diagrams, "3"); }, /out of range/);
  assert.throws(function () { findPage(diagrams, "Nope"); }, /No page with name or id/);

  const dupes = parseDiagrams(
    '<mxfile><diagram id="a" name="Same"/><diagram id="b" name="Same"/></mxfile>');
  assert.throws(function () { findPage(dupes, "Same"); }, /Multiple pages named "Same".*indices: 0, 1/);
});

test("writePageXml replaces one page and leaves the rest byte-identical", function ()
{
  const filePath = makeFile("mixed.drawio", MIXED_FILE);
  const newXml = '<mxGraphModel><root><mxCell id="0"/><mxCell id="9" parent="0"/></root></mxGraphModel>';

  const result = writePageXml(filePath, "First", newXml);
  assert.equal(result.compressed, false);

  const text = readFileSync(filePath, "utf8");
  assert.equal(text, MIXED_FILE.replace(PAGE1_XML, newXml));
  assert.equal(readPageXml(filePath, "id-two").xml, PAGE2_XML);
});

test("writePageXml keeps a compressed page compressed", function ()
{
  const filePath = makeFile("mixed.drawio", MIXED_FILE);
  const newXml = '<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>';

  const result = writePageXml(filePath, "id-two", newXml);
  assert.equal(result.compressed, true);

  const page = parseDiagrams(readFileSync(filePath, "utf8"))[1];
  assert.ok(!page.body.startsWith("<"), "body should still be compressed");
  assert.equal(readPageXml(filePath, "id-two").xml, newXml);
});

test("writePageXml handles self-closing <diagram/> pages without corrupting the file", function ()
{
  const filePath = makeFile("mixed.drawio", MIXED_FILE);
  const newXml = '<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>';

  writePageXml(filePath, "Empty", newXml);

  const meta = listPageMeta(readFileSync(filePath, "utf8"));
  assert.equal(meta.length, 3);
  assert.equal(readPageXml(filePath, "Empty").xml, newXml);
  assert.equal(readPageXml(filePath, "First").xml, PAGE1_XML);
});

test("writePageXml rejects content that is not a single mxGraphModel", function ()
{
  const filePath = makeFile("mixed.drawio", MIXED_FILE);

  assert.throws(function ()
  {
    writePageXml(filePath, "First", "<mxfile><diagram>x</diagram></mxfile>");
  }, /must be plain <mxGraphModel> XML/);
});

test("writePageXml rejects content containing <diagram> tags (structure injection)", function ()
{
  const filePath = makeFile("mixed.drawio", MIXED_FILE);
  const injection = `${PAGE1_XML}</diagram><diagram name="evil">payload`;

  assert.throws(function ()
  {
    writePageXml(filePath, "First", injection);
  }, /must not contain <diagram> tags/);

  assert.equal(readFileSync(filePath, "utf8"), MIXED_FILE);
});

test("writePageXml writes nothing for content that isn't well-formed XML", function ()
{
  const filePath = makeFile("mixed.drawio", MIXED_FILE);
  const model = function (value)
  {
    return `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" value="${value}"/></root></mxGraphModel>`;
  };

  for (const content of [model("R&D"), model("a&nbsp;b"), model("<b>API</b>"), model("ok").slice(0, -20),
    `${model("ok")}</content>`])
  {
    assert.throws(function ()
    {
      writePageXml(filePath, "First", content);
    }, /set_page content is not well-formed/, content);
  }

  assert.equal(readFileSync(filePath, "utf8"), MIXED_FILE);
});

test("a page is found by its name as XML reads it", function ()
{
  const file = `<mxfile><diagram id="p1" name="R&amp;D &quot;v2&quot; &#x2192; &amp;lt;">${PAGE1_XML}</diagram>` +
    `<diagram id='p2' name='Plan "B"'>${PAGE2_XML}</diagram></mxfile>`;
  const filePath = makeFile("entities.drawio", file);

  assert.deepEqual(listPageMeta(file).map(function (m) { return [m.id, m.name]; }),
    [["p1", 'R&D "v2" \u2192 &lt;'], ["p2", 'Plan "B"']]);
  assert.equal(readPageXml(filePath, 'R&D "v2" \u2192 &lt;').index, 0);
  assert.equal(readPageXml(filePath, 'Plan "B"').index, 1);
  assert.equal(readPageXml(filePath, "p2").xml, PAGE2_XML);

  writePageXml(filePath, 'Plan "B"', PAGE1_XML);

  // The opening tags keep their bytes
  assert.equal(readFileSync(filePath, "utf8"), file.replace(PAGE2_XML, PAGE1_XML));
});

test("assertPagePath only allows .drawio, .xml and the images draw.io stores a diagram in", function ()
{
  assertPagePath("/tmp/a.drawio");
  assertPagePath("/tmp/b.XML");
  assertPagePath("/tmp/c.drawio.png");
  assertPagePath("/tmp/d.drawio.svg");
  assert.throws(function () { assertPagePath("/etc/passwd"); }, /Only .drawio, .xml, .drawio.png and .drawio.svg/);
  assert.throws(function () { assertPagePath("notes.txt"); }, /Only .drawio, .xml/);
  assert.throws(function () { assertPagePath("photo.png"); }, /Only .drawio, .xml/);
});

test("decompressDiagram enforces the inflated size cap", function ()
{
  const big = `<mxGraphModel>${"x".repeat(4096)}</mxGraphModel>`;

  assert.equal(decompressDiagram(compress(big)), big);
  assert.throws(function () { decompressDiagram(compress(big), 1024); }, /exceeds the 1024 byte limit/);
});

test("a compressed page that is cut off is an error, not half a diagram", function ()
{
  const whole = Buffer.from(compress(PAGE1_XML), "base64");

  for (const length of [1, 30, whole.length - 1])
  {
    assert.throws(function () { decompressDiagram(whole.subarray(0, length).toString("base64")); },
      /Failed to decompress page content: compressed data is cut off/, length + " bytes");
  }
});

test("decompressDiagram reports invalid data as a clean error", function ()
{
  assert.throws(function () { decompressDiagram("not-base64-deflate!!"); }, /Failed to decompress/);
});

test("toDrawioFile saves a single mxGraphModel as one uncompressed page", function ()
{
  const text = toDrawioFile("\n" + PAGE1_XML + "\n");
  const diagrams = parseDiagrams(text);

  assert.ok(text.startsWith("<mxfile>"));
  assert.equal(diagrams.length, 1);
  assert.equal(diagrams[0].attrs.name, "Page-1");
  assert.match(diagrams[0].attrs.id, /^[A-Za-z0-9_-]{20}$/);
  assert.equal(decompressDiagram(diagrams[0].body), PAGE1_XML);
});

test("toDrawioFile keeps an mxfile with its pages, uncompressed, and drops an XML declaration", function ()
{
  // The compressed second page is saved as plain XML, as the docs promise.
  assert.equal(toDrawioFile('<?xml version="1.0" encoding="UTF-8"?>\n' + MIXED_FILE),
    MIXED_FILE.replace(compress(PAGE2_XML), PAGE2_XML) + "\n");
});

test("toDrawioFile rejects XML that draw.io can't open", function ()
{
  // Mismatched inner tags behind a correct outer element.
  assert.throws(function ()
  {
    toDrawioFile('<mxGraphModel><root><mxCell id="0"><mxCell id="1" parent="0"/></root></mxGraphModel>');
  }, /not well-formed: <\/root> closes <mxCell>/);
  assert.throws(function ()
  {
    toDrawioFile('<mxfile><diagram id="p" name="x"><mxGraphModel><root></mxGraphModel></diagram></mxfile>');
  }, /not well-formed/);
  // Two diagrams in what should be one.
  assert.throws(function () { toDrawioFile(PAGE1_XML + PAGE2_XML); }, /not well-formed/);
  // A page of text, and a compressed page that holds no diagram.
  assert.throws(function ()
  {
    toDrawioFile('<mxfile><diagram id="p" name="x">hello world</diagram></mxfile>');
  }, /page 0 \("x"\)/);
  assert.throws(function ()
  {
    toDrawioFile(`<mxfile><diagram id="p" name="x">${compress("hello world")}</diagram></mxfile>`);
  }, /page 0 \("x"\) holds no <mxGraphModel>/);
});

test("createDiagramFile writes no file for XML that draw.io can't open", function ()
{
  const dir = mkdtempSync(join(tmpdir(), "drawio-create-"));

  assert.throws(function ()
  {
    createDiagramFile(join(dir, "broken.drawio"), '<mxGraphModel><root><mxCell id="0"></root></mxGraphModel>');
  }, /not well-formed/);
  assert.equal(existsSync(join(dir, "broken.drawio")), false);
});

test("a page name with > in it is listed, read and changed like any other", function ()
{
  // Valid XML: only < and & must be escaped in an attribute value.
  const file = `<mxfile><diagram id="p1" name="A > B">${PAGE1_XML}</diagram>` +
    `<diagram id="p2" name="C">${compress(PAGE2_XML)}</diagram></mxfile>`;
  const filePath = makeFile("arrow.drawio", file);

  assert.deepEqual(listPageMeta(file).map(function (m) { return [m.id, m.name, m.approxSizeBytes]; }),
    [["p1", "A > B", Buffer.byteLength(PAGE1_XML, "utf8")], ["p2", "C", compress(PAGE2_XML).length]]);
  assert.equal(readPageXml(filePath, "A > B").xml, PAGE1_XML);

  writePageXml(filePath, "A > B", PAGE2_XML);

  assert.equal(readFileSync(filePath, "utf8"), file.replace(PAGE1_XML, PAGE2_XML));
});

test("toDrawioFile rejects content that is no diagram", function ()
{
  assert.throws(function () { toDrawioFile("flowchart TD\n  A --> B"); }, /must be draw\.io XML/);
  assert.throws(function () { toDrawioFile("<mxGraphModel><root>"); }, /must be draw\.io XML/);
  assert.throws(function () { toDrawioFile("<mxfile></mxfile>"); }, /without <diagram> pages/);
  assert.throws(function ()
  {
    toDrawioFile('<mxGraphModel><root></root></mxGraphModel></diagram><diagram name="x"><mxGraphModel></mxGraphModel>');
  }, /must not contain <diagram> tags/);
});

test("createDiagramFile writes a new file the page tools read", function ()
{
  const dir = mkdtempSync(join(tmpdir(), "drawio-create-"));
  const filePath = join(dir, "new.drawio");
  const created = createDiagramFile(filePath, PAGE1_XML);

  assert.deepEqual(created, { path: filePath, pages: 1 });
  assert.equal(readPageXml(filePath, "0").xml, PAGE1_XML);
  assert.equal(readPageXml(filePath, "Page-1").xml, PAGE1_XML);
});

test("createDiagramFile never replaces a file", function ()
{
  const filePath = makeFile("taken.drawio", MIXED_FILE);

  assert.throws(function () { createDiagramFile(filePath, PAGE1_XML); }, /File already exists/);
  assert.equal(readFileSync(filePath, "utf8"), MIXED_FILE);
});

test("a write that fails part-way leaves no file that blocks the retry",
  { skip: process.platform === "win32" && "ulimit is POSIX" }, function ()
{
  const dir = mkdtempSync(join(tmpdir(), "drawio-create-"));
  const filePath = join(dir, "big.drawio");
  const cells = Array.from({ length: 200 }, function (_, i)
  {
    return `<mxCell id="c${i}" value="Box ${i}" vertex="1" parent="1">` +
      '<mxGeometry x="0" y="0" width="80" height="40" as="geometry"/></mxCell>';
  }).join("");
  const big = `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel>`;
  const script = `import { createDiagramFile } from ${JSON.stringify(new URL("../src/pages.js", import.meta.url).href)};\n` +
    `try { createDiagramFile(process.argv[1], ${JSON.stringify(big)}); console.log("written"); }\n` +
    "catch (e) { console.log(e.code); }";

  // A real partial write: the child may write no file over 4 KB (ulimit -f
  // counts 1024-byte blocks), so the ~24 KB diagram fails with EFBIG after
  // its first 4 KB, as on a full disk or a quota.
  const child = spawnSync("/bin/sh", ["-c", 'ulimit -f 4; exec "$0" --input-type=module -e "$1" "$2"',
    process.execPath, script, filePath], { encoding: "utf8" });

  assert.equal(child.stdout.trim(), "EFBIG", child.stderr);
  // Neither the file nor a temporary one is left, so the retry can write it.
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(createDiagramFile(filePath, big), { path: filePath, pages: 1 });
  assert.equal(readPageXml(filePath, "0").xml, big);
  assert.deepEqual(readdirSync(dir), ["big.drawio"]);
});

test("without hard links the file is still written whole, and never in place of one", function ()
{
  const dir = mkdtempSync(join(tmpdir(), "drawio-create-"));

  // As on exFAT or a network share that has no hard links.
  mock.method(fs, "linkSync", function ()
  {
    throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM", syscall: "link" });
  });
  syncBuiltinESMExports();

  try
  {
    assert.deepEqual(createDiagramFile(join(dir, "a.drawio"), PAGE1_XML), { path: join(dir, "a.drawio"), pages: 1 });
    assert.equal(readPageXml(join(dir, "a.drawio"), "0").xml, PAGE1_XML);
    assert.equal(fs.linkSync.mock.callCount(), 1);

    writeFileSync(join(dir, "b.drawio"), "keep me", "utf8");
    assert.throws(function () { createDiagramFile(join(dir, "b.drawio"), PAGE1_XML); }, /File already exists/);
    assert.equal(readFileSync(join(dir, "b.drawio"), "utf8"), "keep me");
    // No temporary file is left either way.
    assert.deepEqual(readdirSync(dir).sort(), ["a.drawio", "b.drawio"]);
  }
  finally
  {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("createDiagramFile needs a .drawio path in a folder that exists", function ()
{
  const dir = mkdtempSync(join(tmpdir(), "drawio-create-"));

  assert.throws(function () { createDiagramFile(join(dir, "pom.xml"), PAGE1_XML); }, /must end in \.drawio/);
  assert.throws(function () { createDiagramFile(join(dir, "missing", "a.drawio"), PAGE1_XML); }, /Folder not found/);
  assert.equal(existsSync(join(dir, "pom.xml")), false);
  assert.equal(existsSync(join(dir, "missing")), false);
  assert.doesNotThrow(function () { assertNewFilePath("Diagram.DRAWIO"); });
});
