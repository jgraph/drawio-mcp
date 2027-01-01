import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../lib/server.js";
import { edgeVersionsOf, toolServerSections, withEdgeVersion } from "../lib/sections.js";
import { judge } from "../lib/report.js";

// A stand-in for @drawio/mcp that a test can make wrong: CHANGE is code that
// gets the XML and the tool's arguments and returns what is saved
const SERVER = `
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Worker } from "node:worker_threads";

let said = "Saved";
const change = async function(xml, args) { CHANGE };

createInterface({ input: process.stdin }).on("line", async function(line)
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
    let xml = args.content;

    // Its routing and its layout change something, as the real ones do
    xml = (args.routing != null && !xml.includes("libavoidRouting")) ? xml.replace('style="a', 'style="libavoidRouting=1;a') : xml;
    xml = (args.postLayout != null) ? xml.replace('x="10"', 'x="20"') : xml;
    writeFileSync(args.path, await change(xml, args));
    answer({ content: [{ type: "text", text: said }] });
  }
});
`;
const EDGE_VERSION = `export function createEdgeVersions()
{
  return { take: function(xml) { return { xml: xml, versions: { e: 1 } }; } };
}`;
// Says how far its clock goes in 300 ms; the real servers route in such a thread
const THREAD = `import { parentPort } from "node:worker_threads";
const start = Date.now();
setTimeout(function() { parentPort.postMessage(Date.now() - start); }, 300);`;
const DIAGRAMS = [1, 2, 3].map(function(i)
{
  return { name: "written:" + i, xml: '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="s" vertex="1" parent="1">' +
    '<mxGeometry x="10" y="' + i + '" width="80" height="40" as="geometry"/></mxCell><mxCell id="e" style="a=1" edge="1" parent="1" source="s">' +
    '<mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>' };
});

// How the last release generates: its files say so, and stay when they come again
const BEFORE = `return xml.includes("made=1") ? xml : xml.replace("a=1", "a=1;made=1");`;

// The sections that route the last release's files again
const OWN_CORE = " with the core in the package";
const FROM_OWN = " from the core in the package";
const routedAgain = function(what)
{
  return ["", FROM_OWN].flatMap(function(from)
  {
    return ["", OWN_CORE].map(function(core) { return what + from + " whose lines stay, routed again" + core; });
  });
};
const ROUTED_AGAIN = routedAgain("a routed file");
const MARKED_AGAIN = routedAgain("a file drawn with edgeVersion=1");
const AGAIN = [...ROUTED_AGAIN, ...MARKED_AGAIN];

// Loads the routing core as src/libavoid-pass.js does: draw.io's by eval, the
// one in the package as a module. Both say in globalThis.x where a line goes.
const LOADS_CORE = `if (args.routing != null)
  {
    const { ROUTING_CORE } = await import("./cdn-cache.js");

    try
    {
      (0, eval)(readFileSync(ROUTING_CORE.url, "utf-8"));
    }
    catch (e)
    {
      console.error("[libavoid] routing core CDN/cache unavailable (" + e.message + "); using the vendored copy");
      await import("../vendor/libavoid/libavoid-routing.js");
    }

    if (globalThis.x === undefined) { throw new Error("no core"); }
  }`;

// Gives the first line of a diagram that has no waypoints one, as routing does
function via(x)
{
  return `.replace('<mxGeometry relative="1" as="geometry"/>', '<mxGeometry relative="1" as="geometry"><Array as="points"><mxPoint x="${x}" y="9"/></Array></mxGeometry>')`;
}

