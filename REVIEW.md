# Review instructions

## A diagram that was output never changes

The rule of 28 December 2026: diagrams made over MCP are generated ad hoc, so how that is done may change, but a diagram that was output once stays as it is. (In the draw.io editor, saved files are never rendered differently.)

So the first question for every pull request here: can it draw a diagram differently that a tool has **already output** (an old chat that is opened again in the viewer, a saved file or a result that is opened or sent to a tool again)? If so, report it as **Important**, never as a nit, also when the new drawing is better, fixes a bug, or is what the pull request set out to do.

**A change to how new diagrams are generated is no finding under this rule**: the same input may give another diagram than the last release gave.

Look for it in routing, waypoints, connection points, spacing, layout (ELK, grid), text widths, style defaults, XML repairs and normalization, the order of cells or edges, the viewer's drawing and redrawing, a new copy of the routing core or of ELK, and a changed meaning in the viewer of an `edgeVersion` number that was released before.

In code that also meets diagrams that were output, new behaviour is allowed only where

- it depends on an `edgeVersion` that no release has had yet, nor read as an older one, or on an option the caller has to set, or
- it takes back a release that broke this rule, with an entry in `release-check/baseline.json` that names that release.

Report as **Important** too:

- A pull request that touches one of these and doesn't say how many outputs of the last release `release-check/` finds drawn differently. The number has to be 0. "Better in 23 of 59 diagrams" says that 23 changed.
- Anything that makes this check see less: a smaller set, a tolerance, a skipped section, an entry in `baseline.json` but for a release that broke this rule or a hosted server that doesn't answer (`"unreachable"`), a recording in `existing-diagrams.json` or `output-diagrams.json` made again to fit, or a way to publish without the check.

When you can't tell from the code whether a diagram that was output changes, say so in the summary and name the input that would show it, instead of calling the change fine.

The whole rule, and why it is this strict: `AGENTS.md`, "Diagrams that were output keep their drawing".
