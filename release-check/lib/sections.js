import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareXml, firstPage, redrawnLines } from "./compare.js";
import { runAll, toolServer } from "./server.js";
import { startViewers } from "./viewer.js";
import { kindOf } from "./diagrams.js";

// What the last release has output is an existing diagram; how a new one is
// generated may change (AGENTS.md, "Diagrams that were output keep their
// drawing"). So the last release alone draws the set (outputs), and only what
// it made is then given to both, the last release (before) and the new one
// (after). Each section is one way an output is opened again:
// { title, names, before, after, compare }, where before and after hold
// { value } or { error } per diagram (runAll), and compare gets the two values
// and the number of the diagram.

// The first releases that know edgeVersion
const FIRST_MARKED = new Map([["@drawio/mcp", [1, 15, 5]], ["@drawio/mcp-app", [1, 16, 3]]]);
// The first release whose server converts texts
const FIRST_CONVERTING = new Map([["@drawio/mcp-app", [1, 11, 0]]]);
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

// Every cell counts, whatever the number of the diagram, which judge gives too
function compareAll(before, after)
{
  return compareXml(before, after);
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
 * edgeVersion=<version>, as that is written (1, 2, v3; AGENTS.md, "Diagrams that
 * were output keep their drawing"). In a chat it stays in the XML, so the viewer
 * never changes what a released version does.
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
 * Throws unless the version of a release that lacks a file is from before the
 * first one that has it, so that a file that only moved is noticed.
 *
 * @param {Map<string, number[]>} firsts - the first version of each package
 * @param {string} about - the package.json of the release
 * @param {string} missing - the file it doesn't have
 * @param {function(string): string} question - what is unknown then, of "<name> <version>"
 */
function requireBefore(firsts, about, missing, question)
{
  const { name, version } = JSON.parse(readFileSync(about, "utf-8"));
  const first = firsts.get(name);
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? "")?.slice(1).map(Number);
  const at = parts?.findIndex(function(part, i) { return part !== first?.[i]; });

  if (first == null || parts == null || at < 0 || parts[at] > first[at])
  {
    throw new Error("no " + missing + ": " + question(name + " " + version));
  }
}

/**
 * The versions of edgeVersion a release knows, as they are written in a style.
 *
 * @param {string} file - its edge-version.js
 * @param {string} about - its package.json: only a release from before the first number has no such file
 */
export async function edgeVersionsOf(file, about)
{
  if (!existsSync(file))
  {
    requireBefore(FIRST_MARKED, about, file, function(release) { return "which numbers of edgeVersion does " + release + " know?"; });

    return [];
  }

  const { createEdgeVersions } = await import(pathToFileURL(file).href);
  const marks = createEdgeVersions().marks;

  // Since version 3 a release says what is written for each version (v3)
  if (marks != null)
  {
    const { versionOf } = createEdgeVersions();

    // Array.from, as some skips a hole in the list
    if (!Array.isArray(marks) || marks.length < 1 || Array.from(marks).some(function(mark, i) { return versionOf("edgeVersion=" + mark) !== i + 1; }))
    {
      throw new Error(file + " doesn't say how its edgeVersions are written");
    }

    // One it reads but doesn't list would not be compared. The newest number alone
    // doesn't tell: every number from 2 on is version 2, also where there is a v3.
    for (let n = 1; n <= 999; n++)
    {
      for (const mark of [String(n), "v" + n])
      {
        if (versionOf("edgeVersion=" + mark) > marks.length)
        {
          throw new Error(file + " leaves out of its marks what it reads as edgeVersion=" + mark);
        }
      }
    }

    return marks.slice();
  }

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
 * How many of the last release's outputs are drawn differently from its plain
 * ones: that the option did something. Not only written differently, such as
 * with the id that a saved page gets.
 */
function effect(output, plain)
{
  return output.made.filter(function(result, i)
  {
    const other = plain.made[i].value;

    return result.value != null && other != null && compareXml(other, result.value).length > 0;
  }).length;
}

/**
 * Outputs that are routed again. What the last release leaves as it is has to
 * stay: every shape, and each line it doesn't draw anew, also in a diagram
 * where it draws another one anew. For that one the caller gets a new route,
 * and which one may change; its label, look, ends and place in the order stay.
 *
 * @param {object} section - of both, for these jobs
 * @param {object[]} jobs - with the XML that was routed again
 */
function routedAgain(section, jobs)
{
  const lines = section.before.map(function(result, i)
  {
    return (result.value != null) ? redrawnLines(jobs[i].xml, result.value) : null;
  });

  return { ...section, effect: lines.filter(function(l) { return l == null || l.left > 0; }).length,
    compare: function(before, after, i) { return compareXml(before, after, lines[i].redrawn); } };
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
  // Where draw.io's CDN can't be reached, a tool server routes with the core in its package
  const own = { routing: null, elk: files.elk };
  const packaged = { before: toolServer(dirs.before, own, cache), after: toolServer(dirs.after, own, cache) };
  const asIs = function(value) { return value; };
  const plain = await outputs(sides.before, jobsOf(drawn, {}), workers);
  const routed = await outputs(sides.before, jobsOf(drawn, { routing: "libavoid" }), workers);
  const elk = await outputs(sides.before, jobsOf(drawn, { postLayout: "elk" }), workers);

  // Files that the last release routed, saved again and routed again. Either core
  // can have made the file and either can get it: the CDN can go away, or come
  // back, between two saves.
  async function routedFiles(what, jobs, output, unrouted)
  {
    const saved = [];
    const again = [];

    for (const [made, from] of [[output, ""], [await outputs(packaged.before, jobs, workers), " from the core in the package"]])
    {
      const next = madeOf(made, asIs, { options: { routing: "libavoid" } });

      saved.push({ title: what + from + ", saved again", ...await both(sides, madeOf(made, asIs, { options: {} }), workers),
        ...((unrouted != null) ? { effect: effect(made, unrouted) } : {}) });

      for (const [used, core] of [[sides, ""], [packaged, " with the core in the package"]])
      {
        again.push({ title: what + from + " whose lines stay, routed again" + core, ...routedAgain(await both(used, next, workers), next) });
      }
    }

    return { saved: saved, again: again };
  }

  const ofRouted = await routedFiles("a routed file", jobsOf(drawn, { routing: "libavoid" }), routed, plain);
  const sections =
  [
    { title: "a saved file, saved again", ...await both(sides, madeOf(plain, asIs, { options: {} }), workers) },
    ...ofRouted.saved,
    { title: "a file laid out with ELK, saved again", ...await both(sides, madeOf(elk, asIs, { options: {} }), workers), effect: effect(elk, plain) },
    ...ofRouted.again
  ];

  for (const number of await edgeVersionsOf(join(dirs.before, "src/edge-version.js"), join(dirs.before, "package.json")))
  {
    // Their lines can have what only new edges get, which the routed files above don't
    const jobs = markedJobs(drawn, number, { routing: "libavoid" });
    const { saved, again } = await routedFiles("a file drawn with edgeVersion=" + number, jobs, await outputs(sides.before, jobs, workers));

    sections.push(...saved, ...again);
  }

  return sections.map(function(section) { return { compare: compareAll, ...section }; });
}

/**
 * Two routing cores in the same release: draw.io's current one and the next,
 * in the tool server and in the viewer, with edges that have no edgeVersion and
 * with each released one, as saved chats have them. In the viewer also those
 * that have their routes already.
 *
 * @param {string} dir - the installed @drawio/mcp
 * @param {{routes: function, edgeVersions: (number|string)[]}} viewers - startViewers with the core of each side, and the versions
 * the app server of its page knows
 */
export async function coreSections(dir, files, core, diagrams, workers, cache, viewers)
{
  const drawn = diagrams.filter(function(d) { return d.xml != null; });
  const now = toolServer(dir, files, cache);
  const servers = { before: now, after: toolServer(dir, { routing: core, elk: files.elk }, cache) };
  const routed = await both(servers, jobsOf(drawn, { routing: "libavoid" }), workers);
  const plain = await outputs(now, jobsOf(drawn, {}), workers);
  const sections = [{ title: "routed (libavoid)", ...routed, effect: effect({ made: routed.before }, plain), compare: compareAll }];

  for (const number of await edgeVersionsOf(join(dir, "src/edge-version.js"), join(dir, "package.json")))
  {
    sections.push({ title: "new edges (edgeVersion=" + number + "), routed", compare: compareAll,
      ...await both(servers, markedJobs(drawn, number, { routing: "libavoid" }), workers) });
  }

  const routes = { before: viewers.routes("before"), after: viewers.routes("after") };
  const chats = function(jobs) { return jobs.map(function(job) { return { name: job.name, xml: job.xml, keep: false }; }); };
  // What the viewer made of a chat, sent again: its result says keepRoutes, and
  // the core decides about the lines that don't stay
  const kept = async function(routed, of)
  {
    const jobs = madeOf({ names: routed.names, made: routed.before }, function(value) { return value.xml; }, { keep: true });
    const again = await both(routes, jobs, workers);

    sections.push({ title: "a chat with routes" + of + ", kept by the viewer", ...again, compare: compareDrawn,
      effect: again.before.filter(function(r, i) { return r.value != null && redrawnLines(jobs[i].xml, r.value.xml).left > 0; }).length });
  };
  const old = await both(routes, chats(drawn), workers);

  sections.push({ title: "a chat, routed by the viewer", ...old, effect: routedIn(old), compare: compareDrawn });
  await kept(old, "");

  for (const number of viewers.edgeVersions)
  {
    const marked = await both(routes, chats(markedJobs(drawn, number)), workers);

    sections.push({ title: "a chat with edgeVersion=" + number + ", routed by the viewer", ...marked, effect: routedIn(marked), compare: compareDrawn });
    await kept(marked, " of edgeVersion=" + number);
  }

  return sections;
}

// How many diagrams the viewer has routed
function routedIn(section)
{
  return section.before.filter(function(r) { return /routed: true/.test(r.value?.note); }).length;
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
  const page = firstPage(payload.xml ?? "");

  return page?.file ? { ...payload, xml: page.xml } : payload;
}

/**
 * The results of a section that are opened as chats, each in a page of its
 * own, which takes the time of many routes: a part of them (none with first:
 * -1), and more where today's result of the same XML has a key that the last
 * release's didn't have, since only the viewer shows what that does.
 *
 * @param {{names: string[], before: Array, after: ?Array, first: ?number, whole: ?boolean, argsOf: ?function(number), elk: ?boolean}} way -
 * a section, or what the last release alone made (no after), with where its part starts (none: at 0, and with every recorded diagram) or that it is opened whole, and
 * the arguments the model sent for a result; elk: all were asked for with ELK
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

    // One asked for with ELK that doesn't say so is laid out nowhere, also where its chat isn't among those opened
    if (way.elk && way.before[i].value.postLayout !== "elk")
    {
      chats.push({ name: name, missing: "a result that lost its postLayout" });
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
 * Whether the server of a release can convert texts: by its code, never by what
 * came out, so that a release that converted none by mistake is noticed.
 *
 * @param {string} file - its shared/convert/index.js
 * @param {string} about - its package.json: only a release from before the first converters has no such file
 */
function convertsTexts(file, about)
{
  if (!existsSync(file))
  {
    requireBefore(FIRST_CONVERTING, about, file, function(release) { return "does " + release + " convert texts?"; });

    return false;
  }

  return true;
}

// Of the results of a text, those the server converted. The others hold the
// text, which the viewer converts, so there is no XML to send again.
function converted(output)
{
  const kept = output.made.map(function(_, i) { return i; }).filter(function(i)
  {
    const { value } = output.made[i];

    return value == null || value.xml != null;
  });

  return { names: kept.map(function(i) { return output.names[i]; }), made: kept.map(function(i) { return output.made[i]; }) };
}

/**
 * The XML of a result as it leaves the chat: the viewer takes out edgeVersion,
 * which says that an edge is new, with the code of its release. A label can
 * hold the same text, and stays.
 *
 * @param {string} file - the edge-version.js of the release; one from before it takes out nothing
 * @returns {Promise<function({xml: ?string}): ?string>}
 */
async function sentXmlOf(file)
{
  const { createEdgeVersions } = existsSync(file) ? await import(pathToFileURL(file).href) : {};

  return function(payload)
  {
    return (createEdgeVersions != null && payload.xml != null) ? createEdgeVersions().take(payload.xml).xml : payload.xml;
  };
}

/**
 * The app server: the chats of the last release drawn by the viewer, and their
 * diagrams sent to create_diagram again.
 *
 * @param {{before: string, after: string}} dirs - the mcp-app-server folders
 * @param {{before: object, after: object}} servers - what runs them: appServer or workerServer
 * @param {function} openViewers - startViewers, or what a test has in its place
 */
export async function appServerSections(root, dirs, diagrams, workers, servers, openViewers = startViewers)
{
  const drawn = diagrams.filter(function(d) { return d.xml != null; });
  const texts = diagrams.filter(function(d) { return d.source != null; });
  const xmlOf = function(payload) { return payload.xml; };
  const plain = await outputs(servers.before, jobsOf(drawn, {}), workers);
  const routed = await outputs(servers.before, jobsOf(drawn, { routing: "libavoid" }), workers);
  const elk = await outputs(servers.before, jobsOf(drawn, { postLayout: "elk" }), workers);
  const text = await outputs(servers.before, jobsOf(texts, {}), workers);
  const marks = [];
  const edgeVersion = join(dirs.before, "../shared/edge-version.js");

  const versions = await edgeVersionsOf(edgeVersion, join(dirs.before, "package.json"));

  for (const number of versions)
  {
    marks.push(await outputs(servers.before, markedJobs(drawn, number, {}), workers));
  }

  // Every kind of result, sent to create_diagram again with nothing asked for
  const resent = [];
  const sentXml = await sentXmlOf(edgeVersion);
  const sendAgain = async function(title, output, xmlOfResult)
  {
    return { title: title + ", sent again", ...await both(servers, madeOf(output, xmlOfResult, { options: {} }), workers), compare: comparePayloads };
  };
  // Left out only where the last release has no converters. One that has them and converted nothing fails as empty.
  const fromText = convertsTexts(join(dirs.before, "../shared/convert/index.js"), join(dirs.before, "package.json")) ?
    [["a result converted from text", converted(text)]] : [];

  for (const [title, output] of [["a result", plain], ["a routed result", routed], ["a result laid out with ELK", elk],
    ...fromText,
    ...marks.map(function(marked, i) { return ["a result drawn with edgeVersion=" + versions[i], marked]; })])
  {
    resent.push(await sendAgain(title, output, sentXml));
  }

  const sections = [...resent];
  // The page that the server serves, not one built here
  const viewers = await openViewers(root, dirs, { before: await servers.before.page(), after: await servers.after.page() });

  try
  {
    const routes = { before: viewers.routes("before"), after: viewers.routes("after") };
    const first = await both(routes, madeOf(plain, xmlOf, { keep: false }), workers);

    sections.push({ title: "an old chat, routed", ...first, compare: compareDrawn,
      effect: routedIn(first) });

    // What the model reads of a chat and sends on is the viewer's diagram, not
    // the result it was drawn from. The result for it says keepRoutes, which is
    // the server's to say, so nothing here says it instead
    const sent = await both(servers, madeOf({ names: first.names, made: first.before }, xmlOf, { options: {} }), workers);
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
    const wayOf = function(output, more) { return { names: output.names, before: output.made, ...more }; };
    // Of the results sent again only the plain ones and those with the viewer's
    // routes have such a part (the others are opened where they have a new key).
    const ways = [wayOf(plain, { first: 5, how: "" }), wayOf(routed, { how: " (routing)" }), wayOf(elk, { first: 10, how: " (ELK)", elk: true }),
      wayOf(text, { whole: true, how: "", argsOf: function(i) { return texts[i].source; } }),
      ...resent.map(function(section, i) { return { ...section, first: (i === 0) ? 12 : -1, how: " (" + section.title + ")" }; }),
      { ...sent, first: 17, how: " (a diagram with routes, sent again)" },
      ...marks.map(function(marked) { return wayOf(marked, { first: 15, how: " (new edges)" }); })];
    const others = [];
    const laidOut = [];
    const again = [];

    ways.forEach(function(way)
    {
      const named = function(job) { return { ...job, name: job.name + way.how }; };
      const { chats, more } = chatsOf(way);

      // Those asked for with ELK are apart from the others, or nobody sees that
      // no layout ran on either side: by what was asked for, as one that the
      // last release couldn't make or that lost its postLayout has none
      for (const job of chats)
      {
        (way.elk || job.payload?.postLayout === "elk" ? laidOut : others).push(named(job));
      }

      again.push(...chats.filter(function(job) { return JSON.stringify(job.payload) !== JSON.stringify(job.today); }).concat(more).map(named));
    });

    const opened = await openChats(viewers, others, others, workers);
    const elkShown = await openChats(viewers, laidOut, laidOut, workers);

    sections.push({ title: "an old chat, opened", ...opened, compare: compareDrawn });
    sections.push({ title: "an old chat, laid out and opened (ELK)", ...requireLayout(elkShown), compare: compareDrawn });

    const shownAgain = await sendAgain("a result as its opened chat has it",
      { names: opened.names.concat(elkShown.names), made: opened.before.concat(elkShown.before) }, xmlOf);

    sections.push(shownAgain);
    // Only where today's result has a new key: the others are alike, or the section above says so
    again.push(...chatsOf({ ...shownAgain, first: -1 }).more.map(function(job) { return { ...job, name: job.name + " (as opened, sent again)" }; }));

    // A result sent again: as today's result, where that has more in it than
    // the last release's
    if (again.length > 0)
    {
      sections.push({ title: "a result sent again, both opened", compare: compareDrawn,
        ...await openChats(viewers, again, again.map(function(job) { return { ...job, payload: job.today }; }), workers) });
    }

    for (const [i, marked] of marks.entries())
    {
      sections.push({ title: "an old chat with edgeVersion=" + versions[i] + ", routed", compare: compareDrawn,
        ...await both(routes, madeOf(marked, xmlOf, { keep: false }), workers) });
    }
  }
  finally
  {
    await viewers.close();
  }

  return sections;
}
