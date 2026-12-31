# Changelog

## MCP App Server 1.16.4 (31 December 2026)

- Newly drawn edges are marked `edgeVersion=2`: where a line turns back at its shape and the line next to it can't make way, its lane still runs out as far as it can, and it keeps clear of straight lines without an edge style. A labeled edge of a single point no longer keeps the other lines from the better of two routings. Existing diagrams, with or without `edgeVersion=1`, keep their lines ([#225](https://github.com/jgraph/drawio-mcp/pull/225)).
- `edgeVersion` is also read where it is written with character references, and no longer from cells in comments or CDATA sections ([#225](https://github.com/jgraph/drawio-mcp/pull/225)).
- PlantUML: a title may start with an arrow and a colon (`title -x : draft`) ([#225](https://github.com/jgraph/drawio-mcp/pull/225)).
- The XML reference describes `pinX` and `pinY`, which set how a shape follows its container when that is resized ([#235](https://github.com/jgraph/drawio-mcp/pull/235)).
- The MCP Registry entry (`io.draw/mcp`) lists the tool server `@drawio/mcp` 1.15.6.

## @drawio/mcp 1.15.6 (31 December 2026)

- Newly drawn edges are marked `edgeVersion=2`: where a line turns back at its shape and the line next to it can't make way, its lane still runs out as far as it can, and it keeps clear of straight lines without an edge style. A labeled edge of a single point no longer keeps the other lines from the better of two routings. Existing files, with or without `edgeVersion=1`, keep their lines ([#225](https://github.com/jgraph/drawio-mcp/pull/225)).
- `routing: "libavoid"` without access to draw.io's CDN routes new pages with more than 50 lines much faster, with the same routes as with the CDN. Lines that were routed before stay where they are ([#238](https://github.com/jgraph/drawio-mcp/pull/238), [#244](https://github.com/jgraph/drawio-mcp/pull/244)).
- `edgeVersion` is also read where it is written with character references, and no longer from cells in comments or CDATA sections ([#225](https://github.com/jgraph/drawio-mcp/pull/225)).
- A compressed page that is cut off is named as such with pako 2.2 too ([#233](https://github.com/jgraph/drawio-mcp/pull/233)).
- The XML reference describes `pinX` and `pinY`, which set how a shape follows its container when that is resized ([#235](https://github.com/jgraph/drawio-mcp/pull/235)).

## MCP App Server 1.16.3 (28 December 2026)

- Existing diagrams keep their lines: the diagram of an old chat, and one that is sent again, is routed as before 1.16.2. The wider gap for an edge label, the better of two routings and the room for arrowheads are for newly drawn edges only, which have `edgeVersion=1` in their style; files, links and copies don't keep that mark ([#220](https://github.com/jgraph/drawio-mcp/pull/220), [#224](https://github.com/jgraph/drawio-mcp/pull/224)).
- Lines that were routed automatically stay where they are when their diagram is routed again, as long as they fit the shapes, and new lines keep their distance to them ([#221](https://github.com/jgraph/drawio-mcp/pull/221)).
- Where a new line turns back at its shape, such as the "No" of a decision that leads to an earlier step, its lane runs further out, so the arrowhead has room ([#216](https://github.com/jgraph/drawio-mcp/pull/216), [#219](https://github.com/jgraph/drawio-mcp/pull/219)).
- An edge that contains the group of the shapes it connects stays where it is, so the diagram opens in draw.io ([#227](https://github.com/jgraph/drawio-mcp/pull/227)).
- CSV: with `layout: none`, a connector no longer gets the ID of a row (`edge1`) ([#226](https://github.com/jgraph/drawio-mcp/pull/226)).
- PlantUML: a title or another setting that starts with an arrow (`title -x (draft copy)`) stays a title, a message from `Legend` needs no text (`Legend -x Api`), and several spaces before the color of a mark after the receiver are read ([#214](https://github.com/jgraph/drawio-mcp/pull/214), [#219](https://github.com/jgraph/drawio-mcp/pull/219)).
- The MCP Registry entry (`io.draw/mcp`) lists the tool server `@drawio/mcp` 1.15.5.

## @drawio/mcp 1.15.5 (28 December 2026)

- Existing diagrams keep their lines: a file or XML that is sent through a tool again is routed as before 1.15.4, with the routing core of 1.15.3. The wider gap for an edge label, the better of two routings and the room for arrowheads are for newly drawn edges only, which have `edgeVersion=1` in their style; the files and links that are written don't keep that mark ([#220](https://github.com/jgraph/drawio-mcp/pull/220), [#224](https://github.com/jgraph/drawio-mcp/pull/224)).
- Lines that `routing: "libavoid"` has drawn stay where they are when their diagram is routed again, as long as they fit the shapes, and new lines keep their distance to them ([#221](https://github.com/jgraph/drawio-mcp/pull/221)).
- Where a new line turns back at its shape, its lane runs further out, so the arrowhead has room ([#216](https://github.com/jgraph/drawio-mcp/pull/216), [#219](https://github.com/jgraph/drawio-mcp/pull/219)).
- `routing: "libavoid"` runs beside the other tool calls and ends after 50 seconds; the diagram then keeps its edges as written, and the result says so ([#224](https://github.com/jgraph/drawio-mcp/pull/224)).
- An edge that contains the group of the shapes it connects stays where it is, so the diagram opens in draw.io ([#227](https://github.com/jgraph/drawio-mcp/pull/227)).

## MCP App Server 1.16.2 (26 December 2026)

- Lines that are routed automatically come out clearer: a diagram is routed twice, as before and with a connection point of its own for each open line end, and the second routing is taken only where it is better in something (crossings, lines on top of each other, covered labels, bends) and worse in nothing ([#203](https://github.com/jgraph/drawio-mcp/pull/203)).
- A label outside its shape whose box is not finite or far beyond any page no longer sends lines on detours ([#208](https://github.com/jgraph/drawio-mcp/pull/208)).
- Mermaid: the text of a sequence diagram keeps its `*` and `_` (`SELECT *, COUNT(*)`, `self.__init__()`), as Mermaid draws it. A Markdown string (``"`**bold** text`"``) is drawn without its emphasis marks, quotes and backticks; code spans, escaped marks and underscores inside a word stay ([#195](https://github.com/jgraph/drawio-mcp/pull/195) by xfurqan0, [#205](https://github.com/jgraph/drawio-mcp/pull/205)).
- Mermaid and PlantUML: `autonumber` in a sequence diagram counts from its own line on. Mermaid's start, step and `off` are read (`autonumber 10 5`), and PlantUML's `stop`, `resume` and `inc`, a second `autonumber` and numbers in parts (`1.1.1`) work as in PlantUML. A number, step or line that can't be read is named in a warning ([#194](https://github.com/jgraph/drawio-mcp/pull/194) by imeerkhurram, [#197](https://github.com/jgraph/drawio-mcp/pull/197), [#205](https://github.com/jgraph/drawio-mcp/pull/205)).
- Mermaid: the limit of 5,000 characters for a statement counts line breaks and gaps alike on the header line as on any other, whatever comments the diagram has, and a gap counts as at most eight. A quoted label may start on a flowchart's header line and run on ([#192](https://github.com/jgraph/drawio-mcp/pull/192), [#205](https://github.com/jgraph/drawio-mcp/pull/205)).
- PlantUML: what a title, note, action, condition or group says (`:copy a --|> b;`, `title - (draft)`) no longer turns the diagram into one of another kind. A link, message or entity relation from an element named like one of those (`Header -> Server : GET`, `Group }o--o{ User`, `Group.User <|-- Group.Admin`) stays a link, and so does one with a bar or crow's feet at both ends (`Team ||--|{ User`) ([#192](https://github.com/jgraph/drawio-mcp/pull/192), [#200](https://github.com/jgraph/drawio-mcp/pull/200), [#202](https://github.com/jgraph/drawio-mcp/pull/202), [#205](https://github.com/jgraph/drawio-mcp/pull/205)).
- Diagrams of thousands of separate boxes or tables are laid out in seconds, and long PlantUML partition lines and titles convert as quickly as any other line ([#193](https://github.com/jgraph/drawio-mcp/pull/193), [#200](https://github.com/jgraph/drawio-mcp/pull/200), [#202](https://github.com/jgraph/drawio-mcp/pull/202)).
- PlantUML: names with a colon or hyphens and names such as `"?"` are read alike in participants, messages, notes and refs. Messages from `Legend` or `Header`, diagrams of only `-x` or `-o` messages, and marks after a message's receiver (`A -> B ++ #gold`) stay sequence diagrams ([#209](https://github.com/jgraph/drawio-mcp/pull/209), [#210](https://github.com/jgraph/drawio-mcp/pull/210), [#213](https://github.com/jgraph/drawio-mcp/pull/213)).
- PlantUML: a partition may have a gradient of two colors (`#white/#lightblue`), and `package`, `rectangle` and `card` around the steps of an activity diagram are partitions too. A `<style>` with several blocks is left out as a whole ([#209](https://github.com/jgraph/drawio-mcp/pull/209), [#213](https://github.com/jgraph/drawio-mcp/pull/213)).
- Mermaid: what follows `autonumber 7;` on its line is read as a statement or a comment of its own. A quote after a letter or digit opens no label, and code spans of more than one backtick keep their asterisks ([#213](https://github.com/jgraph/drawio-mcp/pull/213)).
- The choice between two routings also counts loops, connected lines without a route and labels of the same edge, and measures the connection points of turned shapes where they are drawn ([#213](https://github.com/jgraph/drawio-mcp/pull/213)).
- The MCP Registry entry (`io.draw/mcp`) lists the tool server `@drawio/mcp` 1.15.4.

## @drawio/mcp 1.15.4 (26 December 2026)

- `routing: "libavoid"` draws clearer lines: a diagram is routed twice, as before and with a connection point of its own for each open line end, and the second routing is taken only where it is better in something (crossings, lines on top of each other, covered labels, bends, loops) and worse in nothing, as in the MCP App Server 1.16.2 ([#203](https://github.com/jgraph/drawio-mcp/pull/203), [#213](https://github.com/jgraph/drawio-mcp/pull/213)).
- A label outside its shape whose box is not finite or far beyond any page no longer sends lines on detours ([#208](https://github.com/jgraph/drawio-mcp/pull/208)).

## MCP App Server 1.16.1 (23 December 2026)

- PlantUML: `autoactivate on` / `off` is read in sequence diagrams. A call activates its receiver, a dashed reply ends its sender's activation, and each `return` goes back to its caller. A message with marks of its own (`++`, `--`, `**`, `!!`) or a cross head keeps them, as in PlantUML ([#183](https://github.com/jgraph/drawio-mcp/pull/183) by sudheerprince, [#185](https://github.com/jgraph/drawio-mcp/pull/185)).
- PlantUML: messages from and to the diagram's edge (`[-> A`, `A ->]`) activate and deactivate their participant, so a `return` after them finds its call. A message to itself with `--++` ends the open activation before it starts the next one. The color of an activation (`bill -> bob #005500 : …`) is read and named in a warning, since it isn't drawn ([#185](https://github.com/jgraph/drawio-mcp/pull/185)).
- Mermaid and PlantUML: a line with wide gaps between its words converts as quickly as any other, and so do a label of many empty lines and thousands of lines between the same two shapes. A single Mermaid statement may have 5,000 characters, and a longer one is an error that names its line. Line breaks inside a label count as one character each. Names that differ only in the width of a gap stay apart, and a PlantUML use case line of any length is drawn as a use case diagram.
- PlantUML: a note without a participant (`note left : …`) after a message from or to the diagram's edge stands at the message's participant, no longer at an extra lifeline named `[` or `]`.
- A server run from a Windows checkout reads the shared references with LF line ends, so they stay within their size limit ([#181](https://github.com/jgraph/drawio-mcp/pull/181)).
- The license is version 3 of the GNU Affero General Public License (`AGPL-3.0-only`), named in `package.json`, the README and the Docker image, which carries its text. Versions up to 1.16.0 keep the license they were published with.
- The MCP Registry entry (`io.draw/mcp`) lists the tool server `@drawio/mcp` 1.15.3.

## @drawio/mcp 1.15.3 (23 December 2026)

- The shared references are read with LF line ends, so the description of `open_drawio_xml` stays within its 2048 characters when the server runs from a Windows checkout ([#180](https://github.com/jgraph/drawio-mcp/pull/180) by lxingy3, [#181](https://github.com/jgraph/drawio-mcp/pull/181)).
- Dependencies: `hono` 4.13.26 or later.
- The license is version 3 of the GNU Affero General Public License (`AGPL-3.0-only`), named in `package.json` and the README; the package now ships its text. Versions up to 1.15.2 keep the license they were published with.

## MCP App Server 1.16.0 (20 December 2026)

- MCP 2026-07-28: the server moves to MCP SDK v2 and answers the new protocol itself, on `mcp.draw.io`, the Node server (also in Docker) and stdio, with no `initialize` and no session. Over HTTP it serves the clients that declare the MCP Apps UI when they connect (Claude.ai does); a client that declares none goes on with `initialize` and a session, as with every 2026-07-28 client before. Clients of the new protocol may keep the tool and resource lists for an hour and the app's HTML for five minutes, so a later release reaches them that much later ([#173](https://github.com/jgraph/drawio-mcp/pull/173)).
- Clients of the 2025 protocol versions keep their sessions and get the same answers, except for the SDK's own errors: a call to an unknown tool is a JSON-RPC error instead of an `isError` result, messages lose the `MCP error <code>:` prefix, and a body that isn't JSON-RPC gets `-32600` instead of `-32700`. `tools/list` names JSON Schema 2020-12 and has no `execution` field, so its hash changes and the ChatGPT app needs a rescan ([#173](https://github.com/jgraph/drawio-mcp/pull/173)).
- The Node server needs Node 20 or later, as SDK v2 does; the Docker image already runs a newer one ([#173](https://github.com/jgraph/drawio-mcp/pull/173)).
- Mermaid: Font Awesome icons in node, link and subgraph labels (`fa:fa-car Car`), which Mermaid draws as icons, are left out of the label and named in a warning, as icons of the `@{ icon }` syntax already are. Only Mermaid's own prefixes count (`fa`, `fab`, `fak`, `fal`, `far`, `fas`); a label that is only icons keeps them as text, and the warning names it ([#170](https://github.com/jgraph/drawio-mcp/pull/170), [#175](https://github.com/jgraph/drawio-mcp/pull/175)).
- PlantUML: a circle or cross at the start of a sequence arrow (`[o-> A`, `A o->o B`, `A x->o B`) is drawn at that end instead of a filled arrowhead ([#174](https://github.com/jgraph/drawio-mcp/pull/174)).
- Text before the diagram that names `<mxGraphModel>` or `<mxfile>` ("Here is the `<mxGraphModel>` diagram:") is dropped with the rest of the text around the diagram, and so is a tag whose name only starts the same (`<mxfile-notes>`) ([#172](https://github.com/jgraph/drawio-mcp/pull/172)).
- The MCP Registry entry (`io.draw/mcp`) lists the tool server `@drawio/mcp` 1.15.2.

## @drawio/mcp 1.15.2 (20 December 2026)

- `open_drawio_xml` and `create_drawio_file` drop text before the diagram that names `<mxGraphModel>` or `<mxfile>`, as in the MCP App Server 1.16.0 ([#172](https://github.com/jgraph/drawio-mcp/pull/172)).
- The README and the tool reference say that `set_page` refuses content that isn't well-formed XML, with the problem and its line, and leaves the file as it was ([#176](https://github.com/jgraph/drawio-mcp/pull/176)).

## MCP App Server 1.15.0 (20 December 2026)

- Explore only where it helps: `create_diagram` and `create_semantic_diagram` take an optional `explore` (for mind maps, flowcharts and trees), and only a diagram made with `explore: true` offers Present > Explore in the viewer's Share menu. A call without it gets the Share menu without Explore; any other value leaves Explore out too, and the diagram is made as before ([#169](https://github.com/jgraph/drawio-mcp/pull/169)).
- PlantUML: words in a note, an action of several lines or a message (`note … package contents are checked`, `Done. (see log)`) no longer turn a sequence or activity diagram into a component or use case diagram, so it is converted again instead of left to the viewer. A use case actor written `:Name:`, a `<style>` block, a one-line `title`, a colon in a use case's name and an element named `Note` or `Legend` keep the diagram's family ([#167](https://github.com/jgraph/drawio-mcp/pull/167), [#168](https://github.com/jgraph/drawio-mcp/pull/168)).
- Mermaid: the properties of a link with an id (`A e1@--> B` then `e1@{ animate: true }`) no longer draw an extra box `e1` ([#166](https://github.com/jgraph/drawio-mcp/pull/166)).
- The MCP Registry entry (`io.draw/mcp`) lists the tool server `@drawio/mcp` 1.15.1, as before.

## MCP App Server 1.14.0 (19 December 2026)

- One Share menu in the viewer: the Copy and Export buttons become one Share button with a menu like draw.io's own, each entry with a second line that says what it does. New in it: Copy link, a link to draw.io's viewer that holds the diagram after the `#` (opens a copy, edits aren't saved back; greyed out over draw.io's link limit), and Explore, draw.io's explorer that follows the connections from a marked shape or the most connected one. Copy as Image and Export as PNG are transparent where the diagram has no page color; in dark mode, Copy as Light Image and Export as Light PNG give the picture in light colors. With shapes marked, every entry but Explore takes only those. Open in draw.io stays its own button ([#156](https://github.com/jgraph/drawio-mcp/pull/156)).
- Diagram XML is read as an XML parser reads it: attribute values in single or double quotes, a `>` inside a value, end tags with white space before their `>` (`</mxCell >`), and a tab or line break in a value read as a space. Before, a cell with a raw `>` in its label could lose its style and position in the server's passes ([#155](https://github.com/jgraph/drawio-mcp/pull/155), [#161](https://github.com/jgraph/drawio-mcp/pull/161)).
- `create_diagram` tells the model when a diagram is still not well-formed XML after the repairs, naming the problem and the line, so it can correct a diagram the viewer can't draw. The converters and the semantic engine write a character XML doesn't allow as a space ([#161](https://github.com/jgraph/drawio-mcp/pull/161)).
- A CSV that starts with a byte order mark (Excel's "CSV UTF-8") keeps its `#` settings, labels and connections ([#159](https://github.com/jgraph/drawio-mcp/pull/159)).
- PlantUML: in a sequence diagram, a circle or cross head next to the edge of the diagram (`A ->o] : m`, `[x<- A`) belongs to the arrow instead of adding a participant ([#163](https://github.com/jgraph/drawio-mcp/pull/163)); in an activity diagram, a stereotype after an action (`:Receive; <<input>>`) is no longer part of its text ([#164](https://github.com/jgraph/drawio-mcp/pull/164)).
- A cell that is its own parent, or closes a ring of parents, moves onto the default layer; `create_diagram` counts ids per page, so each page of a file has its own `0` and `1`; very large diagrams (twenty thousand cells, a CSV of three thousand rows) take about a second ([#162](https://github.com/jgraph/drawio-mcp/pull/162)).
- The MCP Registry entry (`io.draw/mcp`) lists the tool server `@drawio/mcp` 1.15.1.

## @drawio/mcp 1.15.1 (19 December 2026)

- `set_page` refuses content that isn't well-formed XML and leaves the file as it was; the error names the problem and the line. Before, such content was written and the whole `.drawio` file, its other pages included, could no longer be opened ([#157](https://github.com/jgraph/drawio-mcp/pull/157)).
- `list_pages`, `get_page` and `set_page` read page names as draw.io shows them (`R&D`, not `R&amp;D`) and read names and ids in single quotes too. A name is passed as `list_pages` returns it ([#158](https://github.com/jgraph/drawio-mcp/pull/158)).
- Diagram XML is read as an XML parser reads it, as in the MCP App Server 1.14.0; the well-formedness check of `create_drawio_file` and `set_page` also covers XML names, `]]>` in text, `--` in comments, the place of the XML declaration and the characters XML allows ([#155](https://github.com/jgraph/drawio-mcp/pull/155), [#161](https://github.com/jgraph/drawio-mcp/pull/161)).
- A cell that is its own parent, or closes a ring of parents, moves onto the default layer in `open_drawio_xml` and `create_drawio_file`, also with ELK. `search_shapes`, `list_pages`, `get_page` and `set_page` check the types of their arguments, and a `limit` that isn't a positive number takes the default ([#162](https://github.com/jgraph/drawio-mcp/pull/162)).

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
