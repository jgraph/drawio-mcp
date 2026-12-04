import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { deflateRaw, deflate } from "pako";
import crc32 from "crc-32";

const binary = process.argv[2];
const image = process.argv[3];
if (binary == null) throw new Error("Usage: node standalone/smoke.js BINARY [CENTOS_IMAGE]");

const root = realpathSync(mkdtempSync(join(tmpdir(), "drawio-mcp-smoke-")));
const workspace = join(root, "project");
const executable = join(root, "drawio-mcp");
mkdirSync(workspace);
copyFileSync(binary, executable);
chmodSync(executable, 0o755);

const transport = new StdioClientTransport(image == null
  ? {
      command: executable,
      args: ["--workspace", workspace],
      cwd: root,
      env: { HOME: root, XDG_CACHE_HOME: join(root, "cache") },
      stderr: "inherit",
    }
  : {
      command: "docker",
      args: ["run", "--rm", "-i", "--network=none", "--read-only", "--platform=linux/amd64",
        "--user", process.getuid() + ":" + process.getgid(), "--mount", `type=bind,src=${root},dst=/smoke`,
        "-e", "HOME=/smoke", "-e", "XDG_CACHE_HOME=/smoke/cache", image,
        "/smoke/drawio-mcp", "--workspace", "/smoke/project"],
      stderr: "inherit",
    });

const client = new Client({ name: "standalone-smoke", version: "1.0.0" });
const protocolErrors = [];
client.onerror = function(error) { protocolErrors.push(error); };

async function call(name, args, error = false)
{
  const result = await client.callTool({ name, arguments: args });
  const output = result.content.map(function(block) { return block.text; }).join("\n");
  assert.equal(Boolean(result.isError), error, name + " returned " + output);
  return output;
}

function create(path, content, options = {})
{
  return call("create_drawio_file", { path, content, format: "xml", ...options });
}

const technical = `<mxGraphModel><root>
  <mxCell id="0"/><mxCell id="1" parent="0"/>
  <mxCell id="group" value="Система" style="swimlane;startSize=26;" vertex="1" parent="1">
    <mxGeometry x="10" y="10" width="360" height="180" as="geometry"/>
  </mxCell>
  <mxCell id="a" value="Вход" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="group">
    <mxGeometry x="20" y="60" width="100" height="50" as="geometry"/>
  </mxCell>
  <mxCell id="b" value="Выход" style="ellipse;whiteSpace=wrap;html=1;" vertex="1" parent="group">
    <mxGeometry x="230" y="60" width="100" height="50" as="geometry"/>
  </mxCell>
  <mxCell id="o" value="Таблица" style="shape=table;startSize=24;container=1;" vertex="1" parent="group">
    <mxGeometry x="140" y="51" width="70" height="68" as="geometry"/>
  </mxCell>
  <mxCell id="e" edge="1" source="a" target="b" parent="group" style="endArrow=block;">
    <mxGeometry relative="1" as="geometry"/>
  </mxCell>
</root></mxGraphModel>`;
const second = technical.replace("Вход", "Вторая страница");
const compressed = Buffer.from(deflateRaw(encodeURIComponent(second))).toString("base64");
const multi = `<mxfile><diagram id="first" name="First">${technical}</diagram>` +
  `<diagram id="second" name="Second">${compressed}</diagram></mxfile>`;

function pngWithoutMetadata(png)
{
  const chunks = [png.subarray(0, 8)];
  for (let offset = 8; offset < png.length;)
  {
    const end = offset + png.readUInt32BE(offset) + 12;
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") chunks.push(png.subarray(offset, end));
    offset = end;
  }
  return Buffer.concat(chunks);
}

