# Review instructions

## Existing diagrams never change

The first question for every pull request here: can it draw a diagram differently that somebody already has (a saved file, a page, an old chat that is opened again)? If so, report it as **Important**, never as a nit, also when the new drawing is better, fixes a bug, or is what the pull request set out to do.

Look for it in routing, waypoints, connection points, spacing, layout (ELK, grid), text widths, style defaults, XML repairs and normalization, the order of cells or edges, the viewer's drawing and redrawing, a new copy of the routing core or of ELK, and a changed meaning of an `edgeVersion` number that was released before.

It is allowed only where

- it depends on an `edgeVersion` that no release has had yet, or on an option the caller has to set, or
- it takes back a release that broke this rule, with an entry in `release-check/baseline.json` that names that release.

Report as **Important** too:

- A pull request that touches one of these and doesn't say how many diagrams of the fixed set in `release-check/` differ from the last release. The number has to be 0. "Better in 23 of 59 diagrams" says that 23 changed.
- Anything that makes this check see less: a smaller set, a tolerance, a skipped section, an entry in `baseline.json` but for a release that broke this rule or a hosted server that doesn't answer (`"unreachable"`), a recording in `existing-diagrams.json` made again to fit, or a way to publish without the check.

When you can't tell from the code whether an existing diagram changes, say so in the summary and name the input that would show it, instead of calling the change fine.

The whole rule, and why it is this strict: `AGENTS.md`, "Existing diagrams keep their routes".
