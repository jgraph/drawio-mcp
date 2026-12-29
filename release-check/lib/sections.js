import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareXml } from "./compare.js";
import { runAll, toolServer } from "./server.js";
import { startViewers } from "./viewer.js";
import { kindOf } from "./diagrams.js";

// What is asked of the last release (before) and of the new one (after). Each
// section is one way a diagram comes through, over the whole set:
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
    return runAll((side === sides.after) ? jobsAfter ?? jobs : jobs, each, side.open, side.run);
  }));

  console.error("  " + 2 * jobs.length + " drawn in " + Math.round((Date.now() - start) / 1000) + " s");

  return { names: jobs.map(function(job) { return job.name; }), before: before, after: after };
}

function jobsOf(diagrams, options)
{
  return diagrams.map(function(d) { return { name: d.name, xml: d.xml, source: d.source, options: options }; });
}

// What the last release made of the diagrams, as the next input. Where it
// failed there is none; that failure ends the check already.
function madeOf(section, xmlOf, more)
{
  return section.names.map(function(name, i)
  {
    const value = section.before[i].value;

    return { name: name, xml: (value != null) ? xmlOf(value) : null, ...more };
  }).filter(function(job) { return typeof job.xml === "string"; });
}

/**
 * The diagrams as a model draws them since 27 December 2026: every edge has
 * edgeVersion=<number> (AGENTS.md, "Existing diagrams keep their routes"). In
 * a chat it stays in the XML, so such a chat is an existing diagram as well,
 * and a released number never changes what it does.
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

/**
 * How many of a section's results are drawn differently from another's: that
 * its option did something. Not only written differently, such as with the id
 * that a saved page gets.
 */
function effect(section, plain)
{
  return section.before.filter(function(result, i)
  {
    const other = plain.before[i].value;

    return result.value != null && other != null && compareXml(other, result.value).length > 0;
  }).length;
}

/**
 * The tool server: @drawio/mcp saves every diagram of the set.
 *
 * @param {{before: string, after: string}} dirs - the installed packages
 * @param {{routing: string, elk: string}} files - draw.io's files (releases.js, drawioFiles)
 */
export async function toolServerSections(dirs, files, diagrams, workers, cache)
{
  const drawn = diagrams.filter(function(d) { return d.xml != null; });
  const own = { routing: null, elk: files.elk };

  function sides(used)
  {
    return { before: toolServer(dirs.before, used, cache), after: toolServer(dirs.after, used, cache) };
  }

  const plain = await both(sides(files), jobsOf(drawn, {}), workers);
  const routed = await both(sides(files), jobsOf(drawn, { routing: "libavoid" }), workers);
  const again = madeOf(routed, function(xml) { return xml; });
  const sections =
  [
    { title: "saved as it is", ...plain },
    { title: "routed (libavoid, draw.io's current core)", ...routed, effect: effect(routed, plain) }
  ];
  const vendored = await both(sides(own), jobsOf(drawn, { routing: "libavoid" }), workers);
  const elk = await both(sides(files), jobsOf(drawn, { postLayout: "elk" }), workers);

  sections.push({ title: "routed (libavoid, the core in the package)", ...vendored, effect: effect(vendored, plain) },
    { title: "laid out (ELK)", ...elk, effect: effect(elk, plain) },
    { title: "a routed file, saved again", ...await both(sides(files), again.map(function(job) { return { ...job, options: {} }; }), workers) },
    { title: "a routed file, routed again", ...await both(sides(files), again.map(function(job)
    {
      return { ...job, options: { routing: "libavoid" } };
    }), workers) });

  for (const number of await edgeVersionsOf(join(dirs.before, "src/edge-version.js"), join(dirs.before, "package.json")))
  {
    const marked = await both(sides(files), markedJobs(drawn, number, { routing: "libavoid" }), workers);

    sections.push({ title: "new edges (edgeVersion=" + number + "), routed", ...marked });
  }

  return sections.map(function(section) { return { ...section, compare: compareXml }; });
}

/**
 * Two routing cores in the same release: draw.io's current one and the next,
 * in the tool server and in the viewer, with edges that have no edgeVersion and
 * with each released one, as saved chats have them.
 *
 * @param {string} dir - the installed @drawio/mcp
 * @param {{routes: function, edgeVersions: number[]}} viewers - startViewers with the core of each side, and the numbers
 * the app server of its page knows
 */
