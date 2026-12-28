import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

// Which release users have now, and how it and the new one get into folders
// of their own. Whatever can't be found out ends the check: a release is never
// compared with a guess.

const exec = promisify(execFile);
const PACKAGE = "@drawio/mcp";
const APP_URL = "https://mcp.draw.io/mcp";
const IMAGE = "jgraph/drawio-mcp";
const CDN = "https://viewer.diagrams.net/js/";

// What baseline.json calls the live release of a hosted server that is down
const UNREACHABLE = "unreachable";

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
  return run((process.platform === "win32") ? "npm.cmd" : "npm", args.concat("--dry-run=false", "--global=false", "--json=false",
    "--workspaces=false", "--prefer-offline=false"), cwd);
}

async function get(url, headers)
{
  let error = null;

  for (let i = 0; i < 3; i++)
  {
    try
    {
      const res = await fetch(url, { headers: headers ?? {}, signal: AbortSignal.timeout(30000) });

      if (res.ok)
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
 * The commit the hosted app server runs. One that is down doesn't say it, and
 * must not keep its repair from going out: then baseline.json has to name the
 * commit (baselineFor).
 */
export async function liveAppServer(root, ask = askAppServer)
{
  let build;

  try
  {
    build = await ask(root);
  }
  catch (e)
  {
    console.error("::warning::" + APP_URL + " doesn't say which build it runs: " + e.message);

    return UNREACHABLE;
  }

  const commit = build.split("@")[0];

  if (!/^[0-9a-f]{7,40}(-dirty)?$/.test(commit))
  {
    throw new Error("the hosted app server runs build " + build + ", which names no commit");
  }

  return commit;
}

function askAppServer(root)
{
  return run(process.execPath, [join(root, ".github/scripts/smoke-app-server.mjs"), APP_URL, "--build"], root);
}

/** The commit the Docker image tagged latest was built from. */
export async function liveImage()
{
  const token = (await (await get("https://auth.docker.io/token?service=registry.docker.io&scope=repository:" + IMAGE + ":pull")).json()).token;
  const registry = "https://registry-1.docker.io/v2/" + IMAGE;
  const headers = { Authorization: "Bearer " + token, Accept: "application/vnd.oci.image.index.v1+json, " +
    "application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, " +
    "application/vnd.docker.distribution.manifest.v2+json" };
  let manifest = await (await get(registry + "/manifests/latest", headers)).json();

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
    return release === live || (kind !== "tool-server" && release.length >= 7 && (release.startsWith(live) || live.startsWith(release)));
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

/** The app server of a commit, from this repository's history, with its dependencies. */
export async function checkoutAppServer(root, commit, dir)
{
  if (commit.endsWith("-dirty"))
  {
    throw new Error("the last release was built from " + commit.slice(0, -6) + " with changes that are in no commit: say in baseline.json which commit " +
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
  await npm(["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev"], join(dir, "mcp-app-server"));

  return join(dir, "mcp-app-server");
}

/** The app server of this checkout, as it is. */
export function ownAppServer(root)
{
  const dir = join(root, "mcp-app-server");

  if (!existsSync(join(dir, "node_modules")))
  {
    throw new Error("mcp-app-server has no dependencies: run npm ci there first");
  }

  return dir;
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
