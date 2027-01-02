import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { buildHtml, createServer, resolveConvertFormats } from "../src/shared.js";
import { bundleSemanticEngine, VIEWER_GLOBALS } from "../src/semantic-bundle.js";
import { convertSource, serverConverts, typeName, FORMATS } from "../../shared/convert/index.js";
import { csvFields } from "../../shared/convert/csv.js";
import { convertPlantUml } from "../../shared/convert/plantuml.js";

// Mermaid, PlantUML and draw.io CSV converted on the server (shared/convert):
// editable draw.io cells, laid out and styled, syntax errors with their line
// and fix, what isn't drawn as a warning, and the types left to draw.io's
// own converters in the viewer. test/plantuml-csv.test.js has the viewer's
// path for PlantUML and CSV.

const flowchart = [
  "---",
  "title: Order flow",
  "---",
  "flowchart TD",
  "    A([Start]) --> B[Receive order]",
  "    B --> C{In stock?}",
  "    C -->|Yes| D[Pick and pack]",
  "    C -->|No| E[Back-order]",
  "    E -.-> F[(Inventory DB)]",
  "    D --> G[Ship]",
  "    G --> H([Done])",
  "    subgraph Warehouse",
  "      D",
  "      G",
  "    end",
  "    classDef warn fill:#fdd,stroke:#c00",
  "    class E warn"
].join("\n");

const er = [
  "erDiagram",
  "    CUSTOMER ||--o{ ORDER : places",
  "    CUSTOMER {",
  "        int id PK",
  "        string name",
  "    }",
  "    ORDER {",
  "        int id PK",
  "        int customer_id FK",
  "    }"
].join("\n");

const sequence = [
  "sequenceDiagram",
  "    autonumber",
  "    actor U as User",
  "    participant W as Web App",
  "    participant A as Auth Server",
  "    U->>W: Open login page",
  "    W->>+A: Redirect",
  "    alt valid credentials",
  "        A-->>-W: Authorization code",
  "    else invalid",
  "        A-->>U: Error page",
  "    end",
  "    Note over W,A: TLS everywhere"
].join("\n");

const plantSequence = [
  "@startuml",
  "title Checkout",
  "autonumber",
  "actor User as U",
  "participant \"Web Shop\" as W #lightblue",
  "box Backend",
  "  database DB",
  "end box",
  "U -> W ++ : add to cart",
  "W -> DB : save",
  "alt paid",
  "  DB --> W : ok",
  "else failed",
  "  DB -[#red]> W : error",
  "end",
  "return done",
  "== Later ==",
  "note over U, W : a note",
  "@enduml"
].join("\n");

const activity = [
  "@startuml",
  "|Customer|",
  "start",
  ":Place order;",
  "|#AntiqueWhite|Shop|",
  "if (In stock?) then (yes)",
  "  :Reserve items;",
  "else (no)",
  "  #pink:Back-order;",
  "endif",
  "fork",
  "  :Charge card;",
  "fork again",
  "  :Print label;",
  "end fork",
  "repeat",
  "  :Pack;",
  "repeat while (Complete?) is (no)",
  "-> shipped;",
  "stop",
  "@enduml"
].join("\n");

const csv = [
  "# label: %name%<br><i>%position%</i>",
  "# style: rounded=1;whiteSpace=wrap;html=1;fillColor=%fill%;",
  "# namespace: csv-",
  "# connect: {\"from\": \"manager\", \"to\": \"name\", \"invert\": true, \"label\": \"manages\"}",
  "# ignore: fill,manager",
  "# link: url",
  "# layout: auto",
  "name,position,manager,fill,url",
  "Ada,CEO,,#dae8fc,https://example.com/ada",
  "Bob,CTO,Ada,#d5e8d4,",
  "Cy,CFO,Ada,,"
].join("\n");

function cell(xml, id)
{
  const m = xml.match(new RegExp("<mxCell id=\"" + id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\"[^>]*>"));

  assert.ok(m, "no cell " + id);

  return m[0];
}

/**
 * The labels of the cells that have one, in the order of the cells.
 */
function valuesOf(xml)
{
  return Array.from(xml.matchAll(/<mxCell [^>]*?value="([^"]+)"/g), function(m) { return m[1]; });
}

function cells(xml)
{
  return (xml.match(/<mxCell\b/g) || []).length;
}

// ── Mermaid ──

