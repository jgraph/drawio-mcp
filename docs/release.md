# Releasing

How each channel gets a release. Moved out of the root `AGENTS.md`, whose "Release Cycle" comes first: the check of existing diagrams and the final review, before every release.

## Channels

| Channel | Gets a release when | How |
|---|---|---|
| Hosted app server (`mcp.draw.io/mcp`, Worker `drawio-mcp-app`) | `mcp-app-server/`, `shared/`, `shape-search/search-index.json` or its lockfile changed | Bump `version` in `mcp-app-server/package.json`, `package-lock.json` and `server.json` (lockstep). `gh workflow run deploy-app-server.yml --ref main -f commit=<sha>` deploys to staging and smoke-tests it (initialize → tools/list → create_diagram, checks `_buildId`); with `-f production=true` the run then waits for alderg's approval and deploys the same commit to production (ask first, every time). By hand, from `mcp-app-server/`: `npx wrangler deploy --env staging`, `node ../.github/scripts/smoke-app-server.mjs <url>`, `npx wrangler deploy --env ""` |
| Docker Hub (`jgraph/drawio-mcp`) | the app server version changed | `gh workflow run publish-app-server-image.yml --ref main -f commit=<sha>` (pushes `<version>` and `latest`, syncs `DOCKER_HUB.md`) |
| MCP Registry (`io.draw/mcp`) | the app server version changed | Set `packages[0].version` in `mcp-app-server/server.json` to the `@drawio/mcp` that is on npm by then (it must carry `mcpName`), in the same release pull request, also when that version only goes out in this cycle, then `gh workflow run publish-mcp-registry.yml --ref main -f commit=<sha>` (`-f dry_run=true` only checks; by hand with `mcp-publisher`, runbook in its README). The registry takes each `version` once, so a tool server release alone is listed with the next app server release. Run it after npm and the hosted server have their versions |
| npm (`@drawio/mcp`) | `mcp-tool-server/`, `shared/` or its lockfile changed | Bump `mcp-tool-server/package.json` and `package-lock.json`, bring the bump to `main`, `gh workflow run publish-tool-server.yml --ref main -f commit=<sha>` (Trusted Publishing, no token) |
| Plugins (Claude Code, Codex, Copilot, Grok Build Desktop & TUI, Antigravity) | the skill changed | Bump the version in every plugin manifest and `.github/plugin/marketplace.json` in the commit that changes the skill. Live on push: the marketplaces read `main`, the Claude directory scans it every few hours; Grok Build Desktop Marketplace reviews each version by hand |
| ChatGPT app (OpenAI) | `tools/list` changed: `node mcp-app-server/src/tools-list-hash.js <url>` differs between staging and production (the hash of the tools with their keys sorted, so a zod update that only reorders keys is no change) | Rescan and resubmit, `mcp-app-server/OPENAI-SUBMISSION.md` |

## Bringing the version bump to `main`

`main` takes a commit only once three checks are green on it, from administrators too: "Existing diagrams (tool-server)", "Existing diagrams (app-server)" and "release-check (Node 22)" (jobs of `test.yml`; whoever renames one changes the branch protection with it). `test.yml` runs them on pull requests, so a bump pushed straight to `main` is refused. It goes there like this, before anything is published:

