#!/usr/bin/env node
// Does what would be released draw the diagrams that the last release has output
// as that release does? How it generates new ones is not compared.
//
//   node release-check/check.mjs tool-server     @drawio/mcp on npm against this checkout
//   node release-check/check.mjs app-server      the commit mcp.draw.io runs against this checkout
//   node release-check/check.mjs image           the commit of the Docker image against this checkout
//   node release-check/check.mjs core <file>     draw.io's current libavoid-routing.js against another one,
//                                               in the last releases of both servers
//
// Exits with 0 only when every diagram of the fixed set was drawn by both and
// comes out alike; 1 when one doesn't, 2 when it could not be checked. Both
// stop a release: publishing runs this itself (AGENTS.md says where).
//
// To look into a difference: --report <folder> writes both versions of each
// diagram, --before <release> and --after <release> (a version of @drawio/mcp,
// or a commit) compare others. A run with these two never exits with 0, so it
// can't stand in for the check.
//
// For the release workflows, where the code of a release runs in a job without
// credentials: --package <file> compares a packed @drawio/mcp, the one that is
// then published, --live "<commit> …" the commits live.mjs has named. The job
// that deploys gets those in EXISTING_DIAGRAMS_COMPARED and draws nothing.
import { appendFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadDiagrams } from "./lib/diagrams.js";
import { baselineFor, checkoutAppServer, drawioFiles, installToolServer, isAppServerRelease, liveAppServers, liveImage, liveToolServer, notCompared,
  ownAppServer, packToolServer, readExceptions, requireCommit, wranglerOf } from "./lib/releases.js";
