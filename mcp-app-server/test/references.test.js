import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readReference, OMITTED_SECTIONS } from "../src/references.js";

// Checks the references get_drawio_reference returns in this server: the
// shared references with the chat-view sections inserted and the sections the
// chat view doesn't use left out.

// Claude Code, and the hosts built on it, save a tool result over 50,000
// characters to a file and show the model a 2 KB preview, so a longer
// reference never reaches the model. This leaves room for multi-byte
// characters and for the next additions.
const MAX_REFERENCE_LENGTH = 48000;

const sharedDir = fileURLToPath(new URL("../../shared/", import.meta.url));

function headings(markdown)
{
  return (markdown.match(/^###? .*/gm) || []).map(function(line)
  {
    return line.replace(/^###? /, "").trim();
  });
}

test("the XML reference stays under the tool-result limit", function()
{
  const xml = readReference(sharedDir, "xml-reference.md", "chat-view-xml.md");
  const mermaid = readReference(sharedDir, "mermaid-reference.md", "chat-view-mermaid.md");

  assert.ok(xml.length < MAX_REFERENCE_LENGTH, "XML reference is " + xml.length + " characters");
  assert.ok(mermaid.length < MAX_REFERENCE_LENGTH, "Mermaid reference is " + mermaid.length + " characters");
});

test("the XML reference has the model mark the edges it draws, and only those", function()
{
  const xml = readReference(sharedDir, "xml-reference.md", "chat-view-xml.md");

  assert.ok(xml.includes("put `edgeVersion=1` in the style of every edge you draw"));
  assert.ok(xml.includes("Never add it to an existing edge, so its line doesn't move."));

  // The edges of the XML it sent last were drawn with the mark: without it their
  // lines and the gaps for their labels would change (edge-label-room.test.js)
  const change = xml.slice(xml.indexOf("## Changing a diagram")).split("\n## ")[0];

  assert.match(change, /the diagram as the viewer shows it when that was sent back to you, else the XML you sent last/);
  assert.doesNotMatch(change, /Take `edgeVersion=1` off/);
  assert.match(change, /styles \(`edgeVersion=1` too, where it is there\) of everything the request doesn't touch/);
});

test("the omitted sections exist in the shared reference and are left out", function()
{
  const shared = headings(readFileSync(sharedDir + "xml-reference.md", "utf-8"));
  const served = headings(readReference(sharedDir, "xml-reference.md", "chat-view-xml.md"));

  for (const heading of OMITTED_SECTIONS)
  {
    assert.ok(shared.includes(heading), "shared/xml-reference.md has no section \"" + heading + "\"");
    assert.ok(!served.includes(heading), "\"" + heading + "\" is still served");
  }
});

test("the chat-view sections come first, the rest of the reference follows", function()
{
  const served = headings(readReference(sharedDir, "xml-reference.md", "chat-view-xml.md"));
  const view = headings(readFileSync(sharedDir + "chat-view-xml.md", "utf-8"));
  const shared = headings(readFileSync(sharedDir + "xml-reference.md", "utf-8")).filter(function(heading)
  {
    return !OMITTED_SECTIONS.includes(heading);
  });

  assert.deepEqual(served, view.concat(shared));
});

// A Windows checkout with core.autocrlf=true has CRLF in the shared files
// (jgraph/drawio-mcp#180). Also line ends mixed in one file, a lone CR, which
// is no line end here and stays, and a BOM.
test("a checkout with CRLF line ends serves the same references", function()
{
  const dir = mkdtempSync(join(tmpdir(), "drawio-references-"));

  function converted(change)
  {
    for (const name of ["xml-reference.md", "chat-view-xml.md", "mermaid-reference.md", "chat-view-mermaid.md"])
    {
      writeFileSync(join(dir, name), change(readFileSync(sharedDir + name, "utf-8")));
    }

    return [readReference(dir, "xml-reference.md", "chat-view-xml.md"),
      readReference(dir, "mermaid-reference.md", "chat-view-mermaid.md")];
  }

  try
  {
    const expected = [readReference(sharedDir, "xml-reference.md", "chat-view-xml.md"),
      readReference(sharedDir, "mermaid-reference.md", "chat-view-mermaid.md")];

    assert.ok(!expected[0].includes("\r") && !expected[1].includes("\r"));

    assert.deepEqual(converted(function(text) { return text.replace(/\n/g, "\r\n"); }), expected);

    // Every second line end only
    assert.deepEqual(converted(function(text)
    {
      var count = 0;

      return text.replace(/\n/g, function() { return (count++ % 2 == 0) ? "\r\n" : "\n"; });
    }), expected);

    const loneCr = converted(function(text) { return text.replace("\n", "\r\n") + "a\rb\r\r\n"; });

    assert.ok(loneCr[0].endsWith("a\rb\r\n"), JSON.stringify(loneCr[0].slice(-10)));
    assert.ok(loneCr[0].startsWith(expected[0].substring(0, 200)));
  }
  finally
  {
    rmSync(dir, { recursive: true, force: true });
  }
});
