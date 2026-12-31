import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { asPage, chatsOf } from "../lib/sections.js";
import { painted, ready, routeIn, show, startBrowser } from "../lib/viewer.js";

const browserTools = createRequire(import.meta.url)("../../plugins/claude-code/skills/drawio/scripts/mermaid-to-drawio.js");
const PAGE = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" vertex="1" parent="1"/></root></mxGraphModel>';
const LAYERS = [["0", "0,0,0,0", "", ""], ["1", "0,0,0,0", "", ""]];

test("a diagram with cells of which the viewer paints none is an error, not alike", function()
{
  assert.throws(function() { painted({ drawn: LAYERS }, PAGE); }, /painted none/);
  assert.throws(function() { painted({ drawn: [] }, PAGE.replaceAll('"', "'")); }, /painted none/);
  // An opened chat always has to paint something
  assert.throws(function() { painted({ drawn: LAYERS }, null); }, /painted none/);
});

test("a painted shape, a line without a box and a page that has no cells are results", function()
{
  const shape = { drawn: [...LAYERS, ["a", "10,20,120,60", "", ""]] };
  const line = { drawn: [...LAYERS, ["e", "0,0,0,0", "10,10 10,10", ""]] };
  const none = { drawn: LAYERS };

  assert.equal(painted(shape, PAGE), shape);
  assert.equal(painted(line, null), line);
  assert.equal(painted(none, PAGE.replace(/<mxCell id="a".*?\/>/, "")), none);
});

test("a chat in a file is opened as its first page, any other as it is", function()
{
  const file = '<mxfile host="x"><diagram name="A">' + PAGE + '</diagram><diagram name="B">' + PAGE.replace('"a"', '"b"') + "</diagram></mxfile>";
  const plain = { xml: PAGE, routing: "libavoid" };
  const text = { mermaid: "flowchart TD\nA-->B" };
  const cut = { xml: "<mxfile><diagram>" };

  assert.deepEqual(asPage({ xml: file, keepRoutes: true }), { xml: PAGE, keepRoutes: true });
  assert.equal(asPage(plain), plain);
  assert.equal(asPage(text), text);
  assert.equal(asPage(cut), cut);

  for (const prologue of ['<?xml version="1.0" encoding="UTF-8"?>\n', "\ufeff<!-- <mxGraphModel/> -->\n", '<?xml version="1.0"?><!-- a --> <?b c?>\n<!-- d -->'])
  {
    assert.deepEqual(asPage({ xml: prologue + file }), { xml: PAGE }, prologue);
    assert.equal(asPage({ xml: prologue + PAGE }).xml, prologue + PAGE);
  }

  assert.deepEqual(asPage({ xml: file.replace("<diagram", "<!-- <mxGraphModel></mxGraphModel> --><diagram") }), { xml: PAGE }, "a comment is no page");
});

const OTHER = PAGE.replace('"a"', '"other"');
const LITERAL = PAGE.replace('vertex="1" parent="1"/>', 'vertex="1" parent="1"><note><![CDATA[a <!-- b --> <?c d?> </mxGraphModel> e]]></note></mxCell>');

test("the page of a file is its own XML to the byte, also what only looks like a comment or a page", function()
{
  const file = function(inner) { return '<mxfile note="</diagram> > <mxGraphModel>"><!-- ' + OTHER + " --><diagram>" + inner + "</diagram><diagram>" + OTHER + "</diagram></mxfile>"; };

  assert.equal(asPage({ xml: file(LITERAL) }).xml, LITERAL);
  assert.equal(asPage({ xml: file("<mxGraphModel/>") }).xml, "<mxGraphModel/>");
  assert.equal(asPage({ xml: file("<![CDATA[" + OTHER + "]]>" + PAGE) }).xml, PAGE);
});

