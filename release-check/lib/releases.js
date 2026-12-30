import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

// Which release users have now, and how it and the new one get into folders
// of their own. Whatever can't be found out ends the check: a release is never
// compared with a guess.

const exec = promisify(execFile);
const PACKAGE = "@drawio/mcp";
const APP_URL = "https://mcp.draw.io/mcp";
const IMAGE = "jgraph/drawio-mcp";
const HUB_URL = "https://hub.docker.com/v2/repositories/" + IMAGE + "/tags?page_size=1";
const CDN = "https://viewer.diagrams.net/js/";

// What baseline.json calls the live release of a hosted server that is down
const UNREACHABLE = "unreachable";

// How often a hosted server is asked whose versions can't be read: a version
// with a tenth of the traffic is missed about once in 70 times
const SAMPLES = 40;
const AT_ONCE = 8;

async function run(command, args, cwd)
{
  try
  {
    return (await exec(command, args, { cwd: cwd, maxBuffer: 64 * 1024 * 1024, timeout: 600000 })).stdout.trim();
  }
  catch (e)
  {
    throw new Error(command + " " + args.slice(0, 2).join(" ") + " failed: " + String(e.stderr || e.message).trim().slice(-600));
  }
}

// Written out because npm hands its own options down to the scripts it runs:
// this runs in prepublishOnly, also of npm publish --dry-run.
function npm(args, cwd)
{
  const all = args.concat("--dry-run=false", "--global=false", "--json=false", "--workspaces=false", "--prefer-offline=false");

  return (process.platform === "win32") ? run(process.execPath, [npmScript(process.env, process.execPath)].concat(all), cwd) : run("npm", all, cwd);
}

/**
 * The script that npm.cmd runs on Windows: Node starts no batch file without a
 * shell, and a shell would read characters of the paths. It is the npm this
 * runs under, else the one beside node or on the PATH.
 */
export function npmScript(env, node)
{
  const path = env[Object.keys(env).find(function(key) { return key.toUpperCase() === "PATH"; })] ?? "";
  const scripts = [dirname(node)].concat(path.split(delimiter).filter(isAbsolute)).map(function(dir)
  {
    return join(dir, "node_modules/npm/bin/npm-cli.js");
  });

  // Another package manager names itself there
  if (basename(env.npm_execpath ?? "") === "npm-cli.js")
  {
    scripts.unshift(env.npm_execpath);
  }

  const found = scripts.find(existsSync);

  if (found == null)
  {
    throw new Error("npm was found neither beside " + node + " nor on the PATH");
  }

  return found;
}

// An answer with a status in `also` is one too, not an error
async function get(url, headers, also = [])
{
  let error = null;

  for (let i = 0; i < 3; i++)
  {
    try
    {
      const res = await fetch(url, { headers: headers ?? {}, signal: AbortSignal.timeout(30000) });

      if (res.ok || also.includes(res.status))
      {
        return res;
      }

      error = new Error("status " + res.status);
    }
    catch (e)
    {
      error = e;
    }
  }

  throw new Error(url + ": " + error.message);
}

/** The @drawio/mcp that npx runs now. */
export async function liveToolServer(root)
{
  return npm(["view", PACKAGE, "version", "--prefer-online"], root);
}

/**
 * Whether this is what liveAppServers and the option --live name: a commit, a
 * server that says none, or a build with uncommitted changes. That one is named
 * in whole, with its time: its commit doesn't say what was in it, and two such
 * builds of one commit are two releases.
 */
export function isAppServerRelease(name)
{
  return name === UNREACHABLE || /^[0-9a-f]{7,40}(-dirty@[\w:.\-]+)?$/.test(name);
}

/**
 * The commits the hosted app server runs: one for each version of the Worker
 * that gets traffic, since users are on all of them. One that is down doesn't
 * say its commit, and must not keep its repair from going out: then
 * baseline.json has to name the commit (baselineFor).
 *
 * Which versions there are only Cloudflare says, to whoever may deploy. Without
 * that, whichever version answers is asked many times over; `strict` takes no
 * such sample, and is for what decides on a deploy.
 */
export async function liveAppServers(root, { strict = false, versions = activeVersions, ask = askAppServer } = {})
{
  let ids = null;

  try
  {
    ids = await versions(root);
  }
  catch (e)
  {
    if (strict)
    {
      throw new Error("the versions " + APP_URL + " runs could not be read: " + e.message);
    }
  }

  const commits = new Set();
  const add = async function(id)
  {
    commits.add(await liveAppServer(root, function() { return ask(root, id); }));
  };

  if (ids != null && ids.length > 0)
  {
    await Promise.all(ids.map(add));

    return [...commits];
  }

  await add(null);

  if (ids == null && !commits.has(UNREACHABLE))
  {
    for (let i = 1; i < SAMPLES; i += AT_ONCE)
    {
      await Promise.all(Array.from({ length: Math.min(AT_ONCE, SAMPLES - i) }, function() { return add(null); }));
    }
  }

  return [...commits];
}