export async function coreSections(dir, files, core, diagrams, workers, cache, viewers)
{
  const drawn = diagrams.filter(function(d) { return d.xml != null; });
  const now = toolServer(dir, files, cache);
  const servers = { before: now, after: toolServer(dir, { routing: core, elk: files.elk }, cache) };
  const routed = await both(servers, jobsOf(drawn, { routing: "libavoid" }), workers);
  const plain = { before: await runAll(jobsOf(drawn, {}), workers, now.open, now.run) };
  const sections = [{ title: "routed (libavoid)", ...routed, effect: effect(routed, plain), compare: compareXml }];

  for (const number of await edgeVersionsOf(join(dir, "src/edge-version.js"), join(dir, "package.json")))
  {
    sections.push({ title: "new edges (edgeVersion=" + number + "), routed", compare: compareXml,
      ...await both(servers, markedJobs(drawn, number, { routing: "libavoid" }), workers) });
  }

  const routes = { before: viewers.routes("before"), after: viewers.routes("after") };
  const chats = function(jobs) { return jobs.map(function(job) { return { name: job.name, xml: job.xml, keep: false }; }); };
  const old = await both(routes, chats(drawn), workers);

  sections.push({ title: "a chat, routed by the viewer", ...old, effect: routedIn(old), compare: compareDrawn });

  for (const number of viewers.edgeVersions)
  {
    const marked = await both(routes, chats(markedJobs(drawn, number)), workers);

    sections.push({ title: "a chat with edgeVersion=" + number + ", routed by the viewer", ...marked, effect: routedIn(marked), compare: compareDrawn });
  }

  return sections;
}

// How many diagrams the viewer has routed
function routedIn(section)
{
  return section.before.filter(function(r) { return /routed: true/.test(r.value?.note); }).length;
}

// A key the last release didn't have is no difference by itself. What the
// viewer makes of it is ("sent again, opened" below, chatsOf).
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
  // What may stand before the file, and in it, but is no part of a page
  const xml = (payload.xml ?? "").replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g, "");
  const page = /^\s*<mxfile[\s>]/.test(xml) ? /<mxGraphModel[\s\S]*?<\/mxGraphModel>/.exec(xml) : null;

  return (page != null) ? { ...payload, xml: page[0] } : payload;
}

/**
 * The results of a section that are opened as chats, each in a page of its
 * own, which takes the time of many routes: a part of them, and more where
 * today's result has a key that the last release's didn't have, since only the
 * viewer shows what that does.
 *
 * @param {{names: string[], before: Array, after: Array, first: ?number, whole: ?boolean, argsOf: ?function(number)}} way -
 * a section, with where its part starts (none: at 0, and with every recorded diagram) or that it is opened whole, and
 * the arguments the model sent for a result
 * @returns {{chats: object[], more: object[]}}
 */
