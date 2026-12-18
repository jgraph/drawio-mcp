# Changelog

## MCP App Server 1.13.0 (18 December 2026)

- Questions about the marked shapes: where the host takes messages from the app, the badge that counts the marked shapes is a button. A click, a tap, or Enter, Space or the down arrow opens 3 or 4 questions under it, made by the viewer from the marked shapes and lines without asking a model (one shape by its label, one line by its ends, several counted, and labels suggested where they are missing); a click sends one as your message. A host without messages keeps the badge as it was ([#151](https://github.com/jgraph/drawio-mcp/pull/151)).
- When the host doesn't open "Open in draw.io" or the help link, a small panel above the button offers the link to copy and paste into the browser, with Copy link and Copy XML. Before, the button did nothing ([#152](https://github.com/jgraph/drawio-mcp/pull/152)).
- Edge labels get room in the first diagram: where the model places shapes in a grid and a labeled edge runs straight between two of them, `create_diagram`, `open_drawio_xml` and `create_drawio_file` widen the gap until the label fits (its width plus 8 px on each side, in steps of 10 px), moving the shapes beyond it as draw.io's space tool does and growing containers across it. With `postLayout: "elk"` the shapes keep their sizes for ELK, which places them itself. Before, a label such as "Abgelehnt" between a decision and the next box could hide under the box until the viewer's "Fix issues" step moved it. ([#153](https://github.com/jgraph/drawio-mcp/pull/153))
- The shape search index (`search_shapes`) follows draw.io's current shapes ([#129](https://github.com/jgraph/drawio-mcp/pull/129), [#146](https://github.com/jgraph/drawio-mcp/pull/146)).
- The MCP Registry entry (`io.draw/mcp`) lists the tool server `@drawio/mcp` 1.15.0.

## @drawio/mcp 1.15.0 (18 December 2026)

- `list_pages` and `get_page` read the diagram in a `.drawio.png` or `.drawio.svg`, an image draw.io exported with "Include a copy of my diagram". The image stays unchanged: `set_page` doesn't write such a file, and the changed diagram is saved as a new `.drawio` file with `create_drawio_file`. An image without a diagram, or a damaged one, is an error that names the file and the problem ([#150](https://github.com/jgraph/drawio-mcp/pull/150)).
- Edge labels get room in the first diagram in `open_drawio_xml` and `create_drawio_file`, as in the MCP App Server 1.13.0 ([#153](https://github.com/jgraph/drawio-mcp/pull/153)).
- Prototype, off by default: with `DRAWIO_LIVE_EDITOR=on` the server opens the draw.io editor on a local page and lists the read-only tool `get_editor_selection`, which returns the shapes and lines selected there, unsaved edits included ([#131](https://github.com/jgraph/drawio-mcp/pull/131)).

## @drawio/mcp 1.14.0 (4 December 2026)

- New tool `create_drawio_file`: saves a diagram as a new local `.drawio` file instead of opening it in the browser, for diagrams that belong with a project (`docs/architecture.drawio`). It takes the same XML and the same `postLayout` / `routing` options as `open_drawio_xml`, runs the same repairs, and never replaces an existing file; `get_page` and `set_page` change the file later ([#140](https://github.com/jgraph/drawio-mcp/pull/140)).

## MCP App Server 1.12.0 (4 December 2026)

- The viewer's Download button and its menu are called Export, as in draw.io's File menu: Export as .drawio, Export as PNG, Export as SVG. File names and the host interface (`ui/download-file`) stay the same ([#136](https://github.com/jgraph/drawio-mcp/pull/136)).
- Mark shapes in the inline diagram (prototype): the arrow tool in the toolbar marks shapes with a click or a dragged rectangle, and the chat can see the marked shapes, so you can ask about them or ask to change them ([#136](https://github.com/jgraph/drawio-mcp/pull/136)).
- While shapes are marked, Copy and Export take exactly the marked shapes and lines (Copy selection, Export selection as .drawio, PNG or SVG), with what is inside a marked container; a line that isn't marked stays out, even between two marked shapes ([#136](https://github.com/jgraph/drawio-mcp/pull/136)).
- Security updates of the dependencies: zod 4 (GHSA-mrhx-c7xc-m3w5; `tools/list` lists the same tools with the same schemas), cross-spawn, hono and @hono/node-server 2.1.11 ([#132](https://github.com/jgraph/drawio-mcp/pull/132), [#135](https://github.com/jgraph/drawio-mcp/pull/135)).
- The MCP Registry entry (`io.draw/mcp`) lists the tool server `@drawio/mcp` 1.13.2.

## @drawio/mcp 1.13.2 (4 December 2026)

- Security fixes in the dependencies: the package now asks for cross-spawn 7.1.2 (GHSA-ghv9-86vm-4v8m), hono 4.13.23 and @hono/node-server 1.19.19 or 2.1.6 and later, so an install never takes a vulnerable version ([#132](https://github.com/jgraph/drawio-mcp/pull/132), [#135](https://github.com/jgraph/drawio-mcp/pull/135)). Node 18.14.1 or later.

## MCP App Server 1.11.0 (23 November 2026)

Mermaid, PlantUML and CSV become editable draw.io diagrams. Blog post: [Mermaid, PlantUML and CSV become editable draw.io diagrams in your AI assistant](https://www.drawio.com/blog/mcp-mermaid-plantuml-csv/).

- `create_diagram` takes PlantUML and draw.io CSV, next to draw.io XML and Mermaid ([#116](https://github.com/jgraph/drawio-mcp/pull/116)).
- These types are converted on the server into editable draw.io shapes, laid out and styled in the calm theme, with the colors the source sets ([#121](https://github.com/jgraph/drawio-mcp/pull/121)):
  - Mermaid flowcharts (`flowchart`, `graph`, `flowchart-elk`), ER diagrams and sequence diagrams
  - PlantUML sequence diagrams, and activity diagrams in the new syntax
  - draw.io CSV with the tree, flow and `none` layouts; each row keeps its columns as shape data
- The model gets the converted diagram back as draw.io XML, with a note on what was converted and a list of what isn't drawn exactly as written.
- A syntax error comes back with its line, what is wrong and how to fix it. A misspelled Mermaid header is an error too, where the viewer drew an empty frame before.
- Other types are converted in the viewer by draw.io's own converters, as before, and the model gets a note that says so: the other Mermaid types, the other PlantUML types, and CSV with `# list`, `# container`, the `circle` layout or a custom layout.
- Clients that don't show the app get a link that opens the converted diagram in draw.io. For PlantUML sequence and activity diagrams that link is new.
- The viewer shows the conversion while the source is still being written.
- A Mermaid flowchart with `postLayout: "elk"` is laid out again with ELK in the viewer. The other conversions have their own layout and ignore `postLayout`.
- Self-hosted servers: `DRAWIO_CONVERT=off` leaves all three formats to the viewer's converters; a comma list (`mermaid,csv`) converts only the formats it names.
- The MCP Registry entry (`io.draw/mcp`) and the plugin directory listing for ChatGPT and Codex name Mermaid, PlantUML and CSV. The registry entry also lists the tool server, `@drawio/mcp` 1.13.1 on npm ([#117](https://github.com/jgraph/drawio-mcp/pull/117)).
- The viewer's Download menu saves images as `diagram.drawio.png` and `diagram.drawio.svg`, the names draw.io gives images that carry the diagram and open for editing ([#125](https://github.com/jgraph/drawio-mcp/pull/125)).
- Self-hosted servers (Node and the `jgraph/drawio-mcp` Docker image) get an optional bearer token (`AUTH_TOKEN` or `AUTH_TOKEN_FILE`, off by default), an `Origin` check against DNS rebinding, and a startup banner that states the protection. Browser clients on an origin other than localhost now need `ALLOWED_ORIGINS`. The Docker examples publish the port on `127.0.0.1`. The hosted endpoint is unchanged ([#128](https://github.com/jgraph/drawio-mcp/pull/128)).
