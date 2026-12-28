import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareXml } from "./compare.js";
import { appServer, runAll, toolServer } from "./server.js";
import { startViewers } from "./viewer.js";
import { kindOf } from "./diagrams.js";

// What the last release has output is an existing diagram; how a new one is
// generated may change (AGENTS.md, "Diagrams that were output keep their
// drawing"). So the last release alone draws the set (outputs), and only what
// it made is then given to both, the last release (before) and the new one
// (after). Each section is one way an output is opened again:
// { title, names, before, after, compare }, where before and after hold
// { value } or { error } per diagram (runAll).

// The first releases that know edgeVersion
const FIRST_MARKED = new Map([["@drawio/mcp", [1, 15, 5]], ["@drawio/mcp-app", [1, 16, 3]]]);
const CHAT_EVERY = 20;
const CHATS_MORE = 40;
const CHAT_QUIET = 500;
const CHAT_QUIET_AGAIN = 5000;

async function both(sides, jobs, workers, jobsAfter)
{
  const each = Math.max(1, Math.floor(workers / 2));
  const start = Date.now();
  const [before, after] = await Promise.all([sides.before, sides.after].map(function(side)
  {
    return runAll((side === sides.after) ? jobsAfter ?? jobs : jobs, each, side.open, function(opened, job)
    {
      if (job.missing != null)
      {
        throw new Error("the last release made no diagram to open: " + job.missing);
      }

      return side.run(opened, job);
    });
  }));

  console.error("  " + 2 * jobs.length + " drawn in " + Math.round((Date.now() - start) / 1000) + " s");

  return { names: jobs.map(function(job) { return job.name; }), before: before, after: after };
}

function jobsOf(diagrams, options)
{
  return diagrams.map(function(d) { return { name: d.name, xml: d.xml, source: d.source, options: options }; });
}

/** What the last release makes of the diagrams. The new one isn't asked: what it would generate is its own affair. */
async function outputs(side, jobs, workers)
{
  return { names: jobs.map(function(job) { return job.name; }), made: await runAll(jobs, workers, side.open, side.run) };
}

// Outputs as the next input. One that the last release couldn't make fails
// the check (run in both), so the set never gets smaller unseen.
function madeOf(output, xmlOf, more)
{
  return output.names.map(function(name, i)
  {
    const { value, error } = output.made[i];
    const xml = (value != null) ? xmlOf(value) : null;

    return { name: name, xml: xml, ...more, ...((typeof xml !== "string") ? { missing: error ?? "a result without XML" } : {}) };
  });
}

/**
 * The diagrams as a model draws them since 27 December 2026: every edge has
 * edgeVersion=<number> (AGENTS.md, "Diagrams that were output keep their drawing"). In
 * a chat it stays in the XML, so the viewer never changes what a released
 * number does.
 */
