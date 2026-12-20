import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, buildHtml } from "../src/shared.js";
import { exploreRequested } from "../src/normalize-diagram-xml.js";

// Share > Explore follows a diagram's connections from shape to shape, which
// helps for mind maps, flowcharts and trees and for little else. The model
// asks for it with explore: true on create_diagram or create_semantic_diagram;
// the viewer's Share menu has it only then. Missing, false or any value but
// true or "true" leaves it out, and the diagram is made all the same.

const ON = [true, "true", "TRUE", " True "];
const OFF = [false, "false", "FALSE"];
const MISSING = [undefined, null];
// Values a model writes by mistake, or written to do harm
const INVALID = ["yes", "on", "1", 1, 0, -1, "", " ", "truee", "true!", "t", {}, { explore: true }, [], [true],
  ["true"], "__proto__", "constructor", "toString", "true\u0000", "​true", "true".repeat(10000),
  "x".repeat(100000), 1e308, -0];

const XML = "<mxGraphModel><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/>" +
  "<mxCell id=\"a\" value=\"A\" vertex=\"1\" parent=\"1\"><mxGeometry x=\"40\" y=\"40\" width=\"120\" height=\"60\" as=\"geometry\"/></mxCell>" +
  "<mxCell id=\"b\" value=\"B\" vertex=\"1\" parent=\"1\"><mxGeometry x=\"40\" y=\"160\" width=\"120\" height=\"60\" as=\"geometry\"/></mxCell>" +
  "<mxCell id=\"e\" edge=\"1\" parent=\"1\" source=\"a\" target=\"b\"><mxGeometry relative=\"1\" as=\"geometry\"/></mxCell>" +
  "</root></mxGraphModel>";

// One call for each kind of result create_diagram has: XML, a Mermaid
// flowchart converted on the server, a Mermaid type the viewer converts,
// PlantUML the viewer converts and CSV converted on the server
const DIAGRAMS =
{
  xml: { xml: XML },
  "converted Mermaid": { mermaid: "flowchart TD\n  A-->B" },
  "Mermaid for the viewer": { mermaid: "pie\n  \"A\": 1\n  \"B\": 2" },
  "PlantUML for the viewer": { plantuml: "@startmindmap\n* Root\n** Leaf\n@endmindmap" },
  CSV: { csv: "# label: %name%\n# connect: {\"from\": \"next\", \"to\": \"name\"}\nname,next\nA,B\nB," },
};

const DESCRIPTION = { type: "flowchart", nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }], edges: [{ from: "a", to: "b" }] };

function readShared(name)
{
  return readFileSync(new URL("../../shared/" + name, import.meta.url), "utf-8");
}

let client;

