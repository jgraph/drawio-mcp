#!/usr/bin/env node
// Prints the commits the hosted app server runs, in one line, for
// `check.mjs app-server --live` (deploy-app-server.yml).
//
//   node release-check/live.mjs ["<commit> …"]
//
// The commits given are printed as well: without a login to Cloudflare a
// version with little traffic can be missed, and the deploy then names it.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isAppServerRelease, liveAppServers } from "./lib/releases.js";

const also = process.argv.slice(2).join(" ").split(/[ ,]+/).filter(Boolean);
const wrong = also.find(function(name) { return !isAppServerRelease(name); });

if (wrong != null)
{
  console.error("::error::" + JSON.stringify(wrong) + " is no commit");
  process.exit(2);
}

try
{
  const live = await liveAppServers(dirname(dirname(fileURLToPath(import.meta.url))));

  console.log([...new Set(live.concat(also))].join(" "));
}
catch (e)
{
  console.error("::error::" + e.message);
  process.exit(2);
}