/** The ids of the Worker's versions that get traffic; none where nothing was deployed yet. */
async function activeVersions(root)
{
  // Not the file that a deploy around this writes its result to
  const { WRANGLER_OUTPUT_FILE_PATH, ...env } = process.env;
  const cwd = join(root, "mcp-app-server");
  let status;

  try
  {
    status = (await exec(process.execPath, [join(cwd, "node_modules/wrangler/bin/wrangler.js"), "deployments", "status", "--json", "--env", ""],
      { cwd: cwd, timeout: 60000, env: { ...env, CI: "1", WRANGLER_SEND_METRICS: "false" } })).stdout;
  }
  catch (e)
  {
    const text = String(e.stdout ?? "") + String(e.stderr || e.message);

    if (/has no deployments|code: 10007/.test(text))
    {
      return [];
    }

    throw new Error(text.trim().slice(0, 600));
  }

  return readVersions(status);
}

export function readVersions(status)
{
  const ids = JSON.parse(status).versions.filter(function(v) { return !(v.percentage === 0); }).map(function(v) { return v.version_id; });

  if (ids.length === 0 || !ids.every(function(id) { return typeof id === "string" && /^\w[\w-]*$/.test(id); }))
  {
    throw new Error("wrangler names no versions");
  }

  return ids;
}

async function liveAppServer(root, ask)
{
  let build;

  try
  {
    build = await ask();
  }
  catch (e)
  {
    console.error("::warning::" + APP_URL + " doesn't say which build it runs: " + e.message);

    return UNREACHABLE;
  }

  const commit = /^[^@]*-dirty@/.test(build) ? build : build.split("@")[0];

  if (commit === UNREACHABLE || !isAppServerRelease(commit))
  {
    throw new Error("the hosted app server runs build " + build + ", which names no commit");
  }

  return commit;
}

function askAppServer(root, version)
{
  return run(process.execPath, [join(root, ".github/scripts/smoke-app-server.mjs"), APP_URL].concat((version != null) ? ["--worker-version", version] : [],
    "--build"), root);
}

// Whether two names are one commit, of which either may be written short. A
// build with uncommitted changes is only ever itself.
function sameCommit(a, b)
{
  const [one, other] = [a, b].map(function(name) { return /^[0-9a-f]{7,40}$/.test(name) ? name : null; });

  return a === b || (one != null && other != null && (one.startsWith(other) || other.startsWith(one)));
}

/** Those of the live commits that are not among the compared ones, of which either may be written short. */
export function notCompared(live, compared)
{
  return live.filter(function(a)
  {
    return !compared.some(function(b) { return sameCommit(a, b); });
  });
}

/**
 * Fails unless the tracked files are those of this commit, so that a result
 * for the commit is one for the checkout.
 */
export async function requireCommit(root, commit)
{
  const head = await run("git", ["rev-parse", "HEAD"], root);

  if (head !== commit || await run("git", ["status", "--porcelain", "--untracked-files=no"], root) !== "")
  {
    throw new Error("this checkout is not commit " + commit + " as it was compared");
  }
}

/** The commit the Docker image tagged latest was built from; null before the first image. */
export async function liveImage()
{
  const token = (await (await get("https://auth.docker.io/token?service=registry.docker.io&scope=repository:" + IMAGE + ":pull")).json()).token;
  const registry = "https://registry-1.docker.io/v2/" + IMAGE;
  const headers = { Authorization: "Bearer " + token, Accept: "application/vnd.oci.image.index.v1+json, " +
    "application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, " +
    "application/vnd.docker.distribution.manifest.v2+json" };
  const latest = await get(registry + "/manifests/latest", headers, [401, 404]);

  if (!latest.ok)
  {
    // The registry answers so for a repository that doesn't exist, but also for
    // a login that failed: only a Docker Hub that lists no image either makes
    // this the first one
    const tags = await get(HUB_URL, {}, [404]);
    const { count, message } = await tags.json();

    if (tags.ok ? count === 0 : message === "object not found")
    {
      return null;
    }

    throw new Error("the image " + IMAGE + ":latest can't be read (status " + latest.status + "), though Docker Hub doesn't say that there is none");
  }

  let manifest = await latest.json();

  if (manifest.manifests != null)
  {
    const first = manifest.manifests.find(function(m) { return m.platform?.os === "linux"; });

    manifest = await (await get(registry + "/manifests/" + first.digest, headers)).json();
  }

  const config = await (await get(registry + "/blobs/" + manifest.config.digest, headers)).json();
  const commit = config.config?.Labels?.["org.opencontainers.image.revision"];

  if (!/^[0-9a-f]{40}$/.test(commit ?? ""))
  {
    throw new Error("the image " + IMAGE + ":latest names no commit");
  }

  return commit;
}