import { judge, markdown, writeReport } from "./lib/report.js";
import { appServerSections, coreSections, edgeVersionsOf, toolServerSections } from "./lib/sections.js";
import { appServer, workerServer } from "./lib/server.js";
import { startViewers } from "./lib/viewer.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const USAGE = "Usage: check.mjs tool-server|app-server|image|core <file> [--report <folder>] [--before <release>] [--after <release>]\n" +
  "       check.mjs tool-server --package <file> | check.mjs app-server --live \"<commit> …\"";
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
    if (!["--report", "--before", "--after", "--package", "--live"].includes(rest[i]) || rest[i + 1] == null || rest[i + 1].startsWith("-"))
    {
      return null;
    }

    options[rest[i].slice(2)] = rest[i + 1];
  }

  // Each has its place, and says the same as --after or --before would
  if ((options.package != null && (options.kind !== "tool-server" || options.after != null)) ||
    (options.live != null && (options.kind !== "app-server" || options.before != null || !options.live.split(" ").every(isAppServerRelease))))
  {
    return null;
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

/**
 * The job that deploys has the credentials, so the code of a release doesn't
 * run there. It goes by the comparison of the job before, which has to be of
 * this commit and of every version that is live by now.
 */
export function goesByResult(options, env)
{
  return options.kind === "app-server" && env.GITHUB_ACTIONS === "true" && (env.WRANGLER_COMMAND ?? "") !== "";
}

async function requireResult(live, env)
{
  await requireCommit(ROOT, env.GITHUB_SHA);

  const missing = notCompared(live, (env.EXISTING_DIAGRAMS_COMPARED ?? "").split(" "));

  if (missing.length > 0)
  {
    throw new Error("production runs " + missing.join(" and ") + ", which this run has not compared with. Run the workflow again with -f also_compare=\"" +
      missing.join(" ") + "\"");
  }
}

/** The app server in a folder as its users run it: the image has the Node server, mcp.draw.io (and so the core's viewer) the Worker. */
export async function startAppServer(kind, app, state)
{
  return (kind === "image") ? appServer(app) : workerServer(app, wranglerOf(app), state);
}

/**
 * The comparisons to make, as { about, sections }, where sections() draws: one,
 * or one for each release that is live. None where there is no release yet.
 */
async function comparisons(options, live, temp)
{
  const { kind } = options;
  const diagrams = loadDiagrams();
  const workers = Math.max(4, Math.min(12, availableParallelism() - 2));

  if (kind === "core")
  {
    const version = await liveToolServer(ROOT);
    const commits = (await liveAppServers(ROOT)).map(function(commit) { return baselineFor("app-server", commit, readExceptions()).release; });
    const [files, dir, ...apps] = await Promise.all([drawioFiles(join(temp, "drawio")), installToolServer("@drawio/mcp@" + version, join(temp, "before")),
      ...[...new Set(commits)].map(function(commit, i) { return checkoutAppServer(ROOT, commit, join(temp, "app-" + i), { dev: true }); })]);
    const core = resolve(options.core);

    return apps.map(function(app, i)
    {
      return { about: { what: "the routing core", before: "draw.io's current core, in @drawio/mcp " + version + " and the hosted app server", after: options.core },
        sections: async function()
        {
          const server = await startAppServer(kind, app, join(temp, "worker-" + i));
          let page;

          try
          {
            page = await server.page();
          }
          finally
          {
            await server.close();
          }

          const viewers = await startViewers(ROOT, { before: app, after: app }, { before: page, after: page }, { before: files.routing, after: core });

          try
          {
            const edgeVersions = await edgeVersionsOf(join(app, "../shared/edge-version.js"), join(app, "package.json"));

            return await coreSections(dir, files, core, diagrams, workers, join(temp, "cache"), { routes: viewers.routes, edgeVersions: edgeVersions });
          }
          finally
          {
            await viewers.close();
          }
        } };
    });
  }

  const baselines = new Map(live.map(function(release)
  {
    const baseline = (options.before != null) ? { release: release, why: null } : baselineFor(kind, release, readExceptions());

    return [baseline.release, baseline];
  }));
  const abouts = [...baselines.values()].map(function(baseline)
  {
    return { what: { "tool-server": "@drawio/mcp", "app-server": "the hosted app server", image: "the Docker image" }[kind],
      before: baseline.release, after: options.after ?? options.package ?? "this checkout", note: baseline.why };
  });

  if (abouts.length === 0)
  {
    return [];
  }

  if (kind === "tool-server")
  {
    const [files, before, after] = await Promise.all([drawioFiles(join(temp, "drawio")),
      installToolServer("@drawio/mcp@" + abouts[0].before, join(temp, "before")),
      (options.package != null) ? installToolServer(resolve(options.package), join(temp, "after")) :
      (options.after != null) ? installToolServer("@drawio/mcp@" + options.after, join(temp, "after")) : packToolServer(ROOT, join(temp, "after"))]);

    return [{ about: abouts[0], sections: function()
    {
      return toolServerSections({ before: before, after: after }, files, diagrams, workers, join(temp, "cache"));
    } }];
  }

  const [after, ...befores] = await Promise.all([(options.after != null) ? checkoutAppServer(ROOT, options.after, join(temp, "after"), { dev: kind === "app-server" }) : ownAppServer(ROOT, join(temp, "after"))]
    .concat(abouts.map(function(about, i) { return checkoutAppServer(ROOT, about.before, join(temp, "before-" + i), { dev: kind === "app-server" }); })));

  return abouts.map(function(about, i)
  {
    return { about: about, sections: async function()
    {
      const dirs = { before: befores[i], after: after };

      const servers = {};

      try
      {
        for (const side of ["before", "after"])
        {
          servers[side] = await startAppServer(kind, dirs[side], join(temp, "worker-" + i + "-" + side));
        }

        return await appServerSections(ROOT, dirs, diagrams, workers, servers);
      }
      finally
      {
        await servers.before?.close();
        await servers.after?.close();
      }
    } };
  });
}

/** What is live and so compared with; more than one only where the hosted server's traffic is split. */
async function liveReleases(options)
{
  if (options.before != null || options.kind === "core")
  {
    return [options.before ?? "core"];
  }
  else if (options.live != null)
  {
    return options.live.split(" ");
  }
  else if (options.kind === "app-server")
  {
    return liveAppServers(ROOT, { strict: (process.env.WRANGLER_COMMAND ?? "") !== "" });
  }

  const live = await { "tool-server": liveToolServer, image: liveImage }[options.kind](ROOT);

  return (live != null) ? [live] : [];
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

  const temp = mkdtempSync(join(tmpdir(), "release-check-"));
  const start = Date.now();

  try
  {
    // Which versions are live is asked with the login of the deploy, by code of
    // this checkout alone
    const live = await liveReleases(options);

    if (goesByResult(options, process.env))
    {
      await requireResult(live, process.env);
      console.log("Existing diagrams: this commit was compared with all that is live (" + live.join(", ") + ") by the job before.");

      return 0;
    }

    // What a release publishes with and hands on to its next step is nothing for
    // the code run from here on, the last release's dependencies among it
    const summary = process.env.GITHUB_STEP_SUMMARY;

    Object.keys(process.env).filter(function(name) { return NOT_FOR_OTHERS.test(name); }).forEach(function(name) { delete process.env[name]; });

    const say = function(text)
    {
      console.log("\n" + text);

      if (summary)
      {
        appendFileSync(summary, text + "\n\n");
      }
    };

    console.log("Comparing existing diagrams with the last release (" + options.kind + ")…");

    const all = await comparisons(options, live, temp);
    let code = 0;

    if (all.length === 0)
    {
      say("### Existing diagrams\n\nNothing to compare with: neither the registry nor Docker Hub has an image yet, so this is the first one.");
    }

    for (const [i, { about, sections }] of all.entries())
    {
      const verdict = judge(await sections());

      say(markdown(verdict, about));

      if (options.report != null)
      {
        writeReport((all.length > 1) ? join(options.report, String(i + 1)) : options.report, verdict);
      }

      // A difference counts for more than a run that is no check of a release
      code = (code === 1) ? 1 : exitCode(verdict, options);
    }

    console.log("\n" + Math.round((Date.now() - start) / 1000) + " s");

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
