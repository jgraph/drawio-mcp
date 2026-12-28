import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { createHash } from "node:crypto";
import { kindOf, loadDiagrams, SET } from "../lib/diagrams.js";
import { compareXml } from "../lib/compare.js";

// A set of its own in a file, with the hash and counts it is said to have
function setOf(t, text, sha256, counts)
{
  const dir = mkdtempSync(join(tmpdir(), "release-check-test-"));

  t.after(function() { rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "set.br"), brotliCompressSync(Buffer.from(text)));

  return { file: join(dir, "set.br"), sha256: sha256 ?? createHash("sha256").update(text).digest("hex"), counts: counts };
}

test("the fixed set is there, whole, and readable by the comparison", function()
{
  const diagrams = loadDiagrams();
  const names = new Set(diagrams.map(function(d) { return d.name; }));

  assert.equal(names.size, diagrams.length, "a name twice");
  assert.ok(SET.counts.diagram + SET.counts.template >= 500, "real diagrams");

  for (const diagram of diagrams)
  {
    assert.ok((diagram.xml != null) !== (diagram.source != null), diagram.name);

    if (diagram.xml != null)
    {
      assert.ok(/<mxCell/.test(diagram.xml), diagram.name);
      assert.deepEqual(compareXml(diagram.xml, diagram.xml), [], diagram.name);
      // Otherwise it would be a new diagram, not an existing one
      assert.doesNotMatch(diagram.xml, /edgeVersion/, diagram.name);
    }
    else
    {
      assert.equal(kindOf(diagram), "text");
    }
  }
});

test("a set that was changed or lost diagrams is refused", function(t)
{
  const two = JSON.stringify([{ name: "diagram:a", xml: "<a/>" }, { name: "text:b", source: {} }]);

  assert.equal(loadDiagrams(setOf(t, two, null, { diagram: 1, text: 1 })).length, 2);
  assert.throws(function() { loadDiagrams(setOf(t, two.replace("diagram:a", "diagram:c"), createHash("sha256").update(two).digest("hex"),
    { diagram: 1, text: 1 })); }, /not the fixed set/);
  assert.throws(function() { loadDiagrams(setOf(t, two, null, { diagram: 2, text: 1 })); }, /expected/);
});