test("a Mermaid flowchart becomes styled, laid-out draw.io cells", async function()
{
  const r = await convertSource("mermaid", flowchart);

  assert.equal(r.type, "flowchart");
  assert.deepEqual(r.warnings, []);
  assert.deepEqual({ nodes: r.stats.nodes, edges: r.stats.edges, groups: r.stats.groups }, { nodes: 8, edges: 7, groups: 1 });
  assert.equal(r.direction, "vertical");
  assert.equal(r.elk, false);
  assert.match(cell(r.xml, "C"), /value="In stock\?" style="rhombus;/);
  // classDef colors on the calm theme's step
  assert.match(cell(r.xml, "E"), /fillColor=#FFDDDD;strokeColor=#CC0000;/);
  // subgraph members inside their frame
  assert.match(cell(r.xml, "D"), /parent="Warehouse"/);
  assert.match(cell(r.xml, "G"), /parent="Warehouse"/);
  assert.match(cell(r.xml, "E-F"), /dashed=1;/);
  assert.match(cell(r.xml, "C-D"), /value="Yes"/);
  assert.match(cell(r.xml, "title"), /value="Order flow"/);
  // every vertex is placed
  assert.doesNotMatch(r.xml, /<mxGeometry width=/);
});

test("a Mermaid ER diagram becomes tables with keyed rows and labeled relationships", async function()
{
  const r = await convertSource("mermaid", er);

  assert.equal(r.type, "er");
  assert.match(cell(r.xml, "CUSTOMER.id"), /value="&lt;b&gt;PK id: int/);
  assert.match(r.xml, /<mxCell value="places" id="ORDER-CUSTOMER"[^>]*source="CUSTOMER\.id" target="ORDER\.customer_id"/);
  assert.match(r.xml, /startArrow=ERmandOne;endArrow=ERzeroToMany;/);
});

test("a Mermaid sequence diagram becomes lifelines, messages, activations and frames", async function()
{
  const r = await convertSource("mermaid", sequence);

  assert.equal(r.type, "sequence");
  assert.match(cell(r.xml, "U"), /shape=umlLifeline;.*participant=seqActorStick;/);
  assert.match(cell(r.xml, "msg1"), /value="1\. Open login page".*edgeStyle=sequenceEdgeStyle;/);
  assert.match(cell(r.xml, "A_activation"), /perimeter=orthogonalPerimeter;.*parent="A"/);
  assert.match(cell(r.xml, "alt"), /shape=umlFrame;/);
  assert.match(r.xml, /value="\[invalid\]"/);
  assert.match(r.xml, /value="TLS everywhere" style="shape=note;/);
});

test("a Mermaid syntax error names its line and how to fix it", async function()
{
  const unclosed = await convertSource("mermaid", "flowchart TD\n A --> B\n subgraph X\n C\n");
  const garbage = await convertSource("mermaid", "flowchart TD\n A --> B\n this is wrong ][\n");
  const header = await convertSource("mermaid", "sequencediagramm\n A->>B: hi");

  assert.equal(unclosed.error, "Mermaid syntax error on line 3 (`subgraph X`): the subgraph \"X\" has no `end`. " +
    "Fix: close every subgraph with a line `end`.");
  assert.match(garbage.error, /^Mermaid syntax error on line 3 \(`this is wrong \]\[`\): .* Fix: /);
  assert.match(header.error, /is not a Mermaid diagram type, .*here probably `sequenceDiagram`/);
});

test("Mermaid still streaming in is drawn as far as it goes", async function()
{
  const partial = await convertSource("mermaid", "flowchart TD\n A --> B\n subgraph X\n C\n", { partial: true });
  const block = await convertSource("mermaid", "sequenceDiagram\n A->>B: hi\n loop every day\n B->>A: ok\n", { partial: true });

  assert.equal(partial.error, undefined);
  assert.equal(partial.stats.groups, 1);
  assert.match(block.xml, /value="loop"/);
});

test("Mermaid types the server doesn't read are left to the viewer", async function()
{
  assert.deepEqual(await convertSource("mermaid", "gantt\n title x\n"), { fallback: true, type: "gantt" });
  assert.equal(serverConverts("mermaid", "gantt\n title x\n"), false);
  assert.equal(serverConverts("mermaid", flowchart), true);
  assert.equal(serverConverts("mermaid", er), true);
  assert.equal(serverConverts("mermaid", sequence), true);
});

test("a flowchart-elk header asks for ELK", async function()
{
  const r = await convertSource("mermaid", "flowchart-elk LR\n A --> B");

  assert.equal(r.elk, true);
  assert.equal(r.direction, "horizontal");
});

test("a Mermaid config that selects ELK asks for ELK, as in draw.io", async function()
{
  const unused = /Mermaid theme and config .* are not used/;
  const frontmatter = await convertSource("mermaid", "---\nconfig:\n  layout: elk\n---\nflowchart TD\n A --> B");
  const directive = await convertSource("mermaid", "%%{init: {\"flowchart\": {\"defaultRenderer\": \"elk\"}}}%%\nflowchart LR\n A --> B");
  const layout = await convertSource("mermaid", "%%{init: {'layout': 'elk'}}%%\ngraph TD\n A --> B");
  const themed = await convertSource("mermaid", "---\nconfig:\n  theme: dark\n  layout: elk\n---\nflowchart TD\n A --> B");
  const theme = await convertSource("mermaid", "%%{init: {\"theme\": \"dark\"}}%%\nflowchart TD\n A --> B");
  const er = await convertSource("mermaid", "---\nconfig:\n  layout: elk\n---\nerDiagram\n A ||--o{ B : has");

  assert.equal(frontmatter.elk, true);
  assert.deepEqual(frontmatter.warnings, []);
  assert.equal(directive.elk, true);
  assert.equal(directive.direction, "horizontal");
  assert.deepEqual(directive.warnings, []);
  assert.equal(layout.elk, true);
  // the rest of the config is still not used
  assert.equal(themed.elk, true);
  assert.match(themed.warnings.join("\n"), /^Apart from the ELK layout, the Mermaid theme and config/);
  assert.equal(theme.elk, false);
  assert.match(theme.warnings.join("\n"), unused);
  // an ER diagram has a layout of its own
  assert.match(er.warnings.join("\n"), unused);
});

test("a stray quote in Mermaid text doesn't swallow the lines after it", async function()
{
  const labels = function(r)
  {
    return [...r.xml.matchAll(/value="([^"]+)"/g)].map(function(m) { return m[1]; });
  };
  // a `"` in a sequence message or note is text
  const sequence = await convertSource("mermaid", "sequenceDiagram\n Alice->>Bob: The 27\" monitor\n Bob->>Alice: OK\n" +
    " Alice->>Bob: 12\" screen\n Note right of Bob: a \" note");
  // and in a comment or an accessibility line
  const comment = await convertSource("mermaid", "flowchart TD\n %% 3.5\" drive\n accTitle: a 27\" title\n A --> B\n B --> C");
  // a quote still open at the end opened no label
  const stray = await convertSource("mermaid", "flowchart TD\n A[\"ok\"] --> B\n B --> C[27\" monitor]\n C --> D");
  // a quoted label still runs over several lines
  const label = await convertSource("mermaid", "flowchart TD\n A[\"line one\n line two\"] --> B");

  assert.deepEqual(sequence.stats.edges, 3);
  assert.deepEqual(labels(sequence).slice(2), ["The 27&quot; monitor", "OK", "12&quot; screen", "a &quot; note"]);
  assert.equal(comment.stats.nodes, 3);
  assert.equal(comment.stats.edges, 2);
  assert.equal(stray.stats.nodes, 4);
  assert.equal(stray.stats.edges, 3);
  assert.match(cell(stray.xml, "C"), /value="27&quot; monitor"/);
  assert.match(cell(label.xml, "A"), /value="line one&lt;br&gt;line two"/);
});

test("asterisks and underscores in a Mermaid sequence diagram stay as written, outside a Markdown string", async function()
{
  const r = await convertSource("mermaid", ["sequenceDiagram", " title The __main__ module", " participant __init__",
    " participant DB as orders__daily__v2", " box Grey __core__", " participant C", " end",
    " __init__->>DB: SELECT *, COUNT(*) FROM orders", " DB->>C: run(*args, **kwargs) or **kw**", " Note over C: self.__init__()",
    " alt a *b* c", " C->>DB: \"`**bold** text`\"", " else __other__", " C->>DB: ok", " end"].join("\n"));

  assert.deepEqual(valuesOf(r.xml), ["__core__", "The __main__ module", "__init__", "orders__daily__v2", "C", "alt", "[a *b* c]",
    "[__other__]", "SELECT *, COUNT(*) FROM orders", "run(*args, **kwargs) or **kw**", "self.__init__()", "bold text", "ok"]);

  const front = await convertSource("mermaid", "---\ntitle: The __main__ module\n---\nsequenceDiagram\n A->>B: hi");

  assert.match(cell(front.xml, "title"), /value="The __main__ module"/);

  // a flowchart's and PlantUML's emphasis is still read
  const flowchart = await convertSource("mermaid", "flowchart TD\n A[\"`**bold** text`\"] --> B");
  const plant = await convertSource("plantuml", "@startuml\nA -> B: a **bold** and __underlined__ word\n@enduml");

  assert.match(cell(flowchart.xml, "A"), /value="bold text"/);
  assert.deepEqual(valuesOf(plant.xml), ["A", "B", "a bold and underlined word"]);
});

test("a Markdown string in a Mermaid sequence diagram is drawn without its quotes and backticks", async function()
{
  const r = await convertSource("mermaid", ["sequenceDiagram", " title \"`**one** title`\"", " participant A as \"`**two** alias`\"",
    " box Aqua \"`**three** box`\"", " participant B", " end", " A->>B: \"`**four** message`\" ", " Note over B: \"`**five** note`\"",
    " alt \"`**six** alt`\"", " A->>B: say \"hi\"", " else \"`**seven** else`\"", " A->>B: `tick` only", " end"].join("\n"));

  // quotes and backticks that make no Markdown string are text
  assert.deepEqual(valuesOf(r.xml), ["three box", "one title", "two alias", "B", "alt", "[six alt]", "[seven else]", "four message",
    "five note", "say &quot;hi&quot;", "`tick` only"]);
});

test("unusual asterisks, underscores and Markdown strings in a Mermaid sequence diagram stay text", { timeout: 60000 }, async function()
{
  const texts = ["*", "**", "****", "__", "____", "**open", "__open", "\"`", "`\"", "\"`\"", "\"`**open", "**a**\"`", "__proto__", "*<b>x</b>*"];
  const r = await convertSource("mermaid", ["sequenceDiagram", " participant __proto__", " participant constructor as __constructor__"]
    .concat(texts.map(function(t) { return " __proto__->>constructor: [" + t + "]"; }), " A->>B: \"``\"").join("\n"));

  assert.equal(r.error, undefined);
  assert.deepEqual(valuesOf(r.xml), ["__proto__", "__constructor__", "A", "B"].concat(texts.map(function(t)
  {
    return "[" + t.replace(/<\/?b>/g, "").replace(/"/g, "&quot;") + "]";
  })));

  // the message of the empty Markdown string is there, without a text
  assert.doesNotMatch(cell(r.xml, "msg" + (texts.length + 1)), / value=/);

  const start = Date.now();

  for (const unit of ["*", "_", "`\" ", "\"`", "**a", "__a"])
  {
    const long = await convertSource("mermaid", "sequenceDiagram\n A->>B: \"`" + unit.repeat(Math.floor(4500 / unit.length)) + "x");

    assert.equal(long.error, undefined);
  }

  assert.ok(Date.now() - start < 20000);
});

test("the properties of a Mermaid link with an id don't draw a node", async function()
{
  const r = await convertSource("mermaid", "flowchart LR\n A e1@-->|go| B\n B e2@~~~ C\n" +
    " e1@{ animate: true }\n e2@{ curve: linear }");

  assert.equal(r.stats.nodes, 3);
  assert.doesNotMatch(r.xml, /value="e[12]"/);
  assert.match(cell(r.xml, "A-B"), /value="go"/);
});

test("Font Awesome icons in Mermaid labels are left out and named in a warning", async function()
{
  const r = await convertSource("mermaid", "flowchart LR\n A[fa:fa-car Car] -->|fa:fa-arrow-right go| B[fab:fa-github Repo]\n" +
    " subgraph S [fas:fa-box Parts]\n C[\"Wheel fa:fa-circle-dot\"]\n end");

  assert.match(cell(r.xml, "A"), /value="Car"/);
  assert.match(cell(r.xml, "B"), /value="Repo"/);
  assert.match(cell(r.xml, "A-B"), /value="go"/);
  assert.match(cell(r.xml, "S"), /value="Parts"/);
  assert.match(cell(r.xml, "C"), /value="Wheel"/);
  assert.equal(r.warnings.filter(function(w) { return /Font Awesome/.test(w); }).length, 1);
});

test("a Mermaid label that is only a Font Awesome icon keeps it as text, named in the warning", async function()
{
  const r = await convertSource("mermaid", "flowchart LR\n A[fa:fa-car] --> B[fab:fa-github Repo]");
  const w = r.warnings.filter(function(x) { return /Font Awesome/.test(x); });

  assert.match(cell(r.xml, "A"), /value="fa:fa-car"/);
  assert.match(cell(r.xml, "B"), /value="Repo"/);
  assert.equal(w.length, 1);
  assert.match(w[0], /left out of the labels of B/);
  assert.match(w[0], /the label of A is only an icon and keeps it as text/);

  const only = await convertSource("mermaid", "flowchart LR\n A[fa:fa-car] --> C[fas:fa-box]");
  const w2 = only.warnings.filter(function(x) { return /Font Awesome/.test(x); });

  assert.equal(w2.length, 1);
  assert.doesNotMatch(w2[0], /left out/);
  assert.match(w2[0], /the labels of A and C are only icons and keep them as text/);
});

test("only the Font Awesome prefixes Mermaid draws are left out of a Mermaid label", async function()
{
  const r = await convertSource("mermaid", "flowchart LR\n A[fad:fa-car Car] --> B[fak:fa-logo Repo] --> C[fal:fa-x far:fa-y Z]");

  assert.match(cell(r.xml, "A"), /value="fad:fa-car Car"/);
  assert.match(cell(r.xml, "B"), /value="Repo"/);
  assert.match(cell(r.xml, "C"), /value="Z"/);
  assert.match(r.warnings.join("\n"), /left out of the labels of B and C\./);
});

/**
 * The message labels of a sequence diagram, in the order of the source.
 */
async function messageLabels(format, lines)
{
  const r = await convertSource(format, lines.join("\n"));

  assert.equal(r.type, "sequence", r.error);

  return (r.xml.match(/value="(?:[\d.;/-]+\. )?m\d"/g) || []).map(function(v) { return v.slice(7, -1); });
}

test("a Mermaid autonumber takes its start and step, and counts from its line on", async function()
{
  assert.deepEqual(await messageLabels("mermaid", ["sequenceDiagram", " autonumber 10 5", " A->>B: m1", " B-->>A: m2",
    " autonumber off", " A->>B: m3", " autonumber", " B-->>A: m4"]), ["10. m1", "15. m2", "m3", "25. m4"]);
  assert.deepEqual(await messageLabels("mermaid", ["sequenceDiagram", " A->>B: m1", " autonumber", " B-->>A: m2",
    " autonumber 1", " A->>B: m3", " autonumber 1.5 0.1", " B-->>A: m4", " A->>B: m5"]),
    ["m1", "2. m2", "1. m3", "1.5. m4", "1.6. m5"]);
});

test("a Mermaid autonumber passes over a start or step of 0", async function()
{
  // the numbers Mermaid 11 and 13 draw
  assert.deepEqual(await messageLabels("mermaid", ["sequenceDiagram", " autonumber 10 5", " A->>B: m1",
    " autonumber 30 0", " A->>B: m2", " A->>B: m3", " autonumber 0 2", " A->>B: m4", " A->>B: m5", " autonumber 0",
    " A->>B: m6", " A->>B: m7"]), ["10. m1", "30. m2", "35. m3", "40. m4", "42. m5", "44. m6", "45. m7"]);
});

// ── PlantUML ──

test("a PlantUML sequence diagram keeps its participants, boxes, numbers, groups and notes", async function()
{
  const r = await convertSource("plantuml", plantSequence);

  assert.equal(r.type, "sequence");
  assert.deepEqual(r.warnings, []);
  assert.match(cell(r.xml, "title"), /value="Checkout"/);
  assert.match(cell(r.xml, "box"), /value="Backend"/);
  assert.match(cell(r.xml, "U"), /participant=seqActorStick;/);
  assert.match(cell(r.xml, "W"), /value="Web Shop"/);
  assert.match(cell(r.xml, "W"), /fillColor=#ADD8E6;/i);
  assert.match(cell(r.xml, "DB"), /participant=seqDatabase|shape=cylinder|database/i);
  assert.match(r.xml, /value="1\. add to cart"/);
  assert.match(r.xml, /value="\[failed\]"/);
  assert.match(r.xml, /value="[0-9]+\. error"[^>]*strokeColor=#FF0000;/i);
  assert.match(r.xml, /value="[0-9]+\. done"[^>]*dashed=1;/);
  assert.match(r.xml, /value="Later"/);
  assert.match(r.xml, /value="a note" style="shape=note;/);
  assert.match(cell(r.xml, "W_activation"), /parent="W"/);
});

test("a PlantUML autonumber stops, resumes and restarts from its line on", async function()
{
  assert.deepEqual(await messageLabels("plantuml", ["@startuml", "A -> B : m1", "autonumber", "A -> B ++ : m2",
    "return m3", "autonumber stop", "A -> B : m4", "autonumber resume", "A -> B : m5", "autonumber resume 10",
    "A -> B : m6", "A -> B : m7", "autonumber 40 2", "A -> B : m8", "A -> B : m9", "@enduml"]),
    ["m1", "1. m2", "2. m3", "m4", "3. m5", "4. m6", "14. m7", "40. m8", "42. m9"]);
  assert.deepEqual(await messageLabels("plantuml", ["@startuml", "autonumber 5 3", "A -> B : m1", "autonumber",
    "A -> B : m2", "A -> B : m3", "autonumber stop", "A -> B : m4", "@enduml"]), ["5. m1", "1. m2", "2. m3", "m4"]);
});

test("a PlantUML autonumber counts in parts, and inc raises one of them", async function()
{
  // the numbers PlantUML itself gives these lines
  assert.deepEqual(await messageLabels("plantuml", ["@startuml", "autonumber 1.1.1", "A -> B : m1", "A -> B : m2",
    "autonumber inc A", "A -> B : m3", "autonumber inc B", "A -> B : m4", "autonumber inc", "A -> B : m5",
    "autonumber 2;3 4", "A -> B : m6", "A -> B : m7", "autonumber 1-2/3", "A -> B : m8", "@enduml"]),
    ["1.1.1. m1", "1.1.2. m2", "2.1.1. m3", "2.2.1. m4", "2.3.1. m5", "2;3. m6", "2;7. m7", "1-2/3. m8"]);
  assert.deepEqual(await messageLabels("plantuml", ["@startuml", "autonumber 5 3", "A -> B : m1", "autonumber inc",
    "A -> B : m2", "autonumber stop", "autonumber inc A", "A -> B : m3", "autonumber resume", "A -> B : m4",
    "autonumber 5 0", "A -> B : m5", "A -> B : m6", "@enduml"]),
    ["5. m1", "9. m2", "m3", "13. m4", "5. m5", "5. m6"]);
});

test("a PlantUML activity diagram becomes a flowchart with lanes, decisions and fork bars", async function()
{
  const r = await convertSource("plantuml", activity);

  assert.equal(r.type, "activity");
  assert.deepEqual(r.warnings, []);
  assert.match(r.xml, /value="Customer" style="swimlane;/);
  assert.match(r.xml, /value="Shop" style="swimlane;[^"]*swimlaneFillColor=#FAEBD7;/i);
  assert.match(r.xml, /value="In stock\?" style="rhombus;/);
  assert.match(r.xml, /value="Back-order" style="[^"]*fillColor=#FFC0CB;/i);
  assert.match(r.xml, /value="yes"/);
  assert.match(r.xml, /value="shipped"/);
  assert.match(r.xml, /value="Complete\?" style="rhombus;/);
  // start dot and fork bars have no label
  assert.match(r.xml, /<mxCell id="s1" style="ellipse;/);
  assert.match(r.xml, /<mxCell id="b\d+" style="[^"]*" vertex="1" parent="[^"]*"><mxGeometry [^>]*width="120" height="8"/);
});

test("a PlantUML syntax error names its line and how to fix it", async function()
{
  const cases =
  [
    ["@startuml\nalt ok\nA -> B: hi\n@enduml", /^PlantUML syntax error on line 2 \(`alt ok`\): .*Fix: /],
    ["@startuml\nA -> B: hi\nelse other\n@enduml", /^PlantUML syntax error on line 3 \(`else other`\)/],
    ["@startuml\nA -> B: hi\nnote left of A\nhello\n@enduml", /^PlantUML syntax error on line 3 .*end note/],
    ["@startuml\nstart\nif (ok?) then (yes)\n:Go;\nstop\n@enduml", /^PlantUML syntax error on line 3 .*endif/],
    ["@startuml\nstart\n:Go;\nendif\n@enduml", /^PlantUML syntax error on line 4 \(`endif`\)/],
    ["@startuml\nstart\n:Go\nstop\n@enduml", /^PlantUML syntax error on line 3 .*;/]
  ];

  for (const [text, expected] of cases)
  {
    const r = await convertSource("plantuml", text);

    assert.match(r.error || "", expected, text);
  }
});

// The style of a diagram's one message, by its label "m"
async function messageStyle(line)
{
  const r = await convertSource("plantuml", "@startuml\nparticipant A\nparticipant B\n" + line + "\n@enduml");
  const edge = /<mxCell [^>]*value="m"[^>]*style="([^"]*)"/.exec(r.xml);

  assert.notEqual(edge, null, line);

  return edge[1];
}

test("a circle or cross next to the diagram's edge is part of the arrow, not of a participant", async function()
{
  for (const line of ["A ->o] : m", "A ->x] : m", "A <->o] : m", "A ->o? : m",
    "[o-> A : m", "[o->o A : m", "[x<- A : m", "?o-> A : m"])
  {
    const r = await convertSource("plantuml", "@startuml\nparticipant A\n" + line + "\n@enduml");
    const values = [...r.xml.matchAll(/value="([^"]*)"/g)].map(function(m)
    {
      return m[1];
    });

    assert.deepEqual(values, ["A", "m"], line);
  }
});

test("a circle, cross or open head at the start of a PlantUML arrow is drawn at its start", async function()
{
  const cases = [
    ["[o-> A : m", /startArrow=oval;startFill=0;/, /endArrow=block;/],
    ["?o-> A : m", /startArrow=oval;startFill=0;/, /endArrow=block;/],
    ["[x-> A : m", /startArrow=cross;/, /endArrow=block;/],
    ["A o->o B : m", /startArrow=oval;startFill=0;/, /endArrow=oval;/],
    ["A o-> B : m", /startArrow=oval;startFill=0;/, /endArrow=block;/],
    ["A x->o B : m", /startArrow=cross;/, /endArrow=oval;/],
    ["A o->o] : m", /startArrow=oval;startFill=0;/, /endArrow=oval;/],
    ["A <<->> B : m", /startArrow=open;startFill=0;/, /endArrow=open;/],
    ["A <->o B : m", /startArrow=block;startFill=1;/, /endArrow=oval;/],
    ["A <-> B : m", /startArrow=block;startFill=1;/, /endArrow=block;/]
  ];

  for (const [line, start, end] of cases)
  {
    const style = await messageStyle(line);

    assert.match(style, start, line);
    assert.match(style, end, line);
  }

  // one head alone: no start arrow, as before
  for (const line of ["A -> B : m", "A ->o B : m", "A <- B : m", "A x<- B : m", "[-> A : m", "A ->] : m"])
  {
    assert.doesNotMatch(await messageStyle(line), /startArrow=/, line);
  }
});

test("with autoactivate on, a PlantUML call activates its receiver and a reply ends the sender's activation", async function()
{
  const auto = await convertSource("plantuml", ["@startuml", "autoactivate on",
    "A -> B : x", "B -> C : y", "C --> B : z", "return w", "@enduml"].join("\n"));
  const marked = await convertSource("plantuml", ["@startuml",
    "A -> B ++ : x", "B -> C ++ : y", "C --> B -- : z", "return w", "@enduml"].join("\n"));

  assert.equal(auto.error, undefined);
  assert.deepEqual(auto.warnings, []);
  assert.equal(auto.xml, marked.xml);

  // `autoactivate off` ends it, a cross head never activates, and `++` or
  // `--` written on a message are used as written
  const rest = await convertSource("plantuml", ["@startuml", "autoactivate on",
    "A ->x B : lost", "A -> B -- : m", "autoactivate off", "A -> C : n", "@enduml"].join("\n"));

  assert.deepEqual(rest.warnings, []);
  assert.doesNotMatch(rest.xml, /_activation/);

  // PlantUML's own example: a self call, the activation's color alone after
  // the receiver, create and destroy, each `return` to its caller
  const docs = await convertSource("plantuml", ["@startuml", "autoactivate on",
    "alice -> bob : hello", "bob -> bob : self call", "bill -> bob #005500 : hello from thread 2",
    "bob -> george ** : create", "return done in thread 2", "return rc", "bob -> george !! : delete",
    "return success", "@enduml"].join("\n"));

  assert.equal(docs.warnings.length, 1);
  assert.match(docs.warnings[0], /activation colors/);
  assert.match(docs.xml, /value="done in thread 2"[^>]*source="bob_activation3" target="bill"/);
  assert.match(docs.xml, /value="rc"[^>]*source="bob_activation2" target="bob_activation"/);
  assert.match(docs.xml, /value="success"[^>]*source="bob_activation" target="alice"/);
});

test("with autoactivate on, a PlantUML message from or to the diagram's edge activates its participant, so return finds it", async function()
{
  async function convert(lines)
  {
    const r = await convertSource("plantuml", ["@startuml"].concat(lines, "@enduml").join("\n"));

    assert.equal(r.error, undefined, lines.join(" / "));
    assert.deepEqual(r.warnings, []);

    return r.xml;
  }

  // the participant's bar, and the reply from it to the edge or back to it
  for (const [call, marked, reply] of [
    ["[-> A : request", "[-> A ++ : request", "[<-- A -- : done"],
    ["]-> A : request", "]-> A ++ : request", null],
    ["A ->] : request", "A ->] ++ : request", null],
    ["[<- A : request", "[<- A ++ : request", null]])
  {
    const auto = await convert(["autoactivate on", call, "return done"]);

    assert.equal(auto, await convert([marked, "return done"]), call);
    assert.equal((auto.match(/id="A_activation"/g) || []).length, 1, call);

    if (reply != null)
    {
      const bar = /id="A_activation"[^>]*>\s*<mxGeometry[^>]*>/;

      assert.equal(bar.exec(auto)[0], bar.exec(await convert([marked, reply]))[0]);
    }
  }

  // the reply to a message out of the diagram comes back to its sender
  assert.match(await convert(["autoactivate on", "A ->] : request", "return done"]), /value="done"[^>]*target="A_activation"/);

  // `activate` after it alike
  for (const call of ["A ->] : request", "[<- A : request", "[-> A : request"])
  {
    assert.equal(await convert([call, "activate A", "return done"]), await convert(["autoactivate on", call, "return done"]), call);
  }

  // a dashed message ends the participant's activation, from the edge too
  assert.equal(await convert(["autoactivate on", "B -> A : a", "[--> A : b", "B -> A : c", "A -->] : d"]),
    await convert(["B -> A ++ : a", "[--> A -- : b", "B -> A ++ : c", "A -->] -- : d"]));

  // a cross head and `autoactivate off` activate nothing
  assert.doesNotMatch(await convert(["autoactivate on", "[->x A : lost", "A ->x] : lost", "autoactivate off", "[-> A : m"]),
    /_activation/);
});

test("a PlantUML note on a message from or to the diagram's edge stands at its participant, never at a lifeline for the edge", async function()
{
  async function convert(lines)
  {
    const r = await convertSource("plantuml", ["@startuml"].concat(lines, "@enduml").join("\n"));

    assert.equal(r.error, undefined, lines.join(" / "));

    return r;
  }

  for (const lines of [["autoactivate on", "A ->] : request", "return done"], ["[-> A : request"], ["A ->] : request"],
    ["[<- A : request"], ["]-> A : request"]])
  {
    for (const side of ["left", "right"])
    {
      const name = lines.concat(side).join(" / ");
      const r = await convert(lines.concat("note " + side + " : text"));

      assert.equal(r.stats.nodes, 1, name);
      assert.equal(r.xml, (await convert(lines.concat("note " + side + " of A : text"))).xml, name);
    }
  }

  // over several lines alike; between two participants the side still counts
  assert.equal((await convert(["[-> A : a", "note left", "text", "end note"])).stats.nodes, 1);
  assert.equal((await convert(["A -> B : a", "note right : text"])).xml, (await convert(["A -> B : a", "note right of B : text"])).xml);

  // from edge to edge: the first participant, as for a note before any message
  assert.equal((await convert(["B -> A : a", "[->] : b", "note right : text"])).xml,
    (await convert(["B -> A : a", "[->] : b", "note right of B : text"])).xml);
});

test("a PlantUML message with both `--` and `++` for one participant keeps its activations and return's caller in step", async function()
{
  async function convert(lines)
  {
    const r = await convertSource("plantuml", ["@startuml", "C -> B ++ : a", "B -> A ++ : b"].concat(lines, "@enduml").join("\n"));

    assert.equal(r.error, undefined, lines.join(" / "));

    return r.xml;
  }

  // a message from or to the edge: the first mark only, as in PlantUML
  for (const call of ["A ->] MARKS : c", "[<- A MARKS : c", "[-> A MARKS : c", "]-> A MARKS : c"])
  {
    for (const [both, first] of [["--++", "--"], ["++--", "++"]])
    {
      assert.equal(await convert([call.replace("MARKS", both), "return done"]),
        await convert([call.replace("MARKS", first), "return done"]), call + " " + both);
    }
  }

  assert.match(await convert(["A ->] --++ : c", "return done"]), /value="done"[^>]*source="B_activation" target="C"/);

  // to itself: `--++` ends the open activation and starts another, which
  // return ends; `++--` leaves the open one, so return goes to its caller
  const self = await convert(["A -> A --++ : c", "return done"]);

  assert.equal(self, await convert(["A -> A : c", "deactivate A", "activate A", "return done"]));
  assert.match(await convert(["A -> A ++-- : c", "return done"]), /value="done"[^>]*target="B_activation"/);
});

test("PlantUML edge messages that name no participant, or a return too many, are errors that name the line", async function()
{
  for (const lines of [["A -> B : a", "return b", "return c"], ["[-> A : a", "return b", "return c"], ["A ->] : a", "return b", "return c"]])
  {
    const r = await convertSource("plantuml", ["@startuml", "autoactivate on"].concat(lines, "@enduml").join("\n"));

    assert.match(r.error, /line 5 .*`return` has no call to return from/, lines[0]);
  }

  const none = await convertSource("plantuml", "@startuml\nautoactivate on\n[->] : a\nreturn b\n@enduml");

  assert.match(none.error, /line 4 .*`return` has no call to return from/);

  const names = await convertSource("plantuml", "@startuml\nautoactivate on\n[-> __proto__ : a\nreturn b\n" +
    "constructor ->] : <script>alert(1)</script>\nreturn c\n@enduml");

  assert.equal(names.error, undefined);
  assert.doesNotMatch(names.xml, /<script/);
  assert.equal((names.xml.match(/_activation"/g) || []).length >= 2, true);
});

test("a PlantUML activation's color is named in a warning, in every form", async function()
{
  for (const lines of [["autoactivate on", "A -> B #005500 : a"], ["A -> B ++ #005500 : a"], ["A -> B : a", "activate B #005500"]])
  {
    const r = await convertSource("plantuml", ["@startuml"].concat(lines, "@enduml").join("\n"));

    assert.equal(r.error, undefined);
    assert.equal(r.warnings.length, 1, lines[0]);
    assert.match(r.warnings[0], /activation colors/);
  }
});

test("PlantUML activation marks are read with a color each, however many there are", { timeout: 60000 }, function()
{
  // in a child process: it is stopped if it doesn't end
  const script = "import { convertSource } from " + JSON.stringify(new URL("../../shared/convert/index.js", import.meta.url).href) + ";" +
    "const ok = await convertSource('plantuml', '@startuml\\nA -> B ++ #red : a\\nB -> C --++#gold : b\\n@enduml');" +
    "const bad = await convertSource('plantuml', '@startuml\\nA -> B ' + '--#a'.repeat(5000) + ' y\\n@enduml');" +
    "const glued = await convertSource('plantuml', '@startuml\\nA -> B' + '#x'.repeat(200000) + ' y\\n@enduml');" +
    "const deep = await convertSource('plantuml', '@startuml\\nautoactivate on\\n' + '[-> A : x\\n'.repeat(1500) + 'return y\\n'.repeat(1500) + '@enduml');" +
    "console.log(JSON.stringify([ok.error || null, bad.error || null, glued.error || null, deep.error || null]));";
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20000 });

  assert.equal(r.signal, null, "the conversion doesn't end");
  assert.equal(r.status, 0, r.stderr);

  const [ok, bad, glued, deep] = JSON.parse(r.stdout);

  assert.equal(ok, null);
  assert.match(bad, /line 2 .*not a message PlantUML reads/);
  assert.match(glued, /line 2 .*not a message PlantUML reads/);
  assert.equal(deep, null);
});

test("PlantUML lines the converter doesn't draw are named in a warning", async function()
{
  const r = await convertSource("plantuml", "@startuml\nskinparam monochrome true\n!theme plain\nA -> B: hi\n@enduml");

  assert.equal(r.xml != null, true);
  assert.match(r.warnings.join("\n"), /skinparam/);
});

test("PlantUML families the server doesn't read are left to the viewer", async function()
{
  const classes = "@startuml\nclass Car\nclass Wheel\nCar *-- Wheel\n@enduml";

  assert.deepEqual(await convertSource("plantuml", classes), { fallback: true, type: "class" });
  assert.equal((await convertSource("plantuml", "@startmindmap\n* root\n** a\n@endmindmap")).fallback, true);
  assert.equal(serverConverts("plantuml", classes), false);
  assert.equal(serverConverts("plantuml", plantSequence), true);
  assert.equal(serverConverts("plantuml", activity), true);
});

// ── CSV ──

test("CSV rows become shapes that keep their columns as data", async function()
{
  const r = await convertSource("csv", csv);

  assert.equal(r.type, "csv");
  assert.deepEqual(r.warnings, []);
  assert.deepEqual({ nodes: r.stats.nodes, edges: r.stats.edges }, { nodes: 3, edges: 2 });
  // the label template with placeholders, the columns but the ignored ones
  // and the link column, the link
  assert.match(r.xml, /<UserObject id="csv-row1" label="%name%&lt;br&gt;&lt;i&gt;%position%&lt;\/i&gt;" name="Ada" position="CEO" link="https:\/\/example\.com\/ada" placeholders="1"><mxCell style="[^"]*fillColor=#dae8fc;[^"]*" vertex="1" parent="1">/);
  assert.match(r.xml, /<UserObject id="csv-row3" [^>]*name="Cy"[^>]*><mxCell style="[^"]*"/);
  // an empty %fill% leaves the calm fill
  assert.doesNotMatch(r.xml, /fillColor=;/);
  assert.match(r.xml, /value="manages"[^>]*source="csv-row1" target="csv-row2"/);
  assert.equal((r.xml.match(/<UserObject /g) || []).length, 3);
  assert.equal((r.xml.match(/<\/UserObject>/g) || []).length, 3);
});

test("CSV parents become frames, and identity names the rows", async function()
{
  const text = "# identity: id\n# parent: team\n# connect: {\"from\": \"next\", \"to\": \"id\"}\n# layout: verticalflow\n" +
    "id,name,team,next\nt1,Backend,,\nt2,Web,,\n1,API,t1,\"2,3\"\n2,Orders,t1,\n3,Users,t1,\n4,App,t2,1\n";
  const r = await convertSource("csv", text);

  assert.equal(r.stats.groups, 2);
  // the reserved ids get a prefix
  assert.match(r.xml, /<UserObject id="n1" [^>]*name="API"[^>]*><mxCell style="[^"]*" vertex="1" parent="t1">/);
  assert.match(r.xml, /<UserObject id="t1" [^>]*name="Backend"/);
  assert.match(r.xml, /source="n1" target="2"/);
  assert.match(r.xml, /source="n1" target="3"/);
  assert.match(r.xml, /source="4" target="n1"/);
});

test("CSV with layout none puts each row at its left and top", async function()
{
  const text = "# label: %step%\n# left: x\n# top: y\n# layout: none\n# connect: {\"from\": \"to\", \"to\": \"step\"}\n" +
    "step,x,y,to\nStart,40,40,Check\nCheck,40,160,\n";
  const r = await convertSource("csv", text);

  assert.match(r.xml, /<UserObject id="row1"[^>]*><mxCell style="[^"]*" vertex="1" parent="1"><mxGeometry x="40" y="40" /);
  assert.match(r.xml, /<UserObject id="row2"[^>]*><mxCell style="[^"]*" vertex="1" parent="1"><mxGeometry x="40" y="160" /);
  assert.match(r.xml, /edge="1" parent="1" source="row1" target="row2"/);
});

test("CSV with layout none keeps connector ids distinct from row ids", async function()
{
  const text = '# identity: id\n# label: %name%\n# layout: none\n# connect: {"from":"uplink","to":"id","label":"uplink"}\n' +
    "id,name,uplink\nedge1,Router,core\nedge2,Switch,core\ncore,Core,\n";
  const r = await convertSource("csv", text);
  const ids = Array.from(r.xml.matchAll(/\bid="([^"]+)"/g), function(m) { return m[1]; });

  assert.equal(new Set(ids).size, ids.length);
  assert.equal((r.xml.match(/<UserObject /g) || []).length, 3);
  assert.match(r.xml, /value="uplink"[^>]*source="edge1" target="core"/);
  assert.match(r.xml, /value="uplink"[^>]*source="edge2" target="core"/);
});

// A CSV without layout, each row [id, name, uplinks]
function unplacedCsv(rows, directives)
{
  return "# identity: id\n# label: %name%\n# layout: none\n" + (directives || "") +
    '# connect: {"from":"uplink","to":"id","label":"uplink"}\nid,name,uplink\n' +
    rows.map(function(r) { return r[0] + "," + r[1] + ',"' + r[2] + '"\n'; }).join("");
}

// The ids of the shapes and the connectors, in the order of the document
function idsOf(xml)
{
  const shapes = [];
  const connectors = [];

  for (const m of xml.matchAll(/<UserObject id="([^"]*)"[^>]*><mxCell[^>]*? (vertex|edge)="1"|<mxCell id="([^"]*)"[^>]*? (vertex|edge)="1"/g))
  {
    ((m[2] || m[4]) === "vertex" ? shapes : connectors).push(m[1] != null ? m[1] : m[3]);
  }

  return { shapes: shapes, connectors: connectors };
}

test("a CSV with layout none and no id twice comes out as before, to the byte", async function()
{
  // Recorded before connectors kept clear of the rows' ids; edge3 is the id
  // of a row, but there is no third connector. Never record it again to fit.
  const shape = "rounded=1;arcSize=12;whiteSpace=wrap;html=1;fillColor=#EEF4FF;strokeColor=#9DB8F2;fontColor=#1B1F24;fontSize=14;";
  const line = "edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;strokeColor=#5A626E;fontColor=#3B4252;fontSize=12;";
  const r = await convertSource("csv", unplacedCsv([["router", "Router", "core"], ["edge3", "Switch", "core"], ["core", "Core", ""]]));

  assert.equal(r.xml, [
    '<mxGraphModel adaptiveColors="auto">',
    "<root>",
    '<mxCell id="0"/>',
    '<mxCell id="1" parent="0"/>',
    '<UserObject id="router" label="%name%" name="Router" uplink="core" placeholders="1"><mxCell style="' + shape +
      '" vertex="1" parent="1"><mxGeometry x="20" y="20" width="160" height="60" as="geometry"/></mxCell></UserObject>',
    '<UserObject id="edge3" label="%name%" name="Switch" uplink="core" placeholders="1"><mxCell style="' + shape +
      '" vertex="1" parent="1"><mxGeometry x="20" y="120" width="160" height="60" as="geometry"/></mxCell></UserObject>',
    '<UserObject id="core" label="%name%" name="Core" uplink="" placeholders="1"><mxCell style="' + shape +
      '" vertex="1" parent="1"><mxGeometry x="20" y="220" width="160" height="60" as="geometry"/></mxCell></UserObject>',
    '<mxCell id="edge1" value="uplink" style="' + line +
      '" edge="1" parent="1" source="router" target="core"><mxGeometry relative="1" as="geometry"/></mxCell>',
    '<mxCell id="edge2" value="uplink" style="' + line +
      '" edge="1" parent="1" source="edge3" target="core"><mxGeometry relative="1" as="geometry"/></mxCell>',
    "</root>",
    "</mxGraphModel>"
  ].join("\n"));
});

test("only a connector that would have the id of a shape gets another", async function()
{
  // the second connector keeps edge2, though the first can't be edge1
  const first = idsOf((await convertSource("csv", unplacedCsv([["edge1", "A", "c"], ["b", "B", "c"], ["c", "C", ""]]))).xml);

  assert.deepEqual(first.shapes, ["edge1", "b", "c"]);
  assert.deepEqual(first.connectors, ["edge1_", "edge2"]);

  // the id it would get instead is a row's too
  const next = idsOf((await convertSource("csv", unplacedCsv([["edge1", "A", "edge1_"], ["edge1_", "B", ""]]))).xml);

  assert.deepEqual(next.connectors, ["edge1__"]);

  // a shape that unknownStyle draws, and rows named by the namespace
  const extra = idsOf((await convertSource("csv", unplacedCsv([["a", "A", "edge1"]], "# unknownStyle: ellipse;\n"))).xml);
  const spaced = idsOf((await convertSource("csv", unplacedCsv([["1", "A", "2"], ["2", "B", ""]], "# namespace: edge\n"))).xml);

  assert.deepEqual(extra, { shapes: ["a", "edge1"], connectors: ["edge1_"] });
  assert.equal(new Set(spaced.shapes.concat(spaced.connectors)).size, 3);
});

test("generated CSV with layout none: connector ids are edge1, edge2, … but where a shape has that id", async function()
{
  let seed = 217;

  function random(n)
  {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;

    return (seed >>> 16) % n;
  }

  const names = ["edge1", "edge2", "edge3", "edge5", "edge1_", "Edge1", "edge01", "edge", "a", "b", "c", "__proto__", "constructor", "edge&1"];
  let same = 0;
  let changed = 0;

  for (let run = 0; run < 300; run++)
  {
    const picked = names.filter(function() { return random(2) === 0; });
    const rows = picked.map(function(id)
    {
      return [id, "N" + id, picked.filter(function() { return random(4) === 0; }).join(",")];
    });

    if (rows.length === 0)
    {
      continue;
    }

    const text = unplacedCsv(rows);
    const r = await convertSource("csv", text);
    const ids = idsOf(r.xml);
    const all = ids.shapes.concat(ids.connectors);

    assert.equal(ids.shapes.length, rows.length, text);
    assert.equal(ids.connectors.length, r.stats.edges, text);
    assert.equal(new Set(all).size, all.length, "an id twice:\n" + text);
    assert.equal((r.xml.match(/ value="uplink"/g) || []).length, r.stats.edges, "a label is lost:\n" + text);

    ids.connectors.forEach(function(id, i)
    {
      const before = "edge" + (i + 1);

      if (ids.shapes.includes(before))
      {
        changed++;
      }
      else
      {
        assert.equal(id, before, text);
        same++;
      }
    });
  }

  assert.ok(same > 100 && changed > 100, same + " kept, " + changed + " changed");
});

test("a CSV error names its line and how to fix it", async function()
{
  const cases =
  [
    ["name,role\n\"Ann, Smith\",Lead\n\"Bob,Dev\n", /^CSV syntax error on line 3 \(`"Bob,Dev`\): a quote in this row is not closed\. Fix: /],
    ["# connect: {from: \"a\", \"to\": \"b\"}\nname,a\nx,y\n", /^CSV syntax error on line 1 .*is not valid JSON .*Fix: write it as/],
    ["# connect: {\"from\": \"boss\", \"to\": \"name\"}\nname,manager\nx,y\n", /names the column "boss", which the header doesn't have\. Fix: use one of name and manager\./],
    ["# identity: key\nname,manager\nx,y\n", /^CSV syntax error on line 1 \(`# identity: key`\): .*Fix: use one of name and manager/],
    ["# label: %name%\n", /no header line/],
    ["# label: %name%\nname\n", /a header but no rows/]
  ];

  for (const [text, expected] of cases)
  {
    assert.match((await convertSource("csv", text)).error || "", expected, text);
  }
});

test("CSV settings and placeholders that do nothing are named in a warning", async function()
{
  const r = await convertSource("csv", "# label: %name% (%title%)\n# colour: red\nname,manager\nAnn,\nBob,Carl\n# style: x\n");
  const text = r.warnings.join("\n");

  assert.match(text, /`# colour:` is not a setting of draw\.io's CSV import/);
  assert.match(text, /a `#` line after the header/);
  assert.match(text, /The placeholder %title% names no column/);
});

test("CSV the server doesn't import is left to the viewer", async function()
{
  for (const [setting, reason] of [["# layout: circle", "the layout circle"], ["# list: methods", "lists"], ["# container: 1", "containers"]])
  {
    const text = setting + "\nname,methods\nA,x\n";

    assert.deepEqual(await convertSource("csv", text), { fallback: true, type: "csv", reason: reason });
    assert.equal(serverConverts("csv", text), false);
  }

  // `-` is no value
  assert.equal(serverConverts("csv", "# list: -\n# container: -\nname\nA\n"), true);
  assert.equal(serverConverts("csv", csv), true);
});

test("CSV fields are read with quotes", function()
{
  assert.deepEqual(csvFields("a,\"b, c\",\"say \"\"hi\"\"\",,d"), ["a", "b, c", "say \"hi\"", "", "d"]);
  assert.equal(csvFields("a,\"b"), null);
});

// ── Both servers and the viewer ──

test("the same source gives the same XML", async function()
{
  for (const [format, text] of [["mermaid", flowchart], ["plantuml", activity], ["csv", csv]])
  {
    assert.equal((await convertSource(format, text)).xml, (await convertSource(format, text)).xml);
  }
});

test("DRAWIO_CONVERT picks the formats converted on the server", function()
{
  assert.deepEqual(FORMATS, ["mermaid", "plantuml", "csv"]);
  assert.deepEqual(resolveConvertFormats(undefined), FORMATS);
  assert.deepEqual(resolveConvertFormats("on"), FORMATS);
  assert.deepEqual(resolveConvertFormats("off"), []);
  assert.deepEqual(resolveConvertFormats("false"), []);
  assert.deepEqual(resolveConvertFormats("mermaid, csv, dot"), ["mermaid", "csv"]);
});

test("the viewer's bundle converts as the modules do", async function()
{
  const js = bundleSemanticEngine();
  const context = {};

  context.window = context;
  vm.createContext(context);
  vm.runInContext(js + "\nthis.engine = DrawioSemantic;", context);

  assert.equal(typeof context.engine.serverConverts, "function");

  for (const [format, text] of [["mermaid", sequence], ["plantuml", plantSequence], ["csv", csv]])
  {
    const bundled = await context.engine.convertSource(format, text);

    assert.equal(bundled.xml, (await convertSource(format, text)).xml, format);
  }
});

// The viewer's code is a template literal in src/shared.js: a "\n" written
// there with one backslash is a line break inside a string of the page, and
// the whole script fails to parse.
test("every script of the viewer's page parses", function()
{
  const html = buildHtml("var App = function() {};", "", null,
    { semanticJs: bundleSemanticEngine({ externals: VIEWER_GLOBALS }) });
  const scripts = html.match(/<script>[\s\S]*?<\/script>/g);

  assert.ok(scripts.length >= 3);
  assert.ok(html.includes("var CONVERT_FORMATS = [\"mermaid\",\"plantuml\",\"csv\"];"));

  scripts.forEach(function(script, i)
  {
    assert.doesNotThrow(function() { new vm.Script(script.slice(8, -9), { filename: "script" + i }); }, "script " + i);
  });
});

// ── create_diagram ──

const UI = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] } } };
let client;
let off;

async function connect(options)
{
  const server = createServer("", Object.assign({ iconServiceUrl: null, buildId: "test" }, options));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);

  const c = new Client({ name: "convert-test", version: "0.0.0" }, { capabilities: UI });

  await c.connect(clientTransport);

  return c;
}

before(async function()
{
  client = await connect({});
  off = await connect({ convertFormats: [] });
});

after(async function()
{
  await client.close();
  await off.close();
});

async function call(c, args)
{
  const result = await c.callTool({ name: "create_diagram", arguments: args });

  return { result: result, payload: result.isError ? null : JSON.parse(result.content[0].text),
    text: result.content.map(function(b) { return b.text; }).join("\n") };
}

test("create_diagram returns converted Mermaid as XML with a note on what it got", async function()
{
  const { result, payload, text } = await call(client, { mermaid: flowchart });

  assert.equal(result.isError, undefined);
  assert.equal(payload.converted, "mermaid");
  assert.match(payload.xml, /^<mxGraphModel/);
  assert.equal(payload.postLayout, undefined);
  assert.match(text, /Converted from Mermaid \(flowchart\) on the server into editable draw\.io cells \(8 shapes, 7 connectors, 1 groups\), laid out and styled/);
  assert.match(text, /send the changed Mermaid again/);
});

test("a converted Mermaid flowchart keeps its ELK layout in the viewer", async function()
{
  const asked = await call(client, { mermaid: "flowchart LR\n A --> B --> C", postLayout: "elk" });
  const header = await call(client, { mermaid: "flowchart-elk TD\n A --> B" });
  const config = await call(client, { mermaid: "---\nconfig:\n  layout: elk\n---\nflowchart LR\n A --> B" });
  const erElk = await call(client, { mermaid: er, postLayout: "elk" });

  assert.equal(asked.payload.postLayout, "elk");
  assert.equal(asked.payload.direction, "horizontal");
  assert.match(asked.text, /The viewer lays it out again with ELK/);
  assert.equal(header.payload.postLayout, "elk");
  assert.equal(header.payload.direction, "vertical");
  assert.equal(config.payload.postLayout, "elk");
  assert.equal(config.payload.direction, "horizontal");
  // ER has a layout of its own
  assert.equal(erElk.payload.postLayout, undefined);
  assert.match(erElk.text, /postLayout was not applied/);
});

test("create_diagram names what the diagram doesn't show", async function()
{
  const { text } = await call(client, { mermaid: "flowchart TD\n A --> B\n click A href \"https://example.com\"" });

  assert.match(text, /WARNINGS \(what the diagram doesn't show as written\):\n- /);
});

test("a syntax error is a tool error the model can fix", async function()
{
  const { result, text } = await call(client, { mermaid: "flowchart TD\n A --> B\n subgraph X\n C\n" });

  assert.equal(result.isError, true);
  assert.match(text, /^Mermaid syntax error on line 3/);
});

test("the note on a type left to the viewer names it as Mermaid writes it", async function()
{
  const classes = await call(client, { mermaid: "classDiagram\n class Car\n Car *-- Wheel" });
  const c4 = await call(client, { mermaid: "C4Context\n Person(u, \"User\")" });
  const plantUseCase = await call(client, { plantuml: "@startuml\nusecase Checkout\nactor Buyer\nBuyer --> (Checkout)\n@enduml" });
  const mindmap = await call(client, { plantuml: "@startmindmap\n* root\n** a\n@endmindmap" });

  assert.match(classes.text, /Note: Mermaid `classDiagram` diagrams are converted by draw\.io's own converter in the viewer/);
  assert.match(c4.text, /Note: Mermaid `C4Context` diagrams are converted/);
  assert.match(plantUseCase.text, /Note: PlantUML use case diagrams are converted/);
  assert.match(mindmap.text, /Note: PlantUML `@startmindmap` diagrams are converted/);
  assert.doesNotMatch(classes.text + c4.text, /classdiagram|c4context/);
  // every Mermaid header as Mermaid writes it, also in the misspelled-header hint
  assert.equal(typeName("mermaid", "statediagram-v2"), "`stateDiagram-v2`");
  assert.equal(typeName("mermaid", "treeview-beta"), "`treeView-beta`");
  assert.equal(typeName("mermaid", "gantt"), "`gantt`");
  assert.equal(typeName("plantuml", "uml"), null);
  assert.equal(typeName("csv", "csv"), null);
  assert.match((await convertSource("mermaid", "C4Dynamc\n title x\n")).error, /`C4Dynamic`/);
});

test("with the conversion off, Mermaid goes to the viewer as before", async function()
{
  const { payload } = await call(off, { mermaid: flowchart, postLayout: "elk" });

  assert.deepEqual(payload, { mermaid: flowchart, postLayout: "elk", _buildId: "test" });
});

test("the tool's parameters say what is converted on the server", async function()
{
  const { tools } = await client.listTools();
  const { tools: offTools } = await off.listTools();
  const props = tools.find(function(t) { return t.name === "create_diagram"; }).inputSchema.properties;
  const offProps = offTools.find(function(t) { return t.name === "create_diagram"; }).inputSchema.properties;
  const description = tools.find(function(t) { return t.name === "create_diagram"; }).description;

  assert.match(description, /^Send Mermaid, PlantUML or CSV and get back an editable, styled draw\.io diagram/);
  assert.match(props.mermaid.description, /Flowcharts, ER and sequence diagrams are converted on the server/);
  assert.match(props.plantuml.description, /Sequence and activity diagrams \(the new syntax\) are converted on the server/);
  assert.match(props.csv.description, /Converted on the server into editable draw\.io cells/);
  assert.doesNotMatch(offProps.mermaid.description, /on the server/);
  assert.match(offProps.csv.description, /\(not orgchart\)/);
});

test("a byte order mark before the CSV's settings changes nothing", async function()
{
  const text = "# label: %name%\n# connect: {\"from\": \"boss\", \"to\": \"name\"}\nname,boss\nAda,\nBob,Ada";
  const plain = await convertSource("csv", text);
  const marked = await convertSource("csv", "\uFEFF" + text);

  assert.equal(plain.stats.edges, 1);
  assert.deepEqual(marked.warnings, []);
  assert.equal(marked.xml, plain.xml);
});

test("the length of a Mermaid statement counts what the source has, not the line breaks written into it", async function()
{
  // `A@{ shape: rect,` + a break + 8 spaces + `label: "…" }`: 35 characters and the label
  const source = function(n, indent)
  {
    return "flowchart TD\nA@{ shape: rect,\n" + " ".repeat(indent) + "label: \"" + "x".repeat(n) + "\" }";
  };
  const own = function(indent) { return source(0, indent).length - "flowchart TD\n".length; };

  for (const indent of [0, 1, 7, 8])
  {
    const fits = await convertSource("mermaid", source(5000 - own(indent), indent));
    const over = await convertSource("mermaid", source(5001 - own(indent), indent));

    assert.equal(fits.error, undefined, "5,000 characters, indented by " + indent);
    assert.match(over.error || "", /it has 5001 characters/, "5,001 characters, indented by " + indent);
  }

  // a longer gap counts as 8
  assert.equal((await convertSource("mermaid", source(5000 - own(8), 4000))).error, undefined);
  assert.match((await convertSource("mermaid", source(5001 - own(8), 4000))).error || "", /it has 5001 characters/);
});

test("a quoted label may run over several lines on the header's line of a Mermaid flowchart too", async function()
{
  const r = await convertSource("mermaid", "flowchart TD; A[\"line one\nline two\"] --> B[\"three\nfour\"]\nB --> C");

  assert.equal(r.error, undefined);
  assert.equal(r.stats.nodes, 3);
  assert.equal(r.stats.edges, 2);
  assert.match(cell(r.xml, "A"), /value="line one&lt;br&gt;line two"/);
  assert.match(cell(r.xml, "B"), /value="three&lt;br&gt;four"/);

  const front = await convertSource("mermaid", "---\ntitle: The 27\" one\n---\ngraph LR; A@{ shape: rect,\n label: \"a\nb\" } --> B\nB --> C[\"d\"]\nC --> E[");

  // the line of an error is still the source's
  assert.match(front.error, /line 8/);

  // a quote that opens no label takes no lines after it
  const stray = await convertSource("mermaid", "flowchart TD; A[27\" monitor] --> B\nB --> C\nC --> D");

  assert.equal(stray.error, undefined);
  assert.equal(stray.stats.nodes, 4);

  const partial = await convertSource("mermaid", "flowchart TD; A[\"one\"] --> B[\"tw\no", { partial: true });

  // still being written: one open label, as on any other line
  assert.match(partial.error, /line 1 .*tw<br>o.*no closing/);
});

/**
 * The label of the one message of a Mermaid sequence diagram, as the cell has it.
 */
async function messageText(text)
{
  const r = await convertSource("mermaid", "sequenceDiagram\n A->>B: " + text);

  assert.equal(r.error, undefined, text);

  const messages = r.xml.match(/<mxCell [^>]*edge="1"[^>]*>/g).filter(function(c) { return /value="[^"]/.test(c); });

  assert.equal(messages.length, 1, text);

  return /value="([^"]*)"/.exec(messages[0])[1].replace(/&quot;/g, "\"");
}

test("the Markdown of a Mermaid sequence diagram's text loses its marks, not those in code or in a word", async function()
{
  for (const [text, label] of [
    ["\"`Call `__init__()` now`\"", "Call `__init__()` now"],
    ["\"`**Run** `a*b*c` and `x_y_z` `**k**``\"", "Run `a*b*c` and `x_y_z` `**k**`"],
    ["\"`_ready_ and *set*`\"", "ready and set"],
    ["\"`__ready__, go`\"", "ready, go"],
    ["\"`***both***`\"", "both"],
    ["\"`**a *b* c**`\"", "a b c"],
    ["\"`snake_case_name and a__b__c`\"", "snake_case_name and a__b__c"],
    ["\"`2 * 3 * 4`\"", "2 * 3 * 4"],
    ["\"`\\*not\\* \\_this\\_`\"", "*not* _this_"],
    ["\"`an open `**one**`\"", "an open `one"]
  ])
  {
    assert.equal(await messageText(text), label, text);
  }
});

test("two Markdown strings in one Mermaid text make no Markdown string", async function()
{
  assert.equal(await messageText("\"`**one**`\" **or** \"`**two**`\""), "\"`**one**`\" **or** \"`**two**`\"");

  const r = await convertSource("mermaid", "sequenceDiagram\n participant A as \"`one`\" **or** \"`two`\"\n A->>B: x");

  assert.match(cell(r.xml, "A"), /value="&quot;`one`&quot; \*\*or\*\* &quot;`two`&quot;"/);
});

test("a Mermaid autonumber that isn't written as one changes nothing, and says so", async function()
{
  const labels = function(line) { return messageLabels("mermaid", ["sequenceDiagram", " autonumber 7 2", " A->>B: m1", " " + line, " A->>B: m2"]); };

  for (const line of ["autonumber 10oops 5", "autonumber 10 5oops", "autonumber 7 2 off", "autonumber off 5", "autonumber 1 2 3", "autonumber -5",
    "autonumber 1e9", "autonumber foo", "autonumber __proto__"])
  {
    assert.deepEqual(await labels(line), ["7. m1", "9. m2"], line);

    const r = await convertSource("mermaid", "sequenceDiagram\n A->>B: x\n " + line);

    assert.match(r.warnings.join("\n"), /[Ll]ine 3\b.*autonumber/, line);
  }

  // as Mermaid ends a statement
  for (const line of ["autonumber 20 5;", "autonumber  20  5  ", "autonumber 20 5 %% from 20"])
  {
    assert.deepEqual(await labels(line), ["7. m1", "20. m2"], line);
  }

  assert.deepEqual(await labels("autonumber off;"), ["7. m1", "m2"]);
  assert.deepEqual((await convertSource("mermaid", "sequenceDiagram\n autonumber 20 5;\n A->>B: x")).warnings, []);
});

test("a number too large for an autonumber leaves the one before it", async function()
{
  for (const large of ["9".repeat(4000), "9".repeat(400), "1" + "0".repeat(21)])
  {
    const r = await convertSource("mermaid", "sequenceDiagram\n autonumber 7 2\n A->>B: x\n autonumber " + large + " 3\n A->>B: y\n A->>B: z");

    assert.match(r.xml, /value="7\. x"[\s\S]*value="9\. y"[\s\S]*value="12\. z"/, String(large.length));
    assert.match(r.warnings.join("\n"), /[Ll]ine 4\b.*autonumber/);

    const step = await convertSource("mermaid", "sequenceDiagram\n autonumber 7 " + large + "\n A->>B: x\n A->>B: y");

    assert.doesNotMatch(step.xml, /Infinity|NaN|e\+/);
    assert.match(step.xml, /value="7\. x"[\s\S]*value="8\. y"/, String(large.length));
    assert.equal(step.warnings.length, 1);
  }
});

test("a PlantUML autonumber takes ten digits and more, and names a step it can't take", async function()
{
  assert.deepEqual(await messageLabels("plantuml", ["@startuml", "autonumber 1000000000", "A -> B : m1", "autonumber 1 1000000000", "A -> B : m2",
    "A -> B : m3", "autonumber 1.2000000000 3", "A -> B : m4", "A -> B : m5", "@enduml"]),
    ["1000000000. m1", "1. m2", "1000000001. m3", "1.2000000000. m4", "1.2000000003. m5"]);

  for (const step of ["9".repeat(40), "foo", "-5", "2x"])
  {
    const r = await convertSource("plantuml", "@startuml\nautonumber 4 " + step + "\nA -> B : x\nA -> B : y\n@enduml");

    assert.match(r.xml, /value="4\. x"[\s\S]*value="5\. y"/, step);
    assert.match(r.warnings.join("\n"), /the step of an autonumber line/, step);

    const resumed = await convertSource("plantuml", "@startuml\nautonumber 4 2\nA -> B : x\nautonumber stop\nautonumber resume " + step +
      "\nA -> B : y\nA -> B : z\n@enduml");

    assert.match(resumed.xml, /value="6\. y"[\s\S]*value="8\. z"/, step);
    assert.match(resumed.warnings.join("\n"), /the step of an autonumber line/, step);
  }

  // a format is no step
  const format = await convertSource("plantuml", "@startuml\nautonumber 4 \"<b>000\"\nA -> B : x\n@enduml");

  assert.doesNotMatch(format.warnings.join("\n"), /the step/);
});

test("a PlantUML autonumber inc without a part of that name changes nothing, and says so", async function()
{
  for (const part of ["AB", "1", "é", "Z", "A B", "__proto__"])
  {
    const r = await convertSource("plantuml", "@startuml\nautonumber 1.1.1\nA -> B : x\nautonumber inc " + part + "\nA -> B : y\n@enduml");

    assert.match(r.xml, /value="1\.1\.1\. x"[\s\S]*value="1\.1\.2\. y"/, part);
    assert.match(r.warnings.join("\n"), /autonumber inc/, part);
  }

  const r = await convertSource("plantuml", "@startuml\nautonumber 1.1.1\nA -> B : x\nautonumber inc\nA -> B : y\nautonumber inc a\nA -> B : z\n@enduml");

  assert.match(r.xml, /value="1\.2\.1\. y"[\s\S]*value="2\.1\.1\. z"/);
  assert.doesNotMatch(r.warnings.join("\n"), /autonumber/);
});

// colored messages, quoted note targets, groups, conditions and actions
for (const [type, lines] of [
  ["sequence", ["A -[#red]> B : GET"]],
  ["sequence", ["A -[#red]> B : see --|> x"]],
  ["sequence", ["A -[#red]\\ B : Team ||--|{ User"]],
  ["sequence", ["A -[#red,dashed]-> B : package x"]],
  ["sequence", ["A -> B : x", "note over \"Return --|> Today\" : text"]],
  ["sequence", ["A -> B : x", "note over \"Return --|> Today\"", "class is ready", "end note"]],
  ["sequence", ["A -> B : x", "ref over \"Return --|> Today\", B", "state is open", "end ref"]],
  ["sequence", ["A -> B : x", "note over \"A --|> B: C\" : text"]],
  ["sequence", ["par2 see --|> x", "A -> B : y", "end"]],
  ["sequence", ["autonumber 1(*)2", "A -> B : x"]],
  ["sequence", ["autonumber 1--|>2", "A -> B : x"]],
  ["activity", ["start", "while (more?)", ":x;", "end while (see --|> x)", "stop"]],
  ["activity", ["start", "repeat :Read", "see --|> x;", "repeat while (more?)", "stop"]],
  ["activity", ["start", ":Status: \"queued\" --> ready", "class is ready;", "stop"]],
  ["activity", ["start", ":Status: --> (Server)", "class is ready;", "stop"]]
])
{
  test("free text names no family in a PlantUML diagram: " + lines.join(" / "), async function()
  {
    const r = await convertSource("plantuml", ["@startuml"].concat(lines, "@enduml").join("\n"));

    assert.equal(r.type, type);
    assert.ok(!r.fallback);
    assert.equal(r.error, undefined);
  });
}

test("PlantUML elements and links with the name of a group, a note or a command stay what they are", async function()
{
  for (const lines of [["Par2 --|> Base"], ["class A", "Note -[#red]> A"], ["autonumber --|> Base"], ["Repeat --|> Base"],
    [":User: \"1\" --> (Login)"]])
  {
    assert.equal((await convertSource("plantuml", ["@startuml"].concat(lines, "@enduml").join("\n"))).fallback, true, lines.join(" / "));
  }
});

test("PlantUML lines made of the marks of arrows, notes and actions are read in time that grows with them", { timeout: 60000 }, async function()
{
  const start = Date.now();

  for (const unit of ["-[", "-[]", "-[#a", "\"", "note over \"", "repeat :", "autonumber 1", "- [", "[", "]>"])
  {
    for (const open of ["", "A ", "note over ", "autonumber ", "start\n:"])
    {
      await convertSource("plantuml", "@startuml\n" + open + unit.repeat(Math.floor(60000 / unit.length)) + "\n@enduml");
    }
  }

  for (const unit of ["*a", "_a", "_a_b", "__a ", "a*", "`", "`*", "\\*", "***a", "`\"", " _"])
  {
    await convertSource("mermaid", "sequenceDiagram\n" + ("A->>B: \"`" + unit.repeat(Math.floor(4900 / unit.length)) + "`\"\n").repeat(12));
  }

  assert.ok(Date.now() - start < 30000, String(Date.now() - start));
});

/**
 * The participants of a PlantUML sequence diagram, its messages, notes and
 * refs as `from > to : text`, and its warnings.
 */
function sequenceOf(...lines)
{
  const r = convertPlantUml("@startuml\n" + lines.join("\n") + "\n@enduml");

  assert.ok(r.sequence != null, lines.join(" / ") + ": " + JSON.stringify(r));

  return {
    names: r.sequence.participants.map(function(p) { return p.label; }),
    texts: r.sequence.events.filter(function(e) { return ["message", "note", "ref"].includes(e.type); }).map(function(e)
    {
      return (e.type === "message" ? e.from + " > " + e.to + " : " + e.label : e.type + " " + e.ids.join(" + ") + " : " +
        (e.type === "note" ? e.text : e.label));
    }),
    events: r.sequence.events,
    warnings: r.warnings
  };
}

test("a quote on the header's line of a Mermaid flowchart that starts no label takes no line with quotes after it", async function()
{
  for (const header of ["flowchart TD; ", "flowchart TD\n"])
  {
    const r = await convertSource("mermaid", header + "A[27\" monitor] --> B\nB[\"reads OK\"] --> C[\"two\nlines\"]");

    assert.equal(r.error, undefined);
    assert.equal(r.stats.edges, 2);
    assert.match(cell(r.xml, "A"), /value="27&quot; monitor"/);
    assert.match(cell(r.xml, "C"), /value="two&lt;br&gt;lines"/);
  }
});

test("a statement after a Mermaid autonumber and a semicolon is read", async function()
{
  assert.deepEqual(await messageLabels("mermaid", ["sequenceDiagram", "autonumber 7; A->>B: m1", "autonumber; autonumber 20 5; B->>A: m2",
    "A->>B: m3"]), ["7. m1", "20. m2", "25. m3"]);

  const r = await convertSource("mermaid", "sequenceDiagram\nautonumber 7; A->>B: one; two\nB->>A: three; four");

  assert.equal(r.stats.edges, 2);
  assert.match(r.xml, /value="7\. one; two"/);
  assert.match(r.xml, /value="8\. three; four"/);

  // a comment there ends the line, as at its start
  for (const comment of ["%% from 20", "# from 20", "# from 20; A->>B: no", "accTitle: from 20", "accDescr { from 20 }"])
  {
    for (const line of ["autonumber 20 5; " + comment, "autonumber; autonumber 20 5;" + comment])
    {
      assert.deepEqual(await messageLabels("mermaid", ["sequenceDiagram", line, "A->>B: m1"]), ["20. m1"], line);
      assert.equal((await convertSource("mermaid", "sequenceDiagram\n" + line + "\nA->>B: m1")).stats.nodes, 2, line);
    }
  }

  // so does an empty statement
  for (const line of ["autonumber 20 5;;", "autonumber 20 5; ;", "autonumber 20 5; ; %% from 20"])
  {
    assert.deepEqual(await messageLabels("mermaid", ["sequenceDiagram", line, "A->>B: m1"]), ["20. m1"], line);
  }

  assert.deepEqual(await messageLabels("mermaid", ["sequenceDiagram", "autonumber 7;; A->>B: m1"]), ["7. m1"]);
  assert.match((await convertSource("mermaid", "sequenceDiagram\nautonumber 7; hello world\nA->>B: x")).error, /line 2 \(`hello world`\)/);
});

test("a Markdown code span with more than one backtick keeps its asterisks", async function()
{
  const text = async function(s)
  {
    return /value="(x [^"]*)"/.exec((await convertSource("mermaid", "sequenceDiagram\nA->>B: \"`" + s + "`\"")).xml)[1];
  };

  assert.equal(await text("x ``*literal*`` *em*"), "x ``*literal*`` em");
  assert.equal(await text("x ``a ` *b*`` *em*"), "x ``a ` *b*`` em");
  // no run of two ends it: no code
  assert.equal(await text("x ``*em* y"), "x ``em y");
});

