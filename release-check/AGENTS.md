# Release check: existing diagrams

Has the last release generate a fixed set of diagrams, opens what came out with that release and with this checkout, and fails when one is drawn differently. The rule it enforces is in the repository's `AGENTS.md`, "Diagrams that were output keep their drawing": how a new diagram is generated may change, one that was output stays. So what this checkout would generate from the same input is never compared. No dependencies; Node 22 or newer.

```bash
node release-check/check.mjs tool-server   # @drawio/mcp on npm against this checkout, one to two minutes
node release-check/check.mjs app-server    # the commit mcp.draw.io runs against this checkout, six to ten minutes
node release-check/check.mjs image         # the same against the commit of jgraph/drawio-mcp:latest
node release-check/check.mjs core <file>   # draw.io's current libavoid-routing.js against another one, in both servers
cd release-check && npm test               # the tests of the check itself
```

`app-server`, `image` and `core` need `npm ci` in `mcp-app-server/`, the whole git history, and Chrome, Edge or Chromium (`CHROME_PATH`). All need the network.

Exit code 0: every output was drawn by both and is alike. 1: some differ, or one side couldn't draw them. 2: it could not be checked (no browser, no network, no history). Only 0 lets a release go on.

## Where it runs

| Where | What stops |
|---|---|
| `prepublishOnly` in `mcp-tool-server/package.json` | `npm publish` by hand, also with `--dry-run` |
| `publish-tool-server.yml`, job `check` | the job that publishes; it gets the very package that was compared, by its SHA-256 |
| `[build]` in `mcp-app-server/wrangler.toml` | `wrangler deploy` to production by hand (not staging, not `wrangler dev`, not a rollback). In `deploy-app-server.yml` it draws nothing and only makes sure that the job `check` compared this commit with every version that is live by then |
| `deploy-app-server.yml`, job `check` | the whole run, before staging |
| `publish-app-server-image.yml`, job `check` | the image, before it is built |
| `test.yml`, job "Existing diagrams" | nothing by itself: it shows a pull request that changes one long before the release |

**Never in a job that can publish.** The check runs the code of a release and draw.io's current files, so in the workflows it has a job without secrets, `id-token` or environment, and the job that publishes only waits for it (`test/release-jobs.test.js`). By hand it runs as whoever releases, without the tokens in the environment.

**All that is live.** Where the hosted server's traffic is split, each version with a share of it is compared with. `wrangler` names them to whoever may deploy; without a login (the job `check`, `test.yml`, a run by hand) whichever version answers is asked 40 times. A deploy never goes by such a sample: the production job reads the versions, and when one was missed it stops before it replaces anything and names the commit for a new run with `-f also_compare="<commit>"`.

**The first image** has nothing to be compared with, so `image` passes then: only when the registry has no `latest` and Docker Hub says that there is no repository or no tag in it. Any other error stops the release.

## What is compared

Each section of the report is one way a diagram comes through (`lib/sections.js`):

- **Tool server:** the files that the last release saved, plain, routed, laid out with ELK and drawn with a released `edgeVersion`, each opened and saved again with nothing asked for; its routed files and those drawn with a released `edgeVersion` routed again, with draw.io's core and with the one in the package (the fallback without the CDN, loaded as a module as there), where every shape and each line that the last release leaves as it is has to stay, also beside a line it draws anew (for that one the caller asked for a new route, and which one may change, but not its label, look, ends, parent, place in the order, a connection point it was sent with or the point of an end that is at no shape). Either core makes these files, and those of each are saved again and routed again with both, since the CDN can go away or come back between two saves.
- **App server:** `app-server` runs the Worker of each side (`src/worker.js`, built as for a deploy) in Cloudflare's runtime on this machine, each with the `wrangler` of its own lockfile, which bundles it, and opens the page that its `create_diagram` names; `image` runs the Node server, as the image does. The results of `create_diagram` of the last release as an old chat has them: routed by the viewer, and with edges that have a released `edgeVersion`; the diagram with its routes sent to `create_diagram` again and routed as its result says (`keepRoutes`); chats opened, each in a page of its own as the hosted server ships it: of each kind of result (plain, with `routing`, with `postLayout: "elk"`, sent again, with the viewer's routes sent again, with `edgeVersion`) every 20th, another part of the set for each, and all recorded and text ones. Those with ELK have a section of their own, and each has to be laid out: one that ELK does on neither side is no result, nor is one that was asked for with ELK and came back without `postLayout`, whether its chat is opened or not. And the results sent to `create_diagram` again with nothing asked for: plain, routed, laid out with ELK, converted from text (left out only where the last release has no `shared/convert`; one that has it and converted nothing fails), and drawn with a released `edgeVersion` (sent without it, as the viewer hands them on); and the diagrams that the last release's viewer made of them, routed or in an opened chat, which is what a model gets to read of a chat. A diagram in an `<mxfile>` is opened and routed as its first page, cut out as it is written, since the viewer takes only an `<mxGraphModel>`.

A change to how diagrams are generated passes, then, as long as it leaves alone what comes in as output. Code that the viewer shares with the servers draws old chats too, so a change there still needs a new `edgeVersion`.