/**
 * What baseline.json says instead of the live release: for the release that
 * takes back a bad one, which differs from it on purpose, and for one that
 * repairs a hosted server that is down and can't say its commit. The entry
 * names the bad release, or "unreachable", so it ends by itself.
 *
 * @returns {{release: string, why: string|null}}
 */
export function baselineFor(kind, live, exceptions)
{
  const entry = Object.entries(exceptions[kind] ?? {}).find(function([release])
  {
    return release === live || (kind !== "tool-server" && sameCommit(release, live));
  });

  if (entry == null)
  {
    if (live === UNREACHABLE)
    {
      throw new Error("the hosted app server doesn't say which commit it runs. If it is down, name the last one it ran in baseline.json: " +
        '"' + kind + '": { "' + UNREACHABLE + '": { "compareWith": "<commit>", "why": "…" } }');
    }

    return { release: live, why: null };
  }

  const { compareWith, why } = entry[1];

  if (typeof compareWith !== "string" || compareWith === "" || typeof why !== "string" || why === "")
  {
    throw new Error("baseline.json: the entry for " + entry[0] + " needs compareWith and why");
  }

  return { release: compareWith, why: live + " is live, but this compares with " + compareWith + ": " + why };
}

/** Installs a published @drawio/mcp, or a packed one, and returns its folder. */
export async function installToolServer(spec, dir)
{
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{ "private": true }\n');
  await npm(["install", spec, "--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev", "--prefer-online"], dir);

  return join(dir, "node_modules", PACKAGE);
}

/** The tool server of this checkout as npm would publish it. */
export async function packToolServer(root, dir)
{
  mkdirSync(dir, { recursive: true });
  await npm(["pack", "--pack-destination", dir, "--ignore-scripts=false"], join(root, "mcp-tool-server"));

  const tarball = readdirSync(dir).find(function(name) { return name.endsWith(".tgz"); });

  return installToolServer(join(dir, tarball), join(dir, "installed"));
}

/**
 * The app server of a commit, from this repository's history, with its
 * dependencies. dev: with those that build its Worker too, as for a deploy.
 */
export async function checkoutAppServer(root, commit, dir, { dev = false } = {})
{
  if (commit.includes("-dirty"))
  {
    throw new Error("the last release was built from " + commit.split("-dirty")[0] + " with changes that are in no commit: say in baseline.json which commit " +
      "to compare with for " + commit);
  }

  mkdirSync(dir, { recursive: true });

  try
  {
    await run("git", ["rev-parse", "--verify", "--quiet", commit + "^{commit}"], root);
  }
  catch (e)
  {
    throw new Error("commit " + commit + " is not in this checkout: it needs the whole history (git fetch --unshallow, or fetch-depth: 0)");
  }

  const tar = join(dir, "source.tar");

  await run("git", ["archive", "--format=tar", "--output=" + tar, commit], root);
  await run("tar", ["-xf", tar, "-C", dir], dir);
  await npm(["ci", "--ignore-scripts", "--no-audit", "--no-fund"].concat(dev ? ["--include=dev"] : ["--omit=dev"]), join(dir, "mcp-app-server"));

  return join(dir, "mcp-app-server");
}

/**
 * The app server of this checkout, as it is: a copy, since the build of the
 * Worker writes into its folder, with the dependencies installed here.
 */
export async function ownAppServer(root, dir)
{
  const modules = join(root, "mcp-app-server/node_modules");

  if (!existsSync(modules))
  {
    throw new Error("mcp-app-server has no dependencies: run npm ci there first");
  }

  for (const file of (await run("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root)).split("\0"))
  {
    // A deleted one is still in the index
    if (file !== "" && existsSync(join(root, file)))
    {
      cpSync(join(root, file), join(dir, file), { recursive: true });
    }
  }

  symlinkSync(realpathSync(modules), join(dir, "mcp-app-server/node_modules"), "junction");

  return join(dir, "mcp-app-server");
}

/**
 * The wrangler in a mcp-app-server folder: each release's own bundles its
 * Worker, since another one can build another page from the same source.
 */
export function wranglerOf(app)
{
  const script = join(app, "node_modules/wrangler/bin/wrangler.js");

  if (!existsSync(script))
  {
    throw new Error(app + " has no wrangler, which builds and runs the hosted server: it needs npm ci");
  }

  return script;
}

/** draw.io's files as its CDN has them now, for both sides alike. */
export async function drawioFiles(dir)
{
  const files = { routing: join(dir, "libavoid-routing.js"), elk: join(dir, "drawio-elk.min.js") };

  mkdirSync(dir, { recursive: true });
  writeFileSync(files.routing, Buffer.from(await (await get(CDN + "libavoid-js/libavoid-routing.js")).arrayBuffer()));
  writeFileSync(files.elk, Buffer.from(await (await get(CDN + "elk/drawio-elk.min.js")).arrayBuffer()));

  return files;
}

export function readExceptions()
{
  return JSON.parse(readFileSync(new URL("../baseline.json", import.meta.url), "utf-8"));
}