test("PlantUML names in quotes may hold a colon in messages, notes and refs", function()
{
  const r = sequenceOf("A -[#red]> \"B: East\" : hello: you", "\"B: East\" -> A : back", "note over \"B: East\", A : text: \"x: y\"",
    "note left of \"C: #1, 2\"", "several lines", "end note", "ref over \"B: East\", A : see", "ref over A, \"B: East\"", "more", "end ref");

  assert.deepEqual(r.names, ["A", "B: East", "C: #1, 2"]);
  assert.deepEqual(r.texts, ["A > B: East : hello: you", "B: East > A : back", "note B: East + A : text: \"x: y\"",
    "note C: #1, 2 : several lines", "ref B: East + A : see", "ref A + B: East : more"]);
  assert.deepEqual(r.warnings, []);
  // a quote inside a name or a text pairs with none
  assert.deepEqual(sequenceOf("A -> B : 5\" : 6\"", "note over A : 5\" : 6\"").texts, ["A > B : 5\" : 6\"", "note A : 5\" : 6\""]);
});

test("a PlantUML alias in quotes is the participant its messages name", function()
{
  const r = sequenceOf("participant \"Service display\" as \"WebService\"", "\"WebService\" -> Api : x", "WebService -> Api : y",
    "create participant \"New one\" as \"N 1\"", "Api -> \"N 1\" : z", "activate \"N 1\"");

  assert.deepEqual(r.names, ["Service display", "Api", "New one"]);
  assert.deepEqual(r.texts, ["WebService > Api : x", "WebService > Api : y", "Api > N 1 : z"]);
});