test("the router gets the same page of a diagram as an opened chat", async function()
{
  let read = null;
  const page = { run: async function(fn, job) { return fn(job); } };
  const stubs = { window: globalThis, releaseCheckSeed: function() {}, __libavoidReady: Promise.resolve({}), document: { createElement: function() { return { style: {}, remove: function() {} }; }, body: { appendChild: function() {} } },
    Graph: function() { Object.assign(this, { view: { validate: function() {} }, getModel: function() {}, destroy: function() {} }); },
    mxUtils: { parseXml: function(xml) { read = xml; return { documentElement: {} }; }, getXml: function() { return ""; } }, mxCodec: function() { this.decode = this.encode = function() {}; },
    edgesCrossShapes: function() {}, routeWithLibavoid: function() {}, releaseCheckDrawn: function() { return [["a", "0,0,1,1", "", ""]]; } };

  try
  {
    Object.assign(globalThis, stubs);

    for (const [xml, expected] of [["<!-- " + OTHER + " -->" + PAGE, PAGE], ["<mxfile><!-- " + OTHER + " --><diagram>" + LITERAL + "</diagram></mxfile>", LITERAL], [LITERAL, LITERAL], ["<root/>", "<root/>"]])
    {
      await routeIn(page, { xml: xml, keep: false });
      assert.equal(read, expected);
    }
  }
  finally
  {
    Object.keys(stubs).forEach(function(key) { delete globalThis[key]; });
  }
});

// Results of n diagrams, where change makes the new release's from the last one's
function results(kind, n, change)
{
  const before = Array.from({ length: n }, function(_, i) { return { value: { xml: "<" + kind + i + "/>" } }; });

  return { names: before.map(function(_, i) { return kind + ":" + i; }), before: before,
    after: before.map(function(result, i) { return { value: change({ ...result.value }, i) }; }) };
}

test("part of the results is opened as a chat, and all of those that must be", function()
{
  const same = function(payload) { return payload; };
  const { chats, more } = chatsOf({ ...results("written", 100, same), first: 5 });

  assert.deepEqual(chats.map(function(job) { return job.name; }), ["written:5", "written:25", "written:45", "written:65", "written:85"]);
  assert.deepEqual(more, []);
  assert.deepEqual(chats[0].args, { xml: "<written5/>" }, "what the viewer gets first is what the model sent");
  assert.equal(chatsOf({ ...results("text", 30, same), whole: true }).chats.length, 30);

  assert.equal(chatsOf(results("recorded", 30, same)).chats.length, 30, "every recorded one: those are the known hard cases");

  const failed = results("written", 10, same);

  failed.before[0] = { error: "no" };
  assert.deepEqual(chatsOf(failed).chats, [{ name: "written:0", missing: "no" }], "one that the last release couldn't make isn't left out unseen");
  assert.equal(chatsOf({ ...results("written", 100, same), after: undefined, first: 5 }).chats.length, 5, "the last release's own results need no new ones");
});

test("a result with a key that the last release didn't have is opened, wherever it is", function()
{
  const rare = results("written", 100, function(payload, i) { return (i === 33) ? { ...payload, turned: true } : payload; });
  const { chats, more } = chatsOf(rare);

  assert.ok(!chats.some(function(job) { return job.name === "written:33"; }));
  assert.deepEqual(more.map(function(job) { return job.name; }), ["written:33"]);
  assert.equal(more[0].today.turned, true);
  assert.equal(more[0].payload.turned, undefined);

  // One on every result: as many as the time allows, from all over the set
  const all = chatsOf(results("written", 1000, function(payload) { return { ...payload, turned: true }; })).more;

  assert.equal(all.length, 40);
  assert.ok(Number(all[39].name.slice(8)) > 900);
});