async function verdictOf(t, change, before = BEFORE, diagrams = DIAGRAMS, vendored = "globalThis.x = null;")
{
  const root = mkdtempSync(join(tmpdir(), "release-check-test-"));

  t.after(function() { rmSync(root, { recursive: true, force: true }); });

  writeFileSync(join(root, "core.js"), "globalThis.x = null;");

  function make(name, code, core)
  {
    const src = join(root, name, "src");
    const vendor = join(root, name, "vendor/libavoid");

    mkdirSync(src, { recursive: true });
    mkdirSync(vendor, { recursive: true });
    writeFileSync(join(vendor, "libavoid-routing.js"), core);
    writeFileSync(join(root, name, "package.json"), '{ "type": "module" }');
    writeFileSync(join(src, "cdn-cache.js"), 'export const ROUTING_CORE = { url: "" }; export const ELK_BUNDLE = { url: "" };');
    writeFileSync(join(src, "index.js"), SERVER.replace("CHANGE", function() { return code; }));
    writeFileSync(join(src, "edge-version.js"), EDGE_VERSION);
    writeFileSync(join(src, "thread.js"), THREAD);

    return join(root, name);
  }

  return judge(await toolServerSections({ before: make("before", before, "globalThis.x = null;"), after: make("after", change, vendored) },
    { routing: join(root, "core.js"), elk: "/elk.js" }, diagrams, 4, join(root, "cache")));
}

function failing(verdict)
{
  return verdict.sections.filter(function(s)
  {
    return s.different.length + s.failed.length > 0 || s.problem != null;
  }).map(function(s) { return s.title; });
}

test("a release that saves everything as the last one did passes", async function(t)
{
  const verdict = await verdictOf(t, "return xml;");

  assert.deepEqual(failing(verdict), []);
  assert.equal(verdict.passed, true);
  assert.equal(verdict.sections.length, 14);
});

test("one that generates new diagrams differently, and leaves those that were output, passes", async function(t)
{
  const verdict = await verdictOf(t, `return xml.includes("made=1") ? xml : xml.replace("a=1", "a=2").replace('width="80"', 'width="120"');`);

  assert.deepEqual(failing(verdict), []);
  assert.equal(verdict.passed, true);
  assert.deepEqual(verdict.sections.map(function(s) { return s.compared; }), Array(14).fill(3));
});

test("one that changes only diagrams that were output fails", async function(t)
{
  const verdict = await verdictOf(t, `return xml.includes("made=1") ? xml.replace('width="80"', 'width="81"') : xml;`);

  assert.equal(verdict.different, 3);
  assert.equal(failing(verdict).length, 14);
});

test("a line the last release draws anew when asked again may get another route, one it leaves may not", async function(t)
{
  // Routed again, the last release moves the line of the second diagram
  const before = `return (args.routing != null && xml.includes("made=1") && xml.includes('y="2"')) ? xml${via(5)} :
    xml.includes("made=1") ? xml : xml.replace("a=1", "a=1;made=1");`;
  const again = function(y) { return `return (args.routing != null && xml.includes('y="${y}"')) ? xml${via(7)} : xml;`; };
  const free = await verdictOf(t, again(2), before);

  assert.deepEqual(failing(free), []);
  assert.equal(free.sections.find(function(s) { return s.title === AGAIN[0]; }).compared, 3);
  assert.deepEqual(failing(await verdictOf(t, again(1), before)), AGAIN);
});

test("beside a line the last release draws anew, the lines and shapes it leaves still have to stay", async function(t)
{
  // A second line, f, in every diagram. Routed again, the last release moves e in all of them and leaves f
  const diagrams = DIAGRAMS.map(function(d)
  {
    return { name: d.name, xml: d.xml.replace("</root>", '<mxCell id="f" style="b=1" edge="1" parent="1" source="s"><mxGeometry relative="1" as="geometry"/></mxCell></root>') };
  });
  const before = `return !xml.includes("made=1") ? xml.replace("a=1", "a=1;made=1") : (args.routing != null) ? xml${via(5)} : xml;`;
  const again = function(change) { return "return (args.routing != null) ? xml" + change + " : xml;"; };
  const free = await verdictOf(t, again(via(7)), before, diagrams);

  assert.deepEqual(failing(free), [], "another route for the line that is drawn anew");

  for (const [what, change] of Object.entries({
    "a line that was left": via(7) + '.replace("b=1", "b=2")',
    "a shape": via(7) + '.replace(\'width="80"\', \'width="81"\')',
    "the look of the line drawn anew": via(7) + '.replace("a=1", "a=1;endArrow=none")',
    "its label": via(7) + '.replace(\'id="e"\', \'id="e" value="new"\')',
    "its end": via(7) + '.replace(\'source="s"\', "")',
    "its place in the order": via(7) + '.replace(/(<mxCell id="e".*?<\\/mxCell>)(<mxCell id="f".*?<\\/mxCell>)/, "$2$1")',
    "the line drawn anew is gone": '.replace(/<mxCell id="e".*?<\\/mxCell>/, "")' }))
  {
    const verdict = await verdictOf(t, again(change), before, diagrams);

    assert.deepEqual(failing(verdict), AGAIN, what);
    assert.equal(verdict.different, 3, what);
  }
});