test("a PlantUML participant called \"?\", \"[\" or \"]\" in quotes is no edge of the diagram", function()
{
  const r = sequenceOf("\"?\" ->] : out", "\"[\" -> \"]\" : m", "A -> \"?\" : in", "? -> A : edge");

  assert.deepEqual(r.names, ["?", "[", "]", "A"]);
  assert.deepEqual(r.texts, ["? > ] : out", "\"[\" > \"]\" : m", "A > ? : in", "[ > A : edge"]);
});

test("a PlantUML diagram of one message with a cross or a circle is a sequence diagram", function()
{
  for (const [line, text] of [["Web-Service-x Api : lost", "Web-Service > Api : lost"], ["Web-Service-o Api : m", "Web-Service > Api : m"],
    ["A -x B : A ||--|| B", "A > B : A ||--|| B"], ["A x- B : m", "B > A : m"], ["A -[#red]x B : m", "A > B : m"], ["A -x? : m", "A > ] : m"]])
  {
    assert.deepEqual(sequenceOf(line).texts, [text], line);
  }

  // an aggregation, and a note on a name that ends so
  assert.equal(convertPlantUml("@startuml\nA --o B\n@enduml").type, "class");
  assert.deepEqual(sequenceOf("A -> B : m", "note left of Box-o", "class X", "end note").texts, ["A > B : m", "note Box-o : class X"]);
});

