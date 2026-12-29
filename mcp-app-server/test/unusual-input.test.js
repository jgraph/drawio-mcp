import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../src/shared.js";
import { convertSource, serverConverts } from "../../shared/convert/index.js";
import { buildTagMap, searchShapes } from "../../shared/shape-search.js";
import { wellFormedError } from "../../shared/xml-check.js";

// Input that no model writes on purpose, and input written to do harm: cells
// that are their own parents, thousands of cells, links that run script,
// declarations, prototype keys as tags, and generated diagrams that mix them.
// Each test fails without the check or the change it names. The tool
// server's are in its test/unusual-input.test.js.

const APP_DIR = fileURLToPath(new URL("..", import.meta.url));

// Runs create_diagram on each XML (or arguments object) in a child process, which a pass that never
// ends can't stop the test runner with: the child is ended after timeout ms.
const CHILD = [
  "import { Client, InMemoryTransport } from \"@modelcontextprotocol/client\";",
  "import { createServer } from " + JSON.stringify(new URL("../src/shared.js", import.meta.url).href) + ";",
  // not readFileSync(0): it throws EAGAIN when the input isn't there yet
  "let json = \"\";",
  "for await (const chunk of process.stdin.setEncoding(\"utf8\")) json += chunk;",
  "const inputs = JSON.parse(json);",
  "const server = createServer(\"\", { iconServiceUrl: null, xmlReference: \"X\", mermaidReference: \"M\" });",
  "const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();",
  "await server.connect(serverTransport);",
  "const client = new Client({ name: \"unusual-input-test\", version: \"0.0.0\" });",
  "await client.connect(clientTransport);",
  "const out = [];",
  "for (const input of inputs)",
  "{",
  "  const result = await client.callTool({ name: \"create_diagram\", arguments: typeof input === \"string\" ? { xml: input } : input });",
  "  out.push({ isError: result.isError === true, texts: result.content.map(function(c) { return c.text || \"\"; }) });",
  "}",
  "process.stdout.write(JSON.stringify(out), function() { process.exit(0); });",
].join("\n");

function createDiagramsAlone(inputs, timeout)
{
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD],
    { cwd: APP_DIR, input: JSON.stringify(inputs), encoding: "utf8", timeout: timeout, maxBuffer: 256 * 1024 * 1024 });

  assert.equal(run.signal, null, "create_diagram didn't return within " + timeout + " ms");
  assert.equal(run.status, 0, run.stderr);

  return JSON.parse(run.stdout).map(function(result)
  {
    let xml = null;

    try
    {
      xml = JSON.parse(result.texts[0]).xml;
    }
    catch (e)
    {
      // An error has no payload.
    }

    return { isError: result.isError, text: result.texts.join("\n"), xml: xml };
  });
}

async function connect()
{
  const server = createServer("", { iconServiceUrl: null, xmlReference: "XML REFERENCE", mermaidReference: "MERMAID REFERENCE" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "unusual-input-test", version: "0.0.0" });

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return client;
}

function model(cells)
{
  return "<mxGraphModel><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/>" + cells + "</root></mxGraphModel>";
}

function vertex(id, parent, extra)
{
  return "<mxCell id=\"" + id + "\" value=\"" + id + "\" vertex=\"1\" parent=\"" + parent + "\"" + (extra || "") + ">" +
    "<mxGeometry x=\"40\" y=\"40\" width=\"120\" height=\"60\" as=\"geometry\"/></mxCell>";
}

function edge(id, source, target)
{
  return "<mxCell id=\"" + id + "\" style=\"edgeStyle=orthogonalEdgeStyle;\" edge=\"1\" parent=\"1\" source=\"" + source +
    "\" target=\"" + target + "\"><mxGeometry relative=\"1\" as=\"geometry\"/></mxCell>";
}

function cellTag(xml, id)
{
  return new RegExp("<mxCell id=\"" + id + "\"[^>]*>").exec(xml)[0];
}

// The cells of an XML diagram whose parents lead round in a ring, never to
// the root: none in a diagram draw.io opens.
function cellsInRings(xml)
{
  const parents = new Map();
  const tagRegex = /<mxCell\b([^>]*)>/g;
  let m;

  while ((m = tagRegex.exec(xml)) !== null)
  {
    const id = /\sid="([^"]*)"/.exec(m[1]);
    const parent = /\sparent="([^"]*)"/.exec(m[1]);

    if (id != null && !parents.has(id[1]))
    {
      parents.set(id[1], parent != null ? parent[1] : null);
    }
  }

  const inRings = [];

  parents.forEach(function(parent, id)
  {
    const seen = new Set([id]);

    for (let at = parent; at != null && parents.has(at); at = parents.get(at))
    {
      if (seen.has(at))
      {
        inRings.push(id);
        break;
      }

      seen.add(at);
    }
  });

  return inRings;
}

test("create_diagram moves a cell that is its own parent, or closes a ring of parents, onto the layer at once", function()
{
  const results = createDiagramsAlone([
    model(vertex("2", "2") + vertex("3", "1") + edge("e", "2", "3")),
    model(vertex("2", "3") + vertex("3", "2") + edge("e", "2", "3")),
    model(vertex("2", "1") + "<mxCell id=\"e\" edge=\"1\" parent=\"e\" source=\"2\" target=\"2\"><mxGeometry relative=\"1\" as=\"geometry\"/></mxCell>"),
  ], 30000);

  assert.match(cellTag(results[0].xml, "2"), /parent="1"/);
  // The walk up from 2 comes back to 2 through 3: 3 closes the ring.
  assert.match(cellTag(results[1].xml, "3"), /parent="1"/);
  assert.match(cellTag(results[1].xml, "2"), /parent="3"/);
  assert.match(cellTag(results[2].xml, "e"), /parent="1"/);

  for (const result of results)
  {
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(cellsInRings(result.xml), []);
    assert.equal(wellFormedError(result.xml), null);
  }
});

// An edge goes to the nearest container around both its ends. Here that
// container is inside the edge itself, or gets there with another edge.
const EDGES_AROUND_THEIR_ENDS = [
  model(edge("e", "a", "b") + vertex("g", "e") + vertex("a", "g") + vertex("b", "g")),
  model(edge("e", "a", "a") + vertex("g", "e") + vertex("a", "g")),
  model(edge("e", "a", "b") + vertex("g", "e") + vertex("h", "g") + vertex("a", "h") + vertex("b", "g")),
  model(edge("e", "c", "d") + vertex("g", "e") + vertex("a", "g") + vertex("b", "g") +
    edge("f", "a", "b") + vertex("h", "f") + vertex("c", "h") + vertex("d", "h")),
];

test("create_diagram leaves an edge that contains the container of its ends where it is, at once", function()
{
  const results = createDiagramsAlone(EDGES_AROUND_THEIR_ENDS, 30000);

  results.forEach(function(result, i)
  {
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(cellsInRings(result.xml), [], "diagram " + i);
    assert.equal(wellFormedError(result.xml), null);
  });

  for (const result of results.slice(0, 3))
  {
    assert.match(cellTag(result.xml, "e"), /parent="1"/);
    assert.match(cellTag(result.xml, "g"), /parent="e"/);
  }

  // Of two edges around each other's ends one moves, the other then stays.
  assert.match(cellTag(results[3].xml, "g"), /parent="e"/);
  assert.match(cellTag(results[3].xml, "h"), /parent="f"/);
  assert.equal(["e", "f"].filter(function(id) { return /parent="1"/.test(cellTag(results[3].xml, id)); }).length, 1);

  // Sent again, the edge that moved has to stay where it is now.
  createDiagramsAlone(results.map(function(result) { return result.xml; }), 30000).forEach(function(again, i)
  {
    assert.equal(again.isError, false, again.text);
    assert.deepEqual(cellsInRings(again.xml), [], "diagram " + i + ", sent again");

    for (const id of ["e", "f"].slice(0, i === 3 ? 2 : 1))
    {
      assert.equal(/parent="([^"]*)"/.exec(cellTag(again.xml, id))[1], /parent="([^"]*)"/.exec(cellTag(results[i].xml, id))[1], id);
    }
  });
});

test("create_diagram repairs and expands twenty thousand cells in seconds", async function()
{
  const client = await connect();
  let cells = "";

  // A bare & is escaped in each label, each role is expanded to its style:
  // forty thousand changes to the text.
  for (let i = 0; i < 20000; i++)
  {
    cells += "<mxCell id=\"n" + i + "\" value=\"R&D " + i + "\" style=\"role=step;\" vertex=\"1\" parent=\"1\">" +
      "<mxGeometry x=\"" + (i % 100) * 150 + "\" y=\"" + Math.floor(i / 100) * 100 + "\" width=\"120\" height=\"60\" as=\"geometry\"/></mxCell>";
  }

  const start = Date.now();
  const result = await client.callTool({ name: "create_diagram", arguments: { xml: model(cells) } }, undefined, { timeout: 300000 });
  const elapsed = Date.now() - start;
  const xml = JSON.parse(result.content[0].text).xml;

  await client.close();

  assert.ok(elapsed < 10000, "took " + elapsed + " ms");
  assert.match(cellTag(xml, "n19999"), /value="R&amp;D 19999"/);
  assert.doesNotMatch(xml, /role=step/);
});

