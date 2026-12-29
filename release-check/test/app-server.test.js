import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appServerSections } from "../lib/sections.js";
import { judge } from "../lib/report.js";

// A stand-in for the app server that a test can make wrong: CHANGE is code
// that gets the result of a diagram and the tool's arguments
const SERVER = `
import { createInterface } from "node:readline";

const change = function(payload, args) { CHANGE };

createInterface({ input: process.stdin }).on("line", function(line)
{
  const message = JSON.parse(line);
  const answer = function(result) { console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: result })); };

  if (message.method === "initialize")
  {
    answer({ protocolVersion: message.params.protocolVersion, capabilities: {}, serverInfo: { name: "stand-in", version: "0" } });
  }
  else if (message.method === "tools/call")
  {
    const args = message.params.arguments;
    const from = args.mermaid;
    // As the real one: some text is converted here, the rest by the viewer
    const payload = (from === "gantt") ? { mermaid: from } : { xml: (from != null) ? args.mermaid.replace("flowchart", CONVERTED) : args.xml.replace("edgeVersion=1;", "marked=1;edgeVersion=1;") };

    if (args.routing != null || args.postLayout != null)
    {
      payload.xml = payload.xml.replace("a=1", (args.routing != null) ? "a=1;routed=1" : "a=1;elk=1");
      Object.assign(payload, (args.routing != null) ? { routing: args.routing } : { postLayout: args.postLayout });
    }

    answer({ content: [{ type: "text", text: JSON.stringify(change(payload, args)) }] });
  }
});
`;
const EDGE_VERSION = `export function createEdgeVersions()
{
  return { take: function(xml) { return { xml: xml, versions: { e: 1 } }; } };
}`;

function page(style)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="e" style="' + style + '" edge="1" parent="1">' +
    '<mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>';
}

const DIAGRAMS = [1, 2, 3].map(function(i) { return { name: "written:" + i, xml: page("a=1;n=" + i) }; }).concat([
  { name: "text:flowchart", source: { mermaid: "flowchart" } }, { name: "text:gantt", source: { mermaid: "gantt" } }]);

async function verdictOf(t, change)
{
  const root = mkdtempSync(join(tmpdir(), "release-check-test-"));
  const opened = [];

  t.after(function() { rmSync(root, { recursive: true, force: true }); });

  function make(name, code)
  {
    const dir = join(root, name, "mcp-app-server");

    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(root, name, "shared"));
    writeFileSync(join(root, name, "package.json"), '{ "type": "module" }');
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    writeFileSync(join(root, name, "shared/edge-version.js"), EDGE_VERSION);
    writeFileSync(join(dir, "src/index.js"), SERVER.replace("CONVERTED", function() { return JSON.stringify(page("converted=1")); }).replace("CHANGE", function() { return code; }));

    return dir;
  }

  // A viewer that draws what it gets
  const viewer = function(run)
  {
    return function() { return { open: async function() { return { close: async function() {} }; }, run: run }; };
  };
  const viewers = async function()
  {
    return { close: async function() {},
      routes: viewer(async function(_, job) { return { note: "routed: true", xml: job.xml, drawn: [] }; }),
      chats: viewer(async function(_, job)
      {
        opened.push(job);

        return { note: "", xml: job.payload.xml ?? "", drawn: [] };
      }) };
  };

  const verdict = judge(await appServerSections(root, { before: make("before", "return payload;"), after: make("after", change) }, DIAGRAMS, 4, viewers));

  return { ...verdict, opened: opened };
}

function failing(verdict)
{
  return verdict.sections.filter(function(s)
  {
    return s.different.length + s.failed.length > 0 || s.problem != null;
  }).map(function(s) { return s.title; });
}

test("an app server that leaves the results of the last release passes, whatever it generates itself", async function(t)
{
  assert.deepEqual(failing(await verdictOf(t, "return payload;")), []);
  assert.deepEqual(failing(await verdictOf(t, `return (args.mermaid != null || args.routing != null || args.postLayout != null) ?
    { ...payload, xml: payload.xml?.replace("1", "2") } : payload;`)), []);
});

test("each kind of result is sent to create_diagram again, not only the plain ones", async function(t)
{
  for (const [style, title, count] of [["routed=1", "a routed result, sent again", 3], ["elk=1", "a result laid out with ELK, sent again", 3],
    ["converted=1", "a result converted from text, sent again", 1], ["marked=1", "a result drawn with edgeVersion=1, sent again", 3]])
  {
    const verdict = await verdictOf(t, `return { ...payload, xml: payload.xml?.replace(args.xml?.includes("${style}") ? "${style}" : "none", "moved=1") };`);

    assert.deepEqual(failing(verdict), [title]);
    assert.equal(verdict.different, count, title);
  }
});

test("a result is sent again without edgeVersion, as the viewer hands it on", async function(t)
{
  assert.deepEqual(failing(await verdictOf(t, `return { ...payload, xml: payload.xml?.replace(args.xml?.includes("marked=1;edgeVersion") ? "marked=1" : "none", "moved=1") };`)), []);
});

test("a key that only such a result gets now is opened in the viewer", async function(t)
{
  const verdict = await verdictOf(t, `return args.xml?.includes("converted=1") ? { ...payload, turned: true } : payload;`);

  assert.ok(verdict.opened.some(function(job) { return job.name.startsWith("text:flowchart") && job.payload.turned === true; }));
});