try
{
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.ok(tools.some(function(tool) { return tool.name === "create_drawio_file"; }));
  assert.ok(tools.every(function(tool) { return tool.description.length <= 2048; }));
  for (const format of ["xml", "mermaid"])
  {
    assert.ok((await call("get_drawio_reference", { format })).length > 1000);
  }
  assert.ok(JSON.parse(await call("search_shapes", { query: "aws lambda" })).length > 0);

  assert.match(await create("docs/technical", multi), /docs\/technical\.drawio\.svg/);
  for (const extension of ["svg", "png"])
  {
    const path = `docs/technical.drawio.${extension}`;
    if (extension === "png") await create(path, multi);

    const absolute = join(workspace, path);
    const before = readFileSync(absolute);
    if (extension === "svg")
    {
      assert.match(before.toString(), /<svg content="&lt;mxfile/);
      assert.match(before.toString(), /<tspan[^>]*>Вход<\/tspan>/);
      assert.match(before.toString(), /class="drawio-edge"/);
    }
    else
    {
      assert.equal(before.toString("hex", 0, 8), "89504e470d0a1a0a");
      assert.ok(before.readUInt32BE(16) > 600);
    }

    const pages = JSON.parse(await call("list_pages", { path }));
    assert.deepEqual(pages.map(function(page) { return page.id; }), ["first", "second"]);
    assert.equal(await call("get_page", { path, page: "second" }), second);

    await call("set_page", { path, page: "0", content: technical.replace("Вход", "Обновление") });
    const after = readFileSync(absolute);
    assert.match(await call("get_page", { path, page: "0" }), /Обновление/);
    assert.equal(await call("get_page", { path, page: "second" }), second);
    if (extension === "svg") assert.match(after.toString(), /<tspan[^>]*>Обновление<\/tspan>/);
    else assert.notDeepEqual(pngWithoutMetadata(after), pngWithoutMetadata(before));

    await call("set_page", { path, page: "0", content: "<mxGraphModel><bad></mxGraphModel>" }, true);
    await call("create_drawio_file", { path, format: "xml", content: technical }, true);
    assert.deepEqual(readFileSync(absolute), after);
  }

  const png = readFileSync(join(workspace, "docs/technical.drawio.png"));
  const ihdrEnd = 8 + png.readUInt32BE(8) + 12;
  const data = Buffer.concat([Buffer.from("mxGraphModel\0\0"), deflate(encodeURIComponent(technical))]);
  const legacyChunk = Buffer.alloc(data.length + 12);
  legacyChunk.writeUInt32BE(data.length);
  legacyChunk.write("zTXt", 4);
  data.copy(legacyChunk, 8);
  legacyChunk.writeInt32BE(crc32.buf(legacyChunk.subarray(4, -4)), legacyChunk.length - 4);
  writeFileSync(join(workspace, "legacy.drawio.png"), Buffer.concat(
    [png.subarray(0, ihdrEnd), legacyChunk, png.subarray(ihdrEnd)]));
  assert.equal(await call("get_page", { path: "legacy.drawio.png", page: "0" }), technical);

  await create("flow.drawio", "flowchart LR\n A[Начало] --> B[Конец]", { format: "mermaid", postLayout: "elk" });
  const flow = await call("get_page", { path: "flow.drawio", page: "0" });
  assert.match(flow, /Начало/);

  const stacked = technical.replaceAll(/ x="\d+"/g, ' x="900"');
  await create("layout.drawio", stacked, { postLayout: "elk", direction: "horizontal" });
  const laidOut = await call("get_page", { path: "layout.drawio", page: "0" });
  assert.match(laidOut, /edgeStyle=orthogonalEdgeStyle/);
  assert.doesNotMatch(laidOut, /<mxCell id="b"[^>]*>\s*<mxGeometry x="900"/);

  await create("routed.drawio", technical, { routing: "libavoid" });
  const routed = await call("get_page", { path: "routed.drawio", page: "0" });
  assert.match(routed, /libavoidRouting=1/);
  assert.match(routed, /<Array as="points">/);
  await create("csv.drawio.svg", "# label: %hostname%\nserver_id,hostname\n1,Сервер\n2,Клиент", { format: "csv" });
  assert.match(await call("get_page", { path: "csv.drawio.svg", page: "0" }), /Сервер/);
  assert.match(readFileSync(join(workspace, "csv.drawio.svg"), "utf8"), /<tspan[^>]*>Сервер<\/tspan>/);

  await call("create_drawio_file",
    { path: "unsupported.drawio", format: "mermaid", content: "classDiagram\nA <|-- B" }, true);
  assert.throws(function() { readFileSync(join(workspace, "unsupported.drawio")); }, { code: "ENOENT" });
  assert.deepEqual(protocolErrors, []);
  console.log("Standalone stdio, editable SVG and PNG, offline references, search, converters, ELK and libavoid passed");
}
finally
{
  await client.close();
  rmSync(root, { recursive: true, force: true });
}
