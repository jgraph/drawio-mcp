import { test } from "node:test";
import assert from "node:assert/strict";
import { judge, markdown } from "../lib/report.js";

const alike = function(before, after) { return (before === after) ? [] : [{ cell: "e1", what: "line", before: before, after: after }]; };
const ABOUT = { what: "@drawio/mcp", before: "1.0.0", after: "this checkout" };

function section(before, after, more)
{
  return { title: "routed", names: before.map(function(_, i) { return "diagram:" + i; }), before: before, after: after, compare: alike, ...more };
}

test("passes only when all was drawn and came out alike", function()
{
  const verdict = judge([section([{ value: "a" }, { value: "b" }], [{ value: "a" }, { value: "b" }], { effect: 1 })]);

  assert.equal(verdict.passed, true);
  assert.match(markdown(verdict, ABOUT), /Passed/);
});

test("fails for a difference, naming the diagram and what is different", function()
{
  const verdict = judge([section([{ value: "a" }, { value: "b" }], [{ value: "a" }, { value: "c" }])]);

  assert.equal(verdict.passed, false);
  assert.equal(verdict.different, 1);
  assert.match(markdown(verdict, ABOUT), /diagram:1[\s\S]*don't release this/);
});

test("fails for what could not be compared, on either side", function()
{
  const no = { error: "the server ended" };
  const cases = [
    [section([{ value: "a" }], [no])], [section([no], [{ value: "a" }])], [section([no], [no])], [section([{ value: "a" }], [undefined])],
    // Nothing in it, an option that did nothing, no section at all
    [section([], [])], [section([{ value: "a" }], [{ value: "a" }], { effect: 0 })], [],
    [section([{ value: "a" }], [{ value: "a" }], { compare: function() { throw new Error("unreadable"); } })]
  ];

  cases.forEach(function(sections, i)
  {
    const verdict = judge(sections);

    assert.equal(verdict.passed, false, "case " + i);
    assert.doesNotMatch(markdown(verdict, ABOUT), /Passed/, "case " + i);
  });
});
