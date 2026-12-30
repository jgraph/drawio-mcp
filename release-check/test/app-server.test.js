import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const EDGE_VERSION = readFileSync(new URL("../../shared/edge-version.js", import.meta.url), "utf-8");

function page(style)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="e" style="' + style + '" edge="1" parent="1">' +
    '<mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>';
}

const DIAGRAMS = [1, 2, 3].map(function(i) { return { name: "written:" + i, xml: page("a=1;n=" + i) }; }).concat([
  { name: "text:flowchart", source: { mermaid: "flowchart" } }, { name: "text:gantt", source: { mermaid: "gantt" } }]);

async function verdictOf(t, change, { diagrams = DIAGRAMS, before = "return payload;", converts = true, version = "1.16.3" } = {})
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
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@drawio/mcp-app", version: version, type: "module" }));
    writeFileSync(join(root, name, "shared/edge-version.js"), EDGE_VERSION);

    if (converts)
    {
      mkdirSync(join(root, name, "shared/convert"));
      writeFileSync(join(root, name, "shared/convert/index.js"), "");
    }

    writeFileSync(join(dir, "src/index.js"), SERVER.replace("CONVERTED", function() { return JSON.stringify(page("converted=1")); }).replace("CHANGE", function() { return code; }));

    return dir;
  }

  // A viewer that finishes each diagram: its lines look like no result's
  const finished = function(xml) { return (xml ?? page("")).replace(/ style="[^"]*"/g, ' style="finished=1"'); };
  const viewer = function(run)
  {
    return function() { return { open: async function() { return { close: async function() {} }; }, run: run }; };
  };
  const viewers = async function()
  {
    return { close: async function() {},
      routes: viewer(async function(_, job) { return { note: "routed: true", xml: finished(job.xml), drawn: [] }; }),
      chats: viewer(async function(_, job)
      {
        opened.push(job);

        return { note: "", xml: finished(job.payload.xml), drawn: [] };
      }) };
  };

  const verdict = judge(await appServerSections(root, { before: make("before", before), after: make("after", change) }, diagrams, 4, viewers));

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

test("the diagram that the viewer made of a result is sent again too", async function(t)
{
  const titles = ["a result as the viewer routed it, sent again", "a result as its opened chat has it, sent again"];
  const changed = await verdictOf(t, `return { ...payload, xml: payload.xml?.replace("finished=1", "moved=1") };`);

  assert.deepEqual(failing(changed), titles);
  assert.equal(changed.sections.find(function(s) { return s.title === titles[0]; }).compared, 3);
  assert.equal(changed.sections.find(function(s) { return s.title === titles[1]; }).compared, 3, "a routed one and the two texts");

  // Routed lines stay only while the result says keepRoutes
  const before = `return payload.xml?.includes("finished=1") ? { ...payload, keepRoutes: true } : payload;`;

  assert.deepEqual(failing(await verdictOf(t, before, { before: before })), []);
  assert.deepEqual(failing(await verdictOf(t, "return payload;", { before: before })), titles);
});

test("a label that looks like edgeVersion is sent again as it is", async function(t)
{
  const diagrams = DIAGRAMS.map(function(d) { return (d.xml == null) ? d : { ...d, xml: d.xml.replace(' style="', ' value="edgeVersion=7;" style="') }; });
  const verdict = await verdictOf(t, `return { ...payload, xml: payload.xml?.replace(' value="edgeVersion=7;"', ' value="gone"') };`, { diagrams: diagrams });

  for (const title of ["a result, sent again", "a routed result, sent again", "a result laid out with ELK, sent again", "a result drawn with edgeVersion=1, sent again"])
  {
    assert.ok(failing(verdict).includes(title), title);
  }
});

// Every text is left to the viewer
const LEFT = `return (args.mermaid != null) ? { mermaid: args.mermaid } : payload;`;
const FROM_TEXT = "a result converted from text, sent again";

test("texts are no section of their own where the last release has no converters", async function(t)
{
  const verdict = await verdictOf(t, LEFT, { before: LEFT, converts: false, version: "1.10.0" });

  assert.deepEqual(failing(verdict), []);
  assert.ok(!verdict.sections.some(function(s) { return s.title === FROM_TEXT; }));
  assert.ok(verdict.opened.some(function(job) { return job.name.startsWith("text:flowchart"); }), "the viewer still opens them");
});

test("a last release that can convert texts and converted none fails, as nothing was compared", async function(t)
{
  // As with DRAWIO_CONVERT=off, or when its converters give up on every text
  const verdict = await verdictOf(t, LEFT, { before: LEFT });

  assert.deepEqual(failing(verdict), [FROM_TEXT]);
  assert.equal(verdict.passed, false);
  assert.equal(verdict.sections.find(function(s) { return s.title === FROM_TEXT; }).problem, "nothing was compared");
});

test("a release with converters that lie elsewhere stops the check", async function(t)
{
  for (const version of ["1.11.0", "2.0.0", "next"])
  {
    await assert.rejects(verdictOf(t, LEFT, { before: LEFT, converts: false, version: version }), /does @drawio\/mcp-app .* convert texts\?/);
  }
});

test("a text that the last release can't convert fails", async function(t)
{
  const broken = `if (args.mermaid === "flowchart") { throw new Error("no conversion"); } return payload;`;

  assert.ok(failing(await verdictOf(t, "return payload;", { before: broken })).includes(FROM_TEXT));
});