test("a CSV tree of three thousand rows converts in seconds", async function()
{
  const rows = [];

  for (let i = 0; i < 3000; i++)
  {
    rows.push("n" + i + "," + (i > 0 ? "n" + Math.floor(i / 3) : ""));
  }

  const start = Date.now();
  const result = await convertSource("csv", "# connect: {\"from\": \"boss\", \"to\": \"name\"}\nname,boss\n" + rows.join("\n"));
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 10000, "took " + elapsed + " ms");
  assert.equal(result.error, undefined);
  assert.equal(result.stats.nodes, 3000);
  assert.equal(result.stats.edges, 2999);
  assert.equal(wellFormedError(result.xml), null);
});

test("Mermaid and PlantUML lines with wide gaps or many marks convert in seconds", function()
{
  const gap = " ".repeat(20000);
  const inputs =
  [
    { mermaid: "flowchart TD\nA --" + gap + "yes" + gap + "--> B" },
    { mermaid: "flowchart TD\nA --" + gap + "yes B" },
    { mermaid: "flowchart TD\nA ==" + gap + "yes B" },
    { mermaid: "flowchart TD\nA -." + gap + "yes B" },
    { mermaid: "erDiagram\nCUSTOMER" + gap + "one or more" + gap + "to" + gap + "zero or many" + gap + "ORDER : places" },
    { mermaid: "erDiagram\nCUSTOMER" + gap + "ORDER" },
    { mermaid: "sequenceDiagram\nAlice->>" + gap + "Bob" + gap + ": Hello" },
    { mermaid: "sequenceDiagram\nAlice->>" + gap + "Bob Hello" },
    { mermaid: "erDiagram\n" + ("A" + ("||--o{" + " ".repeat(40)).repeat(107) + " B\n").repeat(18) },
    { mermaid: "sequenceDiagram\n" + "Alice->>Bob ".repeat(7000) },
    { plantuml: "@startuml\nAlice ->" + gap + "Bob" + gap + ": Hello\n@enduml" },
    { plantuml: "@startuml\nAlice -> Bob\nnote left" + gap + "Hello\n@enduml" },
    { plantuml: "@startuml\nstart\nnote" + gap + "Hello\nstop\n@enduml" },
    { plantuml: "@startuml\nstart\npartition" + gap + "One" + gap + "{\n:Go;\n}\nstop\n@enduml" },
    { plantuml: "@startuml\nA -> B : Hello\n== " + "=".repeat(90000) + " x\n@enduml" },
    { plantuml: "@startuml\nA -> B : Hello\n" + "=".repeat(90000) + " x\n@enduml" },
    { plantuml: "@startuml\nA -> B : Hello\n... " + ".".repeat(90000) + " x\n@enduml" },
    { plantuml: "@startuml\nA -> B : Hello\ngroup " + "[".repeat(90000) + "\nA -> B : x\nend\n@enduml" },
    { plantuml: "@startuml\nparticipant A " + "<<".repeat(45000) + "\nA -> B : Hello\n@enduml" }
  ];
  const results = createDiagramsAlone(inputs, 20000);

  // what a line means doesn't change with the width of its gaps
  [[0, "yes"], [4, "places"], [6, "Hello"], [10, "Hello"], [13, "One"]].forEach(function(expected)
  {
    const result = results[expected[0]];

    assert.equal(result.isError, false, result.text.substring(0, 300));
    assert.equal(wellFormedError(result.xml), null);
    assert.ok(result.xml.indexOf("value=\"" + expected[1] + "\"") >= 0, "no label " + expected[1]);
  });
  // and a line that can't be read is still an error that names it
  [1, 2, 3, 5, 7].forEach(function(i)
  {
    assert.equal(results[i].isError, true);
    assert.match(results[i].text, /^Mermaid syntax error on line 2 /);
  });
});

test("a label of ninety thousand line breaks converts in seconds", function()
{
  const [result] = createDiagramsAlone([model(vertex("a", "1").replace("value=\"a\"", "value=\"a" + "\n".repeat(90000) + "b\""))], 5000);

  assert.equal(result.isError, false, result.text.substring(0, 300));
  assert.equal(wellFormedError(result.xml), null);
});

test("a Mermaid statement of more than 5000 characters is an error that names its line", async function()
{
  const long = "word ".repeat(1200).trim();
  const inputs =
  [
    ["mermaid", "flowchart TD\nA --> B\nB[" + long + "]", 3],
    ["mermaid", "erDiagram\nA ||--o{ B : \"" + long + "\"", 2],
    ["mermaid", "sequenceDiagram\nA->>B: ok\n%% a comment\nB->>A: " + long, 4]
  ];

  for (const input of inputs)
  {
    const result = await convertSource(input[0], input[1]);

    assert.match(result.error || "", new RegExp("syntax error on line " + input[2] + " .*more than the 5000"));
  }

  // a comment of any length is no statement, nor is a line of several a single one
  const comment = await convertSource("mermaid", "flowchart TD\n%% " + long + "\nA --> B");
  const several = await convertSource("mermaid", "flowchart TD;" + Array.from({ length: 600 }, function(_, i)
  {
    return "n" + i + "-->n" + (i + 1);
  }).join(";"));

  assert.equal(comment.stats.nodes, 2);
  assert.equal(several.stats.nodes, 601);
});

