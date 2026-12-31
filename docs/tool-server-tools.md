# MCP Tool Server Tools

Every `open_drawio_*` tool returns the `app.diagrams.net` URL and opens it in the default browser; `DRAWIO_BROWSER=off` only returns it (headless agents, CI, SSH sessions — [#94](https://github.com/jgraph/drawio-mcp/issues/94)). The result ends, like `create_diagram`'s, with a note that the user sees the diagram in draw.io (with `DRAWIO_BROWSER=off`: opens it through the URL) and that a reply of at most two sentences besides the URL will do.

## `open_drawio_xml`

Opens the draw.io editor with XML content.

Mechanical slips are repaired, icon names are resolved, the model is normalized, the gap under a labeled straight edge between two shapes is widened where its label doesn't fit (not with `postLayout: "elk"`, which places the shapes itself), a line that turns back at its shape gets room for its arrowhead (both only for new edges, marked `edgeVersion=v3`, so an existing diagram stays as it is; the key is taken out again; lines that `routing: "libavoid"` drew before stay while they fit the shapes), waypoints a pixel or two off a fixed connection point are snapped onto its line and labels outside the shape get `labelPerimeter=1` on every call (see `create_diagram` in `docs/app-server-tools.md`) — the layout itself never touches the cell hierarchy.

**Parameters:**
- `content` (required): Draw.io XML content
- `lightbox` (optional): Open in read-only lightbox mode (default: false)
- `dark` (optional): Dark mode - "true" or "false" (default: false)
- `postLayout` (optional): `"elk"` runs a server-side ELK re-layout before opening — places the vertices and routes the edges, via the same `drawio-elk` `ElkLayout` bridge the editor and the app server use (loaded from the CDN on first use, cached per user; `DRAWIO_ELK_URL` overrides the source). Use for flowcharts and other directional/hierarchical diagrams. Node sizes are never changed, only positions.
- `direction` (optional): flow direction for `postLayout` — `"vertical"` (default) or `"horizontal"`.
- `routing` (optional): `"libavoid"` runs a server-side obstacle-avoiding orthogonal edge-routing pass before opening — keeps vertex positions, reroutes connectors around shapes, and gives each open edge end a connection point of its own where that makes the lines better and nothing worse. Use for hand-placed diagrams where edges would otherwise cross boxes. Alternative to `postLayout`, not a companion.

**Example XML:**
```xml
<mxGraphModel adaptiveColors="auto">
  <root>
    <mxCell id="0"/>
    <mxCell id="1" parent="0"/>
    <mxCell id="2" value="Hello" style="rounded=1;" vertex="1" parent="1">
      <mxGeometry x="100" y="100" width="120" height="60" as="geometry"/>
    </mxCell>
  </root>
</mxGraphModel>
```

## `open_drawio_csv`

Opens the draw.io editor with CSV data that gets converted to a diagram.

**⚠️ Note:** CSV relies on draw.io's server-side processing and may occasionally fail or be unavailable. Consider using Mermaid for org charts when possible.

**Parameters:**
- `content` (required): CSV content
- `lightbox` (optional): Open in read-only lightbox mode (default: false)
- `dark` (optional): Dark mode - "true" or "false" (default: false)

`%column%` placeholders work in style attributes too (like `fillColor=%color%`): checked on 2026-11-18 in app.diagrams.net with links encoded as the tool server encodes them. "URI malformed" is what draw.io's decompression (`decodeURIComponent` after inflating) throws for CSV that was compressed without being URL-encoded first; the tool server encodes it first.

## `open_drawio_mermaid`

Opens the draw.io editor with a Mermaid.js diagram definition.

**Parameters:**
- `content` (required): Mermaid.js syntax
- `lightbox` (optional): Open in read-only lightbox mode (default: false)
- `dark` (optional): Dark mode - "true" or "false" (default: false)
- `postLayout` (optional): `"elk"` switches a Mermaid **flowchart** to the layered ELK layout. Nothing is computed server-side — it writes the `config: { layout: elk }` frontmatter (`shared/mermaid-elk.js`) and draw.io applies the layout while converting the diagram. Ignored for non-flowchart types, which lay themselves out.

## `search_shapes`

Searches the draw.io shape library by keywords (same tool as the app server's `search_shapes`, sharing `shared/shape-search.js` and `shared/icon-search.js`). The ~4.6 MB index is not bundled in the npm package — it is fetched from the CDN on first use through the same ETag-revalidated per-user disk cache as the ELK bundle (`src/cdn-cache.js`: 20 s timeout, 304 on a warm start, the last cached copy when offline; `DRAWIO_SHAPE_INDEX_URL` overrides with another URL or a local path), or read locally in an in-repo checkout. Results are supplemented live from the draw.io icon service when the local index has no strong match (overridable via `DRAWIO_ICON_SERVICE_URL`, set to `off` to disable).

**Parameters:**
- `query` (required): Space-separated search keywords (e.g. `aws lambda`, `cisco router`, `kubernetes pod`)
- `limit` (optional): Maximum results to return (default: 10, max: 50)

**Output:** Array of matching shapes with `{style, w, h, title}` — style strings can be used directly in `mxCell` style attributes. Use only for diagrams needing industry-specific icons; skip for standard flowcharts, UML, ERD, and org charts.

## `create_drawio_file`

Saves a diagram as a new local `.drawio` file, for a user who wants a diagram file (in a project's docs, next to the code) rather than one opened in the browser. It takes the same XML and options as `open_drawio_xml` and runs the same passes (`prepareXml` in `src/index.js`: repairs, icons by name, normalization, `postLayout`, `routing`), then writes the file instead of building a URL. Its description points at `open_drawio_xml`'s for the XML rules, so the essentials aren't listed twice.

**Parameters:**
- `path` (required): the new file, absolute or relative to the server's working folder; must end in `.drawio`, its folder must exist and the file must not
- `content` (required): a single `<mxGraphModel>` (saved as one page named `Page-1`) or an `<mxfile>` with one `<diagram>` per page
- `postLayout`, `direction`, `routing` (optional): as for `open_drawio_xml`

**Output:** `Created <absolute path> (<n> pages).`, the notes of the passes, and a closing note asking the model to give the user the path and keep its reply short. No URL and no browser: the user opens the file in draw.io Desktop, the draw.io extension for VS Code or app.diagrams.net.

It never replaces a file: an existing path is refused before the passes run, and the write itself fails if a file appeared meanwhile: the file is written to a temporary one in the same folder and hard-linked into place, which never replaces a file, so a write that fails part-way (a full disk, a quota) leaves nothing behind that would block the retry (without hard links, on FAT or some network shares, it is created exclusively and removed if the write fails). An existing diagram is changed with `get_page` / `set_page`. New files are `.drawio` only (the page tools still read and change `.xml` files): a new `.xml` could be a file another program reads. A missing folder is an error, not created, so a mistyped path (a literal `~`, which Node doesn't expand) leaves nothing behind. Pages are written uncompressed, as draw.io saves by default, so the file diffs well in git; a compressed page in an `<mxfile>` is written out as plain XML before the passes run, so its icon names, repairs and layout aren't skipped. XML draw.io couldn't open (tags that don't close in order, a `<` or an unknown entity such as `&nbsp;` left after the repairs, a page that holds no `<mxGraphModel>`) is an error that names the problem and its line, and no file is written, as such a file would block the path for the corrected diagram. When `postLayout: "elk"` can't run, no file is written and the result says so: unlike a link, a file without its layout would sit at the path, and a retry couldn't write it again. Mermaid and CSV aren't accepted: the tool server has no converter of its own, draw.io converts them in the browser.

## `list_pages` / `get_page` / `set_page`

Page-level access to a local multi-page `.drawio` file, so a large file doesn't need to be loaded whole into context just to inspect or edit one page.

- **`list_pages`**: `{ path: string }` → `[{index, id, name, approxSizeBytes}]` for every page, without decompressing page content
- **`get_page`**: `{ path: string, page: string }` (`page` is a zero-based index, exact page name, or page id) → raw `mxGraphModel` XML for that page
- **`set_page`**: `{ path: string, page: string, content: string }` → replaces that page's content with new `mxGraphModel` XML (a single `<mxGraphModel>` element, no `<diagram>` tags), leaving all other pages untouched. Content that isn't well-formed XML (a raw `&` or `<`, an entity such as `&nbsp;`, text after the closing tag, a cut-off model) is refused with the problem and its line before anything is written, as one such page would keep draw.io from opening the whole file

`list_pages` and `get_page` also read the diagram draw.io stores in an image exported with _Include a copy of my diagram_ ([#150](https://github.com/jgraph/drawio-mcp/issues/150)): in a `.drawio.png` the `<mxfile>` in a text chunk with the keyword `mxfile` (older files `mxGraphModel`; `tEXt`, `zTXt` or `iTXt`, URI-encoded and compressed or not), in a `.drawio.svg` the `content` attribute of the root `<svg>` element (entity-encoded XML, URI-encoded or base64 in older files). `src/embedded-diagram.js` reads it out and hands the `<mxfile>` to the same page parser; a single `<mxGraphModel>` from an old file becomes the one page `Page-1`. The image is never written: `set_page` refuses it before reading, as only draw.io can draw the picture again and a changed copy would no longer match it. The `<mxfile>` read out of the image and each page `get_page` returns from it are checked to be well-formed XML, as `create_drawio_file` checks its input. A file that isn't a PNG or SVG, is cut off or garbled, or holds no diagram is an error that names the file and the problem (and the page, for a broken page); a PNG cut off after its diagram chunk is still read, as in draw.io.

These and `create_drawio_file` are the only tools that read/write local files by path; paths must end in `.drawio` or `.xml` (`.drawio` for a new file; `list_pages` and `get_page` also take `.drawio.png` and `.drawio.svg`, no other image). Diagrams saved to Google Drive, OneDrive, Dropbox, GitHub or GitLab are out of reach: the server can't read them, and a draw.io link only opens a new diagram, never a stored file. The tool server README documents editing them through _Edit Diagram_ in the open draw.io tab ([#94](https://github.com/jgraph/drawio-mcp/issues/94)).

**Use case**: Call `list_pages` first on any large multi-page file to find the page you need by name/index/id, then `get_page`/`set_page` to work on just that page instead of the whole file.

## `get_editor_selection` (opt-in)

- **Input**: `{ session?: string }`
- **Output**: `{status: "ok", session: {id, title, unsavedChanges, lastActive}, page: {id, name, index}, selection: [{id, type, label, selected, parent?, source?, target?, metadata?}], editorVersion, omittedCells?, otherSessions?}`, or `{status: "editor session unavailable", reason, openUrl}`
- **When**: the user points at something in the diagram open in the live editor page ("look at this", "which shape have I selected?"). Listed only with `DRAWIO_LIVE_EDITOR=on`; the page is served on 127.0.0.1 and embeds the draw.io editor. Labels are the editor's current ones, unsaved edits included; it never reads a saved file. Details in `mcp-tool-server/AGENTS.md`

## `get_drawio_reference`

- **Input**: `{ format: "xml" | "mermaid" }`
- **Output**: `shared/xml-reference.md` or `shared/mermaid-reference.md`, verbatim
- **Why a tool**: the full references made the tool descriptions too long — appended, `open_drawio_xml` / `open_drawio_mermaid` were ~35k / 14k characters (the XML one ~16k tokens), and VS Code Copilot's tool search, which embeds descriptions in batches, rejected the whole batch, other servers' tools included ([#76](https://github.com/jgraph/drawio-mcp/issues/76)). `open_drawio_xml` now inlines the condensed `shared/xml-essentials.md` and points here only for layers, tags, metadata, tables, cross-functional grids and dark-mode colors; `open_drawio_mermaid` asks for the Mermaid reference before the first Mermaid diagram. `test/tools.test.js` caps every description at 2048 characters

## Quick Decision Guide

| Need | Use | Reliability |
|------|-----|-------------|
| Flowchart, sequence, ER diagram | `open_drawio_mermaid` | High |
| Custom styling, precise positioning | `open_drawio_xml` | High |
| Org chart from data | `open_drawio_csv` | Medium |
| A diagram file in the project | `create_drawio_file` | High |

**Default to Mermaid** — it handles most diagram types reliably.

## Best Practices for LLMs

1. **Default to Mermaid**: It handles flowcharts, sequences, ER diagrams, Gantt charts, and more — all reliably
2. **Use XML for precision**: When you need exact positioning, custom colors, or complex layouts
3. **Avoid CSV for critical diagrams**: CSV processing can fail; prefer Mermaid for org charts when possible
4. **Validate syntax**: Ensure Mermaid/CSV/XML syntax is correct before sending
5. **Return the URL to users**: Always provide the generated URL so users can open the diagram in their browser, or the path of a file `create_drawio_file` saved

## Troubleshooting

| Error | Cause | Solution |
|-------|-------|----------|
| XML comments in output | `<!-- -->` comments found in generated XML | Remove all XML comments — they are strictly forbidden |
| "URI malformed" | CSV (or Mermaid) compressed into a `#create=` link without being URL-encoded first, so draw.io's `decodeURIComponent` fails on a `%` | URL-encode before compressing, as `compressData` does |
| "Service nicht verfügbar" | draw.io CSV server unavailable | Retry later or use Mermaid instead |
| Blank diagram | Invalid Mermaid/XML syntax | Check syntax, ensure proper escaping |
| Diagram doesn't match expected | Mermaid version differences | Simplify syntax, avoid edge cases |