1. One commit right on top of the reviewed commit, on a branch `release/<versions>` of this repository, with all versions of the cycle: versions, lockfiles, `server.json`, `CHANGELOG.md`, and nothing else.
2. `sha=$(git rev-parse HEAD)` right after the commit: every step from here names this commit, never `HEAD`, the branch or the pull request, which may be another commit by then. `git push origin "$sha:refs/heads/release/<versions>"`, then `gh pr create --base main` from that branch, with the login of a person or of the gateway: a pull request opened with a workflow's `GITHUB_TOKEN` waits for an approval before its checks run.
3. Wait until every check of `test.yml` is green on that commit: `gh run watch "$(gh run list --workflow test.yml --commit "$sha" --limit 1 --json databaseId --jq '.[0].databaseId')" --exit-status` (right after opening there may be no run yet). A red one stops the release. Then see the three required ones on it: `gh api "repos/jgraph/drawio-mcp/commits/$sha/check-runs?per_page=100" --jq '.check_runs[] | .name + ": " + (.conclusion // .status)'`. If anybody pushed another commit to the branch, it isn't part of the release: what goes to `main` is `$sha`, or nothing.
4. `git push origin "$sha:refs/heads/main"`, without force. GitHub takes the very commit that was checked, and marks the pull request as merged. It refuses the push where `main` has moved meanwhile; then nothing is published, the pull request is closed, and the final review covers the new `main` first. The merge button would not notice that and puts the bump on top of commits nobody reviewed.
5. Run the publish workflows from `main`, each with `-f commit=$sha`: the full SHA of the commit pushed in step 4, the same for every channel of the cycle, never read from `main` again. A run takes `main` as it is when it starts, and ends before it does anything where that is another commit. Merge nothing into `main` until the last run of the cycle has started. Where something landed all the same, the final review covers the new `main` before the remaining channels go out from its commit; where it changed what one of them ships, that takes new versions first, so that no version stands for two different states of the code.

## License

The license is version 3 of the GNU AGPL (`LICENSE`), SPDX `AGPL-3.0-only` (no grant of later versions beside it). Both servers' `package.json` and lockfiles, the plugin manifests, the READMEs, the Docker Hub page and the image's `org.opencontainers.image.licenses` label name it; the npm package and the image carry its text. `mcp-tool-server/test/license.test.js` keeps them in step. The MCP Registry's `server.json` has no field for a license.

## Secrets and environments

The release workflows need these secrets; an admin of the repository creates them, once:

| Secret | Where | What |
|---|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | environments `staging` and `production` | ID of the Cloudflare account JGraph Ltd |
| `CLOUDFLARE_API_TOKEN` | environments `staging` and `production`, a token of its own in each | Account-owned API token with the Workers role Editor on that environment's Worker only (`drawio-mcp-app-staging`, `drawio-mcp-app`); production's also with Zone > Workers Routes > Write on `draw.io` |
| `MCP_REGISTRY_PRIVATE_KEY` | environment `mcp-registry` | The whole PEM file of the registry's DNS key (`mcp-app-server/README.md`, "Publishing to the MCP Registry") |
| `DOCKERHUB_USER`, `DOCKERHUB_TOKEN` | repository (set) | Docker Hub account that can push to `jgraph` |

All three environments allow deployments from `main` only, which each workflow checks before a job uses one; `production` has alderg as its only required reviewer, with "Prevent self-review" and "Allow administrators to bypass configured protection rules" off. The npm release needs no secret.

## Workflows

- **`.github/workflows/deploy-app-server.yml`** — Deploys the app server to Cloudflare Workers, by hand and from main only: tests, the check of existing diagrams (`release-check/`), staging with a smoke test (`.github/scripts/smoke-app-server.mjs`: version, commit in `_buildId`, `create_diagram`, `tools/list`) and, with `production` ticked, the same commit to production once alderg approves it in the GitHub environment `production`. The production job refuses a commit that doesn't contain the live one (read with the smoke script's `--build`, which needs no passing smoke test) and deploys only once it knows what to go back to: the version before, or the same traffic split, when its smoke test fails. It says whether `tools/list` changed. A production run fails at its first step unless that environment has alderg as its only required reviewer, for administrators too.
- **`.github/workflows/publish-mcp-registry.yml`** — Publishes `mcp-app-server/server.json` to the MCP Registry, by hand and from main only, with a `mcp-publisher` pinned by version and SHA-256, once every hosted server it lists under `remotes` serves that version; its job shares the concurrency group of the production deploy, so neither runs while the other does. `mcp-app-server/test/release-workflows.test.js` runs the checks of both workflows against fakes.
