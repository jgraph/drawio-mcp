import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kindOf } from "./diagrams.js";

const SHOWN = 12;

/**
 * The verdict over the sections. Passed is only what was compared and found
 * alike: a diagram one side could not draw, a section with nothing in it and
 * an option that did nothing are failures too.
 *
 * @returns {{passed: boolean, sections: Array, different: number, failed: number}}
 */
export function judge(sections)
{
  const names = new Set();
  const judged = sections.map(function(section)
  {
    const different = [];
    const failed = [];

    section.names.forEach(function(name, i)
    {
      const before = section.before[i];
      const after = section.after[i];

      if (before?.value == null || after?.value == null)
      {
        failed.push({ name: name, before: before?.error ?? "drawn", after: after?.error ?? "drawn" });
        return;
      }

      let found;

      try
      {
        found = section.compare(before.value, after.value, i);
      }
      catch (e)
      {
        failed.push({ name: name, before: "not compared", after: e.message });
        return;
      }

      if (found.length > 0)
      {
        different.push({ name: name, found: found, before: before.value, after: after.value });
        names.add(name);
      }
    });

    const problem = (section.names.length === 0) ? "nothing was compared" :
      (section.effect === 0) ? "the option changed no diagram, so nothing was checked" : null;

    return { title: section.title, compared: section.names.length, different: different, failed: failed, problem: problem };
  });

  return {
    sections: judged,
    different: names.size,
    failed: judged.reduce(function(n, s) { return n + s.failed.length; }, 0),
    passed: judged.length > 0 && judged.every(function(s) { return s.different.length === 0 && s.failed.length === 0 && s.problem == null; })
  };
}

function kinds(entries)
{
  const counts = {};

  entries.forEach(function(entry) { counts[kindOf(entry)] = (counts[kindOf(entry)] ?? 0) + 1; });

  return Object.entries(counts).map(function([kind, n]) { return n + " " + kind; }).join(", ");
}

/** The report as Markdown, readable in a terminal as well. */
export function markdown(verdict, about)
{
  const lines = ["### Existing diagrams: " + about.what, "", "Last release: " + about.before + "  ", "Now: " + about.after];

  if (about.note != null)
  {
    lines.push("", "**Another baseline:** " + about.note);
  }

  lines.push("", "| How the diagrams came through | Compared | Different | Not drawn |", "|---|---|---|---|");

  for (const s of verdict.sections)
  {
    lines.push("| " + s.title + " | " + s.compared + " | " + s.different.length + (s.different.length > 0 ? " (" + kinds(s.different) + ")" : "") +
      " | " + s.failed.length + (s.problem != null ? ", " + s.problem : "") + " |");
  }

  for (const s of verdict.sections)
  {
    if (s.different.length + s.failed.length === 0)
    {
      continue;
    }

    lines.push("", "#### " + s.title);

    for (const d of s.different.slice(0, SHOWN))
    {
      const f = d.found[0];

      lines.push("- " + d.name + ": " + d.found.length + " of its parts, first " + f.what + " " + f.cell, "  - before: `" + f.before.replace(/[`\s]+/g, " ") + "`",
        "  - now: `" + f.after.replace(/[`\s]+/g, " ") + "`");
    }

    for (const f of s.failed.slice(0, SHOWN))
    {
      lines.push("- " + f.name + " not drawn: before " + f.before.replace(/\s+/g, " ") + "; now " + f.after.replace(/\s+/g, " "));
    }

    const more = Math.max(0, s.different.length - SHOWN) + Math.max(0, s.failed.length - SHOWN);

    if (more > 0)
    {
      lines.push("- and " + more + " more");
    }
  }

  lines.push("", verdict.passed ? "**Passed:** every existing diagram is drawn as by the last release." :
    "**Failed, don't release this:** " + verdict.different + " existing diagrams are drawn differently" +
    (verdict.failed > 0 ? ", " + verdict.failed + " could not be compared" : "") +
    ". How new diagrams are generated may change, one that was output may not (AGENTS.md, \"Diagrams that were output keep their drawing\").");

  return lines.join("\n");
}

/** Every difference as files: the list, and the diagrams of both sides to look at. */
export function writeReport(dir, verdict)
{
  let n = 0;
  const list = [];

  mkdirSync(dir, { recursive: true });

  for (const s of verdict.sections)
  {
    for (const d of s.different)
    {
      const name = String(++n).padStart(4, "0");

      list.push({ files: name, section: s.title, name: d.name, found: d.found });

      for (const side of ["before", "after"])
      {
        const xml = (typeof d[side] === "string") ? d[side] : d[side].xml;

        if (typeof xml === "string")
        {
          writeFileSync(join(dir, name + "-" + side + ".drawio"), xml);
        }
      }
    }
  }

  writeFileSync(join(dir, "differences.json"), JSON.stringify(list, null, 1) + "\n");
}
