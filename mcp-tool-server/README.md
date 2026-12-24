# Draw.io MCP Tool Server

The official [draw.io](https://www.draw.io) MCP server that opens diagrams directly in the draw.io editor. Supports XML, CSV, and Mermaid.js formats with lightbox and dark mode options.

This package is part of the [drawio-mcp](https://github.com/jgraph/drawio-mcp) repository, which also includes:

- **[MCP App Server](https://github.com/jgraph/drawio-mcp/tree/main/mcp-app-server)** — Renders diagrams inline in AI chat interfaces. Hosted at `https://mcp.draw.io/mcp` — no install required.
- **[Claude Code Plugin](https://github.com/jgraph/drawio-mcp/tree/main/plugins/claude-code)** — Claude Code plugin that generates native `.drawio` files with optional PNG/SVG/PDF export.
- **[Project Instructions](https://github.com/jgraph/drawio-mcp/tree/main/project-instructions)** — Zero-install approach using Claude Project instructions.

## Features

- **Open XML diagrams**: Load native draw.io/mxGraph XML format
- **Import CSV data**: Convert tabular data to diagrams (org charts, flowcharts, etc.)
- **Render Mermaid.js**: Transform Mermaid syntax into editable draw.io diagrams
- **Save diagram files**: Write a diagram as a new local `.drawio` file, and read or change one page of a file, or read the diagram in a `.drawio.png` or `.drawio.svg`
- **Customizable display**: Lightbox mode, dark mode, and more
- **Live editor selection** (experimental, opt-in): the agent reads what you have selected in a draw.io editor, unsaved edits included

## Installation

### Using npx (recommended)

```bash
npx @drawio/mcp
```

### Global installation

```bash
npm install -g @drawio/mcp
drawio-mcp
```

### From source

```bash
git clone https://github.com/jgraph/drawio-mcp.git
cd drawio-mcp/mcp-tool-server
npm install
npm start
```

## Configuration

### Claude Desktop

Add to your Claude Desktop configuration file:

**macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
**Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "drawio": {
      "command": "npx",
      "args": ["@drawio/mcp"]
    }
  }
}
```

### Claude Code

```bash
claude mcp add drawio -- npx -y @drawio/mcp
```

Or manually in `.claude/settings.json`:

```json
{
  "mcpServers": {
    "drawio": {
      "command": "npx",
      "args": ["-y", "@drawio/mcp"]
    }
  }
}
```

### VS Code (GitHub Copilot)

With **Copilot** selected as the chat's session target, run **Chat: Open Customizations**, select **MCP Servers** and **Add Server**, choose **Command (stdio)** and enter `npx -y @drawio/mcp`. Or add the entry yourself: to `.mcp.json` at the root of your workspace to share it with everyone working there, or to `~/.copilot/mcp-config.json` for all your workspaces (the file Copilot CLI reads too):

```json
{
  "mcpServers": {
    "drawio": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@drawio/mcp"],
      "tools": ["*"]
    }
  }
}
```

To open diagrams in a [self-hosted draw.io](#self-hosted-drawio), add `"env": { "DRAWIO_BASE_URL": "http://localhost:8080" }` to the entry, with your instance's URL. Then ask Copilot for a diagram, and approve the server's start and its tool calls when VS Code asks.

Configurations written before, in `.vscode/mcp.json` with a top-level `"servers"` object, still work: VS Code passes their entries on to Copilot. That format belongs to VS Code's Local agent harness, which is deprecated and will be removed in February 2027, so use the one above for new setups ([MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)).

Devin Desktop (formerly Windsurf) takes the entry without `type` and `tools`, as in the [Claude Desktop](#claude-desktop) config above, under `mcpServers` in `.devin/mcp_config.json` in your project or in `~/.config/devin/mcp_config.json` (`%APPDATA%\devin\mcp_config.json` on Windows) for all of them ([Devin Local MCP docs](https://docs.devin.ai/desktop/devin-local/customizations)). Other stdio clients: see [Other MCP Clients](#other-mcp-clients).

> **Tip:** VS Code 1.109 and later also supports the [MCP Apps](https://modelcontextprotocol.io/docs/extensions/apps) extension, so the hosted [MCP App Server](../mcp-app-server) at `https://mcp.draw.io/mcp` works in Copilot Chat too, rendering diagrams *inline* in chat instead of opening a browser tab. To use it, replace `"type": "stdio"`, `command` and `args` above with `"type": "http"` and `"url": "https://mcp.draw.io/mcp"`. Use this stdio server if you prefer diagrams to open in the full draw.io editor.

### Grok Build (formerly Cursor)

#### Grok Build Desktop

[![Install MCP Server](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=drawio&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBkcmF3aW8vbWNwIl19)

Click the button above for one-click install, or add the server manually to `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` in your project:

```json
{
  "mcpServers": {
    "drawio": {
      "command": "npx",
      "args": ["-y", "@drawio/mcp"]
    }
  }
}
```

Enable the server when prompted (or under **Settings → MCP**), then ask the Agent to create a diagram — it opens in the draw.io editor in your browser.

> **Tip:** Grok Build Desktop (both the IDE and Agents Window) also supports the [MCP Apps](https://modelcontextprotocol.io/docs/extensions/apps) extension, so the hosted [MCP App Server](../mcp-app-server) at `https://mcp.draw.io/mcp` works in Grok Build Desktop too, rendering diagrams *inline* in chat instead of opening a browser tab. Use this stdio server if you prefer diagrams to open in the full draw.io editor.

#### Grok Build TUI (CLI)

```bash
grok mcp add drawio -- npx -y @drawio/mcp
```

Pass `--scope project` to write to `.grok/config.toml` instead of `~/.grok/config.toml`. You can also add it directly to `config.toml`:

```toml
[mcp_servers.drawio]
command = "npx"
args = ["-y", "@drawio/mcp"]
```

Grok Build TUI also reads `~/.cursor/mcp.json` and `.cursor/mcp.json` automatically for compatibility.

### OpenCode

Add the server under the `mcp` key of `opencode.json` in your project root (or `~/.config/opencode/opencode.json` for every project):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "drawio": {
      "type": "local",
      "command": ["npx", "-y", "@drawio/mcp"],
      "enabled": true
    }
  }
}
```

The tools are available on the next start; ask the agent to create a diagram and it opens in the draw.io editor in your browser.

> **Tip:** OpenCode also loads the `drawio` *skill* (native `.drawio` files, PNG/SVG/PDF export) without any plugin wrapper — see the [plugins README](../plugins/README.md#opencode-no-plugin-needed).

### Gemini CLI

The repository is a Gemini CLI extension ([`gemini-extension.json`](../gemini-extension.json) at its root), which runs this server through `npx`:

```bash
gemini extensions install https://github.com/jgraph/drawio-mcp
```

`gemini mcp list` shows the server as `drawio`; ask for a diagram and it opens in the draw.io editor in your browser. `gemini extensions update drawio` picks up a changed manifest; the server itself is always the latest `@drawio/mcp`.

### Other MCP Clients

Configure your MCP client to run the server via stdio:

```bash
npx @drawio/mcp
```

### Self-hosted draw.io

To open diagrams in a self-hosted draw.io instance, set the `DRAWIO_BASE_URL` environment variable to your instance URL (default: `https://app.diagrams.net/`):

```json
{
  "mcpServers": {
    "drawio": {
      "command": "npx",
      "args": ["-y", "@drawio/mcp"],
      "env": {
        "DRAWIO_BASE_URL": "https://drawio.example.com/"
      }
    }
  }
}
```

### Return the link without opening a browser

Every `open_drawio_*` call opens the diagram in your default browser and returns its URL. Set `DRAWIO_BROWSER` to `off` to get only the URL. Use this for headless agents, CI and SSH sessions, where there is no browser or it would open on the wrong machine:

```json
{
  "mcpServers": {
    "drawio": {
      "command": "npx",
      "args": ["-y", "@drawio/mcp"],
      "env": {
        "DRAWIO_BROWSER": "off"
      }
    }
  }
}
```

## Tools

### `open_drawio_xml`

Opens the draw.io editor with XML content.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `content` | string | Yes | Draw.io XML content |
| `lightbox` | boolean | No | Read-only view mode (default: false) |
| `dark` | string | No | "auto", "true", or "false" (default: "auto") |
| `postLayout` | string | No | `"elk"` re-lays out the diagram (ELK layered flow) before opening: vertices are placed, edges routed |
| `direction` | string | No | Flow direction for `postLayout`: `"vertical"` (default) or `"horizontal"` |
| `routing` | string | No | `"libavoid"` reroutes connectors around shapes (obstacle-avoiding orthogonal routing) before opening, leaving positions untouched |

Every diagram is repaired first: text around it is dropped (a leaked tool-call tag, a code fence, a sentence before it, also one that names `<mxGraphModel>`), `<` and stray `&` in attribute values are escaped, and a layer written as its own parent is re-parented — the slips that broke 3% of LLM-written diagrams in tests. A layout or routing option the model wrote into the XML string by mistake is still applied. Then every diagram is normalized on the way through, the way the draw.io editor maintains its own model: edges are filed at the nearest common ancestor of their terminals (so you can keep writing `parent="1"` on every edge and containers still lay out correctly), an edge written without a geometry gets one (it would not render otherwise), and a container that would clip a child is grown to fit it. The same repairs the draw.io Desktop CLI applies with `--normalize`.

`postLayout` and `routing` are alternatives: ELK places the vertices *and* routes the edges, libavoid only fixes the connectors of a layout you placed yourself. Both run on the server before the diagram is compressed into the URL; the diagram itself still never leaves your machine (it travels in the URL fragment). The ELK pass loads the `drawio-elk` bundle from the draw.io CDN on first use and caches it per user, so the first layout after an update pays a one-off download.

### `open_drawio_csv`

Opens the draw.io editor with CSV data converted to a diagram.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `content` | string | Yes | CSV content |
| `lightbox` | boolean | No | Read-only view mode (default: false) |
| `dark` | string | No | "auto", "true", or "false" (default: "auto") |

### `open_drawio_mermaid`

Opens the draw.io editor with a Mermaid.js diagram.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `content` | string | Yes | Mermaid.js syntax |
| `lightbox` | boolean | No | Read-only view mode (default: false) |
| `dark` | string | No | "auto", "true", or "false" (default: "auto") |
| `postLayout` | string | No | `"elk"` switches a Mermaid **flowchart** to the layered ELK layout (direction still follows the flowchart code). Ignored for other diagram types |

`postLayout` costs nothing here: it selects the layout in the Mermaid source (a `config: { layout: elk }` frontmatter block) and draw.io applies it while converting the diagram — the same result as writing that frontmatter yourself.

### `get_drawio_reference`

Returns a full diagram generation reference: [`shared/mermaid-reference.md`](../shared/mermaid-reference.md), which the model reads before its first Mermaid diagram, or [`shared/xml-reference.md`](../shared/xml-reference.md), which `open_drawio_xml` only needs for layers, tags, metadata, tables, cross-functional grids and dark-mode colors — its description already carries the condensed [`shared/xml-essentials.md`](../shared/xml-essentials.md).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `format` | string | Yes | `"xml"` or `"mermaid"` |

### `search_shapes`

Searches the draw.io shape library (~10,000 shapes: AWS, Azure, GCP, Cisco, Kubernetes, P&ID, electrical, BPMN, …) and returns matching shapes with ready-to-use style strings for `open_drawio_xml`. When the built-in libraries have no good match, results are supplemented from the draw.io icon service (brand logos and general-purpose concept icons, e.g. `react`, `slack`, `shopping cart`). Use only for diagrams needing industry-specific, branded, or pictorial icons — standard flowcharts, UML, ERD, and org charts don't need it.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | string | Yes | Space-separated keywords (e.g. `aws lambda`, `cisco router`) |
| `limit` | number | No | Max results (default: 10, max: 50) |

### `create_drawio_file`

Saves a diagram as a new local `.drawio` file instead of opening it, for diagrams that belong with your project (`docs/architecture.drawio`). The XML, the repairs and the `postLayout` / `routing` options are those of `open_drawio_xml`. Open the file in [draw.io Desktop](https://github.com/jgraph/drawio-desktop/releases), VS Code with the [Draw.io Integration](https://marketplace.visualstudio.com/items?itemName=hediet.vscode-drawio) extension or [app.diagrams.net](https://app.diagrams.net) (**File > Open from > Device**).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | Yes | The new file: absolute, or relative to the folder the server runs in. Must end in `.drawio`; the folder must exist |
| `content` | string | Yes | Draw.io XML: one `<mxGraphModel>` (one page) or an `<mxfile>` with one `<diagram>` per page |
| `postLayout` | string | No | `"elk"`, as for `open_drawio_xml`. If the layout can't run, no file is written |
| `direction` | string | No | Flow direction for `postLayout`: `"vertical"` (default) or `"horizontal"` |
| `routing` | string | No | `"libavoid"`, as for `open_drawio_xml` |

It never replaces an existing file; the agent changes one with `get_page` and `set_page`. Pages are saved uncompressed, as draw.io saves them, so the file diffs well in git (compressed pages in the content are written out as plain XML). XML that draw.io couldn't open is refused with the problem and its line, and no file is written.

### `list_pages` / `get_page` / `set_page`

Page-level access to a local multi-page `.drawio` file, so one page can be inspected or edited without loading the whole file. Pages are addressed by zero-based index, exact name, or id (as returned by `list_pages`). Compressed pages are decompressed/re-compressed transparently. Paths must end in `.drawio` or `.xml`, or for reading also `.drawio.png` or `.drawio.svg`.

| Tool | Parameters | Result |
|------|------------|--------|
| `list_pages` | `path` | `[{index, id, name, approxSizeBytes}]` for every page |
| `get_page` | `path`, `page` | The page's `mxGraphModel` XML |
| `set_page` | `path`, `page`, `content` | Replaces that page's content (a single `<mxGraphModel>` element); all other pages stay untouched. Content that isn't well-formed XML is refused with the problem and its line, and the file stays as it was |

#### Diagrams in PNG and SVG images

`list_pages` and `get_page` also read the diagram in a `.drawio.png` or `.drawio.svg`: an image draw.io exported with **Include a copy of my diagram**, as the VS Code extension saves them too. The agent gets the pages as from a `.drawio` file, and the image stays unchanged. `set_page` doesn't change such an image, since only draw.io can draw the picture again: the agent saves the changed diagram as a new `.drawio` file with `create_drawio_file`, or you open the image in draw.io and export it again. An image without a diagram (exported without that option) or a damaged one is an error that says so.

#### Diagrams in Google Drive, OneDrive, Dropbox, GitHub or GitLab

These tools work on local files only. The server can't read your cloud storage, and a draw.io link always opens a new, untitled diagram, never a file you saved. A link that changed a saved file would let anyone who sends you a link rewrite your diagrams. To have the agent change a diagram in the cloud, go through the draw.io tab where you have it open:

1. In draw.io, choose **Extras > Edit Diagram** (**Insert > Advanced > Edit Diagram** in the Simple and Minimal themes). Copy the XML of the current page and give it to the agent.
2. Ask the agent to reply with the changed XML.
3. Open **Edit Diagram** again, replace the XML with the agent's, and click **Apply**. draw.io saves the change to the same file, under the same link, like any other edit.

This works one page at a time. Downloading the file, changing it with `set_page` and uploading it again also works, but a draw.io tab that has the file open can save over your upload.

### `get_editor_selection` (experimental, opt-in)

Lets you point at something in a diagram and ask the agent about it ("look at this", "which shape have I selected?"). The server serves a small page on `127.0.0.1` that embeds the draw.io editor; the tool reads the selection in that editor: the editor session, the page, and every selected cell with its id, type and current label, including edits you haven't saved to a file, the container it sits in, and for connectors their source and target. It is read-only and never falls back to a saved file: with nothing selected it returns an empty selection, and without an open editor page it says "editor session unavailable" and gives the link to open one.

It is off unless you switch it on, and only then is the tool listed:

```json
{
  "mcpServers": {
    "drawio": {
      "command": "npx",
      "args": ["-y", "@drawio/mcp"],
      "env": {
        "DRAWIO_LIVE_EDITOR": "on"
      }
    }
  }
}
```

To try it:

1. Ask the agent "which shape have I selected in draw.io?". With no editor open yet, it answers with the editor link, `http://127.0.0.1:<port>/#token=…` (the server also writes it to its log on start).
2. Open the link, then **Open file…** to load a `.drawio` file, or draw in the empty diagram.
3. Select one or more shapes or connectors and ask again. Change a label, click outside it to finish, keep the shape selected and ask once more: the answer has the new label although nothing was saved.
4. **Download .drawio** (or Ctrl+S) saves the diagram as a file; the page doesn't write to the file you opened, and **Open file…** asks before another file replaces changes that weren't downloaded.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `session` | string | No | Editor session id from an earlier result; default: the editor tab you used last |

The page listens on `127.0.0.1` only, on a free port (`DRAWIO_LIVE_EDITOR_PORT` fixes it), and its API needs the token in the link, which changes each time the server starts: after a restart the old tab says so within a few seconds; download the diagram there and open it in the new link. The editor itself comes from `embed.diagrams.net` (or from `DRAWIO_BASE_URL`, for a self-hosted draw.io, with `https://` or `http://` in front) and runs in your browser; the diagram goes only to the local server, and only when the agent asks for the selection. A label you are still typing isn't in the selection until you finish editing it.

## Example Prompts

- "Use `open_drawio_mermaid` to create a sequence diagram showing OAuth2 authentication flow"
- "Use `open_drawio_csv` to create an org chart: CEO → CTO, CFO; CTO → 3 Engineers"
- "Use `open_drawio_xml` to create a detailed AWS architecture diagram with VPC, subnets, and security groups"
- "Save the architecture of this project as `docs/architecture.drawio`"

> **Tip:** Claude Desktop may have multiple ways to create diagrams. To ensure it uses the draw.io MCP, mention the tool name explicitly or add a system instruction:
> *"Always use the draw.io MCP tools to create diagrams."*

## How It Works

1. The MCP server receives diagram content (XML, CSV, or Mermaid)
2. Content is compressed using pako deflateRaw and encoded as base64
3. A draw.io URL is generated with the diagram in its hash: `#R` for XML, `#create=` for Mermaid and CSV, which draw.io converts in the browser
4. The URL is returned to the LLM, which can present it to the user
5. Opening the URL loads draw.io with the diagram ready to view/edit

The `open_drawio_xml` description carries the condensed XML rules from [`shared/xml-essentials.md`](../shared/xml-essentials.md) (~1.5k characters). The full XML generation reference (edge routing, containers, layers, tags, metadata, dark mode, etc.) in [`shared/xml-reference.md`](../shared/xml-reference.md), the single source of truth for all draw.io MCP prompts, and the Mermaid reference in [`shared/mermaid-reference.md`](../shared/mermaid-reference.md) are fetched with `get_drawio_reference`. That keeps every tool description short: clients like VS Code Copilot index tool descriptions, and a description carrying a whole reference is too long for them. A `prepack` script bundles the three files into the npm package so they work after `npm install`.

## Related Resources

- [draw.io](https://www.draw.io) - Free online diagram editor
- [draw.io Desktop](https://github.com/jgraph/drawio-desktop) - Desktop application
- [drawio-mcp on GitHub](https://github.com/jgraph/drawio-mcp) - Full repository with all four approaches
- [MCP Specification](https://modelcontextprotocol.io/)

## License

[GNU Affero General Public License, version 3](https://github.com/jgraph/drawio-mcp/blob/main/LICENSE) (`AGPL-3.0-only`). The bundled `libavoid-js` in `vendor/libavoid` is LGPL-2.1-or-later.