test("the marks after a PlantUML message's receiver are no link of a class diagram", function()
{
  for (const end of ["-- : reply", "--", "-- #red : reply", "--++ : reply", "--  #red : reply", "--  ++ : reply", "--   #red  ++  #blue : reply",
    "--#FF0000/white : reply"])
  {
    const r = sequenceOf("Api -> Web-Studio" + end);

    assert.deepEqual(r.names, ["Api", "Web-Studio"], end);
    assert.equal(r.events[0].deactivate, true, end);
  }

  assert.equal(convertPlantUml("@startuml\nStudio o-- Room : has\n@enduml").type, "class");
});

test("a PlantUML setting of a stereotype is no message, and a message from a name like a setting is none", function()
{
  for (const line of ["hide <<-internal>>", "show <<-internal-only>>", "hide << -x >> circle"])
  {
    const r = sequenceOf("A -> B : m", line);

    assert.deepEqual(r.names, ["A", "B"], line);
    assert.match(r.warnings.join(), /Not drawn: (hide|show)/, line);
  }

  const r = sequenceOf("A -> B : m", "Legend -x Api : lost", "Legend -> Api ++ -- : get", "Hide <<- B : back", "Show <<-[#red]- B : red");

  assert.deepEqual(r.texts, ["A > B : m", "Legend > Api : lost", "Legend > Api : get", "B > Hide : back", "B > Show : red"]);
  assert.deepEqual(r.warnings, []);

  // the same without a text, alone or not
  for (const [line, text] of [["Legend -x Api", "Legend > Api : "], ["Header -[#red]o Api", "Header > Api : "],
    ["Title x- Api ++", "Api > Title : "]])
  {
    assert.deepEqual(sequenceOf(line).texts, [text], line);
    assert.deepEqual(sequenceOf("A -> B : m", line).texts, ["A > B : m", text], line);
  }

  // no receiver a message can have: the text of the setting
  for (const [line, title] of [["title -x (draft copy)", "-x (draft copy)"], ["title -> \"a b\" c", "-> \"a b\" c"],
    ["title -x (draft copy) : v2", "-x (draft copy) : v2"]])
  {
    const t = convertPlantUml("@startuml\nA -> B : m\n" + line + "\n@enduml");

    assert.equal(t.sequence && t.sequence.title, title, line + ": " + JSON.stringify(t.error));
  }

  // nor one that isn't there, unless the arrow ends at the diagram's edge
  for (const [line, title] of [["title -x : draft", "-x : draft"], ["title -> : v2", "-> : v2"], ["title -x", "-x"],
    ["title ->", "->"]])
  {
    const t = convertPlantUml("@startuml\nA -> B : m\n" + line + "\n@enduml");

    assert.equal(t.sequence && t.sequence.title, title, line + ": " + JSON.stringify(t.error));
  }

  assert.deepEqual(sequenceOf("A -> B : m", "header -x : v2", "footer -> : x").texts, ["A > B : m"]);
  assert.deepEqual(sequenceOf("title ->] : out", "title -> ] : gone", "title -> ? : asked").texts,
    ["title > ] : out", "title > ] : gone", "title > ] : asked"]);

  // a participant of any other name still needs one
  assert.match(convertPlantUml("@startuml\nA -> : m\n@enduml").error, /no receiver after `->`/);

  // nor does one whose name only starts with the word of a setting
  for (const name of ["title.Status", "captionApi", "Legends", "hide.Out", "Scale2"])
  {
    const t = convertPlantUml("@startuml\ntitle Orders\nA -> B : m\n" + name + " -x : reply\n@enduml");

    assert.match(String(t.error), /no receiver after `-x`/, name + ": " + JSON.stringify(t.sequence && t.sequence.title));
  }

  // whatever the arrow, and with nothing at all after it
  for (const name of ["title.Status", "captionApi", "caption.Api", "Legend.Api", "hide.Out", "Scale.2", "header.Api"])
  {
    for (const rest of ["-> : reply", "->", "-->>: reply", "-[#red]> : reply", "<- : reply", "-x"])
    {
      const t = convertPlantUml("@startuml\ntitle Orders\nA -> B : m\n" + name + " " + rest + "\n@enduml");

      assert.match(String(t.error), /line 4 .*no receiver after `/, name + " " + rest + ": " + JSON.stringify(t.sequence && t.sequence.title));
    }
  }

  // nor with the marks of a receiver in its place
  for (const rest of ["-> ++ : reply", "-> --", "-->> ** : reply", "->++ #red : reply", "-x !! : reply"])
  {
    const t = convertPlantUml("@startuml\ntitle Orders\nA -> B : m\ntitle.Status " + rest + "\n@enduml");

    assert.match(String(t.error), /line 4 .*no receiver after `/, rest + ": " + JSON.stringify(t.sequence && t.sequence.title));
  }

  // what is left of a head too long is no receiver, whoever sends
  for (const name of ["title.Status", "A"])
  {
    for (const rest of ["->>> : reply", "->>>", "-->>>> : reply", "->>> ++ : reply", "->>>B : reply", "->>> B : reply", "-/// : reply",
      "-\\\\\\ : reply"])
    {
      const t = convertPlantUml("@startuml\ntitle Orders\nA -> B : m\n" + name + " " + rest + "\n@enduml");

      assert.match(String(t.error), /line 4 .*not a message PlantUML reads/, name + " " + rest + ": " + JSON.stringify(t.sequence));
    }
  }

  // a name that starts with a slash is one
  assert.deepEqual(sequenceOf("A -> /api : m", "A ->/api : n", "A -> / : o").texts, ["A > /api : m", "A > /api : n", "A > / : o"]);

  // a long line of dashes or marks is read at once
  for (const rest of ["-".repeat(50000) + " x y", "-> " + "+".repeat(50000) + " x y", "-> " + "++#a".repeat(12000) + " x y"])
  {
    const start = Date.now();

    convertPlantUml("@startuml\nA -> B : m\ntitle.Status " + rest + "\n@enduml");
    assert.ok(Date.now() - start < 3000, rest.slice(0, 8) + " took " + (Date.now() - start) + " ms");
  }

  // without an arrowhead it is no message
  assert.equal(sequenceOf("A -> B : m", "title.Status - : reply").texts.length, 1);

  assert.deepEqual(sequenceOf("A -> B : m", "title -x (draft)").texts, ["A > B : m", "title > (draft) : "]);

  // and texts that start with a dash stay settings
  for (const line of ["legend - x Api", "header -x see the Api", "caption - Api", "header - x"])
  {
    assert.deepEqual(sequenceOf("A -> B : m", line).names, ["A", "B"], line);
  }
});

test("PlantUML names with hyphens are read alike at both ends of a message, also in front of a cross to the edge", function()
{
  assert.deepEqual(sequenceOf("Web-.Service -> Api : m", "Api -> Web-.Service : n", "Web-.Service-x? : lost", "Web-Service-o? : out").texts,
    ["Web-.Service > Api : m", "Api > Web-.Service : n", "Web-.Service > ] : lost", "Web-Service > ] : out"]);
});
