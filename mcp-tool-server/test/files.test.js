import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, realpathSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import pako from "pako";

// Runs the real server over stdio and checks create_drawio_file: it saves
// what open_drawio_xml would open, the same XML through the same passes, as a
// new local .drawio file that the page tools then read and change.

const server = fileURLToPath(new URL("../src/index.js", import.meta.url));

// realpath: on macOS the temp folder is a symlink, and the server reports
// the path it resolved from its working folder.
const folder = realpathSync(mkdtempSync(join(tmpdir(), "drawio-files-test-")));

const xml = '<mxGraphModel adaptiveColors="auto"><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  '<mxCell id="a" value="Start" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="b" value="End" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="200" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="e" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="a" target="b"/>' +
  "</root></mxGraphModel>";

async function startServer(env)
{
  const client = new Client({ name: "files-test", version: "0.0.0" });

  await client.connect(new StdioClientTransport(
  {
    command: process.execPath,
    args: [server],
    cwd: folder,
    env: Object.assign({ PATH: process.env.PATH, HOME: process.env.HOME || tmpdir(), DRAWIO_BROWSER: "off" }, env),
    stderr: "ignore",
  }));

  return client;
}

let client;

before(async function()
{
  client = await startServer({});
});

after(async function()
{
  await client.close();
  rmSync(folder, { recursive: true, force: true });
});

async function call(name, args)
{
  const result = await client.callTool({ name: name, arguments: args });

  return { isError: result.isError === true, text: result.content[0].text };
}

test("create_drawio_file is listed with the page tools and open_drawio_xml's options", async function()
{
  const { tools } = await client.listTools();
  const names = tools.map(function(tool) { return tool.name; });
  const create = tools.find(function(tool) { return tool.name === "create_drawio_file"; });
  const open = tools.find(function(tool) { return tool.name === "open_drawio_xml"; });

  assert.equal(names.indexOf("create_drawio_file") + 1, names.indexOf("list_pages"));
  assert.deepEqual(create.inputSchema.required, ["path", "content"]);

  for (const key of ["postLayout", "direction", "routing"])
  {
    assert.deepEqual(create.inputSchema.properties[key], open.inputSchema.properties[key], key);
  }
});

test("create_drawio_file saves the diagram as a new .drawio file, relative to the working folder", async function()
{
  const result = await call("create_drawio_file", { path: "flow.drawio", content: xml });
  const filePath = join(folder, "flow.drawio");

  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /^Created .*flow\.drawio \(1 page\)\./);
  assert.ok(result.text.includes(filePath), result.text);
  assert.match(result.text, /Give the user the path/);
  assert.doesNotMatch(result.text, /https:\/\//);

  const text = readFileSync(filePath, "utf8");

  assert.match(text, /^<mxfile>\n  <diagram id="[^"]{20}" name="Page-1">\n    <mxGraphModel /);

  // The pages tools read it back, with the passes applied: the edge written
  // without a geometry got one.
  const pages = JSON.parse((await call("list_pages", { path: filePath })).text);

  assert.equal(pages.length, 1);
  assert.equal(pages[0].name, "Page-1");

  const page = await call("get_page", { path: filePath, page: "0" });

  assert.equal(page.isError, false, page.text);
  assert.match(page.text, /^<mxGraphModel adaptiveColors="auto">/);
  assert.match(page.text, /<mxCell id="e"[^>]*>\s*<mxGeometry relative="1" as="geometry"/);
});

test("create_drawio_file repairs the XML and applies the options leaked into it", async function()
{
  // A box in the edge's way, so that libavoid has a detour to route.
  const obstacle = xml.replace('y="200"', 'y="360"').replace("</root>",
    '<mxCell id="c" value="Between" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
    '<mxGeometry x="40" y="200" width="120" height="60" as="geometry"/></mxCell></root>');
  const leaked = obstacle + "</content>\n<parameter name=\"routing\">libavoid";
  const result = await call("create_drawio_file", { path: join(folder, "leaked.drawio"), content: leaked });

  assert.equal(result.isError, false, result.text);

  const text = readFileSync(join(folder, "leaked.drawio"), "utf8");

  assert.doesNotMatch(text, /<\/content>|parameter/);
  assert.match(text, /<\/mxGraphModel>\n  <\/diagram>\n<\/mxfile>\n$/);
  // libavoid ran: the edge detours around the box.
  assert.match(text, /<mxCell id="e"[^>]*libavoidRouting=1;/);
  assert.match(text, /<mxCell id="e"[\s\S]*?<Array as="points">/);
});