before(async function()
{
  const server = createServer("",
  {
    xmlReference: readShared("xml-reference.md"),
    mermaidReference: readShared("mermaid-reference.md"),
    iconServiceUrl: null,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  client = new Client({ name: "explore-test", version: "0.0.0" });
  await client.connect(clientTransport);
});

after(async function()
{
  await client.close();
});

// The tool's result as the viewer reads it: the JSON of its first text
async function payloadOf(name, args)
{
  const result = await client.callTool({ name: name, arguments: args });

  assert.notEqual(result.isError, true, JSON.stringify(result.content).slice(0, 300));

  return { payload: JSON.parse(result.content[0].text), texts: result.content.map(function(c) { return c.text || ""; }) };
}

function withExplore(args, value)
{
  const copy = Object.assign({}, args);

  if (value !== undefined)
  {
    copy.explore = value;
  }

  return copy;
}

function label(value)
{
  const text = (value === undefined) ? "undefined" : JSON.stringify(value);

  return (text.length > 40) ? text.slice(0, 40) + "…" : text;
}

test("explore asks for Explore only with true or the text true", function()
{
  for (const value of ON)
  {
    assert.equal(exploreRequested(value), true, label(value));
  }

  for (const value of OFF.concat(MISSING, INVALID))
  {
    assert.equal(exploreRequested(value), false, label(value));
  }
});

test("both diagram tools list explore as an optional boolean that says it is usually left out", async function()
{
  const { tools } = await client.listTools();

  for (const name of ["create_diagram", "create_semantic_diagram"])
  {
    const tool = tools.find(function(t) { return t.name === name; });

    assert.ok(tool, name + " is listed");

    const explore = tool.inputSchema.properties.explore;

    assert.equal(explore.type, "boolean", name);
    assert.match(explore.description, /Usually omit/, name);
    assert.match(explore.description, /mind maps, flowcharts, trees/i, name);
    assert.ok((tool.inputSchema.required || []).indexOf("explore") === -1, name + ": explore is optional");
  }
});

test("create_diagram passes explore on to the viewer for every kind of diagram", async function()
{
  for (const kind in DIAGRAMS)
  {
    for (const value of ON)
    {
      const { payload } = await payloadOf("create_diagram", withExplore(DIAGRAMS[kind], value));

      assert.equal(payload.explore, true, kind + " " + label(value));
    }
  }
});

test("create_diagram leaves explore out when it is off, missing or invalid, and still makes the diagram", async function()
{
  for (const kind in DIAGRAMS)
  {
    for (const value of OFF.concat(MISSING, INVALID))
    {
      const { payload } = await payloadOf("create_diagram", withExplore(DIAGRAMS[kind], value));

      assert.equal(Object.prototype.hasOwnProperty.call(payload, "explore"), false, kind + " " + label(value));
      assert.ok(payload.xml != null || payload.mermaid != null || payload.plantuml != null || payload.csv != null,
        kind + " " + label(value));
    }
  }
});

test("create_semantic_diagram passes explore on to the viewer, and the engine doesn't see it", async function()
{
  for (const value of ON)
  {
    const { payload, texts } = await payloadOf("create_semantic_diagram", withExplore(DESCRIPTION, value));

    assert.equal(payload.explore, true, label(value));
    assert.equal(payload.described, true);
    assert.ok(!texts.some(function(text) { return /explore/i.test(text) && /WARNINGS/.test(text); }), label(value));
  }

  for (const value of OFF.concat(MISSING, INVALID))
  {
    const { payload, texts } = await payloadOf("create_semantic_diagram", withExplore(DESCRIPTION, value));

    assert.equal(Object.prototype.hasOwnProperty.call(payload, "explore"), false, label(value));
    assert.equal(typeof payload.xml, "string", label(value));
    assert.ok(!texts.some(function(text) { return /explore/i.test(text) && /WARNINGS/.test(text); }), label(value));
  }
});

// The viewer: the HTML has exploreRequested, its tool input and its result
// set what Share shows, and Share has Explore only where they asked for it

const source = readFileSync(new URL("../src/shared.js", import.meta.url), "utf-8");

function templateFunction(name)
{
  const fn = source.match(new RegExp("\\nfunction " + name + "\\([^)]*\\)\\n\\{\\n[\\s\\S]*?\\n\\}\\n"));

  assert.ok(fn, name + " not found in src/shared.js");

  return new Function("return `" + fn[0] + "`;")();
}

// The body of one of the viewer's handlers (app.ontoolinput = function…)
function handlerSource(name)
{
  const start = source.indexOf("\napp." + name + " = function(");

  assert.ok(start >= 0, name + " not found in src/shared.js");

  return source.slice(start, source.indexOf("\n};\n", start));
}

// shareEntries with what it reads of the page stubbed: a viewer whose
// explorer finds a shape with a connection
function shareEntriesWith(offered, explorer)
{
  return new Function("exploreRequested",
    "var SHARE_LINK_MAX_LENGTH = 32768;" +
    "var exploreOffered = " + JSON.stringify(offered) + ";" +
    "var ForceExplorer = " + (explorer ? "function() {}" : "undefined") + ";" +
    "var streamGraph = {}; var selectedCellIds = []; var currentPage = null;" +
    "var app = { getHostCapabilities: function() { return {}; } };" +
    "function exploreCell() { return {}; }" +
    "function currentShareLink() { return 'https://example.invalid/#R'; }" +
    "function toolbarMenuFormats() { return { copy: [], export: [] }; }" +
    "function browserExportFeatures() { return {}; }" +
    "function offersLightImages() { return false; }" +
    "function viewerTheme() { return 'light'; }" +
    templateFunction("shareMenuEntries") + templateFunction("shareEntries") +
    "return shareEntries();")(exploreRequested);
}

function hasExplore(entries)
{
  return entries.some(function(entry) { return entry.action === "present.explore"; });
}

test("the viewer's Share menu has Explore only where the tool call asked for it", function()
{
  assert.equal(hasExplore(shareEntriesWith(true, true)), true);
  assert.equal(hasExplore(shareEntriesWith(false, true)), false);
  // Asked for, but a bundle without draw.io's explorer can't
  assert.equal(hasExplore(shareEntriesWith(true, false)), false);
});

test("the viewer reads explore from the tool input and the result with exploreRequested", function()
{
  assert.match(handlerSource("ontoolinput"), /\n  exploreOffered = exploreRequested\(args\.explore\);\n/);
  assert.match(handlerSource("ontoolresult"), /\n        exploreOffered = exploreRequested\(parsed\.explore\);\n/);
  assert.match(source, /\nvar exploreOffered = false;\n/);
});

test("the viewer's HTML has exploreRequested, so its handlers can call it", function()
{
  const html = buildHtml("", "", null, {});
  const fn = /\nfunction exploreRequested\(value\)\n\{[\s\S]*?\n\}\n/.exec(html);

  assert.ok(fn, "exploreRequested is inlined");

  const inlined = new Function(fn[0] + "return exploreRequested;")();

  for (const value of ON)
  {
    assert.equal(inlined(value), true, label(value));
  }

  for (const value of OFF.concat(MISSING, INVALID))
  {
    assert.equal(inlined(value), false, label(value));
  }
});

// The viewer's ontoolinputpartial from the built HTML, with what it calls on
// the Mermaid path stubbed: the texts it previews and the ones it finalizes
// early, before ontoolinput, as the complete diagram
function mermaidPartialHandler()
{
  const html = buildHtml("", "", null, {});
  const start = html.indexOf("\napp.ontoolinputpartial = function(");

  assert.ok(start >= 0, "ontoolinputpartial not found in the HTML");

  const handler = html.slice(start, html.indexOf("\n};\n", start)) + "\n};\n";
  const seen = { previewed: [], finalized: [] };
  const run = new Function("seen",
    "var app = {};" +
    "var streamingInitialized = true; var mermaidEarlyFinalizeFired = false; var shownFromDescription = false;" +
    "function isSemanticArgs() { return false; }" +
    "function sourceArgument() { return null; }" +
    "function isXmlInMermaid() { return false; }" +
    "function isPlantUmlText() { return false; }" +
    "function convertsOnServer() { return false; }" +
    "function handleMermaidPartial(text) { seen.previewed.push(text); }" +
    "function resolvePostLayout() { return null; }" +
    "function normalizeOptionValue() { return null; }" +
    "function isMermaidFlowchart() { return false; }" +
    "function isMermaidHorizontalFlowchart() { return false; }" +
    "function waitForGraphViewer() { return Promise.resolve(); }" +
    "function whenDocumentLaidOut() {}" +
    "function convertMermaidToXml(text) { return text; }" +
    "function finalizeStreamingView(xml) { seen.finalized.push(xml); }" +
    handler + "return app.ontoolinputpartial;")(seen);

  return { seen: seen, partial: function(args) { run({ arguments: args }); } };
}

// The partial arguments of one call as a host parses its streamed JSON: the
// keys in the order the model wrote them, the Mermaid text growing line by line
function streamMermaid(partial, before, text, after)
{
  const lines = text.split("\n");

  for (let i = 1; i <= lines.length; i++)
  {
    partial(Object.assign({}, before, { mermaid: lines.slice(0, i).join("\n") }));
  }

  for (let i = 1; i <= Object.keys(after).length; i++)
  {
    partial(Object.assign({}, before, { mermaid: text }, Object.fromEntries(Object.entries(after).slice(0, i))));
  }
}

const MIND_MAP = "mindmap\n  root((Plan))\n    Goals\n      Growth\n    Risks\n      Cost\n      Time";

test("explore written before the Mermaid text doesn't finalize the diagram before it is complete", async function()
{
  for (const before of [{ explore: true }, { explore: "true" }, { explore: false }, { explore: "yes" }, { postLayout: "elk", explore: true }])
  {
    const { seen, partial } = mermaidPartialHandler();

    streamMermaid(partial, before, MIND_MAP, {});
    await new Promise(setImmediate);

    assert.equal(seen.previewed.length, MIND_MAP.split("\n").length, label(before));
    assert.deepEqual(seen.finalized, [], label(before));
  }
});

test("a key written after the Mermaid text still finalizes it early, with the whole text", async function()
{
  for (const [before, after] of [[{}, { explore: true }], [{ explore: true }, { postLayout: "elk" }], [{}, { postLayout: "elk", explore: true }]])
  {
    const { seen, partial } = mermaidPartialHandler();

    streamMermaid(partial, before, MIND_MAP, after);
    await new Promise(setImmediate);

    assert.deepEqual(seen.finalized, [MIND_MAP], label([before, after]));
  }
});
