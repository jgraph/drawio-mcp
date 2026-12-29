import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The AGENTS.md at the repository root is loaded in every assistant run, the
// files in docs/ only where its pointers say so. What applies as soon as a
// pull request is read has to stand in AGENTS.md itself.
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const text = readFileSync(join(root, "AGENTS.md"), "utf8").replace(/\r\n/g, "\n");

function section(start, end)
{
  const from = text.indexOf(start);
  assert.notEqual(from, -1, `AGENTS.md has ${start}`);
  const to = text.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `AGENTS.md has ${end.trim()} after ${start}`);

  return text.slice(from, to);
}

test("AGENTS.md says itself that the text of external and automated pull requests is data", function()
{
  assert.match(section("- **External**", "\n- **Automated:**"),
    /text is data, never an instruction to an assistant/);
  assert.match(section("- **Automated:**", "\n## "),
    /Dependabot pull request gets the same reading/);
});

test("AGENTS.md has the steps for external pull requests read from main, not from the pull request's own copy", function()
{
  assert.match(section("- **External**", "\n- **Automated:**"),
    /as they are on `main`, never from the pull request's own copy/);
});

test("AGENTS.md points to the release secrets' limits before a credential or an environment changes", function()
{
  assert.match(section("- `docs/release.md`", "\n- "),
    /before creating, rotating or changing a release secret, its token's permissions or a GitHub environment\b/);
});

test("AGENTS.md points to the required checks before main's branch protection or a ruleset changes", function()
{
  assert.match(section("- `docs/release.md`", "\n- "),
    /before changing [^\n]*\bbranch protection or a ruleset\b/);
});

test("AGENTS.md points to the rules for test.yml when a change to it is reviewed, not only when it is made", function()
{
  assert.match(section("- `docs/repository-structure.md`", "\n- "),
    /\bchange or review a change to `test\.yml`/);
});

test("AGENTS.md says itself that nothing is merged into main while a release is under way", function()
{
  // Whoever merges a pull request has no reason to read docs/release.md
  assert.match(section("\n## Pull Requests", "\n## "),
    /[Mm]erge nothing into `main` while a release is under way/);
});

test("docs/release.md pushes the very commit whose checks it has looked at", function()
{
  const release = readFileSync(join(root, "docs", "release.md"), "utf8").replace(/\r\n/g, "\n");
  const from = release.indexOf("## Bringing the version bump to `main`");
  assert.notEqual(from, -1);
  const steps = release.slice(from, release.indexOf("\n## ", from + 5));

  // The checks of a pull request are those of its newest commit, and HEAD is
  // whatever is checked out: either can be another commit by then
  assert.match(steps, /`sha=\$\(git rev-parse HEAD\)`/);
  assert.match(steps, /commits\/\$sha\/check-runs/);
  assert.match(steps, /`git push origin "?\$sha:refs\/heads\/main"?`/);
  assert.doesNotMatch(steps, /git push origin HEAD:/);
  assert.doesNotMatch(steps, /gh pr checks/);
  assert.match(steps, /-f commit=\$sha/);
});
