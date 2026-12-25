# Release Cycle

Which files are live as soon as they are on `main`, and what that asks of their pull requests, is in `AGENTS.md`, "Release Cycle"; it is part of these rules.

A release cycle ships everything on `main` that isn't live yet to every channel it affects. First compare each channel's live version with what changed since its last release; skip the channels with nothing to ship.

**The final review comes before every release, on every channel.** It reads everything that changed on `main` since the channel's last release as one diff, not pull request by pull request, runs the test suites on the exact commit to be released, and compares what changed with the live version on real inputs, looking for regressions. What it finds is fixed by a pull request into `main`, and the review then covers the new commit too. Release only when it is green: nothing blocking open, all suites passing. No release skips it, however small.

| Channel | Gets a release when | How |
|---|---|---|
| Hosted app server (`mcp.draw.io/mcp`, Worker `drawio-mcp-app`) | `mcp-app-server/`, `shared/`, `shape-search/search-index.json` or its lockfile changed | Bump `version` in `mcp-app-server/package.json`, `package-lock.json` and `server.json` (lockstep). `gh workflow run deploy-app-server.yml --ref main` deploys to staging and smoke-tests it (initialize → tools/list → create_diagram, checks `_buildId`); with `-f production=true` the run then waits for alderg's approval and deploys the same commit to production (ask first, every time). By hand, from `mcp-app-server/`: `npx wrangler deploy --env staging`, `node ../.github/scripts/smoke-app-server.mjs <url>`, `npx wrangler deploy --env ""` |
| Docker Hub (`jgraph/drawio-mcp`) | the app server version changed | `gh workflow run publish-app-server-image.yml --ref main` (pushes `<version>` and `latest`, syncs `DOCKER_HUB.md`) |
| MCP Registry (`io.draw/mcp`) | the app server version changed | After this cycle's npm release, set `packages[0].version` in `mcp-app-server/server.json` to the current `@drawio/mcp` on npm (it must carry `mcpName`) and push, then `gh workflow run publish-mcp-registry.yml --ref main` (`-f dry_run=true` only checks; by hand with `mcp-publisher`, runbook in its README). The registry takes each `version` once, so a tool server release alone is listed with the next app server release |
| npm (`@drawio/mcp`) | `mcp-tool-server/`, `shared/` or its lockfile changed | Bump `mcp-tool-server/package.json` and `package-lock.json`, push, `gh workflow run publish-tool-server.yml --ref main` (Trusted Publishing, no token) |
| Plugins (Claude Code, Codex, Copilot, Grok Build Desktop & TUI, Antigravity) | the skill changed | Bump the version in every plugin manifest and `.github/plugin/marketplace.json` in the commit that changes the skill. Live on push: the marketplaces read `main`, the Claude directory scans it every few hours; Grok Build Desktop Marketplace reviews each version by hand |
| ChatGPT app (OpenAI) | `tools/list` changed: `node mcp-app-server/src/tools-list-hash.js <url>` differs between staging and production (the hash of the tools with their keys sorted, so a zod update that only reorders keys is no change) | Rescan and resubmit, `mcp-app-server/OPENAI-SUBMISSION.md` |

Version bumps are their own commits (`chore(app-server): bump version to x.y.z`); pushing main deploys no server, image or npm package by itself.

The license is version 3 of the GNU AGPL (`LICENSE`), SPDX `AGPL-3.0-only` (no grant of later versions beside it). Both servers' `package.json` and lockfiles, the plugin manifests, the READMEs, the Docker Hub page and the image's `org.opencontainers.image.licenses` label name it; the npm package and the image carry its text. `mcp-tool-server/test/license.test.js` keeps them in step. The MCP Registry's `server.json` has no field for a license.

The release workflows need these secrets; an admin of the repository creates them, once:

| Secret | Where | What |
|---|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | environments `staging` and `production` | ID of the Cloudflare account JGraph Ltd |
| `CLOUDFLARE_API_TOKEN` | environments `staging` and `production`, a token of its own in each | Account-owned API token with the Workers role Editor on that environment's Worker only (`drawio-mcp-app-staging`, `drawio-mcp-app`); production's also with Zone > Workers Routes > Write on `draw.io` |
| `MCP_REGISTRY_PRIVATE_KEY` | environment `mcp-registry` | The whole PEM file of the registry's DNS key (`mcp-app-server/README.md`, "Publishing to the MCP Registry") |
| `DOCKERHUB_USER`, `DOCKERHUB_TOKEN` | repository (set) | Docker Hub account that can push to `jgraph` |

All three environments allow deployments from `main` only, which each workflow checks before a job uses one; `production` has alderg as its only required reviewer, with "Prevent self-review" and "Allow administrators to bypass configured protection rules" off. The npm release needs no secret.