test("a line of which the last release changes only the look keeps its route", async function(t)
{
  const before = `return !xml.includes("made=1") ? xml.replace("a=1", "a=1;made=1") : (args.routing != null) ? xml.replace("a=1", "a=5") : xml;`;

  assert.deepEqual(failing(await verdictOf(t, before, before)), []);
  assert.deepEqual(failing(await verdictOf(t, before.replace('"a=5")', '"a=5")' + via(7)), before)), AGAIN);
});

test("a last release that leaves no line when asked again leaves nothing to check, which is no pass", async function(t)
{
  const same = `return !xml.includes("made=1") ? xml.replace("a=1", "a=1;made=1") : (args.routing != null) ? xml${via(5)} : xml;`;

  assert.deepEqual(failing(await verdictOf(t, same, same)), AGAIN);
});

test("one that the last release can't generate is a failure, not left out", async function(t)
{
  const verdict = await verdictOf(t, "return xml;", `if (xml.includes('y="3"')) { throw new Error("no"); } ` + BEFORE);

  assert.equal(verdict.passed, false);
  assert.ok(verdict.sections.every(function(s) { return s.failed.length === 1; }));
});

test("one that writes the same drawing in other words passes", async function(t)
{
  const verdict = await verdictOf(t, `return xml.replace(' edge="1"', "").replace('<mxCell id="e"', '<mxCell edge="1" id="e"').replace(/></g, ">\\n<");`);

  assert.deepEqual(failing(verdict), []);
});

test("a shape that moves, in one diagram of the set, fails it", async function(t)
{
  const verdict = await verdictOf(t, `return xml.replace('y="2"', 'y="3"');`);

  assert.equal(verdict.passed, false);
  assert.equal(verdict.different, 1);
  assert.equal(failing(verdict).length, 14);
});

test("a routed line that is drawn differently when it is routed again fails it, only there", async function(t)
{
  const verdict = await verdictOf(t, `return (args.routing == null) ? xml : xml.replace('relative="1" as="geometry"/>',
    'relative="1" as="geometry"><Array as="points"><mxPoint x="5" y="5"/></Array></mxGeometry>');`);

  assert.equal(verdict.passed, false);
  assert.equal(verdict.different, 3);
  assert.deepEqual(failing(verdict), AGAIN);
});

test("an option that only gives the page another id has done nothing", async function(t)
{
  const saves = `return args.content.includes("<mxfile>") ? args.content : args.content.replace("<mxGraphModel>", '<mxfile><diagram id="' + Math.random() + '"><mxGraphModel>') + "</diagram></mxfile>";`;
  const verdict = await verdictOf(t, saves, saves);

  assert.deepEqual(verdict.sections.filter(function(s) { return s.problem != null; }).map(function(s) { return s.title; }),
    ["a routed file, saved again", "a routed file" + FROM_OWN + ", saved again", "a file laid out with ELK, saved again"]);
});

test("a file that was drawn with a released edgeVersion is compared too", async function(t)
{
  const verdict = await verdictOf(t, `return xml.replace("edgeVersion=1;", "edgeVersion=1;b=1;");`);

  assert.deepEqual(failing(verdict), ["a file drawn with edgeVersion=1, saved again", "a file drawn with edgeVersion=1" + FROM_OWN + ", saved again", ...MARKED_AGAIN]);
});