test("a browser that can't start its sandbox is started without it, any other failure ends the check", async function()
{
  const start = async function(code)
  {
    const log = [];
    const browser = await startBrowser(function(args)
    {
      log.push(args.join(" "));

      return { args: args, close: async function() { log.push("closed"); } };
    }, async function(cdp)
    {
      if (!cdp.args.includes("--no-sandbox"))
      {
        throw Object.assign(new Error("exited"), { code: code });
      }
    }).catch(function(e) { return e; });

    return { browser: browser, log: log };
  };

  const without = await start("NO_SANDBOX");

  assert.deepEqual(without.log, ["", "closed", "--no-sandbox"]);
  assert.deepEqual(without.browser.args, ["--no-sandbox"]);

  const other = await start("EXITED");

  assert.deepEqual(other.log, ["", "closed"]);
  assert.equal(other.browser.message, "exited");
});

test("a chat is at rest once its layout and its conversion are done, however long they take", async function()
{
  // What the page of the app has in its global scope, as far as show() uses it
  const page = { streamGraph: null, routingApplied: false, sourceRender: null, pendingAnimCellIds: [], animDebounceTimer: null,
    serializeGraphXml: function(graph) { return graph.xml; }, releaseCheckDrawn: function() { return []; },
    applyPostLayout: function(graph, algorithm, onDone) { setTimeout(function() { graph.xml = "laid out"; onDone(true); }, 700); },
    app: { ontoolinput: function() { page.streamGraph = globalThis.streamGraph = { xml: "as sent" }; }, ontoolresult: function(result)
    {
      if (JSON.parse(result.content[0].text).postLayout != null)
      {
        globalThis.applyPostLayout(page.streamGraph, "elk", function() {});
      }
      else
      {
        globalThis.sourceRender = {};
        setTimeout(function() { page.streamGraph.xml = "converted"; globalThis.sourceRender = null; }, 700);
      }
    } } };

  try
  {
    globalThis.window = globalThis;
    Object.assign(globalThis, page);

    assert.deepEqual(await show({ args: {}, payload: { xml: "<a/>", postLayout: "elk" }, quiet: 200 }),
      { note: "routed: false, laid out: true", xml: "laid out", drawn: [] });
    assert.deepEqual(await show({ args: {}, payload: { mermaid: "flowchart" }, quiet: 200 }), { note: "routed: false, laid out: false", xml: "converted", drawn: [] });
  }
  finally
  {
    Object.keys(page).concat("window").forEach(function(key) { delete globalThis[key]; });
  }
});

test("a transition that a label only declares keeps no chat from its rest, one of the app's does", { skip: browserTools.findBrowser() == null && "no Chrome, Edge or Chromium found (set CHROME_PATH)" }, async function(t)
{
  const cdp = await startBrowser(function(more) { return browserTools.launch(browserTools.findBrowser(), more); }, function(b) { return b.send("Target.getTargets", {}); });

  t.after(function() { return cdp.close(); });

  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: targetId, flatten: true });
  const drawnWith = async function(label)
  {
    // The app's global scope as far as show() uses it; the edge is drawn for 700 ms
    const page = function(html)
    {
      document.body.innerHTML = '<div><svg><g id="edge" style="transition: opacity 0.3s ease-out;"></g><g><foreignObject>' + html + "</foreignObject></g></svg></div>";
      Object.assign(window, { streamGraph: { container: document.body.firstChild, xml: "fading" }, routingApplied: false, sourceRender: null, pendingAnimCellIds: [],
        animDebounceTimer: null, serializeGraphXml: function(graph) { return graph.xml; }, releaseCheckDrawn: function() { return []; },
        app: { ontoolinput: function() {}, ontoolresult: function() {} } });
      setTimeout(function() { document.getElementById("edge").style.transition = ""; streamGraph.xml = "at rest"; }, 700);
    };
    const res = await cdp.send("Runtime.evaluate", { expression: "(" + page.toString() + ")(" + JSON.stringify(label) + "); Promise.race([(" + show.toString() +
      ')({ args: {}, payload: {}, quiet: 200 }), new Promise(function(resolve) { setTimeout(resolve, 5000, { xml: "still busy" }); })])', awaitPromise: true, returnByValue: true }, sessionId);

    assert.equal(res.exceptionDetails, undefined, res.exceptionDetails?.exception?.description);

    return res.result.value.xml;
  };

  for (const label of ["<div>label</div>", '<div style="transition: none;">label</div>', '<b style="transition: color 1s;">label</b>',
    '<div><svg><g style="transition: opacity 1s;"></g></svg></div>'])
  {
    assert.equal(await drawnWith(label), "at rest", label);
  }
});