test("names that differ only in the width of a gap stay apart", async function()
{
  // wider than the gaps a source keeps, by spaces, tabs or both
  const names = [8, 9, 10, 30].map(function(n) { return "A" + " ".repeat(n) + "B"; })
    .concat(["A" + "\t".repeat(9) + "B", "A" + "\t".repeat(8) + " B"]);

  for (let i = 0; i < names.length; i++)
  {
    for (let j = 0; j < i; j++)
    {
      const er = await convertSource("mermaid", "erDiagram\n\"" + names[i] + "\" ||--o{ \"" + names[j] + "\" : has\n\"" +
        names[i] + "\" ||--o{ C : has");
      const seq = await convertSource("mermaid", "sequenceDiagram\n" + names[i] + "->>" + names[j] + ": Hi\n" + names[i] + "->>C: Hi");
      const uml = await convertSource("plantuml", "@startuml\n\"" + names[i] + "\" -> \"" + names[j] + "\" : Hi\n\"" +
        names[i] + "\" -> C : Hi\n@enduml");

      [er, seq, uml].forEach(function(result)
      {
        assert.equal(result.error, undefined);
        // both names and C, and the first name twice is one
        assert.equal(result.stats.nodes, 3, JSON.stringify([names[i], names[j]]) + " " + result.type);
      });

      // and no relation leads back to where it starts
      assert.equal((er.xml.match(/ source="/g) || []).length, 2);
      assert.doesNotMatch(er.xml, / source="([^"]*)" target="\1"/);
    }
  }
});

test("a gap of any width inside a shape's brackets draws the same shapes", async function()
{
  // the first wide gap of a text and later ones of another width are cut differently
  const gaps = ["", " ", "\t", " ".repeat(9), " ".repeat(12), "\t".repeat(9), " ".repeat(20) + "\t", " ".repeat(13)];
  const shapes = [["[", "]"], ["(", ")"], ["{", "}"], ["([", "])"], ["[[", "]]"], ["[(", ")]"], ["((", "))"], ["{{", "}}"],
    [">", "]"], ["[/", "/]"]];

  for (const shape of shapes)
  {
    for (const label of ["\"two words\"", "two words"])
    {
      const draw = function(gap)
      {
        return convertSource("mermaid", ["flowchart TD", "A[\"one\"" + " ".repeat(10) + "] --> B" + shape[0] + gap + label +
          gap + shape[1], "B --> C" + shape[0] + label + gap + shape[1]].join("\n"));
      };
      const expected = await draw("");

      assert.equal(expected.error, undefined);
      assert.equal(expected.stats.nodes, 3);

      for (const gap of gaps)
      {
        const result = await draw(gap);

        assert.equal(result.error, undefined, JSON.stringify([shape, label, gap]));
        assert.equal(result.xml, expected.xml, JSON.stringify([shape, label, gap]));
      }
    }
  }
});

test("a shape's quoted label may have gaps of any width around it", async function()
{
  // several widths in one source, so that the later ones are kept with tabs in them
  const gaps = [" ".repeat(10), " ".repeat(12), "\t", "\t".repeat(9), " ".repeat(30)];

  for (const shape of [["[", "]"], ["(", ")"], ["{", "}"], ["[[", "]]"], ["[/", "/]"]])
  {
    for (const around of [["", 1], [1, ""], [1, 1]])
    {
      const text = "flowchart TD\n" + gaps.map(function(gap, i)
      {
        return "n" + i + shape[0] + (around[0] && gap) + "\"label " + i + "\"" + (around[1] && gap) + shape[1];
      }).join(" --> ");
      const result = await convertSource("mermaid", text);

      assert.equal(result.error, undefined);
      assert.equal(result.stats.nodes, gaps.length);
      gaps.forEach(function(gap, i)
      {
        assert.ok(result.xml.indexOf("value=\"label " + i + "\"") >= 0, "no label " + i + " in " + JSON.stringify(text));
      });
    }
  }
});

test("a PlantUML use case link of any length goes to the viewer", async function()
{
  const long = "word ".repeat(1200).trim();
  const lines = ["User --> (" + long + ")", "(" + long + ") --> User", "User --> (UC1: " + long + ")  ",
    "User -" + "-".repeat(6000) + "> (Login)"];

  for (const line of lines)
  {
    const text = "@startuml\n" + line + "\n@enduml";
    const result = await convertSource("plantuml", text);

    assert.equal(result.error, undefined);
    assert.equal(result.fallback, true);
    assert.equal(result.type, "usecase");
    assert.equal(serverConverts("plantuml", text), false);
  }

  // a message keeps its family, whatever its text ends with
  const message = await convertSource("plantuml", "@startuml\nA -> B : see (" + long + ")\n@enduml");

  assert.equal(message.stats.nodes, 2);
});

test("PlantUML lines of many links, brackets or arrows find their family in seconds", function()
{
  const results = createDiagramsAlone(["-(", "-()", "-()x", ")-", "(-", "- (", "(a)-", "{ ", "=", "|"].map(function(part)
  {
    return { plantuml: "@startuml\nA -> B : Hello\nA" + part.repeat(Math.floor(90000 / part.length)) + " x\n@enduml" };
  }), 20000);

  assert.equal(results.length, 10);
});

test("the length of a Mermaid statement is counted in the characters of its source", async function()
{
  const lines = Array.from({ length: 97 }, function() { return "x".repeat(49); }).join("\n");
  const sources =
  [
    ["flowchart TD\n", "A[\"" + lines + "\"]", 1],
    ["flowchart TD\n", "A[\"b\"]; B[\"" + lines + "\"]", 2],
    ["flowchart TD\n", "A@{ shape: rect,\n" + "\n".repeat(3000) + "label: \"b\" }", 1],
    ["erDiagram\n", "A {\nint id \"" + lines + "\"\n}", 1]
  ];

  for (const source of sources)
  {
    const result = await convertSource("mermaid", source[0] + source[1]);

    assert.equal(result.error, undefined);
    assert.equal(result.stats.nodes, source[2]);
  }

  // up to 5000 with the line breaks, and the error names the source's count
  const label = "\n".repeat(100) + "x".repeat(4895);
  const fits = await convertSource("mermaid", "flowchart TD\nA[\"" + label + "\"]");
  const over = await convertSource("mermaid", "flowchart TD\nB --> C; A[\"" + label + "x\"]; D");

  assert.equal(fits.error, undefined);
  assert.match(over.error, /syntax error on line 2 .*it has 5001 characters, more than the 5000/);
});

test("a gap in a Mermaid statement counts the same whatever gaps a comment has", async function()
{
  const gaps = Array.from({ length: 300 }, function(x, i) { return "x" + " ".repeat(9 + i); }).join("");
  const comment = "%% " + gaps + "x\n";
  // 5000 characters in the source, with a gap of 9 no other line has
  const statement = "A[\"" + "x".repeat(4000) + "\t".repeat(9) + "x".repeat(986) + "\"]";

  assert.equal(statement.length, 5000);

  for (const text of ["flowchart TD\n" + statement, "flowchart TD\n" + comment + statement])
  {
    const result = await convertSource("mermaid", text);

    assert.equal(result.error, undefined);
    assert.equal(result.stats.nodes, 1);
  }

  const over = statement.replace("[\"", "[\"xx");
  const errors = [];

  for (const text of ["flowchart TD\n\n" + over, "flowchart TD\n" + comment + over])
  {
    errors.push((await convertSource("mermaid", text)).error);
  }

  assert.match(errors[0], /more than the 5000/);
  assert.equal(errors[1], errors[0]);
});

test("line breaks in a statement on the flowchart's header line count as one character", async function()
{
  // 4999 characters with the line breaks, each written as two by the reader
  const statement = "A@{ shape: rect,\n" + "\n".repeat(3000) + "label: \"" + "x".repeat(1970) + "\" }";

  assert.ok(statement.length <= 5000 && statement.length > 4980, String(statement.length));

  for (const header of ["flowchart TD; ", "flowchart TD ", "  flowchart LR;B-->C;  ", "flowchart; ", "graph;B-->C; "])
  {
    const result = await convertSource("mermaid", header + statement + "  \nA --> D");

    assert.equal(result.error, undefined, header);
    assert.equal(result.stats.nodes, header.indexOf("B") < 0 ? 2 : 4, header);

    const over = await convertSource("mermaid", header + statement.replace("xx", "x".repeat(40)) + "\nA --> D");

    assert.match(over.error, /syntax error on line 1 .*it has 50\d\d characters, more than the 5000/, header);
  }
});

test("what a PlantUML text says, however long it is, doesn't change the diagram's family", async function()
{
  const marks = ["see --|> x", "see o-- x", "see (*) x", "go - (home)", "go -> (home)", "see x..|> y"];
  const activity = function(lines) { return ["start"].concat(lines, ":z;", "stop"); };
  const sequence = function(lines) { return ["A -> B : x"].concat(lines); };
  const diagrams =
  {
    action: function(t) { return activity([":" + t + ";"]); },
    "colored action": function(t) { return activity(["#red:" + t + ";"]); },
    if: function(t) { return activity(["if (" + t + ") then (" + t + ")", ":a;", "elseif (" + t + ") then (y)", ":b;", "else (" + t + ")",
      ":c;", "endif"]); },
    while: function(t) { return activity(["while (" + t + ") is (" + t + ")", ":a;", "endwhile (" + t + ")"]); },
    repeat: function(t) { return activity(["repeat", ":a;", "repeat while (" + t + ")"]); },
    switch: function(t) { return activity(["switch (" + t + ")", "case (" + t + ")", ":a;", "endswitch"]); },
    arrow: function(t) { return activity([":a;", "-> " + t + ";"]); },
    "activity note": function(t) { return activity([":a;", "note right: " + t]); },
    partition: function(t) { return activity(["partition \"" + t + "\" {", ":a;", "}"]); },
    title: function(t) { return sequence(["title " + t, "header " + t, "left footer " + t]); },
    note: function(t) { return sequence(["note right of A : " + t, "note over A, B : " + t, "ref over A, B : " + t]); },
    group: function(t) { return sequence(["alt " + t, "A -> B : y", "else " + t, "A -> B : y", "end", "group " + t, "A -> B : y", "end"]); },
    divider: function(t) { return sequence(["== " + t + " ==", "... " + t + " ..."]); },
    return: function(t) { return sequence(["A -> B ++ : y", "return " + t]); },
    participant: function(t) { return ["participant \"" + t + "\" as A", "A -> B : x"]; }
  };

  for (const kind in diagrams)
  {
    for (const mark of marks)
    {
      for (const text of [mark, "word ".repeat(1200) + mark])
      {
        const result = await convertSource("plantuml", "@startuml\n" + diagrams[kind](text).join("\n") + "\n@enduml");

        assert.equal(result.fallback, undefined, kind + ": " + mark + " went to the viewer as " + result.type);
        assert.equal(result.error, undefined, kind + ": " + mark);
        assert.equal(result.type, diagrams[kind](text)[0] === "start" ? "activity" : "sequence", kind + ": " + mark);
      }
    }
  }
});

test("a PlantUML element named like a line with a text keeps its family", async function()
{
  const sources =
  [
    ["Loop --|> Base", "class"],
    ["group \"1\" *-- \"n\" Item", "class"],
    ["Return <|-- Early", "class"],
    ["A \"one\" --o \"many\" B", "class"],
    ["note right of A : text\nA --|> B", "class"],
    ["title Shop\nclass \"Order item\" as I", "class"],
    [":User: \"1\" --> (Login)", "usecase"],
    ["state \"Long name\" as S", "state"]
  ];

  for (const source of sources)
  {
    const result = await convertSource("plantuml", "@startuml\n" + source[0] + "\n@enduml");

    assert.equal(result.fallback, true, source[0]);
    assert.equal(result.type, source[1], source[0]);
  }
});

test("a PlantUML link from an element named like a title or a partition tells the family", async function()
{
  for (const name of ["Title", "Caption", "Header", "Footer", "Mainframe", "Partition"])
  {
    for (const link of [" <|-- Book", " --|> Base", " \"1\" *-- \"n\" Item", " }o--o{ User"])
    {
      const result = await convertSource("plantuml", "@startuml\n" + name + link + "\n@enduml");

      assert.equal(result.error, undefined, name + link);
      assert.equal(result.type, "class", name + link);
    }

    // a long name, a color or activation marks after the arrow
    for (const link of [" -> \"Web server\" : x", " -[#red]> S ++ #005500 : x", " ->> S #red : x", " <- S"])
    {
      const result = await convertSource("plantuml", "@startuml\n" + name + link + "\nS -> T : y\n@enduml");

      assert.equal(result.type, "sequence", name + link + ": " + result.error);
      assert.equal(result.stats.edges, 2, name + link);
    }

    // the messages are drawn, both to and from the participant of that name
    const result = await convertSource("plantuml", "@startuml\n" + name + " -> Server : GET\nServer --> " + name + " : 200\n@enduml");

    assert.equal(result.type, "sequence", name + ": " + result.error);
    assert.equal(result.stats.nodes, 2, name);
    assert.equal(result.stats.edges, 2, name);
    assert.deepEqual(result.warnings, [], name);
  }

  // a dash or an arrow later in the text makes no link of a title
  for (const text of ["title - Login -> home", "title Login -> home", "header -- v2 --", "caption: -> next",
    "title - see o-- it", "title x-ray o-- x", "title ... or o-- x", "title .NET -- the o-- link", "title -> see o-- x",
    "left header - see --|> x"])
  {
    const result = await convertSource("plantuml", "@startuml\n" + text + "\nA -> B : x\n@enduml");

    assert.equal(result.type, "sequence", text + ": " + result.error);
    assert.equal(result.stats.nodes, 2, text);
    assert.equal(result.stats.edges, 1, text);
  }
});

test("a PlantUML participant with hyphens in its name keeps its messages", async function()
{
  const names = ["Web-Service", "web-service-2", "Süd-Ost", "A-B", "Web-x", "x-ray", "End-User", "Loop-Back", "Group-Member", "Repeat-Service",
    "Split-Service", "Note-Service", "Return-Desk", "Box-Office", "Create-Order", "Ref-Data", "Title-Service", "Header-Service",
    "Legend-Service", "Show-Room", "Hide-Out", "Scale-Unit", "Skinparam-Service", "Newpage-Service", "Caption-Service"];
  const messages =
  [
    // the line, the label, the sender is NAME, then whether it is dashed
    ["NAME -> Api : GET a-b", "GET a-b", true, false],
    ["NAME->Api: x", "x", true, false],
    ["NAME-->Api: x", "x", true, true],
    ["NAME --> Api ++ : x", "x", true, true],
    ["NAME -[#red]> Api : x", "x", true, false],
    ["NAME ->x Api : x", "x", true, false],
    ["\"NAME\" -> Api : x", "x", true, false],
    ["\"NAME\"-->Api : x", "x", true, true],
    ["Api -> NAME : x", "x", false, false],
    ["Api->NAME: x", "x", false, false],
    ["Api --> NAME++ : x", "x", false, true],
    ["Api -> NAME ++ #red : x", "x", false, false],
    ["Api -> \"NAME\" : x", "x", false, false]
  ];

  for (const name of names)
  {
    for (const [line, label, sends, dashed] of messages)
    {
      const text = line.replace("NAME", name);

      // alone, so that it also tells the family, and between declared participants
      for (const before of ["", "participant " + name + "\nparticipant Api\n"])
      {
        const result = await convertSource("plantuml", "@startuml\n" + before + text + "\n@enduml");

        assert.equal(result.type, "sequence", text + ": " + result.error);
        assert.equal(result.stats.nodes, 2, text);
        assert.equal(result.stats.edges, 1, text);
        assert.deepEqual(result.warnings.filter(function(w) { return !/activation colors/.test(w); }), [], text);

        const id = function(value)
        {
          return new RegExp("<mxCell id=\"([^\"]+)\" value=\"" + value + "\"[^>]*shape=umlLifeline").exec(result.xml)[1];
        };
        const edge = result.xml.match(/<mxCell [^>]*edge="1"[^>]*>/g).find(function(e) { return e.includes("value=\"" + label + "\""); });
        const ends = [/source="([^"]+)"/.exec(edge)[1], /target="([^"]+)"/.exec(edge)[1]].map(function(end)
        {
          // an activation bar stands on its lifeline
          const cell = new RegExp("<mxCell id=\"" + end + "\"[^>]*>").exec(result.xml)[0];

          return /shape=umlLifeline/.test(cell) ? end : /parent="([^"]+)"/.exec(cell)[1];
        });

        assert.deepEqual(ends, sends ? [id(name), id("Api")] : [id("Api"), id(name)], text);
        assert.equal(/dashed=1/.test(edge), dashed, text);
      }
    }
  }
});