test("a line that was drawn with a released edgeVersion and stays when it is routed again has to go on staying", async function(t)
{
  const verdict = await verdictOf(t, `return (args.routing != null && xml.includes("edgeVersion=1")) ? xml${via(7)} : xml;`);

  assert.equal(verdict.passed, false);
  assert.equal(verdict.different, 3);
  assert.deepEqual(failing(verdict), MARKED_AGAIN);
});

// The sections of a tool server that can't reach draw.io's CDN
const OFFLINE = AGAIN.filter(function(title) { return title.endsWith(OWN_CORE); });
const MOVES = LOADS_CORE + ` return (globalThis.x != null) ? xml${via(7)} : xml;`;

test("the core in the package may be the one that both use, and its notice is no error", async function(t)
{
  const verdict = await verdictOf(t, MOVES);

  assert.deepEqual(failing(verdict), []);
  assert.equal(verdict.passed, true);
});

test("another core in the package that moves lines which stay fails it, though draw.io's core is what both use otherwise", async function(t)
{
  const verdict = await verdictOf(t, MOVES, BEFORE, DIAGRAMS, "globalThis.x = 7;");

  assert.equal(verdict.passed, false);
  assert.equal(verdict.different, 3);
  assert.deepEqual(failing(verdict), OFFLINE);
});

test("a release that draws a line anew only with the core in its package fails", async function(t)
{
  const change = `const { ROUTING_CORE } = await import("./cdn-cache.js");

    return (args.routing != null && !ROUTING_CORE.url.endsWith("core.js")) ? xml${via(7)} : xml;`;
  const verdict = await verdictOf(t, change);

  assert.deepEqual(failing(verdict), OFFLINE);
  assert.equal(verdict.different, 3);

  // Only the lines that were drawn with a released edgeVersion
  const marked = await verdictOf(t, change.replace("args.routing != null", '$& && xml.includes("edgeVersion=1")'));

  assert.deepEqual(failing(marked), MARKED_AGAIN.filter(function(title) { return title.endsWith(OWN_CORE); }));
  assert.equal(marked.different, 3);
});

test("a core in the package that is none once it is loaded as a module fails it", async function(t)
{
  // By eval its variable is a global one, in a module it isn't
  const verdict = await verdictOf(t, MOVES, BEFORE, DIAGRAMS, "var x = null;");

  assert.equal(verdict.passed, false);
  assert.deepEqual(failing(verdict), OFFLINE);
});

test("lines that draw.io's core routed have to stay with the core in the package too", async function(t)
{
  // Only what the last release routed with draw.io's core has the sign cdn=1
  const drawn = LOADS_CORE + ` const { ROUTING_CORE: core } = await import("./cdn-cache.js");
    const online = args.routing != null && core.url.endsWith("core.js");
    return xml.includes("made=1") ? xml : xml.replace("a=1", online ? "a=1;made=1;cdn=1" : "a=1;made=1");`;
  const verdict = await verdictOf(t, LOADS_CORE + ` return (globalThis.x != null && xml.includes("cdn=1")) ? xml${via(7)} : xml;`,
    drawn, DIAGRAMS, "globalThis.x = 7;");

  assert.equal(verdict.passed, false);
  assert.deepEqual(failing(verdict), [ROUTED_AGAIN[1], MARKED_AGAIN[1]]);
});

// The last release, whose files say with own=1 that the core in its package routed them
const BEFORE_OWN = LOADS_CORE + ` const { ROUTING_CORE: core } = await import("./cdn-cache.js");
  const offline = args.routing != null && !core.url.endsWith("core.js");
  return xml.includes("made=1") ? xml : xml.replace("a=1", offline ? "a=1;made=1;own=1" : "a=1;made=1");`;

