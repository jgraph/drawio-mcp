import { test, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { routeXml } from "../src/libavoid-pass.js";
import { ROUTING_CORE } from "../src/cdn-cache.js";

// In the name of a shape of the diagram whose routing doesn't end
const PENDING = "routed-forever";

// The vendored routing core and a short limit, here and in the server. Its
// routing threads run this too: there a diagram with PENDING blocks the thread,
// as the router does, for as long as it lives, however fast the computer is.
const CORE = fileURLToPath(new URL("../vendor/libavoid/libavoid-routing.js", import.meta.url));
const SETUP = "data:text/javascript," + encodeURIComponent(
  "import { ROUTING_CORE } from " + JSON.stringify(new URL("../src/cdn-cache.js", import.meta.url).href) + ";" +
  "import { ROUTING_LIMIT } from " + JSON.stringify(new URL("../src/libavoid-time-limit.js", import.meta.url).href) + ";" +
  "ROUTING_CORE.url = " + JSON.stringify(CORE) + "; ROUTING_LIMIT.ms = 3000;" +
  "import { isMainThread, parentPort } from 'node:worker_threads';" +
  "if (!isMainThread) { const on = parentPort.on; parentPort.on = function(name, listener) {" +
  "return on.call(this, name, (name !== 'message') ? listener : function(xml) {" +
  "if (xml.includes('" + PENDING + "')) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }" +
  "return listener(xml); }); }; }");

ROUTING_CORE.url = CORE;

const dir = mkdtempSync(join(tmpdir(), "drawio-time-limit-"));
let client = null;

after(async function()
{
  if (client != null)
  {
    await client.close();
  }

  rmSync(dir, { recursive: true, force: true });
});

function box(id, x, y)
{
  return '<mxCell id="' + id + '" style="html=1;" vertex="1" parent="1"><mxGeometry x="' + x + '" y="' + y +
    '" width="100" height="40" as="geometry"/></mxCell>';
}

function line(id, source, target)
{
  return '<mxCell id="' + id + '" style="defaultLabelBackgroundColor=page;" edge="1" parent="1" source="' + source +
    '" target="' + target + '"><mxGeometry relative="1" as="geometry"/></mxCell>';
}

function model(cells)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells + "</root></mxGraphModel>";
}

test("a routing that doesn't end stops at the limit, and other calls are answered meanwhile", async function()
{
  client = new Client({ name: "time-limit-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport(
  {
    command: process.execPath,
    args: ["--import", SETUP, fileURLToPath(new URL("../src/index.js", import.meta.url))],
    env: Object.assign({}, process.env, { DRAWIO_BROWSER: "off" }),
    stderr: "pipe",
  }));

  function create(name, content)
  {
    return client.callTool({ name: "create_drawio_file",
      arguments: { path: join(dir, name), content: content, routing: "libavoid" } }, undefined, { timeout: 20000 });
  }

  let ended = false;
  const pending = create("pending.drawio", model(box(PENDING, 0, 0) + box("b", 300, 200) + line("e", PENDING, "b"))).then(function(result)
  {
    ended = true;
    return result;
  });

  await new Promise(function(resolve)
  {
    setTimeout(resolve, 1000);
  });
  await client.callTool({ name: "get_drawio_reference", arguments: { format: "mermaid" } }, undefined, { timeout: 20000 });
  assert.equal(ended, false, "the server answers while it routes");

  const result = await pending;

  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.match(JSON.stringify(result.content), /libavoid routing did not finish \(it took longer than 3 s\)/);
  assert.doesNotMatch(readFileSync(join(dir, "pending.drawio"), "utf-8"), /libavoidRouting|as=\\?"points/);

  // The next diagrams have a new thread, the same for all of them, with the
  // routes of routeXml
  const plain = model(box("a", 0, 0) + box("b", 300, 200) + box("c", 150, 80) + line("e", "a", "b"));
  const points = /<Array as="points">[\s\S]*?<\/Array>/;
  const expected = (await routeXml(plain)).match(points)[0];

  for (const name of ["second.drawio", "third.drawio", "fourth.drawio"])
  {
    const next = await create(name, plain);

    assert.doesNotMatch(JSON.stringify(next.content), /did not finish/, name);
    assert.equal(readFileSync(join(dir, name), "utf-8").match(points)[0], expected, name);
  }
});