test("a dash next to a PlantUML name stays an arrow or a mark, and commands stay commands", async function()
{
  // [line, participants, messages, warnings]
  for (const [line, nodes, edges, warnings] of [
    ["A->B : x", 2, 1, 0], ["A-->B : x", 2, 1, 0], ["A<-B : x", 2, 1, 0], ["A-x B : x", 2, 1, 0], ["A-[#red]>B : x", 2, 1, 0],
    ["A->B-- : x", 2, 1, 0], ["A->B--++ : x", 2, 1, 0], ["A -> B : a-b -> c", 2, 1, 0],
    ["Web-Service-x B : x", 3, 1, 0], ["Web-Service-o B : x", 3, 1, 0], ["Web-Service-->x B : x", 3, 1, 0],
    ["== Step-1 -> x ==", 2, 0, 0], ["==Step-1 -> x==", 2, 0, 0], ["...a-b -> c...", 2, 0, 0],
    ["title a-b -> c", 2, 0, 0], ["header a-b -> c", 2, 0, 1], ["skinparam a-b -> c", 2, 0, 1], ["scale 2-1 -> c", 2, 0, 1],
    ["hide a-b -> c", 2, 0, 1], ["newpage a-b", 2, 0, 1], ["!define a-b -> c", 2, 0, 1], ["!$a-b -> c", 2, 0, 1],
    ["loop a-b -> c\nend", 2, 0, 0], ["note over A : a-b -> c", 2, 0, 0], ["note over A\na-b -> c\nend note", 2, 0, 0],
    // no head, so no message
    ["A-B : x", 2, 0, 1], ["Web-Service - B : x", 2, 0, 1]])
  {
    const result = await convertSource("plantuml", "@startuml\nB -> A : first\n" + line + "\n@enduml");

    assert.equal(result.type, "sequence", line + ": " + result.error);
    assert.equal(result.stats.nodes, nodes, line);
    assert.equal(result.stats.edges, edges + 1, line);
    assert.equal(result.warnings.length, warnings, line + ": " + result.warnings);
  }

  for (const line of ["A -> -B : x", "A -> B-C-- D : x"])
  {
    const result = await convertSource("plantuml", "@startuml\n" + line + "\n@enduml");

    assert.match(result.error || "", /line 2/, line);
  }
});

test("PlantUML lines of very many hyphens are read in seconds", function()
{
  // each a text a slow expression would read once per hyphen
  const inputs = ["a-".repeat(45000) + "a -> B : long one", "A -> " + "a-".repeat(45000) + "a : long one", "a-".repeat(45000) + " b", "a-".repeat(45000) + "x B",
    "A -> " + "a-".repeat(45000) + " b c", "a-a" + "-".repeat(90000) + " b", "\"a\"" + "-".repeat(90000) + " b"].map(function(line)
  {
    return { plantuml: "@startuml\nA -> B : x\n" + line + "\n@enduml" };
  });

  createDiagramsAlone(inputs, 20000).forEach(function(result, i)
  {
    assert.equal(typeof result.text, "string", inputs[i].plantuml.substring(0, 40));

    // the first two are messages PlantUML reads
    if (i < 2)
    {
      assert.equal(result.isError, false, result.text.substring(0, 200));
      assert.match(result.xml, /value="long one"/);
    }
  });
});

test("a PlantUML link from a dotted name that starts with a group word tells the family", async function()
{
  for (const name of ["Group.User", "Loop.Item", "Box.Lid", "Alt-Key", "Return.Slip"])
  {
    for (const link of [" <|-- Group.Admin", " *-- Item", " }o--o{ User"])
    {
      const result = await convertSource("plantuml", "@startuml\n" + name + link + "\n@enduml");

      assert.equal(result.fallback, true, name + link + ": " + result.type + " " + result.error);
      assert.equal(result.type, "class", name + link);
    }
  }

  // a dash apart from the word starts its text
  const result = await convertSource("plantuml", "@startuml\nloop - 10 times o-- x\nA -> B : x\nend\n@enduml");

  assert.equal(result.type, "sequence", result.error);
  assert.equal(result.stats.edges, 1);
});

test("a PlantUML title or partition of a dash and one word stays a text", async function()
{
  for (const word of ["title", "caption", "header", "footer", "mainframe", "left header", "partition"])
  {
    for (const text of [" - (draft)", " -- (internal)", " .. (v2)", " - [draft]", " .NET", " - Login : (draft)"])
    {
      const line = word + text;
      const activity = await convertSource("plantuml", "@startuml\n" + line + (word === "partition" ? "\n:x;" : "\nstart\n:x;") +
        "\nstop\n@enduml");

      assert.equal(activity.type, "activity", line + ": " + activity.error);
      assert.notEqual(activity.fallback, true, line);

      if (word !== "partition")
      {
        const result = await convertSource("plantuml", "@startuml\n" + line + "\nA -> B : x\n@enduml");

        assert.equal(result.type, "sequence", line + ": " + result.error);
        assert.equal(result.stats.nodes, 2, line);
        assert.equal(result.stats.edges, 1, line);
      }
    }
  }
});

test("PlantUML lines that start like a link and don't end as one are read in seconds", async function()
{
  const start = Date.now();

  for (const word of ["title", "partition", "group", "Header"])
  {
    for (const part of ["-", ".", "-a", "- ", "\"", "o", "|", "{", "(", "[", "-[", ":", "--++", "-- a ", " "])
    {
      await convertSource("plantuml", "@startuml\n" + word + " --" + part.repeat(Math.floor(60000 / part.length)) + " a b\nA -> B : x\n@enduml");
    }
  }

  assert.ok(Date.now() - start < 10000, (Date.now() - start) + " ms");
});