`core` is stricter: it routes the set itself with both cores, in the tool server and in the viewer that the hosted Workers serve, for edges without an `edgeVersion` and with each released one, and in the viewer once more with the routes they got (`keepRoutes`), and counts every route, since the viewer routes the chats of all releases with draw.io's core.

What counts is every cell with its box, points, style, label, parent and order (`lib/compare.js`) and, in the viewer, where each cell is painted, to the last digit, and the SVG or HTML that paints it, with the gradients and clips it refers to and the styles it gets from the page (`own` and `around` in `lib/viewer.js`), also from the elements around it. How the XML is written doesn't count: the order of attributes and style keys, `1.0` or `1`, white space between tags. The order of a style does where it decides (a named style after a key, a `;` at the start), and so does XML that only one side writes well-formed. A key of a result that the last release didn't have is no difference by itself, but a result sent again is then opened with today's as well, also outside the part above (up to 40 of each kind, from all over the set, and of the diagrams that opened chats hold).

There is no tolerance, not even a pixel: a line that moves a little here moves a lot in another diagram. A diagram that the last release can't generate or one side can't draw, an empty section and an option that does nothing fail the check too, and so does a server that gives up the routing or the layout it was asked for. Another page id alone doesn't count as something done.

Both sides get the same files of draw.io, the same fonts (web fonts are blocked) and a slowed clock, since a time limit in `shared/route-choice.js` would otherwise decide by the load of the machine. In the viewer, frames come at a steady pace and `Math.random` gives each diagram the same numbers (`steadyFrames` in `lib/viewer.js`), and a chat is read only once its cells have faded in, with every animation at its end, or at its start where it has none (`rest`). When the same code still comes out differently, find what else depends on time or order; don't add a tolerance.

## The set

`diagrams.json.br` is Brotli-compressed JSON, 1,339 entries, `{ name, xml }` or `{ name, source }`. The kind is the part of the name before the colon:

| Kind | Number | From |
|---|---|---|
| `diagram` | 463 | [jgraph/drawio-diagrams](https://github.com/jgraph/drawio-diagrams), commit `844e04e1` |
| `template` | 116 | [jgraph/drawio](https://github.com/jgraph/drawio) v33.0.9, commit `cdf72adc`, `src/main/webapp/templates` |
| `written` | 691 | generated from seeds: what a model writes, with labels, containers, fixed ends and waypoints; number 701 was added since one of its 51 lines moved with the core in the package |
| `recorded` | 30 | `mcp-tool-server/test/fixtures/existing-diagrams.json` |
| `text` | 39 | Mermaid (35 types), PlantUML and CSV, as a chat holds them |

`NOTICE` has their license. The files are unchanged but for their encoding: pages that were compressed are stored as plain XML. `lib/diagrams.js` pins the SHA-256 and the number of each kind, so a set that lost something is refused. Diagrams may be added, with new pins in the same commit; never remove or change one because it fails.

## When it fails

1. `--report <folder>` writes both versions of every diagram that differs, as `.drawio` files with their names in the report.
2. `--before <release>` and `--after <release>` (a version of `@drawio/mcp`, or a commit for the app server) find the release or commit that brought it. Such a run never exits with 0, so it can't stand in for the check.
3. Fix it, or put it behind a new `edgeVersion`, so that only new diagrams get it. That it looks better is no reason to let it pass.

`baseline.json` is for two cases only. The first is a release that takes back one which broke the rule. It has to differ from what is live, so it is compared with the release before the bad one:

```json
{ "tool-server": { "1.15.4": { "compareWith": "1.15.3", "why": "1.15.4 routed 409 routed files differently when they were routed again" } } }
```

The key is the release that is live (a version, or a commit for `app-server` and `image`), so the entry has no effect any more once the repair is out. The hosted server names a commit with `-dirty` when it was deployed from a tree with uncommitted changes. What was in it no commit says, so the key is then the whole build with its time, as the check names it (`8b2ee2c-dirty@2026-12-18T10:00:00.000Z`), for that one deployment only, and the entry says which commit to compare with.

The second is a hosted server that doesn't answer, so nobody knows by asking which commit it runs, and the release that repairs it would be stopped. The key is then `"unreachable"` under `app-server`, `compareWith` the last commit deployed, `why` what is down. It has no effect while the server answers; take it out once it does.

## What it can't see

- **What a new diagram looks like.** A release that generates worse diagrams passes; the tests of both servers, `bench/` and the final review are for that.
- **draw.io's own releases.** Both servers load the routing core, ELK and the viewer from draw.io's CDN, so a draw.io release changes them without a release here, and here both sides get the new files. `core <file>` compares a new routing core before that; it belongs before the draw.io release that ships it.
- **What isn't in the sections above:** `create_semantic_diagram`, the `open_drawio_*` tools (they open the editor, which draws the diagram itself), `set_page`, and the viewer's own buttons, such as its layout toggle. The tests of both servers cover those.
- What the page lays over a diagram, or shows around it.
- Diagrams unlike those in the set. When a report of a changed diagram comes in that the check let through, add that diagram.
- `npm publish --ignore-scripts` and edits of `wrangler.toml` on the machine that deploys. Neither is a way to release.