test("what the page's own styles do to a cell counts too, wherever they are set", { skip: browserTools.findBrowser() == null && "no Chrome, Edge or Chromium found (set CHROME_PATH)" }, async function(t)
{
  const cdp = await startBrowser(function(more) { return browserTools.launch(browserTools.findBrowser(), more); }, function(b) { return b.send("Target.getTargets", {}); });

  t.after(function() { return cdp.close(); });

  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: targetId, flatten: true });
  const drawnWith = async function(css, before)
  {
    const draw = function(style, prepare)
    {
      document.documentElement.innerHTML = "<head><style>" + style + '</style></head><body><p class="bar">b</p><div class="chat"><div class="graph"><svg width="90" height="90">' +
        '<defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs><g id="shape"><rect width="9" height="9" fill="url(#g)"/></g>' +
        '<g id="text"><foreignObject width="9" height="9"><div>label</div></foreignObject></g></svg></div></div></body>';

      const node = function(id) { return { node: document.getElementById(id), boundingBox: null }; };
      const state = { cell: { id: "a" }, x: 0, y: 0, width: 9, height: 9, shape: node("shape"), text: node("text") };

      prepare(document.getElementById("shape"));

      return JSON.stringify(window.releaseCheckDrawn({ view: { states: { visit: function(visit) { visit("a", state); } } } }));
    };
    const res = await cdp.send("Runtime.evaluate", { expression: "(" + ready.toString() + ")();(" + draw.toString() + ")(" + JSON.stringify(css) + "," + (before ?? function() {}).toString() + ")", returnByValue: true }, sessionId);

    assert.equal(res.exceptionDetails, undefined, res.exceptionDetails?.exception?.description);

    return res.result.value;
  };
  const plain = await drawnWith("");

  assert.equal(await drawnWith(""), plain);
  // What is around the diagram may change
  assert.equal(await drawnWith(".bar { opacity: 0; color: red; } .chat { padding: 3px; }"), plain);

  for (const css of [".graph { opacity: 0; }", ".chat { visibility: hidden; }", "body { display: none; }", ".chat { filter: invert(1); }", ".graph { transform: scale(0); }",
    ".graph { height: 0; overflow: hidden; }", "rect { fill: red; }", "#shape { opacity: 0.5; }", "foreignObject div { color: red; }", "stop { stop-color: red; }", "svg { font-size: 30px; }"])
  {
    assert.notEqual(await drawnWith(css), plain, css);
  }

  // The app ends a fade by clearing the transition, which Chrome still runs to
  // its end, and in a page that isn't in front its clock may stand still
  assert.equal(await drawnWith("", function(shape)
  {
    shape.style.opacity = "0";
    getComputedStyle(shape).opacity;
    shape.style.transition = "opacity 9s";
    shape.style.opacity = "1";
    getComputedStyle(shape).opacity;
    shape.style.transition = "";
    shape.style.opacity = "";
  }), await drawnWith("", function(shape) { shape.setAttribute("style", ""); }), "a cell that is still fading in is read as it is at rest");

  // One without an end is read at its start, whenever that is
  const flow = "@keyframes flow { to { stroke-dashoffset: 90px; } } rect { animation: flow 1s linear infinite; }";

  assert.equal(await drawnWith(flow, function() { document.getAnimations()[0].currentTime = 700; }), await drawnWith(flow), "an endless animation is read at its start");
});
