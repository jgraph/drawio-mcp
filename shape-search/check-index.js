/**
 * Checks a generated search-index.json against main's copy before the daily
 * workflow merges it by itself (.github/workflows/update-search-index.yml).
 * generate-index.js only warns when initPalettes throws and writes the shapes
 * it caught so far, and the skill's find-shapes.js and the tool server read
 * the @main copy on jsDelivr, so a broken index must wait for a person:
 *
 * - it is a non-empty JSON list,
 * - every entry has the fields the readers use: title, tags and a non-empty
 *   style as strings with only characters XML can hold (the style goes into
 *   diagrams as it is), w and h as numbers not below 0,
 * - it has at most MAX_LOSS fewer entries than main's,
 * - at most MAX_LOSS of main's entry count more entries lack a title or tags.
 *
 * Usage: node check-index.js <main's index> <new index>
 * Exits 1 and prints the problems when the new index fails.
 */

import fs from "node:fs";
import { fileURLToPath } from "node:url";

export var MAX_LOSS = 0.05;

// What an XML document can't hold: the control characters but tab and line
// breaks, U+FFFE and U+FFFF, and half a surrogate pair.
var NOT_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isEntry(entry)
{
  return entry != null && typeof entry == "object" &&
    typeof entry.title == "string" && typeof entry.tags == "string" &&
    typeof entry.style == "string" && entry.style.length > 0 &&
    !NOT_XML.test(entry.title) && !NOT_XML.test(entry.tags) && !NOT_XML.test(entry.style) &&
    Number.isFinite(entry.w) && Number.isFinite(entry.h) && entry.w >= 0 && entry.h >= 0;
}

function isUnnamed(entry)
{
  return entry.title.trim() == "" || entry.tags.trim() == "";
}

function parse(text, name)
{
  var value;

  try
  {
    value = JSON.parse(text);
  }
  catch (e)
  {
    throw new Error(name + " is not valid JSON: " + e.message);
  }

  if (!Array.isArray(value) || value.length == 0)
  {
    throw new Error(name + " is no list of shapes, or an empty one");
  }

  return value;
}

/** The problems of the new index (text) against main's (text), none if it may be merged. */
export function checkIndex(mainText, newText)
{
  var main;
  var next;

  try
  {
    next = parse(newText, "The new index");
    main = parse(mainText, "main's index");
  }
  catch (e)
  {
    return [e.message];
  }

  var problems = [];
  var broken = next.filter(function(entry)
  {
    return !isEntry(entry);
  });

  if (broken.length > 0)
  {
    problems.push(broken.length + " of " + next.length + " entries of the new index lack " +
      "title, tags or a style as strings XML can hold or w or h as numbers not below 0, first: " +
      JSON.stringify(broken[0]).slice(0, 200));
  }

  var allowed = Math.floor(main.length * MAX_LOSS);

  if (main.length - next.length > allowed)
  {
    problems.push("The new index has " + next.length + " entries, " + (main.length - next.length) +
      " fewer than main's " + main.length + " (at most " + allowed + " fewer expected), as when " +
      "initPalettes throws partway through");
  }

  if (broken.length == 0)
  {
    var unnamed = next.filter(isUnnamed).length;
    var unnamedMain = main.filter(function(entry)
    {
      return isEntry(entry) && isUnnamed(entry);
    }).length;

    if (unnamed - unnamedMain > main.length * MAX_LOSS)
    {
      problems.push(unnamed + " entries of the new index have no title or no tags, " +
        unnamedMain + " in main's");
    }
  }

  return problems;
}

if (process.argv[1] != null && fs.realpathSync(process.argv[1]) == fileURLToPath(import.meta.url))
{
  if (process.argv.length != 4)
  {
    console.error("Usage: node check-index.js <main's index> <new index>");
    process.exit(2);
  }

  var mainText = fs.readFileSync(process.argv[2], "utf8");
  var newText = fs.readFileSync(process.argv[3], "utf8");
  var problems = checkIndex(mainText, newText);

  if (problems.length > 0)
  {
    problems.forEach(function(problem)
    {
      console.error("Index check: " + problem);
    });
    process.exit(1);
  }

  console.log("Index check passed: " + JSON.parse(newText).length + " entries, " +
    JSON.parse(mainText).length + " in main's.");
}
