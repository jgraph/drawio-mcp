import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { deflateRaw, deflate } from "pako";
import { escapeXml } from "../../shared/semantic/xml-writer.js";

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

function pngWithMetadata(type, data)
{
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6z1sAAAAASUVORK5CYII=", "base64");
  const ihdrEnd = 8 + png.readUInt32BE(8) + 12;
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, ihdrEnd), chunk, png.subarray(ihdrEnd)]);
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

  const path = "docs/technical.drawio";
  assert.match(await create("docs/technical", multi), /docs\/technical\.drawio\./);
  await call("set_page", { path, page: "0", content: technical.replace("Вход", "Обновление") });
  const edited = readFileSync(join(workspace, path));
  assert.match(await call("get_page", { path, page: "0" }), /Обновление/);
  assert.equal(await call("get_page", { path, page: "second" }), second);
  await call("set_page", { path, page: "0", content: "<mxGraphModel><bad></mxGraphModel>" }, true);
  await call("create_drawio_file", { path, format: "xml", content: technical }, true);
  assert.deepEqual(readFileSync(join(workspace, path)), edited);

  const svg = '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">' +
    '<svg xmlns="http://www.w3.org/2000/svg" content="' + escapeXml(multi) + '"><rect width="1" height="1"/></svg>';
  const png = pngWithMetadata("tEXt", Buffer.from("mxfile\0" + encodeURIComponent(multi)));
  for (const [imagePath, image] of [["diagram.drawio.svg", svg], ["diagram.drawio.png", png]])
  {
    const absolute = join(workspace, imagePath);
    writeFileSync(absolute, image);
    const pages = JSON.parse(await call("list_pages", { path: imagePath }));
    assert.deepEqual(pages.map(function(page) { return page.id; }), ["first", "second"]);
    assert.equal(await call("get_page", { path: imagePath, page: "second" }), second);
    assert.match(await call("set_page", { path: imagePath, page: "0", content: technical }, true), /Export To/);
    assert.deepEqual(readFileSync(absolute), Buffer.from(image));
  }

  const legacyData = Buffer.concat([Buffer.from("mxGraphModel\0\0"), deflate(encodeURIComponent(technical))]);
  writeFileSync(join(workspace, "legacy.drawio.png"), pngWithMetadata("zTXt", legacyData));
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
  await create("csv.drawio", "# label: %hostname%\nserver_id,hostname\n1,Сервер\n2,Клиент", { format: "csv" });
  assert.match(await call("get_page", { path: "csv.drawio", page: "0" }), /Сервер/);

  await call("create_drawio_file",
    { path: "unsupported.drawio", format: "mermaid", content: "classDiagram\nA <|-- B" }, true);
  assert.throws(function() { readFileSync(join(workspace, "unsupported.drawio")); }, { code: "ENOENT" });
  assert.deepEqual(protocolErrors, []);
  console.log("Standalone stdio, XML file edits, editable image reads, references, search, converters, ELK and libavoid passed");
}
finally
{
  await client.close();
  rmSync(root, { recursive: true, force: true });
}