test("PlantUML gaps joined by the comments between them are read in seconds", function()
{
  const gap = "/'x'/        ".repeat(3000);
  const inputs = ["title " + gap + "... Loading", "caption " + gap + "... Loading", "foo " + gap + "bar", "participant A " + gap + "as " + gap + "B x",
    "activate A" + gap + "x", "== a" + gap + "b ==", "... a" + gap + "b ...", "ref over A" + gap + "b : x"].map(function(line)
  {
    return { plantuml: "@startuml\nA -> B : x\n" + line + "\n@enduml" };
  });

  // each line on its own takes a second or more where its gap stays as wide as it is
  createDiagramsAlone(inputs, 5000).forEach(function(result, i)
  {
    assert.equal(result.isError, false, inputs[i].plantuml.substring(0, 40) + ": " + result.text.substring(0, 300));
  });
});

test("PlantUML names that differ only in a gap with a comment in it stay two", async function()
{
  const wide = " ".repeat(6);
  const result = await convertSource("plantuml", "@startuml\n" +
    "\"A" + wide + "/' x '/" + wide + "B\" -> \"A" + wide + "/' x '/" + wide + " B\" : x\n@enduml");

  assert.equal(result.error, undefined);
  assert.equal(result.stats.nodes, 2);
});

test("a PlantUML relation with crow's feet from an entity named like a group goes to the viewer", async function()
{
  for (const name of ["Group", "Box", "Loop", "Title", "Partition"])
  {
    for (const link of ["}o--o{", "|o--o{", "}o--||", "|o--||", "||--o{", "}|--o{", "<|--", "*--", "o--"])
    {
      const line = name + " " + link + " User";
      const result = await convertSource("plantuml", "@startuml\nentity " + name + " {\n}\nentity User {\n}\n" + line + "\n@enduml");

      assert.equal(result.fallback, true, line + ": " + result.type + " " + result.error);
      assert.equal(result.type, "class", line);
    }

    // also from one of its fields
    const field = await convertSource("plantuml", "@startuml\nentity " + name + " {\n}\nentity User {\n}\n" + name + "::id }o--|| User::id\n@enduml");

    assert.equal(field.type, "class", name + "::id: " + field.error);
  }
});