export function chatsOf(way)
{
  const chats = [];
  const more = [];

  way.names.forEach(function(name, i)
  {
    if (way.before[i].value == null)
    {
      return;
    }

    const payload = asPage(way.before[i].value);
    const today = asPage(way.after[i].value ?? payload);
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

/**
 * The routes to make of diagrams that were sent again: with keepRoutes where
 * the result says it. changed: those for which today's server says something
 * else than the last release, as each side's viewer then gets its own.
 */
export function sentAgain(section)
{
  const old = [];
  const changed = [];

  section.names.forEach(function(name, i)
  {
    const [before, after] = [section.before[i].value, section.after[i].value];

    if (typeof before?.xml !== "string")
    {
      return;
    }

    const job = function(payload) { return { name: name, xml: payload.xml, keep: payload.keepRoutes === true }; };

    old.push(job(before));

    if (typeof after?.xml === "string" && (after.xml !== before.xml || (after.keepRoutes === true) !== (before.keepRoutes === true)))
    {
      changed.push({ old: job(before), today: job(after) });
    }
  });

  return { old: old, changed: changed };
}

/** A layout that ran on neither side is no result, though both are alike. */
export function requireLayout(section)
{
  const checked = function(result)
  {
    return (result.value != null && !/laid out: true/.test(result.value.note)) ? { error: "ELK did not lay it out" } : result;
  };

  return { ...section, before: section.before.map(checked), after: section.after.map(checked) };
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
 * The app server: create_diagram's results, and the viewer drawing the chats
 * of the last release.
 *
 * @param {{before: string, after: string}} dirs - the mcp-app-server folders
 * @param {{before: object, after: object}} servers - what runs them: appServer or workerServer
 * @param {function} openViewers - startViewers, or what a test has in its place
 */
export async function appServerSections(root, dirs, diagrams, workers, servers, openViewers = startViewers)
{
  const drawn = diagrams.filter(function(d) { return d.xml != null; });
  const texts = diagrams.filter(function(d) { return d.source != null; });
  const plain = await both(servers, jobsOf(drawn, {}), workers);
  const routed = await both(servers, jobsOf(drawn, { routing: "libavoid" }), workers);
  const elk = await both(servers, jobsOf(drawn, { postLayout: "elk" }), workers);
  const text = await both(servers, jobsOf(texts, {}), workers);
  const sections = [plain, routed, elk, text].map(function(section, i)
  {
    return { title: ["the result of create_diagram", "the result with routing", "the result with ELK", "the result for Mermaid, PlantUML and CSV"][i],
      ...section, compare: comparePayloads };
  });
  const marks = [];

  for (const number of await edgeVersionsOf(join(dirs.before, "../shared/edge-version.js"), join(dirs.before, "package.json")))
  {
    const marked = await both(servers, markedJobs(drawn, number, {}), workers);

    marks.push(marked);
    sections.push({ title: "the result for new edges (edgeVersion=" + number + ")", ...marked, compare: comparePayloads });
  }

  // The page that the server serves, not one built here
  const viewers = await openViewers(root, dirs, { before: await servers.before.page(), after: await servers.after.page() });

  try
  {
    const routes = { before: viewers.routes("before"), after: viewers.routes("after") };
    const first = await both(routes, madeOf(plain, function(payload) { return payload.xml; }, { keep: false }), workers);

    sections.push({ title: "an old chat, routed", ...first, compare: compareDrawn,
      effect: routedIn(first) });

    // A routed diagram that was sent again: its result says keepRoutes, which
    // is the server's to say, so nothing here says it instead
    const sent = await both(servers, madeOf(first, function(value) { return value.xml; }, { options: {} }), workers);
    const kept = sentAgain(sent);

    sections.push({ title: "the result for an old diagram with routes", ...sent, compare: comparePayloads });
    sections.push({ title: "an old chat with routes, routed", compare: compareDrawn, ...await both(routes, kept.old, workers) });

    if (kept.changed.length > 0)
    {
      sections.push({ title: "an old diagram with routes sent again, routed", compare: compareDrawn,
        ...await both(routes, kept.changed.map(function(pair) { return pair.old; }), workers, kept.changed.map(function(pair) { return pair.today; })) });
    }

    // The whole way of a result through the app. Another part of the set for
    // each way, so that together they open more of it.
    const ways = [{ ...plain, first: 5 }, routed, { ...elk, first: 10 }, { ...text, whole: true,
      argsOf: function(i) { return texts[i].source; } }, ...marks.map(function(marked) { return { ...marked, first: 15 }; })];
    const jobs = [];
    const again = [];

    ways.forEach(function(way, i)
    {
      const how = ["", " (routing)", " (ELK)", ""][i] ?? " (new edges)";
      const named = function(job) { return { ...job, name: job.name + how }; };
      const { chats, more } = chatsOf(way);

      jobs.push(...chats.map(named));
      again.push(...chats.filter(function(job) { return JSON.stringify(job.payload) !== JSON.stringify(job.today); }).concat(more).map(named));
    });

    // Apart from the others, or nobody sees that no layout ran on either side
    const laidOut = jobs.filter(function(job) { return job.payload.postLayout === "elk"; });
    const others = jobs.filter(function(job) { return job.payload.postLayout !== "elk"; });
    const elkShown = await openChats(viewers, laidOut, laidOut, workers);

    sections.push({ title: "an old chat, opened", ...await openChats(viewers, others, others, workers), compare: compareDrawn });
    sections.push({ title: "an old chat, laid out and opened (ELK)", ...requireLayout(elkShown), compare: compareDrawn });

    // The same diagram sent again: as today's result, where that has more in
    // it than the last release's
    if (again.length > 0)
    {
      sections.push({ title: "an old diagram sent again, opened", compare: compareDrawn,
        ...await openChats(viewers, again, again.map(function(job) { return { ...job, payload: job.today }; }), workers) });
    }

    for (const [i, marked] of marks.entries())
    {
      sections.push({ title: "a chat with new edges (edgeVersion=" + (i + 1) + "), routed", compare: compareDrawn,
        ...await both(routes, madeOf(marked, function(payload) { return payload.xml; }, { keep: false }), workers) });
    }
  }
  finally
  {
    await viewers.close();
  }

  return sections;
}