test("lines that the core in the package routed have to stay with draw.io's core too", async function(t)
{
  const verdict = await verdictOf(t, LOADS_CORE + ` const { ROUTING_CORE: core } = await import("./cdn-cache.js");
    return (args.routing != null && core.url.endsWith("core.js") && xml.includes("own=1")) ? xml${via(7)} : xml;`, BEFORE_OWN);

  assert.equal(verdict.passed, false);
  assert.equal(verdict.different, 3);
  assert.deepEqual(failing(verdict), [ROUTED_AGAIN[2], MARKED_AGAIN[2]]);
});

test("a file that the core in the package routed has to stay when it is only saved again", async function(t)
{
  const verdict = await verdictOf(t, `return (args.routing == null && xml.includes("own=1")) ? xml.replace('width="80"', 'width="81"') : xml;`, BEFORE_OWN);

  assert.equal(verdict.passed, false);
  assert.equal(verdict.different, 3);
  assert.deepEqual(failing(verdict), ["a routed file" + FROM_OWN + ", saved again", "a file drawn with edgeVersion=1" + FROM_OWN + ", saved again"]);
});

test("a release that fails, ends, or leaves out the routing or its core doesn't pass", async function(t)
{
  const cases = {
    fails: `throw new Error("no");`,
    ends: "process.exit(0);",
    "routes nothing": `return xml.replace("libavoidRouting=1;", "");`,
    "gives up routing": `said = "NOTE: the libavoid routing did not finish (timeout)"; return xml;`,
    "gives up the layout": `said = "NOTE: the ELK layout pass could not run (timeout)"; return xml;`,
    "uses another core": `if (args.routing != null) { console.error("CDN unavailable"); await new Promise((r) => setTimeout(r, 200)); } return xml;`
  };

  await Promise.all(Object.entries(cases).map(async function([name, change])
  {
    assert.equal((await verdictOf(t, change)).passed, false, name);
  }));
});

test("the clock is slow in the servers' threads too, so that no time limit decides a route", async function(t)
{
  // Saves another style where the clock of a thread goes on in 300 ms
  const change = `if (args.routing == null) { return xml; }
    const worker = new Worker(new URL("./thread.js", import.meta.url));
    const ms = await new Promise(function(resolve) { worker.on("message", resolve); });
    return (ms > 5) ? xml.replace("a=1", "a=2") : xml;`;

  assert.deepEqual(failing(await verdictOf(t, change)), []);
});

test("a server that doesn't answer is given up", async function(t)
{
  const dir = mkdtempSync(join(tmpdir(), "release-check-test-"));

  t.after(function() { rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "silent.mjs"), `import { createInterface } from "node:readline";
    createInterface({ input: process.stdin }).on("line", function(line)
    {
      const m = JSON.parse(line);
      if (m.method === "initialize") { console.log("no JSON"); console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} })); }
    });`);

  const server = startServer({ args: [join(dir, "silent.mjs")] });

  await assert.rejects(server.call("create_diagram", {}, 200));
  server.close();
});

test("marks every edge, and nothing else, as newly drawn", function()
{
  const mark = function(cell) { return withEdgeVersion(cell, 2); };

  assert.equal(mark('<mxCell id="a" style="b=1" edge="1"/>'), '<mxCell id="a" style="b=1;edgeVersion=2;" edge="1"/>');
  assert.equal(mark("<mxCell edge='1' style='b=1;;'>"), "<mxCell edge='1' style='b=1;edgeVersion=2;'>");
  assert.equal(mark('<mxCell value="a>b $1 $&" edge="1" style="">'), '<mxCell value="a>b $1 $&" edge="1" style="edgeVersion=2;">');
  assert.equal(mark('<mxCell value="x" edge="1">'), '<mxCell style="edgeVersion=2;" value="x" edge="1">');
  assert.equal(mark('<mxCell value=" edge=1" style="c=$&" vertex="1">'), '<mxCell value=" edge=1" style="c=$&" vertex="1">');
  assert.equal(mark('<mxCell edge="1" style="c=$&"/>'), '<mxCell edge="1" style="c=$&;edgeVersion=2;"/>');
});