test("create_drawio_file keeps the pages of an mxfile", async function()
{
  const file = '<mxfile><diagram id="p1" name="Overview">' + xml + "</diagram>" +
    '<diagram id="p2" name="Detail">' + xml.replace("Start", "Detail") + "</diagram></mxfile>";
  const result = await call("create_drawio_file", { path: join(folder, "pages.drawio"), content: file });

  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /\(2 pages\)\./);

  const pages = JSON.parse((await call("list_pages", { path: join(folder, "pages.drawio") })).text);

  assert.deepEqual(pages.map(function(page) { return page.name; }), ["Overview", "Detail"]);
  assert.match((await call("get_page", { path: join(folder, "pages.drawio"), page: "Detail" })).text, /value="Detail"/);
});

test("create_drawio_file never replaces a file", async function()
{
  const filePath = join(folder, "taken.drawio");

  writeFileSync(filePath, "keep me", "utf8");

  const result = await call("create_drawio_file", { path: filePath, content: xml });

  assert.equal(result.isError, true);
  assert.match(result.text, /File already exists: .*taken\.drawio\. Choose another path, or change its pages with get_page and set_page\./);
  assert.equal(readFileSync(filePath, "utf8"), "keep me");
});

test("create_drawio_file writes only .drawio files into folders that exist", async function()
{
  const xmlPath = await call("create_drawio_file", { path: join(folder, "pom.xml"), content: xml });
  const missing = await call("create_drawio_file", { path: join(folder, "docs", "a.drawio"), content: xml });

  assert.equal(xmlPath.isError, true);
  assert.match(xmlPath.text, /must end in \.drawio/);
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Folder not found/);
  assert.equal(existsSync(join(folder, "pom.xml")), false);
  assert.equal(existsSync(join(folder, "docs")), false);
});

test("create_drawio_file rejects content that is no draw.io XML", async function()
{
  const mermaid = await call("create_drawio_file", { path: join(folder, "m.drawio"), content: "flowchart TD\n  A --> B" });
  const missing = await call("create_drawio_file", { path: join(folder, "n.drawio") });

  assert.equal(mermaid.isError, true);
  assert.match(mermaid.text, /must be draw\.io XML/);
  assert.equal(missing.isError, true);
  assert.match(missing.text, /content parameter/);
  assert.equal(existsSync(join(folder, "m.drawio")), false);
  assert.equal(existsSync(join(folder, "n.drawio")), false);
});

test("create_drawio_file writes no file for XML that draw.io can't open", async function()
{
  // The outer tags are right, but the first cell is never closed: no repair
  // fixes that, and the normalizer leaves a page it can't parse as it was.
  const broken = xml.replace("</mxCell>", "");
  const result = await call("create_drawio_file", { path: join(folder, "broken.drawio"), content: broken });

  assert.equal(result.isError, true, result.text);
  assert.match(result.text, /not well-formed: <\/root> closes <mxCell>/);
  assert.equal(existsSync(join(folder, "broken.drawio")), false);

  // The path is still free for the corrected diagram.
  assert.equal((await call("create_drawio_file", { path: join(folder, "broken.drawio"), content: xml })).isError, false);
});

test("a page name with > in it is listed and read back", async function()
{
  const file = '<mxfile><diagram id="p1" name="A > B">' + xml + "</diagram></mxfile>";
  const filePath = join(folder, "arrow.drawio");
  const result = await call("create_drawio_file", { path: filePath, content: file });

  assert.equal(result.isError, false, result.text);

  const pages = JSON.parse((await call("list_pages", { path: filePath })).text);
  const page = await call("get_page", { path: filePath, page: "A > B" });

  assert.deepEqual(pages.map(function(p) { return p.name; }), ["A > B"]);
  assert.equal(page.isError, false, page.text);
  assert.match(page.text, /^<mxGraphModel adaptiveColors="auto">/);
});

