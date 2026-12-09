# Draw.io Plugin for Grok Build TUI

A [Grok Build TUI](https://grok.com/news/cursor-is-now-grok-build) (`grok`) plugin that
generates native `.drawio` files. Grok Build authors each diagram as **Mermaid** (converted to
editable draw.io shapes and laid out by the draw.io desktop CLI or, without it, by draw.io's
converter in a headless Chrome, Edge or Chromium) or as **draw.io XML** directly — with optional
**ELK auto-layout** for XML, export to PNG/SVG/PDF (with embedded XML so the file remains
editable in draw.io), or a browser URL that opens the diagram directly in `app.diagrams.net`. No
MCP setup required.

For **Grok Build Desktop** (formerly Cursor), which renders MCP Apps diagrams inline in chat, use
the [Grok Build Desktop plugin](../cursor/README.md) instead.

This is the Grok Build TUI port of the [Claude Code plugin](../claude-code/README.md); it ships
the same `drawio` skill. Only the host wrapping (manifest schema, marketplace format) differs —
the draw.io guidance itself is the shared single source of truth in [`shared/`](../../shared).

## How It Works

When you ask Grok Build TUI to create a diagram, it will:

1. Choose how to author it — **Mermaid** for standard types (flowchart, sequence, class, state,
   ER, gantt, mindmap…), or **draw.io XML** for custom styling, precise positioning, specific
   shape libraries, or when nothing can convert Mermaid
2. Produce a native `.drawio` file — convert the Mermaid with the desktop CLI (without it, with
   the bundled `scripts/mermaid-to-drawio.js`), or write the XML directly (optionally running an
   ELK `--layout` pass so you don't hand-place cells)
3. Handle the requested output:
   - PNG / SVG / PDF — export using the draw.io desktop CLI
   - `url` — compress the XML with Node.js's built-in `zlib` and open
     `https://app.diagrams.net/#R...` in your browser (keeps the `.drawio` file as a local copy)
   - *(default)* — leave the `.drawio` file as-is
4. Open the result

## Prerequisites

- Grok Build TUI (`grok`) installed
- [draw.io Desktop](https://github.com/jgraph/drawio-desktop/releases) installed — required for
  ELK layout and PNG/SVG/PDF export. Not needed for `.drawio` or `url` output: without it,
  Mermaid is converted in an installed Chrome, Edge or Chromium (or opened as a link that draw.io
  converts in the browser), and XML needs nothing, which Grok Build can produce with no desktop
  app

## Installation

### Via the drawio marketplace (recommended)

Add this repository as a Grok Build plugin marketplace, then install the plugin:

```bash
grok plugin marketplace add jgraph/drawio-mcp
grok plugin install drawio --trust
```

The marketplace manifest lives at
[`.grok-plugin/marketplace.json`](../../.grok-plugin/marketplace.json) at the repo root and
points at this directory (`./plugins/grok-build`); the plugin's own manifest is
[`plugin.json`](plugin.json).

### Updating

Refresh the marketplace and update the installed plugin:

```bash
grok plugin marketplace update drawio-mcp
grok plugin update drawio
```

### Local development

To install straight from a local clone (e.g. while iterating on the skill):

```bash
grok plugin install /path/to/drawio-mcp/plugins/grok-build --trust
```

You can verify the plugin manifest with `grok plugin validate ./plugins/grok-build` and inspect
loaded skills with `grok inspect`.

## Usage

In most cases you don't type a command at all — just ask Grok Build for a diagram ("draw a
flowchart for user login") and the skill triggers automatically from its description. To invoke
it explicitly, use the slash command `/drawio` (or `/drawio:drawio` if another skill shares the
name):

```
/drawio create a flowchart for user login
```

By default, this writes a `.drawio` file and opens it in draw.io. To export to an image format
or open the diagram in the browser, mention the format in your request:

```
/drawio png flowchart for user login       → login-flow.drawio.png
/drawio svg: ER diagram for e-commerce     → er-diagram.drawio.svg
/drawio pdf architecture overview          → architecture-overview.drawio.pdf
/drawio url flowchart for user login       → opens app.diagrams.net in browser, keeps login-flow.drawio locally
```

## Output Formats

| Format | Output | Editor | Dependency |
|--------|--------|--------|------------|
| (default) | `.drawio` file | draw.io Desktop, or the browser app | None |
| `png` | `.drawio.png` (embedded XML) | draw.io Desktop, or any viewer | draw.io Desktop (for export) |
| `svg` | `.drawio.svg` (embedded XML) | draw.io Desktop, or any viewer | draw.io Desktop (for export) |
| `pdf` | `.drawio.pdf` (embedded XML) | draw.io Desktop, or any PDF viewer | draw.io Desktop (for export) |
| `url` | Browser tab at `app.diagrams.net` + `.drawio` file kept locally | draw.io editor in browser | Node.js |

The `.drawio.*` double extension signals that the file contains embedded diagram XML. Open any
of these in draw.io to recover and edit the full diagram. The intermediate `.drawio` source file
is deleted after image export since the exported file contains the complete diagram. In `url`
mode, the `.drawio` file is kept so you have a persistent local copy to re-edit or share.

## MCP Servers in Grok Build TUI

If you prefer MCP tools over the local skill:

- **Browser editor (`@drawio/mcp`)**: `grok mcp add drawio -- npx -y @drawio/mcp` (see
  [MCP Tool Server](../../mcp-tool-server/README.md#grok-build-formerly-cursor))
- **Hosted server (`https://mcp.draw.io/mcp`)**:
  `grok mcp add --transport http drawio https://mcp.draw.io/mcp` — returns an `app.diagrams.net`
  link in the terminal (see
  [MCP App Server](../../mcp-app-server/README.md#using-with-grok-build-formerly-cursor))

## References

The skill fetches shared guides from GitHub at runtime — the single source of truth for all
draw.io prompts across the repository. No extra files are bundled in the plugin.

- [`shared/xml-essentials.md`](../../shared/xml-essentials.md) — the condensed XML rules
- [`shared/xml-reference.md`](../../shared/xml-reference.md) — the full XML reference
- [`shared/mermaid-reference.md`](../../shared/mermaid-reference.md) — Mermaid syntax reference

## Other Variants

- **[Grok Build Desktop Plugin](../cursor/README.md)** — the same skill plus the hosted MCP App
  Server for inline diagrams in Grok Build Desktop (formerly Cursor)
- **[Claude Code Plugin](../claude-code/README.md)**, **[Codex Plugin](../codex/drawio/README.md)**,
  **[GitHub Copilot Plugin](../copilot/README.md)** and
  **[Antigravity Plugin](../antigravity/README.md)** — the same `drawio` skill for those hosts
- **[MCP App Server](../../mcp-app-server/README.md)** — inline diagrams in MCP Apps hosts
- **[MCP Tool Server](../../mcp-tool-server/README.md)** — opens diagrams in the browser editor
  (`npx @drawio/mcp`)