export function withEdgeVersion(xml, number)
{
  return xml.replace(/<mxCell\b(?:"[^"]*"|'[^']*'|[^>"'])*>/g, function(tag)
  {
    if (!/\sedge\s*=\s*["']1["']/.test(tag))
    {
      return tag;
    }

    const style = /(\sstyle\s*=\s*)(["'])(.*?);*\2/s;
    const key = "edgeVersion=" + number + ";";

    return style.test(tag) ? tag.replace(style, function(all, name, quote, value)
    {
      return name + quote + ((value === "") ? "" : value + ";") + key + quote;
    }) : tag.replace(/^<mxCell/, function(start) { return start + ' style="' + key + '"'; });
  });
}

/**
 * The numbers of edgeVersion a release knows.
 *
 * @param {string} file - its edge-version.js
 * @param {string} about - its package.json: only a release from before the first number has no such file
 */
export async function edgeVersionsOf(file, about)
{
  if (!existsSync(file))
  {
    const { name, version } = JSON.parse(readFileSync(about, "utf-8"));
    const first = FIRST_MARKED.get(name);
    const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? "")?.slice(1).map(Number);
    const at = parts?.findIndex(function(part, i) { return part !== first?.[i]; });

    if (first == null || parts == null || at < 0 || parts[at] > first[at])
    {
      throw new Error("no " + file + ": which numbers of edgeVersion does " + name + " " + version + " know?");
    }

    return [];
  }

  const { createEdgeVersions } = await import(pathToFileURL(file).href);
  const probe = '<mxGraphModel><root><mxCell id="e" style="edgeVersion=999;" edge="1"/></root></mxGraphModel>';
  const newest = Object.values(createEdgeVersions().take(probe).versions)[0];

  if (!Number.isInteger(newest) || newest < 1)
  {
    throw new Error(file + " doesn't say which edgeVersion is the newest");
  }

  return Array.from({ length: newest }, function(_, i) { return i + 1; });
}

// Those a model could have written, the only ones that have the mark
function markedJobs(diagrams, number, options)
{
  return jobsOf(diagrams.filter(function(d) { return /^(written|recorded)$/.test(kindOf(d)); }).map(function(d) { return { name: d.name, xml: withEdgeVersion(d.xml, number) }; }), options);
}

/** How many of the last release's outputs differ from its plain ones: that the option did something. */
function effect(output, plain)
{
  return output.made.filter(function(result, i)
  {
    return result.value != null && result.value !== plain.made[i].value;
  }).length;
}

/**
 * The outputs that the last release leaves as they are when it is asked to
 * route them again. Those have to stay. Where it draws a line anew, the caller
 * gets a new route, and which one may change.
 */
export function leftAlone(section, jobs)
{
  const kept = jobs.map(function(job, i) { return i; }).filter(function(i)
  {
    const { value } = section.before[i];

    return value == null || compareXml(jobs[i].xml, value).length === 0;
  });
  const pick = function(list) { return kept.map(function(i) { return list[i]; }); };

  return { names: pick(section.names), before: pick(section.before), after: pick(section.after) };
}

/**
 * The tool server: the files that the last release of @drawio/mcp saved of the
 * set go through both again, which is how it opens a file.
 *
 * @param {{before: string, after: string}} dirs - the installed packages
 * @param {{routing: string, elk: string}} files - draw.io's files (releases.js, drawioFiles)
 */
export async function toolServerSections(dirs, files, diagrams, workers, cache)
{
  const drawn = diagrams.filter(function(d) { return d.xml != null; });
  const sides = { before: toolServer(dirs.before, files, cache), after: toolServer(dirs.after, files, cache) };
  const asIs = function(value) { return value; };
  const plain = await outputs(sides.before, jobsOf(drawn, {}), workers);
  const routed = await outputs(sides.before, jobsOf(drawn, { routing: "libavoid" }), workers);
  const elk = await outputs(sides.before, jobsOf(drawn, { postLayout: "elk" }), workers);
  const again = madeOf(routed, asIs, { options: { routing: "libavoid" } });
  const sections =
  [
    { title: "a saved file, saved again", ...await both(sides, madeOf(plain, asIs, { options: {} }), workers) },
    { title: "a routed file, saved again", ...await both(sides, madeOf(routed, asIs, { options: {} }), workers), effect: effect(routed, plain) },
    { title: "a file laid out with ELK, saved again", ...await both(sides, madeOf(elk, asIs, { options: {} }), workers), effect: effect(elk, plain) },
    { title: "a routed file whose lines stay, routed again", ...leftAlone(await both(sides, again, workers), again) }
  ];

  for (const number of await edgeVersionsOf(join(dirs.before, "src/edge-version.js"), join(dirs.before, "package.json")))
  {
    const marked = await outputs(sides.before, markedJobs(drawn, number, { routing: "libavoid" }), workers);

    sections.push({ title: "a file drawn with edgeVersion=" + number + ", saved again", ...await both(sides, madeOf(marked, asIs, { options: {} }), workers) });
  }

  return sections.map(function(section) { return { ...section, compare: compareXml }; });
}

/**
 * Two routing cores in the same tool server: draw.io's current one and the
 * next. The viewer routes the chats of every release with it when they are
 * opened, so here each route counts.
 */
export async function coreSections(dir, files, core, diagrams, workers, cache)
{
  const drawn = diagrams.filter(function(d) { return d.xml != null; });
  const now = toolServer(dir, files, cache);
  const routed = await both({ before: now, after: toolServer(dir, { routing: core, elk: files.elk }, cache) },
    jobsOf(drawn, { routing: "libavoid" }), workers);
  const plain = await outputs(now, jobsOf(drawn, {}), workers);

  return [{ title: "routed (libavoid)", ...routed, effect: effect({ made: routed.before }, plain), compare: compareXml }];
}

// A key the last release didn't have is no difference by itself. What the
// viewer makes of it is ("sent again, both opened" below, chatsOf).
export function comparePayloads(before, after)
{
  const found = compareXml(before.xml ?? "", after.xml ?? "");

  for (const key of Object.keys(before))
  {
    if (key !== "xml" && JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    {
      found.push({ cell: "", what: "result: " + key, before: String(JSON.stringify(before[key])).slice(0, 200), after: String(JSON.stringify(after[key])).slice(0, 200) });
    }
  }

  return found;
}

/**
 * What a chat hands the viewer: one page. Most diagrams of the set are files,
 * and the viewer takes the cells of an <mxGraphModel> only, so an <mxfile>
 * would open as an empty page and show nothing of what a release changes.
 *
 * @param {{xml: ?string}} payload - a result of create_diagram
 * @returns {object} the payload with the first page of its file
 */
export function asPage(payload)
{
  const page = /^\s*<mxfile[\s>]/.test(payload.xml ?? "") ? /<mxGraphModel[\s\S]*?<\/mxGraphModel>/.exec(payload.xml) : null;

  return (page != null) ? { ...payload, xml: page[0] } : payload;
}

/**
 * The results of a section that are opened as chats, each in a page of its
 * own, which takes the time of many routes: a part of them, and more where
 * today's result of the same XML has a key that the last release's didn't have,
 * since only the viewer shows what that does.
 *
 * @param {{names: string[], before: Array, after: ?Array, first: ?number, whole: ?boolean, argsOf: ?function(number)}} way -
 * a section, or what the last release alone made (no after), with where its part starts (none: at 0, and with every recorded diagram) or that it is opened whole, and
 * the arguments the model sent for a result
 * @returns {{chats: object[], more: object[]}}
 */
export function chatsOf(way)
{
  const chats = [];
  const more = [];

  way.names.forEach(function(name, i)
  {
    // One the last release couldn't make: both fails on it
    if (way.before[i].value == null)
    {
      chats.push({ name: name, missing: way.before[i].error ?? "no result" });
      return;
    }

    const payload = asPage(way.before[i].value);
    const today = asPage(way.after?.[i].value ?? payload);
    const sent = Object.entries(payload).filter(function([key]) { return ["xml", "routing", "postLayout"].includes(key); });
    const job = { name: name, payload: payload, today: today, args: way.argsOf?.(i) ?? Object.fromEntries(sent), quiet: CHAT_QUIET };

    if (way.whole || i % CHAT_EVERY === (way.first ?? 0) || (way.first == null && name.startsWith("recorded:")))
    {
      chats.push(job);
    }
    else if (Object.keys(today).some(function(key) { return !(key in payload); }))
    {
      more.push(job);
    }
  });

  return { chats: chats, more: more.filter(function(job, i) { return i % Math.ceil(more.length / CHATS_MORE) === 0; }) };
}

export function compareDrawn(before, after)
{
  const found = compareXml(before.xml, after.xml);
  const others = new Map(after.drawn.map(function(d) { return [d[0], d]; }));

  if (before.note !== after.note)
  {
    found.push({ cell: "", what: "routing", before: before.note, after: after.note });
  }

  for (const cell of before.drawn)
  {
    const other = others.get(cell[0]);

    if (JSON.stringify(cell) !== JSON.stringify(other))
    {
      found.push({ cell: cell[0], what: "drawn", before: cell.slice(1).join(" | ").slice(0, 300), after: (other ?? ["", "not drawn"]).slice(1).join(" | ").slice(0, 300) });
    }

    others.delete(cell[0]);
  }

  for (const cell of others.values())
  {
    found.push({ cell: cell[0], what: "drawn", before: "not drawn", after: cell.slice(1).join(" | ").slice(0, 300) });
  }

  return found;
}

/** Chats opened in the viewer of each side, each in a page of its own. */
async function openChats(viewers, jobs, jobsAfter, workers)
{
  const sides = { before: viewers.chats("before"), after: viewers.chats("after") };
  const shown = await both(sides, jobs, workers, jobsAfter);

  function differs(i)
  {
    const [a, b] = [shown.before[i], shown.after[i]];

    return a.error != null || b.error != null || compareDrawn(a.value, b.value).length > 0;
  }

  const late = jobs.map(function(job, i) { return i; }).filter(differs);

  if (late.length > 0)
  {
    console.error("  " + late.length + " differ, opened again: " + late.map(function(i) { return jobs[i].name; }).join(", ").slice(0, 600));
  }

  // A page that came to rest late on a busy machine is no difference: the
  // chats that differ are opened again, with more time, until one still does.
  while (late.length > 0)
  {
    const some = late.splice(0, workers);
    const [again, againAfter] = [jobs, jobsAfter].map(function(list)
    {
      return some.map(function(i) { return { ...list[i], quiet: CHAT_QUIET_AGAIN }; });
    });
    const second = await both(sides, again, workers, againAfter);

    some.forEach(function(i, n)
    {
      shown.before[i] = second.before[n];
      shown.after[i] = second.after[n];
    });

    if (some.some(differs))
    {
      break;
    }
  }

  return shown;
}

/**
 * The app server: the chats of the last release drawn by the viewer, and their
 * diagrams sent to create_diagram again.
 *
 * @param {{before: string, after: string}} dirs - the mcp-app-server folders
 */
export async function appServerSections(root, dirs, diagrams, workers)
{
  const drawn = diagrams.filter(function(d) { return d.xml != null; });
  const texts = diagrams.filter(function(d) { return d.source != null; });
  const servers = { before: appServer(dirs.before), after: appServer(dirs.after) };
  const xmlOf = function(payload) { return payload.xml; };
  const plain = await outputs(servers.before, jobsOf(drawn, {}), workers);
  const routed = await outputs(servers.before, jobsOf(drawn, { routing: "libavoid" }), workers);
  const elk = await outputs(servers.before, jobsOf(drawn, { postLayout: "elk" }), workers);
  const text = await outputs(servers.before, jobsOf(texts, {}), workers);
  const resent = await both(servers, madeOf(plain, xmlOf, { options: {} }), workers);
  const sections = [{ title: "a result, sent again", ...resent, compare: comparePayloads }];
  const marks = [];

  for (const number of await edgeVersionsOf(join(dirs.before, "../shared/edge-version.js"), join(dirs.before, "package.json")))
  {
    marks.push(await outputs(servers.before, markedJobs(drawn, number, {}), workers));
  }

  const viewers = await startViewers(root, dirs);

  try
  {
    const routes = { before: viewers.routes("before"), after: viewers.routes("after") };
    const first = await both(routes, madeOf(plain, xmlOf, { keep: false }), workers);

    sections.push({ title: "an old chat, routed", ...first, compare: compareDrawn,
      effect: first.before.filter(function(r) { return /routed: true/.test(r.value?.note); }).length });

    // The result of a routed diagram that was sent again says keepRoutes
    sections.push({ title: "an old chat with routes, routed", compare: compareDrawn,
      ...await both(routes, madeOf({ names: first.names, made: first.before }, xmlOf, { keep: true }), workers) });

    // The whole way of a result through the app. Another part of the set for
    // each way, so that together they open more of it.
    const wayOf = function(output, more) { return { names: output.names, before: output.made, ...more }; };
    const ways = [wayOf(plain, { first: 5 }), wayOf(routed), wayOf(elk, { first: 10 }), wayOf(text, { whole: true,
      argsOf: function(i) { return texts[i].source; } }), { ...resent, first: 12 }, ...marks.map(function(marked) { return wayOf(marked, { first: 15 }); })];
    const jobs = [];
    const again = [];

    ways.forEach(function(way, i)
    {
      const how = ["", " (routing)", " (ELK)", "", " (sent again)"][i] ?? " (new edges)";
      const named = function(job) { return { ...job, name: job.name + how }; };
      const { chats, more } = chatsOf(way);

      jobs.push(...chats.map(named));
      again.push(...chats.filter(function(job) { return JSON.stringify(job.payload) !== JSON.stringify(job.today); }).concat(more).map(named));
    });

    sections.push({ title: "an old chat, opened", ...await openChats(viewers, jobs, jobs, workers), compare: compareDrawn });

    // A result sent again: as today's result, where that has more in it than
    // the last release's
    if (again.length > 0)
    {
      sections.push({ title: "a result sent again, both opened", compare: compareDrawn,
        ...await openChats(viewers, again, again.map(function(job) { return { ...job, payload: job.today }; }), workers) });
    }

    for (const [i, marked] of marks.entries())
    {
      sections.push({ title: "an old chat with edgeVersion=" + (i + 1) + ", routed", compare: compareDrawn,
        ...await both(routes, madeOf(marked, xmlOf, { keep: false }), workers) });
    }
  }
  finally
  {
    await viewers.close();
  }

  return sections;
}