test("Mermaid labels of thousands of line breaks convert in seconds", function()
{
  const breaks = "\n".repeat(4900);
  const results = createDiagramsAlone(
  [
    "flowchart TD\n" + ("A[\"" + breaks + "\"]\n").repeat(18),
    "flowchart TD\n" + ("A -- \"" + breaks + "\" B\n").repeat(18),
    "flowchart TD\n" + ("A -- \"" + breaks + "\" --> B\n").repeat(18),
    "erDiagram\n" + ("A ||--o{ B : \"" + breaks + "\"\n").repeat(18),
    "erDiagram\n" + ("A \"" + breaks + "\" B\n").repeat(18),
    "erDiagram\nA {\n" + ("int id \"" + breaks + "\"\n").repeat(18) + "}"
  ].map(function(text) { return { mermaid: text }; }), 20000);
  // the two without a link between the shapes are read to their end too, and are errors then
  const errors = [null, /unexpected `-- "/, null, null, /not an entity or a relationship/, null];

  assert.equal(results.length, errors.length);

  results.forEach(function(result, i)
  {
    if (errors[i] == null)
    {
      assert.equal(result.isError, false, i + ": " + result.text.substring(0, 300));
      assert.match(result.xml, /<mxCell [^>]*vertex="1"/, String(i));
    }
    else
    {
      assert.equal(result.isError, true, String(i));
      assert.match(result.text, errors[i], String(i));
    }
  });
});

test("an autonumber line that isn't a number, or a very long one, stays out of the messages", async function()
{
  const long = "1.".repeat(20000) + "1";
  const first = [long, "9".repeat(5000), "foo", "__proto__", "-5", "1..", "1<b>2", "1\"2"];

  for (const start of first)
  {
    const result = await convertSource("plantuml", "@startuml\nautonumber " + start + "\nA -> B : x\nA -> B : y\n@enduml");

    assert.equal(result.type, "sequence", start.slice(0, 20) + ": " + result.error);
    assert.equal(wellFormedError(result.xml), null, start.slice(0, 20));
    assert.match(result.xml, /value="1\. x"[\s\S]*value="2\. y"/, start.slice(0, 20));
    assert.match(result.warnings.join("\n"), /the start of an autonumber line/, start.slice(0, 20));
  }

  // signs that XML and HTML read, between the parts
  const signs = await convertSource("plantuml", "@startuml\nautonumber 1<2&3\nA -> B : x\n@enduml");

  assert.equal(wellFormedError(signs.xml), null);
  assert.match(signs.xml, /value="1&amp;lt;2&amp;amp;3\. x"/);

  // parts that aren't there, and a line before any number
  const parts = await convertSource("plantuml", "@startuml\nautonumber inc\nautonumber inc Z\nautonumber resume\n" +
    "A -> B : x\nautonumber inc é\nA -> B : y\n@enduml");

  assert.equal(parts.type, "sequence", parts.error);
  assert.doesNotMatch(parts.xml, /NaN|undefined|null/);

  for (const start of ["9".repeat(4000), "1 " + "9".repeat(4000), "foo", "off 5", "0 0", "1e9", "-5 -5", "__proto__"])
  {
    const result = await convertSource("mermaid", "sequenceDiagram\n autonumber " + start + "\n A->>B: x\n A->>B: y");

    assert.equal(result.type, "sequence", start.slice(0, 20) + ": " + result.error);
    assert.equal(wellFormedError(result.xml), null, start.slice(0, 20));
    assert.doesNotMatch(result.xml, /NaN|undefined|null|Infinity/, start.slice(0, 20));
    assert.ok(result.xml.length < 20000, start.slice(0, 20));

    if (start !== "0 0")
    {
      // a warning says why the line changes nothing
      assert.match(result.warnings.join("\n"), /autonumber/, start.slice(0, 20));
    }
  }
});

test("thousands of lines between the same two shapes, or of dividers, convert in seconds", function()
{
  const results = createDiagramsAlone(
  [
    { mermaid: "flowchart TD\n" + "A-->B\n".repeat(15000) },
    { csv: "# label: %id%\n# identity: id\n# connect: {\"from\":\"to\",\"to\":\"id\"}\nid,to\na,\"\"\nb,\"" + "a,".repeat(20000) + "\"\n" },
    { plantuml: "@startuml\nA -> B : x\n" + "== x ==\n".repeat(10000) + "@enduml" },
    { plantuml: "@startuml\nA -> B : x\n" + "...\n".repeat(20000) + "@enduml" }
  ], 20000);

  assert.equal(results.length, 4);

  results.forEach(function(result, i)
  {
    assert.equal(result.isError, false, i + ": " + result.text.substring(0, 300));

    const ids = result.xml.match(/ id="[^"]*"/g);

    assert.ok(ids.length > 10000, i + ": " + ids.length);
    assert.equal(new Set(ids).size, ids.length, i + ": an id twice");
  });
});

// Valid diagrams of about 95,000 characters (the last one of 3,000) that took half a minute to several
// minutes each: a search for a free cell or a place in a list that began at its start for every box, and
// tables or their relations compared pair by pair.
function lines(count, line)
{
  return Array.from({ length: count }, function(_, i) { return line(i); }).join("\n") + "\n";
}

function links(count, link)
{
  return Array.from({ length: count }, function(_, i) { return link(i); });
}

[
  ["fifteen thousand separate boxes", 15000, { mermaid: "flowchart TD\n" + lines(15000, function(i) { return "n" + i; }) }],
  ["fifteen thousand separate boxes in a subgraph", 15001,
    { mermaid: "flowchart TD\nsubgraph g\n" + lines(15000, function(i) { return "n" + i; }) + "end\n" }],
  ["a CSV flow of eleven thousand boxes after one", 11001,
    { csv: "# label: %id%\n# identity: id\n# layout: verticalflow\n# connect: {\"from\":\"to\",\"to\":\"id\"}\nid,to\na,\n" +
      lines(11000, function(i) { return "b" + i + ",a"; }) },
    links(11000, function(i) { return "b" + i + ">a"; })],
  ["fifteen thousand tables without columns", 15000,
    { mermaid: "erDiagram\n" + lines(15000, function(i) { return "T" + i; }) }],
  ["six thousand separate tables", 6000,
    { mermaid: "erDiagram\n" + lines(6000, function(i) { return "T" + i + "{\nint a\n}"; }) }],
  ["six thousand tables with two relations", 6000,
    { mermaid: "erDiagram\n" + lines(6000, function(i) { return "T" + i + "{\nint a\n}"; }) + "T0||--o{T1:x\nT5||--o{T900:y\n" },
    ["T0>T1", "T5>T900"]],
  ["ten thousand tables in pairs", 10000,
    { mermaid: "erDiagram\n" + lines(5000, function(i) { return "A" + i + "||--o{B" + i + ":x"; }) },
    links(5000, function(i) { return "A" + i + ">B" + i; })],
  ["six thousand tables related to one", 6001,
    { mermaid: "erDiagram\n" + lines(6000, function(i) { return "A||--o{B" + i + ":x"; }) },
    links(6000, function(i) { return "A>B" + i; })],
  ["a hundred and fifty tables with one relation", 150,
    { mermaid: "erDiagram\n" + lines(150, function(i) { return "T" + i + "{\n" + "int id\n".repeat(1 + i * 7 % 5) + "}"; }) + "T0||--o{T1:x\n" },
    ["T0.id>T1"]]
].forEach(function(sample)
{
  test(sample[0] + " convert in seconds, each at a place of its own, with every link", function()
  {
    const [result] = createDiagramsAlone([sample[2]], 20000);

    assert.equal(result.isError, false, result.text.substring(0, 300));

    // a box, a table or a subgraph has an x, a table's rows have none
    const boxes = Array.from(result.xml.matchAll(/ vertex="1"[^>]*>\s*<mxGeometry (x="[^"]*" y="[^"]*") /g), function(m) { return m[1]; });

    assert.equal(boxes.length, sample[1]);
    assert.equal(new Set(boxes).size, boxes.length);

    // every link is there, from its box to the other
    const found = (result.xml.match(/<mxCell [^>]*\bedge="1"[^>]*>/g) || []).map(function(c)
    {
      return (/ source="([^"]*)"/.exec(c) || [])[1] + ">" + (/ target="([^"]*)"/.exec(c) || [])[1];
    });

    const expected = sample[3] || [];
    const unique = new Set(found);

    assert.equal(found.length, expected.length);
    assert.deepEqual(expected.filter(function(l) { return !unique.has(l); }).slice(0, 5), []);
  });
});

test("a CSV link that runs script is left out, also with a tab, a control character or a space in it", async function()
{
  // Browsers drop a tab anywhere in a URL and a space or control character
  // before it; the control characters XML can't hold are written as spaces.
  const csv = "# link: url\nname,url\n" +
    "A,\"java\tscript:alert(1)\"\n" +
    "B,\u0001javascript:alert(2)\n" +
    "C,java\u000Bscript:alert(3)\n" +
    "D, JavaScript:alert(4)\n" +
    "E,https://example.com/?q=javascript:x\n";
  const result = await convertSource("csv", csv);
  const links = (result.xml.match(/\slink="[^"]*"/g) || []).join(" ");

  assert.equal(wellFormedError(result.xml), null);
  assert.doesNotMatch(links, /script:alert/i);
  assert.match(links, /link="https:\/\/example\.com\/\?q=javascript:x"/);
});

test("create_diagram counts ids per page: every page of a file has its own 0 and 1", async function()
{
  const client = await connect();
  const page = function(id, cells)
  {
    return "<diagram id=\"" + id + "\" name=\"" + id + "\">" + model(cells) + "</diagram>";
  };
  const twoPages = await client.callTool({ name: "create_diagram",
    arguments: { xml: "<mxfile>" + page("p1", vertex("2", "1")) + page("p2", vertex("2", "1")) + "</mxfile>" } });
  const twiceOnOnePage = await client.callTool({ name: "create_diagram",
    arguments: { xml: "<mxfile>" + page("p1", vertex("2", "1") + vertex("2", "1")) + page("p2", vertex("3", "1")) + "</mxfile>" } });

  await client.close();

  const texts = function(result)
  {
    return result.content.map(function(c) { return c.text || ""; }).join("\n");
  };

  assert.doesNotMatch(texts(twoPages), /Duplicate IDs/);
  assert.match(texts(twiceOnOnePage), /Duplicate IDs: 2\b/);
  assert.doesNotMatch(texts(twiceOnOnePage), /Duplicate IDs: [^\n]*\b[013]\b/);
});

test("create_diagram drops a DOCTYPE with entities, nested or external, and keeps their references as text", async function()
{
  const client = await connect();
  const laughs = "<!DOCTYPE lolz [<!ENTITY lol \"lol\"><!ENTITY lol2 \"&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;\">" +
    "<!ENTITY lol3 \"&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;\">]>";
  const external = "<!DOCTYPE x [<!ENTITY e SYSTEM \"file:///etc/passwd\">]>";

  for (const doctype of [laughs, external])
  {
    const result = await client.callTool({ name: "create_diagram",
      arguments: { xml: doctype + model("<mxCell id=\"2\" value=\"&lol3;&e;\" vertex=\"1\" parent=\"1\">" +
        "<mxGeometry width=\"120\" height=\"60\" as=\"geometry\"/></mxCell>") } });
    const text = result.content.map(function(c) { return c.text || ""; }).join("\n");
    const xml = JSON.parse(result.content[0].text).xml;

    assert.doesNotMatch(xml, /<!DOCTYPE|<!ENTITY/);
    assert.match(cellTag(xml, "2"), /value="&amp;lol3;&amp;e;"/);
    assert.equal(wellFormedError(xml), null);
    assert.doesNotMatch(text, /lollol|root:|ERRORS/);
  }

  await client.close();
});

test("shape search finds a shape by a tag that is also a property of every object", function()
{
  const index = [
    { title: "Constructor", tags: "uml class constructor", style: "shape=a;", w: 100, h: 40 },
    { title: "Prototype", tags: "__proto__ hidden", style: "shape=b;", w: 100, h: 40 },
    { title: "Plain", tags: "plain box", style: "shape=c;", w: 100, h: 40 },
  ];
  const tagMap = buildTagMap(index);

  assert.deepEqual(searchShapes(index, tagMap, "constructor", 10).map(function(r) { return r.title; }), ["Constructor"]);
  assert.deepEqual(searchShapes(index, tagMap, "__proto__", 10).map(function(r) { return r.title; }), ["Prototype"]);
  assert.deepEqual(searchShapes(index, tagMap, "plain", 10).map(function(r) { return r.title; }), ["Plain"]);
});

// A function of the viewer, taken from the source of its template
function viewerFunction(name)
{
  const source = readFileSync(new URL("../src/shared.js", import.meta.url), "utf-8");
  const m = source.match(new RegExp("\\nfunction " + name + "\\([^)]*\\)\\n\\{\\n[\\s\\S]*?\\n\\}\\n"));
  const constants = source.match(/\nvar ANIM_[A-Z_]+ = \d+;/g).join("");

  assert.ok(m, name + " not found in src/shared.js");

  return new Function(constants + m[0] + "\nreturn " + name + ";")();
}

test("the viewer follows a streamed edge to its ends whatever their ids", function()
{
  // Run on a stand-in for the viewer's graph
  const expand = viewerFunction("expandEdgesToEndpointVertexIds");
  const cells = {};

  for (const id of ["constructor", "toString", "__proto__", "valueOf"])
  {
    Object.defineProperty(cells, id, { value: { id: id, vertex: true }, enumerable: true });
  }

  cells.e = { id: "e", edge: true, source: cells.toString, target: cells.__proto__ };

  const graph = { getModel: function() { return { getCell: function(id) { return Object.hasOwn(cells, id) ? cells[id] : null; } }; } };

  assert.deepEqual(expand(graph, ["constructor", "e", "valueOf"]), ["constructor", "toString", "__proto__", "valueOf"]);
});

test("the viewer times the pop-in of streamed cells whatever their ids", function()
{
  const schedule = viewerFunction("computeAnimSchedule");
  const v = {};

  for (const id of ["constructor", "toString", "__proto__", "a", "hasOwnProperty"])
  {
    Object.defineProperty(v, id, { value: { id: id }, enumerable: true });
  }

  // hasOwnProperty came in an earlier part of the stream
  const result = schedule([v.constructor, v.toString, v.__proto__, v.a],
    [{ id: "e1", source: v.constructor, target: v.toString }, { id: "e2", source: v.toString, target: v.__proto__ },
      { id: "e3", source: v.hasOwnProperty, target: v.a }]);

  assert.deepEqual({ ...result.vertexDelay }, { constructor: 0, toString: 120, ["__proto__"]: 240, a: 0 });
  assert.deepEqual({ ...result.edgeDelay }, { e1: 60, e2: 180, e3: 60 });
});

test("the viewer tells new streamed cells and those that are gone apart whatever their ids", function()
{
  const getModelCellIds = viewerFunction("getModelCellIds");
  const findNewCellIds = viewerFunction("findNewCellIds");
  const collectCellIdsFromXml = new Function(viewerFunction("listCellIdsFromXml").toString() + "\n" +
    viewerFunction("collectCellIdsFromXml").toString() + "\nreturn collectCellIdsFromXml;")();

  function cellsOf(ids)
  {
    const cells = Object.create(null);

    for (const id of ids)
    {
      cells[id] = { id: id };
    }

    return cells;
  }

  const before = getModelCellIds({ cells: cellsOf(["0", "1", "a"]) });

  assert.deepEqual(findNewCellIds({ cells: cellsOf(["0", "1", "a", "constructor", "toString", "__proto__"]) }, before),
    ["constructor", "toString", "__proto__"]);

  // The next part of a re-parsed stream declares a and toString only: the
  // others are gone (removeOrphanCells keeps the cells whose ids it finds)
  const root = { nodeName: "root", childNodes: ["0", "1", "a", "toString"].map(function(id)
  {
    return { nodeType: 1, nodeName: "mxCell", getAttribute: function() { return id; } };
  }) };
  const keep = collectCellIdsFromXml(root);

  assert.deepEqual(["a", "toString", "constructor", "__proto__", "valueOf"].map(function(id) { return Boolean(keep[id]); }),
    [true, true, false, false, false]);
});

test("the camera follows the deepest streamed cells whatever their ids", function()
{
  const filterRecentAncestors = viewerFunction("filterRecentAncestors");
  const cells = Object.create(null);

  for (const [id, parent] of [["0", null], ["1", "0"], ["group", "1"], ["constructor", "group"], ["toString", "1"]])
  {
    cells[id] = { id: id, parent: (parent != null) ? cells[parent] : null };
  }

  const model = { getCell: function(id) { return cells[id] || null; }, getParent: function(cell) { return cell.parent; } };

  // The group gives way to the cell inside it; the others stay
  assert.deepEqual(filterRecentAncestors(model, ["group", "constructor", "toString"]), ["constructor", "toString"]);
});

// Generated diagrams that mix what goes wrong: parents that are the cell
// itself, a ring or missing, ends that are missing, labels with markup,
// entities, script links and long text, styles with prototype keys, numbers
// that aren't finite, and now and then a cut or a character XML can't hold.
// DRAWIO_FUZZ_SEED and DRAWIO_FUZZ_RUNS try others.
const SEED = Number(process.env.DRAWIO_FUZZ_SEED || 20261219);
const RUNS = Number(process.env.DRAWIO_FUZZ_RUNS || 80);

function random(seed)
{
  let state = seed >>> 0;

  return function(n)
  {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;

    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return (((t ^ (t >>> 14)) >>> 0) % n);
  };
}

const IDS = ["2", "3", "4", "5", "6", "__proto__", "constructor", "toString"];
const PARENTS = IDS.concat(["1", "1", "1", "0", "missing"]);
const VALUES = ["A", "R&D", "<b>bold</b><br>line", "&lt;img src=x onerror=alert(1)&gt;", "&quot;q&quot; &amp; &#x1F600;",
  "ä€𝄞", "%name%", "javascript:alert(1)", "x".repeat(3000), ""];
const STYLES = ["", "rounded=1;", "role=step;", "edgeStyle=orthogonalEdgeStyle;", "__proto__=x;constructor=1;shape=__proto__;",
  "icon=aws lambda;", "image=javascript:alert(1);", "swimlane;", "group;", "text;", "ellipse;labelPosition=right;"];
const NUMBERS = ["0", "40", "-60", "0.5", "1e308", "-1e308", "NaN", "Infinity", "abc"];
const ODD = ["\u0000", "\u0001", "\uD800", "￾", "<", "&", "\"", "]]>", "<!--", "<?x?>", "<![CDATA[", " "];

function generatedDiagram(rnd)
{
  let cells = "";
  const count = 2 + rnd(7);

  for (let i = 0; i < count; i++)
  {
    const id = IDS[rnd(IDS.length)];
    const parent = PARENTS[rnd(PARENTS.length)];
    const value = VALUES[rnd(VALUES.length)].replace(/&(?![a-z#][a-z0-9]*;)/gi, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const style = STYLES[rnd(STYLES.length)];
    const number = function() { return NUMBERS[rnd(NUMBERS.length)]; };

    if (rnd(3) === 0)
    {
      cells += "<mxCell id=\"" + id + "\" value=\"" + value + "\" style=\"" + style + "\" edge=\"1\" parent=\"" + parent +
        "\" source=\"" + PARENTS[rnd(PARENTS.length)] + "\" target=\"" + PARENTS[rnd(PARENTS.length)] + "\">" +
        "<mxGeometry relative=\"1\" as=\"geometry\"/></mxCell>";
    }
    else
    {
      cells += "<mxCell id=\"" + id + "\" value=\"" + value + "\" style=\"" + style + "\" vertex=\"1\" parent=\"" + parent + "\">" +
        "<mxGeometry x=\"" + number() + "\" y=\"" + number() + "\" width=\"" + number() + "\" height=\"" + number() + "\" as=\"geometry\"/></mxCell>";
    }
  }

  let xml = model(cells);

  if (rnd(4) === 0)
  {
    const at = rnd(xml.length);

    xml = (rnd(2) === 0) ? xml.slice(0, at) : xml.slice(0, at) + ODD[rnd(ODD.length)] + xml.slice(at);
  }

  return xml;
}

test("generated diagrams with broken parents, odd values and cuts come back at once, without a ring of parents", function()
{
  const rnd = random(SEED);
  const inputs = [];

  for (let i = 0; i < RUNS; i++)
  {
    inputs.push(generatedDiagram(rnd));
  }

  const results = createDiagramsAlone(inputs, 120000);

  results.forEach(function(result, i)
  {
    const label = "seed " + SEED + ", diagram " + i + ": " + inputs[i].slice(0, 300);

    assert.ok(result.text.length > 0, label);

    if (wellFormedError(inputs[i]) == null)
    {
      assert.equal(result.isError, false, label + "\n" + result.text.slice(0, 500));
      assert.equal(wellFormedError(result.xml), null, label);
      assert.deepEqual(cellsInRings(result.xml), [], label);
    }
  });
});

test("a PlantUML entity diagram whose relations have a bar or crow's feet at both ends goes to the viewer", async function()
{
  for (const name of ["Team", "Group", "Repeat"])
  {
    for (const link of ["||--|{", "}|..|{", "}|--||", "||..||", "||-up-|{", "}|-[#red]-||", "|o..o|"])
    {
      const line = name + " " + link + " User";
      const result = await convertSource("plantuml", "@startuml\nentity " + name + " {\n}\nentity User {\n}\n" + line + "\n@enduml");

      assert.equal(result.fallback, true, line + ": " + result.type + " " + result.error);
      assert.equal(result.type, "class", line);
    }
  }

  // a divider, a message to a lifeline's edge and text with such marks stay a sequence
  const result = await convertSource("plantuml", "@startuml\ntitle A ||--|{ B\nentity A\nA -> B : x ||--|{ y\n||45||\n== }|--|| ==\nB ->] : z\nA ->x B : y\n@enduml");

  assert.equal(result.type, "sequence", result.error);
});

test("a PlantUML partition line of any length is read as quickly as any other, its color kept", async function()
{
  const start = Date.now();
  const long = await convertSource("plantuml", "@startuml\nstart\npartition " + "&#".repeat(40000) + " a b\n:x;\n}\nstop\n@enduml");
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 3000, "took " + elapsed + " ms");
  assert.equal(long.type, "activity", long.error);

  for (const line of ["partition \"In put\" #LightBlue {", "partition #LightBlue \"In put\" {", "partition In put #LightBlue{"])
  {
    const result = await convertSource("plantuml", "@startuml\nstart\n" + line + "\n:x;\n}\nstop\n@enduml");

    assert.match(result.xml, /value="In put"[^>]*fillColor=#ADD8E6/, line);
  }
});

test("a PlantUML partition with a gradient of two # colors keeps its name and its first color", async function()
{
  for (const color of ["#white/#lightblue", "#FFFFFF-#0000FF", "#white|#lightblue", "#white\\#lightblue", "#white/lightblue"])
  {
    for (const line of ["partition Checkout " + color + " {", "partition \"Checkout\" " + color + "{", "partition Checkout " + color,
      "partition " + color + " Checkout {", "group Checkout " + color + " {", "package Checkout " + color + " {",
      "rectangle \"Checkout\" " + color + " {", "card Checkout " + color + "{"])
    {
      const result = await convertSource("plantuml", "@startuml\nstart\n" + line + "\n:x;\n}\nstop\n@enduml");

      assert.equal(result.type, "activity", line + ": " + result.error);
      assert.match(result.xml, /value="Checkout"[^>]*fillColor=#FFFFFF/, line);
    }
  }

  // a package without the lines of an activity diagram stays a component diagram's
  for (const line of ["package Checkout #white/#lightblue {", "rectangle Checkout {", "card Checkout {"])
  {
    const result = await convertSource("plantuml", "@startuml\n" + line + "\n[Cart] --> [Payment]\n}\n@enduml");

    assert.equal(result.type, "component", line);
    assert.equal(result.fallback, true, line);
  }

  // a long run of such colors is read as quickly as any other line
  const start = Date.now();
  const long = await convertSource("plantuml", "@startuml\nstart\npartition a " + "#b/".repeat(40000) + " c d\n:x;\n}\nstop\n@enduml");
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 3000, "took " + elapsed + " ms");
  assert.equal(long.type, "activity", long.error);
});

test("PlantUML steps in a frame keep a style with several blocks out, and what isn't read stays draw.io's", async function()
{
  const style = "<style>\n.step {\nLineColor red\n}\nrectangle {\nLineColor green\n}\nactivityDiagram {\nnote {\nFontColor blue\n}\n}\n</style>\n";

  for (const steps of ["rectangle Checkout <<step>> {\n:pay;\n}\nrectangle Shipping {\n:send;\n}", "start\n:pay;\n:send;\nstop"])
  {
    const result = await convertSource("plantuml", "@startuml\n" + style + steps + "\n@enduml");

    assert.equal(result.type, "activity", steps + ": " + result.error);
    assert.match(result.xml, /value="pay"/, steps);
    assert.match(result.xml, /value="send"/, steps);
    assert.doesNotMatch(result.xml, /LineColor|FontColor/, steps);
  }

  // a sequence diagram's style ends there too
  const sequence = await convertSource("plantuml", "@startuml\n" + style + "A -> B : yes\n@enduml");

  assert.equal(sequence.type, "sequence", sequence.error);
  assert.match(sequence.xml, /value="yes"/);

  // a line the activity reader doesn't know, in a package, rectangle or card
  for (const frame of ["package", "rectangle", "card"])
  {
    const result = await convertSource("plantuml", "@startuml\n" + frame + " Checkout {\n:pay;\nrepeat while (more?)\n}\n@enduml");

    assert.equal(result.error, undefined, frame);
    assert.equal(result.type, "component", frame);
    assert.equal(result.fallback, true, frame);
  }

  // without such a frame it is still named
  const plain = await convertSource("plantuml", "@startuml\nstart\n:pay;\nrepeat while (more?)\nstop\n@enduml");

  assert.match(plain.error, /has no `repeat` before it/);
});

test("a PlantUML message from a participant called Legend or Header is drawn, a legend or header is not", async function()
{
  for (const name of ["Legend", "Header", "legend", "header"])
  {
    for (const arrow of [" -> ", "->", " --> ", "-->", " <- ", "<-", " ->> ", " -[#red]> ", "-[#red]>"])
    {
      const line = name + arrow + "Api : get";
      const result = await convertSource("plantuml", "@startuml\n" + line + "\nApi --> " + name + " : ok\n@enduml");

      assert.equal(result.type, "sequence", line + ": " + result.error);
      assert.match(result.xml, /value="get"/, line);
      assert.deepEqual(result.warnings, [], line);
    }
  }

  // what is a legend or a header stays out of the drawing, with arrows in it too
  for (const block of ["legend\nLegend -> Api : no\nend legend", "legend right\nx -> y : no\nendlegend", "header no -> text here",
    "header - no", "header\nHeader -> Api : no\nend header"])
  {
    const result = await convertSource("plantuml", "@startuml\n" + block + "\nA -> B : yes\n@enduml");

    assert.equal(result.type, "sequence", block + ": " + result.error);
    assert.match(result.xml, /value="yes"/, block);
    assert.doesNotMatch(result.xml, /value="[^"]*\bno\b/, block);
    assert.match(result.warnings.join(" "), /Not drawn: (?:legend|header)/, block);
  }

  // dashes without end after the word are read at once
  const start = Date.now();

  for (const run of ["-", "-a", "-[", "->", "\"\""])
  {
    const result = await convertSource("plantuml", "@startuml\nA -> B : yes\nLegend" + run.repeat(20000) + "\nHeader" + run.repeat(20000) + "\n@enduml");

    assert.equal(result.type, "sequence", run + ": " + result.error);
    assert.notEqual(result.fallback, true, run);
    assert.match(result.xml, /value="yes"/, run);
  }

  const elapsed = Date.now() - start;

  assert.ok(elapsed < 5000, "took " + elapsed + " ms");
});

test("a PlantUML message from a participant called Scale, Hide or Show is drawn, a scale, hide or show command is not", async function()
{
  for (const name of ["Scale", "Hide", "Show", "scale", "hide", "show"])
  {
    for (const arrow of [" -> ", "->", " --> ", "-->", " <- ", "<-", " ->> ", " -[#red]> ", "-[#red]>"])
    {
      const line = name + arrow + "Api : get";
      const result = await convertSource("plantuml", "@startuml\n" + line + "\nApi --> " + name + " : ok\n@enduml");

      assert.equal(result.type, "sequence", line + ": " + result.error);
      assert.match(result.xml, /value="get"/, line);
      assert.equal(result.stats.edges, 2, line);
      assert.deepEqual(result.warnings, [], line);
    }
  }

  // the commands stay out of the drawing, named in the warning
  for (const command of ["scale 1.5", "scale .5", "scale 2/3", "scale 200 width", "scale 200*100", "scale max 1024*768", "hide footbox",
    "hide unlinked", "hide <<internal-only>>", "hide *.x", "hide $tag-x", "show footbox", "show <<a>> stereotype", "Hide Footbox"])
  {
    const result = await convertSource("plantuml", "@startuml\n" + command + "\nA -> B : yes\n@enduml");

    assert.equal(result.type, "sequence", command + ": " + result.error);
    assert.equal(result.stats.nodes, 2, command);
    assert.equal(result.stats.edges, 1, command);
    assert.match(result.warnings.join(" "), new RegExp("Not drawn: " + command.split(" ")[0].toLowerCase()), command);
  }

  // marks without end after the word are read at once
  const start = Date.now();

  for (const run of ["-", "-a", "-[", "->", "*", ".", "\"\""])
  {
    const result = await convertSource("plantuml", "@startuml\nA -> B : yes\nScale" + run.repeat(20000) + "\nhide " + run.repeat(20000) + "\n@enduml");

    assert.equal(result.type, "sequence", run + ": " + result.error);
    assert.notEqual(result.fallback, true, run);
    assert.match(result.xml, /value="yes"/, run);
  }

  const elapsed = Date.now() - start;

  assert.ok(elapsed < 5000, "took " + elapsed + " ms");
});

test("a PlantUML message from a participant whose name is or starts with a command word is drawn, the commands are not", async function()
{
  for (const name of ["Showcase", "Scaler", "Hideout", "Newpage", "Newpages", "Skinparam", "Skinparams", "Allowmixing", "Captions",
    "Mainframes", "Scale.Unit", "Legend.Api", "Title.Page", "Showbox", "Show_1", "Scale\u00e9", "showcase", "newpage", "skinparam"])
  {
    for (const arrow of [" -> ", "->", " --> ", "-->", " <- ", "<-", " ->> ", " -[#red]> ", "-[#red]>"])
    {
      const line = name + arrow + "Api : get";
      const result = await convertSource("plantuml", "@startuml\n" + line + "\nApi --> " + name + " : ok\n@enduml");

      assert.equal(result.type, "sequence", line + ": " + result.error);
      assert.match(result.xml, /value="get"/, line);
      assert.ok(result.xml.indexOf("value=\"" + name + "\"") >= 0, line);
      assert.equal(result.stats.nodes, 2, line);
      assert.equal(result.stats.edges, 2, line);
      assert.deepEqual(result.warnings, [], line);
    }
  }

  // the commands stay out of the drawing, named in the warning
  for (const command of ["newpage", "newpage Second part", "newpage A -> B : no", "newpage - Login", "skinparam monochrome true",
    "skinparam ArrowColor #red", "skinparam sequence {\n  ArrowColor red\n}", "skinparam sequenceArrow<<a-b>> red", "allowmixing",
    "caption Figure 1 -> 2", "mainframe sd login", "scale 1.5", "hide footbox", "show footbox", "legend\nShowcase -> Api : no\nend legend"])
  {
    const result = await convertSource("plantuml", "@startuml\n" + command + "\nA -> B : yes\n@enduml");

    assert.equal(result.type, "sequence", command + ": " + result.error);
    assert.equal(result.stats.nodes, 2, command);
    assert.equal(result.stats.edges, 1, command);
    assert.match(result.warnings.join(" "), new RegExp("Not drawn: " + /^\w+/.exec(command)[0]), command);
  }

  // a name without end is read at once
  const start = Date.now();

  for (const run of ["a", ".", ".a", "o.", "x", "a-", "-a", "o->", "_"])
  {
    const result = await convertSource("plantuml", "@startuml\nA -> B : yes\nShow" + run.repeat(20000) + " b c\nTitle" + run.repeat(20000) + "\n@enduml");

    // (arrow after arrow is no message: the error is about that line)
    if (run === "o->")
    {
      assert.match(result.error, /line 4 .*not a message/);
      continue;
    }

    assert.equal(result.type, "sequence", run + ": " + result.error);
    assert.notEqual(result.fallback, true, run);
    assert.match(result.xml, /value="yes"/, run);
  }

  const elapsed = Date.now() - start;

  assert.ok(elapsed < 5000, "took " + elapsed + " ms");
});

test("PlantUML lines with a long run of dashes and a Unicode line separator convert in seconds", function()
{
  const inputs = [];

  ["title", "header", "A"].forEach(function(name)
  {
    ["\u2028", "\u2029"].forEach(function(separator)
    {
      inputs.push({ plantuml: "@startuml\n" + name + " -> B : ok " + "-".repeat(20000) + "y" + separator + "z\n@enduml" });
    });
  });

  createDiagramsAlone(inputs, 20000).forEach(function(result)
  {
    assert.equal(result.isError, false, result.text.substring(0, 300));
    assert.equal(wellFormedError(result.xml), null);
    assert.match(result.xml, /value="ok -+y z"/);
  });
});

test("a Unicode line separator in a PlantUML title, message or note reads as a space", async function()
{
  for (const separator of ["\u2028", "\u2029"])
  {
    const result = await convertSource("plantuml", "@startuml\ntitle One" + separator + "two\nA -> B : three" + separator +
      "four\nnote left : five" + separator + "six\n@enduml");

    assert.equal(result.type, "sequence", result.error);
    assert.deepEqual(result.warnings, []);
    ["One two", "three four", "five six"].forEach(function(text)
    {
      assert.ok(result.xml.indexOf("value=\"" + text + "\"") >= 0, "no label " + text);
    });
  }
});
