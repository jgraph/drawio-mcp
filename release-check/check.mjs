#!/usr/bin/env node
// Does what would be released draw existing diagrams as the last release does?
//
//   node release-check/check.mjs tool-server     @drawio/mcp on npm against this checkout
//   node release-check/check.mjs app-server      the commit mcp.draw.io runs against this checkout
//   node release-check/check.mjs image           the commit of the Docker image against this checkout
//   node release-check/check.mjs core <file>     draw.io's current libavoid-routing.js against another one
//
// Exits with 0 only when every diagram of the fixed set was drawn by both and
// comes out alike; 1 when one doesn't, 2 when it could not be checked. Both
// stop a release: publishing runs this itself (AGENTS.md says where).
//
// To look into a difference: --report <folder> writes both versions of each
// diagram, --before <release> and --after <release> (a version of @drawio/mcp,
// or a commit) compare others. A run with these two never exits with 0, so it
// can't stand in for the check.
import { appendFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadDiagrams } from "./lib/diagrams.js";
import { baselineFor, checkoutAppServer, drawioFiles, installToolServer, liveAppServer, liveImage, liveToolServer, ownAppServer, packToolServer,
  readExceptions } from "./lib/releases.js";
import { judge, markdown, writeReport } from "./lib/report.js";
import { appServerSections, coreSections, toolServerSections } from "./lib/sections.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const USAGE = "Usage: check.mjs tool-server|app-server|image|core <file> [--report <folder>] [--before <release>] [--after <release>]";
const NOT_FOR_OTHERS = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_KEY|^ACTIONS_|^CLOUDFLARE_|^DOCKERHUB|^GITHUB_(ENV|PATH|OUTPUT|STATE|STEP_SUMMARY)$/i;

export function readArguments(args)
{
  const options = { kind: args[0] };
  let rest = args.slice(1);

  if (options.kind === "core")
  {
    options.core = rest[0];
    rest = rest.slice(1);
  }

  for (let i = 0; i < rest.length; i += 2)
  {
    if (!["--report", "--before", "--after"].includes(rest[i]) || rest[i + 1] == null || rest[i + 1].startsWith("-"))
    {
      return null;
    }

    options[rest[i].slice(2)] = rest[i + 1];
  }

  return (["tool-server", "app-server", "image"].includes(options.kind) || (options.kind === "core" && options.core != null &&
    !options.core.startsWith("-") && options.before == null && options.after == null)) ? options : null;
}

/** 0 only for the check of a release: not with --before or --after, whatever it found. */
export function exitCode(verdict, options)
{
  return !verdict.passed ? 1 : (options.before != null || options.after != null) ? 2 : 0;
}

/** wrangler runs its build command, and so this check, for `wrangler dev` too, which releases nothing. */
export function releasesNothing(options, env)
{
  return options.kind === "app-server" && env.WRANGLER_COMMAND === "dev";
}

async function run(options, temp)
{
  const { kind } = options;
  const diagrams = loadDiagrams();
  const workers = Math.max(4, Math.min(12, availableParallelism() - 2));

  if (kind === "core")
  {
    const version = await liveToolServer(ROOT);
    const [files, dir] = await Promise.all([drawioFiles(join(temp, "drawio")), installToolServer("@drawio/mcp@" + version, join(temp, "before"))]);

    return { about: { what: "the routing core", before: "draw.io's current core, in @drawio/mcp " + version, after: options.core },
      sections: await coreSections(dir, files, resolve(options.core), diagrams, workers, join(temp, "cache")) };
  }

  const live = options.before ?? await { "tool-server": liveToolServer, "app-server": liveAppServer, image: liveImage }[kind](ROOT);
  const baseline = (options.before != null) ? { release: live, why: null } : baselineFor(kind, live, readExceptions());
  const about = { what: { "tool-server": "@drawio/mcp", "app-server": "the hosted app server", image: "the Docker image" }[kind],
    before: baseline.release, after: options.after ?? "this checkout", note: baseline.why };

  if (kind === "tool-server")
  {
    const [files, before, after] = await Promise.all([drawioFiles(join(temp, "drawio")),
      installToolServer("@drawio/mcp@" + baseline.release, join(temp, "before")),
      (options.after != null) ? installToolServer("@drawio/mcp@" + options.after, join(temp, "after")) : packToolServer(ROOT, join(temp, "after"))]);

    return { about: about, sections: await toolServerSections({ before: before, after: after }, files, diagrams, workers, join(temp, "cache")) };
  }

  const [before, after] = await Promise.all([checkoutAppServer(ROOT, baseline.release, join(temp, "before")),
    (options.after != null) ? checkoutAppServer(ROOT, options.after, join(temp, "after")) : ownAppServer(ROOT)]);

  return { about: about, sections: await appServerSections(ROOT, { before: before, after: after }, diagrams, workers) };
}

async function main()
{
  const options = readArguments(process.argv.slice(2));

  if (options == null)
  {
    console.error(USAGE);
    return 2;
  }

  if (releasesNothing(options, process.env))
  {
    console.log("Existing diagrams: not checked for wrangler dev.");
    return 0;
  }

  // What a release publishes with and hands on to its next step is nothing for
  // the code run here, the last release's dependencies among it
  const summary = process.env.GITHUB_STEP_SUMMARY;

  Object.keys(process.env).filter(function(name) { return NOT_FOR_OTHERS.test(name); }).forEach(function(name) { delete process.env[name]; });

  const temp = mkdtempSync(join(tmpdir(), "release-check-"));
  const start = Date.now();

  try
  {
    console.log("Comparing existing diagrams with the last release (" + options.kind + ")…");

    const { about, sections } = await run(options, temp);
    const verdict = judge(sections);
    const text = markdown(verdict, about);

    console.log("\n" + text + "\n\n" + Math.round((Date.now() - start) / 1000) + " s");

    if (summary)
    {
      appendFileSync(summary, text + "\n\n");
    }

    if (options.report != null)
    {
      writeReport(options.report, verdict);
    }

    const code = exitCode(verdict, options);

    if (code === 2)
    {
      console.log("Not the check of a release, as --before or --after was given.");
    }

    return code;
  }
  catch (e)
  {
    console.error("::error::Existing diagrams could not be checked, so don't release this: " + ((e && e.message) || e));
    return 2;
  }
  finally
  {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Called through a link, the path is another than the one of this file, and a
// check that does nothing would exit with 0
if (process.argv[1] != null && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)))
{
  process.exit(await main());
}