test("compressed pages are saved uncompressed, with icons and repairs applied", async function()
{
  const icon = xml.replace('value="Start" style="rounded=1;whiteSpace=wrap;html=1;"', 'value="Start" style="icon=aws lambda;"');
  const compressed = Buffer.from(pako.deflateRaw(encodeURIComponent(icon))).toString("base64");
  const file = '<mxfile><diagram id="p1" name="Compressed">' + compressed + "</diagram></mxfile>";
  const filePath = join(folder, "compressed.drawio");
  const result = await call("create_drawio_file", { path: filePath, content: file });

  assert.equal(result.isError, false, result.text);

  const text = readFileSync(filePath, "utf8");

  assert.match(text, /<diagram id="p1" name="Compressed"><mxGraphModel adaptiveColors="auto">/);
  // The icon name became the official icon, and the edge got its geometry.
  assert.match(text, /<mxCell id="a" value="Start" style="[^"]*resIcon=mxgraph\.aws4\.lambda;/);
  assert.match(text, /<mxCell id="e"[^>]*>\s*<mxGeometry relative="1" as="geometry"/);
});

test("an icon name that matches nothing is noted as saved, not opened", async function()
{
  const icon = xml.replace('style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
    '<mxGeometry x="40" y="40"', 'style="icon=nosuchcloud thing;" vertex="1" parent="1"><mxGeometry x="40" y="40"');
  const result = await call("create_drawio_file", { path: join(folder, "icon.drawio"), content: icon });

  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /icon=nosuchcloud thing \(cell a\) matched no icon.*It is saved as a plain rectangle\./);
});

test("a layout that can't run writes no file", async function()
{
  const noElk = await startServer({ DRAWIO_ELK_URL: join(folder, "no-such-elk.js") });

  try
  {
    const result = await noElk.callTool({ name: "create_drawio_file",
      arguments: { path: join(folder, "elk.drawio"), content: xml, postLayout: "elk" } });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /ELK layout pass could not run .*no file was written/);
    assert.equal(existsSync(join(folder, "elk.drawio")), false);
  }
  finally
  {
    await noElk.close();
  }
});

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));

test("list_pages and get_page read the diagram in a .drawio.png and a .drawio.svg", async function()
{
  for (const name of ["sample.drawio.png", "sample.drawio.svg"])
  {
    copyFileSync(join(fixtures, name), join(folder, name));
    const before = readFileSync(join(folder, name));

    const list = await call("list_pages", { path: name });
    assert.equal(list.isError, false, list.text);
    assert.deepEqual(JSON.parse(list.text).map(function(p) { return [p.index, p.id, p.name]; }),
      [[0, "page-overview", "Overview"], [1, "page-details", "Details"]]);

    const overview = await call("get_page", { path: name, page: "0" });
    assert.equal(overview.isError, false, overview.text);
    assert.match(overview.text, /^<mxGraphModel [^>]*>[\s\S]*value="Client &amp; Café"[\s\S]*value="A \+ B"/);

    const details = await call("get_page", { path: join(folder, name), page: "Details" });
    assert.match(details.text, /value="50% done"/);

    // set_page leaves the image alone: its diagram is a copy beside the picture.
    const set = await call("set_page", { path: name, page: "0", content: xml });
    assert.equal(set.isError, true);
    assert.match(set.text, /set_page can't change .*create_drawio_file/);
    assert.deepEqual(readFileSync(join(folder, name)), before);
  }
});

test("a broken .drawio.png or .drawio.svg, or one without a diagram, is a clear error", async function()
{
  const expected = {
    "broken.drawio.png": /^Error: .*broken\.drawio\.png is a broken PNG file: its tEXt chunk at byte 33 runs past the end of the file$/,
    "broken.drawio.svg": /^Error: The draw\.io diagram in .*broken\.drawio\.svg can't be read: its URI-encoded text is malformed$/,
    "no-diagram.drawio.png": /^Error: No draw\.io diagram in .*no-diagram\.drawio\.png: the PNG has no mxfile text chunk\. draw\.io stores one/,
    "no-diagram.drawio.svg": /^Error: No draw\.io diagram in .*no-diagram\.drawio\.svg: its <svg> element has no content attribute\./,
  };

  for (const name of Object.keys(expected))
  {
    copyFileSync(join(fixtures, name), join(folder, name));

    for (const tool of ["list_pages", "get_page"])
    {
      const result = await call(tool, { path: name, page: "0" });

      assert.equal(result.isError, true, `${tool} ${name}`);
      assert.match(result.text, expected[name]);
    }
  }

  // Any other image is still out of reach, checked before the file is.
  const other = await call("list_pages", { path: "photo.png" });
  assert.match(other.text, /^Error: Only \.drawio, \.xml, \.drawio\.png and \.drawio\.svg files are supported/);
});