test("reads from a release which edgeVersion it knows", async function(t)
{
  const folder = mkdtempSync(join(tmpdir(), "release-check-test-"));

  t.after(function() { rmSync(folder, { recursive: true, force: true }); });

  const without = function(name, version)
  {
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: name, version: version }));

    return edgeVersionsOf(join(folder, "edge-version.js"), join(folder, "package.json"));
  };

  assert.deepEqual(await without("@drawio/mcp", "1.15.4"), [], "from before the first number");
  assert.deepEqual(await without("@drawio/mcp", "1.9.12"), []);
  assert.deepEqual(await without("@drawio/mcp-app", "1.16.2"), []);

  // One that has to have it: a file that was moved must not end the comparison
  for (const [name, version] of [["@drawio/mcp", "1.15.5"], ["@drawio/mcp", "2.0.0"], ["@drawio/mcp-app", "1.16.3"], ["@drawio/other", "1.0.0"], ["__proto__", "1.0.0"],
    ["@drawio/mcp", undefined]])
  {
    await assert.rejects(without(name, version), /edgeVersion/, name + " " + version);
  }

  // This checkout's own, each as it reads it itself
  const own = new URL("../../shared/edge-version.js", import.meta.url);
  const now = await edgeVersionsOf(fileURLToPath(own), null);
  const { versionOf } = (await import(own.href)).createEdgeVersions();

  assert.ok(now.length >= 1);
  assert.deepEqual(now.map(function(mark) { return versionOf("edgeVersion=" + mark); }), now.map(function(_, i) { return i + 1; }));

  // The releases with version 2 only say how they read a number, later ones what
  // is written for each version; one with marks that it doesn't read itself says
  // nothing
  const from = function(name, code)
  {
    writeFileSync(join(folder, name), code);

    return edgeVersionsOf(join(folder, name), null);
  };

  assert.deepEqual(await from("two.mjs", "export function createEdgeVersions() { return { take: function() { return { versions: { e: 2 } }; } }; }"), [1, 2]);
  assert.deepEqual(await from("three.mjs", 'const marks = ["1", "2", "v3"]; export function createEdgeVersions() { return { marks: marks, ' +
    'versionOf: function(style) { return marks.indexOf(style.slice("edgeVersion=".length)) + 1; } }; }'), ["1", "2", "v3"], "as they are written");
  await assert.rejects(from("wrong.mjs", 'export function createEdgeVersions() { return { marks: ["1", "v2"], versionOf: function() { return 1; } }; }'), /edgeVersions are written/);

  // A hole in the list is a version without a mark, which would be drawn as "undefined"
  await assert.rejects(from("hole.mjs", 'const marks = ["1", , "v3"]; export function createEdgeVersions() { return { marks: marks, versionOf: function(style) ' +
    '{ return ["1", "2", "v3"].indexOf(style.slice("edgeVersion=".length)) + 1; } }; }'), /edgeVersions are written/);

  // Nor does one that leaves out a version it reads, which would not be compared:
  // a number, the newest one for every higher number or not, or its own mark
  const reading = function(marks, body)
  {
    return "export function createEdgeVersions() { return { marks: " + JSON.stringify(marks) + ", versionOf: function(style) " +
      '{ const value = style.slice("edgeVersion=".length); ' + body + " } }; }";
  };
  const capped = function(newest) { return "if (/^[0-9]+$/.test(value)) { return Math.min(Number(value), " + newest + "); } "; };
  const marked = 'return ["1", "2", "v3"].indexOf(value) + 1;';

  await assert.rejects(from("short-number.mjs", reading(["1", "2"], capped(3) + "return 0;")), /leaves out/);
  await assert.rejects(from("short-exact.mjs", reading(["1", "2"], 'return ["1", "2", "3"].indexOf(value) + 1;')), /leaves out/);
  await assert.rejects(from("short-mark.mjs", reading(["1", "2"], capped(2) + marked)), /leaves out/);

  // Every higher number is version 2 for good there, also with a version 3
  assert.deepEqual(await from("whole.mjs", reading(["1", "2", "v3"], capped(2) + marked)), ["1", "2", "v3"]);
});
