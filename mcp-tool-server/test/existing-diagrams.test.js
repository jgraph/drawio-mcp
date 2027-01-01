import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { drawn } from "./fixtures/drawn.js";

// A diagram that was output keeps its drawing (the repository's AGENTS.md,
// "Diagrams that were output keep their drawing"); how a new one is generated
// may change. output-diagrams.json holds the files that @drawio/mcp 1.14.0
// saved, plain and routed, and those that 1.15.5 saved of the same diagrams with
// edgeVersion=1 on their edges (version1). existing-diagrams.json has what they
// were drawn from and where their shapes, waypoints and connection points were
// on 12 December 2026 (8b465de), for version1 in 1.15.5. Opened and saved again,
// those files come out as they are. A change that makes one of these tests fail
// changes diagrams people have: never record a fixture again to fit it. An
// update of the vendored routing core has to pass them as well.

const fixture = JSON.parse(readFileSync(new URL("fixtures/existing-diagrams.json", import.meta.url), "utf-8"));
const outputs = JSON.parse(readFileSync(new URL("fixtures/output-diagrams.json", import.meta.url), "utf-8")).diagrams;

// The vendored routing core, not the one of the last draw.io release
const VENDORED = "data:text/javascript," + encodeURIComponent("import { ROUTING_CORE } from " +
  JSON.stringify(new URL("../src/cdn-cache.js", import.meta.url).href) + "; ROUTING_CORE.url = " +
  JSON.stringify(fileURLToPath(new URL("../vendor/libavoid/libavoid-routing.js", import.meta.url))) + ";");

let client = null;
let dir = null;
let count = 0;

before(async function()
{
  dir = mkdtempSync(join(tmpdir(), "drawio-existing-"));
  client = new Client({ name: "existing-diagrams-test", version: "0.0.0" });

  await client.connect(new StdioClientTransport(
  {
    command: process.execPath,
    args: ["--import", VENDORED, fileURLToPath(new URL("../src/index.js", import.meta.url))],
    env: Object.assign({}, process.env, { DRAWIO_BROWSER: "off" }),
    stderr: "pipe",
  }));
});

after(async function()
{
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

async function saved(content, options)
{
  const path = join(dir, (count++) + ".drawio");
  const result = await client.callTool({ name: "create_drawio_file", arguments: Object.assign({ path, content }, options) });

  assert.ok(!result.isError, JSON.stringify(result.content).slice(0, 300));

  return readFileSync(path, "utf-8");
}

// Edges as a model writes them today
function marked(xml)
{
  return xml.replace(/edgeStyle=orthogonalEdgeStyle;/g, "edgeStyle=orthogonalEdgeStyle;edgeVersion=v3;");
}

test("the diagrams of the fixture have no version of their edges", function()
{
  assert.ok(fixture.diagrams.length >= 30);
  fixture.diagrams.forEach(function(d) { assert.doesNotMatch(d.xml, /edgeVersion/, d.name); });
  assert.deepEqual(outputs.map(function(d) { return d.name; }), fixture.diagrams.map(function(d) { return d.name; }));
});

fixture.diagrams.forEach(function(d, i)
{
  test("a file that was output stays as it is: " + d.name, async function()
  {
    assert.deepEqual(drawn(await saved(outputs[i].saved)), d.placed);
    assert.deepEqual(drawn(await saved(outputs[i].routed)), d.routed);
  });

  test("a routed file that was output keeps its lines when it is routed again: " + d.name, async function()
  {
    assert.deepEqual(lines(await saved(outputs[i].routed, { routing: "libavoid" })), lines(outputs[i].routed));
  });
});

// The same for the files of the release that brought edgeVersion=1, saved from
// these diagrams with that number on their edges
fixture.diagrams.forEach(function(d, i)
{
  test("a file that was output of edges with edgeVersion=1 stays as it is: " + d.name, async function()
  {
    assert.deepEqual(drawn(await saved(outputs[i].version1.saved)), d.version1.placed);
    assert.deepEqual(drawn(await saved(outputs[i].version1.routed)), d.version1.routed);
  });

  test("a routed file of edges with edgeVersion=1 keeps its lines when it is routed again: " + d.name, async function()
  {
    assert.deepEqual(lines(await saved(outputs[i].version1.routed, { routing: "libavoid" })), lines(outputs[i].version1.routed));
  });
});

// Without this the tests above would pass as well with a fixture that no
// change touches.
test("the same diagrams drawn today get the new rules, and their files don't say so", async function()
{
  let placed = 0, routed = 0;

  for (const d of fixture.diagrams)
  {
    const plain = await saved(marked(d.xml)), libavoid = await saved(marked(d.xml), { routing: "libavoid" });

    assert.doesNotMatch(plain + libavoid, /edgeVersion/, d.name);
    placed += (drawn(plain).join() !== d.placed.join()) ? 1 : 0;
    routed += (drawn(libavoid).join() !== d.routed.join()) ? 1 : 0;
  }

  assert.ok(placed >= 10 && routed >= 10, placed + " and " + routed + " differ");
});

test("a file saved today opens again as it was saved", async function()
{
  for (const d of fixture.diagrams)
  {
    for (const options of [{}, { routing: "libavoid" }])
    {
      const first = await saved(marked(d.xml), options);

      assert.deepEqual(drawn(await saved(first)), drawn(first), d.name);
    }
  }
});

// The lines without the order of the keys in their styles
function lines(xml)
{
  return drawn(xml).map(function(line)
  {
    const at = line.lastIndexOf(" ");

    return line.slice(0, at + 1) + line.slice(at + 1).split(";").sort().join(";");
  });
}

// Its edges have no version any more, but the lines the new rules gave them
fixture.diagrams.forEach(function(d)
{
  test("a file routed today keeps its lines when it is routed again: " + d.name, async function()
  {
    const first = await saved(marked(d.xml), { routing: "libavoid" });

    assert.deepEqual(lines(await saved(first, { routing: "libavoid" })), lines(first));
  });
});
