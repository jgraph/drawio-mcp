import {
  getUiCapability,
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer, CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY } from "@modelcontextprotocol/server";
import { z } from "zod";
import pako from "pako";
import { normalizeDiagramXml, normalizeOptionValue, exploreRequested, absolutizeImageUrls, INVALID_DIAGRAM_XML_MESSAGE } from "./normalize-diagram-xml.js";
import { buildTagMap } from "../../shared/shape-search.js";
import { searchShapesAndIcons, DEFAULT_ICON_SERVICE_URL } from "../../shared/icon-search.js";
import { withElkLayout, isFlowchartSource, mermaidDiagramType } from "../../shared/mermaid-elk.js";
import { normalizeDiagram } from "../../shared/normalize-model.js";
import { addLabelPerimeters, fitEdgeLabels, makeRoomForEdgeLabels } from "../../shared/label-perimeter.js";
import { snapWaypoints } from "../../shared/edge-waypoints.js";
import { createEndRoom, makeRoomForArrows } from "../../shared/edge-end-room.js";
import { repairDiagramXml, leakedArguments } from "../../shared/repair-xml.js";
import { createDiagramShorthand, expandDiagramShorthand } from "../../shared/diagram-shorthand.js";
import { createIconResolver } from "../../shared/icon-resolver.js";
import { ICON_TABLE, ICON_DATA } from "../../shared/icon-table.js";
import { semanticToXml, SUPPORTED_TYPES as SEMANTIC_SUPPORTED_TYPES } from "../../shared/semantic/index.js";
import { describeTool as describeSemanticTool, describeSchema as describeSemanticSchema, DESCRIBED_BY as SEMANTIC_DESCRIBED_BY } from "../../shared/semantic/description.js";
import { readList as readSemanticList, typeName as semanticTypeName, fieldText as semanticFieldText } from "../../shared/semantic/spec.js";
import { convertSource, serverConverts, typeName, FORMATS as CONVERT_FORMATS } from "../../shared/convert/index.js";
import { describeSelection, fitSelection } from "../../shared/selection.js";
import { createRouteChoice } from "../../shared/route-choice.js";
import { createEdgeVersions } from "../../shared/edge-version.js";
import { createKeptRoutes } from "../../shared/kept-routes.js";
import { wellFormedError } from "../../shared/xml-check.js";
import pkg from "../package.json" with { type: "json" };

/**
 * Mermaid defaults version of the diagrams this app creates
 * (drawio-mermaid's mxMermaidToDrawio.DEFAULTS_VERSION): Mermaid 12's layout,
 * theme and look per diagram type, as draw.io gives a new diagram. The
 * preview, the mermaidData of "Open in draw.io" and the #create= links all
 * use it, so a diagram looks the same in the preview and when it is opened
 * or edited in draw.io. Bundles and draw.io builds without defaults versions
 * ignore it (Mermaid 11's defaults).
 */
export const MERMAID_DEFAULTS_VERSION = "12";

/**
 * drawio-plantuml, the PlantUML converter draw.io loads for Arrange > Insert >
 * Advanced > PlantUML (mxPlantUmlToDrawio.parseText), on the CDN the viewer
 * comes from. The viewer loads it only for a PlantUML diagram.
 */
export const PLANTUML_URL = "https://viewer.diagrams.net/js/plantuml/drawio-plantuml.min.js";

/** The draw.io editor the links open, unless DRAWIO_BASE_URL names another. */
export const DEFAULT_DRAWIO_BASE_URL = "https://app.diagrams.net/";

/**
 * The draw.io viewer that Share > Copy link opens, as draw.io's own links do
 * (DRAWIO_LIGHTBOX_URL), unless DRAWIO_BASE_URL names a draw.io.
 */
export const DEFAULT_DRAWIO_VIEWER_URL = "https://viewer.diagrams.net/";

// DRAWIO_BASE_URL, or the given default, as a URL without its hash. Anything
// but an http(s) URL throws, so a typo fails at startup rather than in every
// link.
function parseDrawioBaseUrl(drawioBaseUrl, defaultUrl)
{
  var url;

  try
  {
    url = new URL(drawioBaseUrl || defaultUrl);
  }
  catch (e)
  {
    url = null;
  }

  if (url == null || (url.protocol !== "https:" && url.protocol !== "http:"))
  {
    throw new Error("DRAWIO_BASE_URL is not an http(s) URL: " + drawioBaseUrl);
  }

  url.hash = "";

  return url;
}

/**
 * The editor link up to its hash, for "Open in draw.io" and the link for
 * clients without an MCP Apps UI: the base URL with pv=0&grid=0 added to its
 * query. A self-hosted draw.io is set with DRAWIO_BASE_URL, as in the tool
 * server; only the links change, the viewer, shape images and libraries still
 * load from diagrams.net, so the inline preview needs no sign-in to that
 * draw.io. Anything but an http(s) URL throws, so a typo fails at startup
 * rather than in every link.
 *
 * @param {string} [drawioBaseUrl] - DRAWIO_BASE_URL (default app.diagrams.net).
 * @returns {string}
 */
export function editorLinkBase(drawioBaseUrl)
{
  var url = parseDrawioBaseUrl(drawioBaseUrl, DEFAULT_DRAWIO_BASE_URL);
  url.search = (url.search ? url.search + "&" : "?") + "pv=0&grid=0";

  return url.href;
}

/**
 * The link of Share > Copy link up to its hash: draw.io's viewer in lightbox
 * mode, with the parameters of draw.io's own link (File > Publish > Link,
 * EditorUi.createLink: the new Lightbox with viewer-ui=modern, an Edit button
 * that opens the editor in a new tab, the layers and the page navigation),
 * and dark=auto, so the viewer follows the reader's light or dark system
 * theme (EditorUi.isAutoDarkMode). A self-hosted draw.io (DRAWIO_BASE_URL)
 * shows the link itself, as draw.io does with lightbox=1; else it opens on
 * viewer.diagrams.net. The diagram follows after the # (#R), so it reaches
 * no server. The link is for others, so a user name and password in
 * DRAWIO_BASE_URL are left out of it: the reader signs in to that draw.io
 * as they do.
 *
 * @param {string} [drawioBaseUrl] - DRAWIO_BASE_URL (default viewer.diagrams.net).
 * @returns {string}
 */
export function viewerLinkBase(drawioBaseUrl)
{
  var url = parseDrawioBaseUrl(drawioBaseUrl, DEFAULT_DRAWIO_VIEWER_URL);
  url.username = "";
  url.password = "";
  url.search = (url.search ? url.search + "&" : "?") +
    "lightbox=1&viewer-ui=modern&edit=_blank&layers=1&nav=1&dark=auto";

  return url.href;
}

/**
 * Build the self-contained HTML string that renders diagrams.
 * The MCP Apps App class and pako deflate are inlined. The draw.io viewer,
 * drawio-elk, drawio-mermaid, and libavoid (pure-JS router bundle + routing
 * core from js/libavoid-js/) load from the viewer.diagrams.net CDN
 * by default — cached cross-session and kept in version-sync with each
 * draw.io release. Pass viewerJs/elkJs/mermaidJs/libavoidJs to inline a
 * local build instead (for dev — see VIEWER_PATH/ELK_PATH/MERMAID_PATH in
 * index.js).
 *
 * @param {string} appWithDepsJs - The processed MCP Apps SDK bundle (exports stripped, App alias added).
 * @param {string} pakoDeflateJs - The pako deflate browser bundle.
 * @param {string} [mermaidJs] - If provided, inlines this drawio-mermaid bundle instead of loading it from CDN. Exposes `mxMermaidToDrawio.parseText(text, config)`; reads `globalThis.ELK` on init (loaded before it either way).
 * @param {object} [options] - Optional configuration.
 * @param {string} [options.viewerJs] - If provided, inlines this JS instead of loading viewer-static.min.js from CDN.
 * @param {string} [options.plantumlJs] - If provided, inlines this drawio-plantuml bundle (`mxPlantUmlToDrawio.parseText(text, config)`) instead of loading it from PLANTUML_URL when a PlantUML diagram comes in.
 * @param {string} [options.elkJs] - If provided, inlines this drawio-elk bundle instead of loading it from CDN. Defines `var ELK` (engine) plus `ElkLayout`/`ElkAdapter`/`ElkApplier` (the mxGraph bridge + postLayout facade), consumed by drawio-mermaid and the postLayout pass. Loaded before mermaid.
 * @param {string} [options.libavoidJs] - If provided, inlines this libavoid-js bundle (the drawio-dev js/libavoid-js/libavoid.min.js pure-JS build, used as-is — a self-contained classic script that publishes `globalThis.Avoid` and parks `window.__libavoidReady` synchronously) with libavoid-routing.js (defines `globalThis.AvoidRouting`) appended, instead of loading the libavoid block from the CDN. Powers the `routing: "libavoid"` edge-routing pass.
 * @param {string[]} [options.libavoidUrls] - The two libavoid script URLs in load order (pure-JS router bundle, routing core), typically ETag-versioned (libavoid-versions.js) so a draw.io release busts the browser cache immediately. Defaults to the plain CDN URLs; ignored when libavoidJs inlines a local build.
 * @param {string} [options.buildId] - Build identifier (git SHA + timestamp). Exposed as window.__DRAWIO_BUILD in the iframe.
 * @param {string} [options.drawioBaseUrl] - The draw.io editor "Open in draw.io" opens (DRAWIO_BASE_URL, see editorLinkBase). Exposed as window.__DRAWIO_EDITOR_URL in the iframe, and the viewer of Share > Copy link (viewerLinkBase) as window.__DRAWIO_VIEWER_URL; pass the same value to createServer.
 * @param {string} [options.semanticJs] - The semantic engine as a classic script (bundleSemanticEngine in src/semantic-bundle.js), inlined so the viewer lays out a create_semantic_diagram description while it streams, and previews Mermaid, PlantUML and CSV with the server's conversion (shared/convert). Pass it when that tool is offered or a format is converted; without it the diagram shows when the result arrives.
 * @param {string[]} [options.convertFormats] - The formats create_diagram converts on the server (resolveConvertFormats); pass the same list to createServer. The viewer previews them with the same conversion.
 * @returns {string} Self-contained HTML string.
 */
export function buildHtml(appWithDepsJs, pakoDeflateJs, mermaidJs, options)
{
  var viewerJs = (options && options.viewerJs) || null;
  var elkJs = (options && options.elkJs) || null;
  var libavoidJs = (options && options.libavoidJs) || null;
  // drawio-plantuml inlined (PLANTUML_PATH, dev); loaded on demand otherwise
  var plantumlJs = (options && options.plantumlJs) || null;
  // The semantic engine as a classic script (src/semantic-bundle.js), only
  // when create_semantic_diagram is offered: the preview while a
  // description streams in.
  var semanticJs = (options && options.semanticJs) || null;
  // The formats the server converts (shared/convert): the viewer previews
  // them with the same conversion, from the engine script above.
  var convertFormats = (options && options.convertFormats) || CONVERT_FORMATS;
  var buildId = (options && options.buildId) || "unknown";
  // The URL comes from the environment: never let it close the script element
  var editorUrlJs = JSON.stringify(editorLinkBase(options && options.drawioBaseUrl)).replace(/</g, "\\u003C");
  var viewerUrlJs = JSON.stringify(viewerLinkBase(options && options.drawioBaseUrl)).replace(/</g, "\\u003C");

  // libavoid-js (obstacle-avoiding orthogonal edge router). libavoid.min.js
  // is the pure-JS Emscripten build from drawio-dev js/libavoid-js/ — a
  // self-contained classic script (no WASM, no fetch) that publishes
  // globalThis.Avoid and parks window.__libavoidReady (an already-resolved
  // promise: the Avoid namespace, or null when init failed) synchronously on
  // execution. The routing pass awaits __libavoidReady on demand; failures
  // degrade gracefully — applyRouting just skips and the diagram renders
  // unrouted.
  //
  // ETag-versioned URLs from the Node server (options.libavoidUrls, see
  // libavoid-versions.js) bust the CDN's 30-day browser cache exactly when a
  // draw.io release changes a file. The plain-URL default below applies only
  // when the option is omitted — the Worker build (build-html.js) and tests;
  // the Node server always passes the option (a failed version check
  // surfaces as plain URLs from libavoid-versions.js, not from this array).
  // Fixed order: pure-JS router bundle -> routing core.
  var libavoidSrcs = (options && options.libavoidUrls) || [
    'https://viewer.diagrams.net/js/libavoid-js/libavoid.min.js',
    'https://viewer.diagrams.net/js/libavoid-js/libavoid-routing.js'
  ];

  var libavoidBlock = libavoidJs
    ? '<!-- libavoid-js (inlined local build: pure-JS router bundle + routing core). Publishes\n' +
      '         globalThis.Avoid and parks window.__libavoidReady synchronously. Powers the\n' +
      '         routing:"libavoid" pass. -->\n' +
      '    <script>' + libavoidJs + '</script>'
    : '<!-- libavoid-js (pure-JS edge router bundle) + shared routing core from the viewer.diagrams.net\n' +
      '         CDN, like drawio-elk/drawio-mermaid: cached cross-session, version-synced with each\n' +
      '         draw.io release, and byte-identical to what the draw.io editor bundles. The bundle\n' +
      '         publishes globalThis.Avoid and parks window.__libavoidReady synchronously — no WASM,\n' +
      '         no fetch, so the sandbox CSP is satisfied by plain script-src. -->\n' +
      libavoidSrcs.map(function(u)
      {
        return '    <script src="' + u + '"></script>';
      }).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1, user-scalable=no" />
    <title>draw.io Diagram</title>
    <link rel="icon" href="https://app.diagrams.net/favicon.png" type="image/png" />
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }

      html {
        color-scheme: light dark;
        overflow: hidden;
      }

      :root {
        /* Card background + border (subtle on either theme). The
           values are picked to feel like a quiet "page within the
           page", not to compete with the chat surface. */
        --viewer-card-bg: #f8f8f7;
        --viewer-card-border: rgba(0, 0, 0, 0.08);
        --viewer-card-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
        --viewer-btn-fg: #1a1a1a;
        --viewer-btn-border: rgba(0, 0, 0, 0.14);
        --viewer-btn-bg-hover: rgba(0, 0, 0, 0.06);
        --viewer-notice-fg: #b45309;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --viewer-card-bg: #1f1f1f;
          --viewer-card-border: rgba(255, 255, 255, 0.08);
          --viewer-card-shadow: none;
          /* Toolbar text/border in dark mode — the host doesn't always
             set --color-text-primary, so the previous fallback (#1a1a1a
             on a dark page) made the buttons nearly invisible. */
          --viewer-btn-fg: #e6e6e6;
          --viewer-btn-border: rgba(255, 255, 255, 0.18);
          --viewer-btn-bg-hover: rgba(255, 255, 255, 0.08);
          --viewer-notice-fg: #fbbf24;
        }
      }
      body {
        font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
        overflow: hidden;
        /* Small page margin so the card has breathing room from the
           iframe edge. notifySize() reports document.documentElement
           scrollHeight which includes this padding, so the iframe
           grows to match. */
        padding: 8px;
      }

      #loading {
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
        font-size: 14px;
        color: var(--color-text-secondary, #666);
      }

      .spinner {
        width: 20px; height: 20px;
        border: 2px solid var(--color-border, #e0e0e0);
        border-top-color: var(--color-text-primary, #1a1a1a);
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
        margin-right: 8px;
      }
      @keyframes spin { to { transform: rotate(360deg); } }

      #diagram-container {
        display: none;
        min-width: 200px;
        max-width: 100%;
        overflow: hidden;
        /* Rounded card around the diagram. The visible chat-page
           background shows in body padding outside this rectangle. */
        background: var(--viewer-card-bg);
        border: 1px solid var(--viewer-card-border);
        border-radius: 12px;
        box-shadow: var(--viewer-card-shadow);
      }
      #diagram-container.streaming {
        min-height: 320px;
        /* Cap in inline mode only. The script sets --inline-max-h on
           the root to its inline cap (up to 720 px, see inlineHeightCap),
           so this agrees with the fit math. Fullscreen overrides this
           below. The toolbar Expand button sets --inline-max-h to 1000 px
           via body.expanded. */
        max-height: var(--inline-max-h, 480px);
        position: relative;
      }
      body.expanded {
        --inline-max-h: 1000px;
      }
      /* The diagram continues below the visible area (the readable top
         view of a tall diagram): fade the bottom edge into the card. */
      #diagram-container.streaming.more-below::after {
        content: "";
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        height: 48px;
        pointer-events: none;
        border-radius: 0 0 12px 12px;
        background: linear-gradient(to bottom, transparent, var(--viewer-card-bg));
      }
      /* In fullscreen, the iframe IS the viewport (with body padding
         reserved for the prompt overlay), so let the streaming card
         fill all the available height instead of the inline cap. */
      body.fullscreen #diagram-container.streaming {
        max-height: none;
      }
      /* Expand and fullscreen are mutually exclusive — fullscreen
         already gives full vertical real estate, so hide expand there. */
      body.fullscreen #expand-btn {
        display: none !important;
      }
      /* In fullscreen we want the diagram surface to go edge-to-edge:
         no card inset, no border, no rounded corners. Otherwise dragging
         past the container boundary clips against the visible card edge
         with a strip of body background showing around it. */
      body.fullscreen {
        padding: 0;
      }
      body.fullscreen #diagram-container {
        border: none;
        border-radius: 0;
        box-shadow: none;
      }
      #diagram-container.streaming > div {
        width: 100% !important;
        height: 100% !important;
        overflow: hidden !important;
      }
      /* Custom viewer mode: mouse-drag pans, wheel + ctrl-wheel zooms.
         Touch: 1-finger pan in fullscreen, 2-finger pinch+pan in either
         mode. touch-action: pan-y in inline lets a 1-finger swipe reach
         the chat scroller while telling the browser it cannot claim
         pinch for page zoom — without this, iOS WebKit intercepts the
         second touchpoint mid-gesture and fires touchcancel on us.
         user-select disabled so a pan-drag doesn't leave a text-
         selection trail behind. */
      #diagram-container.custom-viewer {
        cursor: grab;
        user-select: none;
        -webkit-user-select: none;
        touch-action: pan-y;
      }
      body.fullscreen #diagram-container.custom-viewer {
        touch-action: none;
      }
      #diagram-container.custom-viewer.dragging { cursor: grabbing; }
      /* How many cells the user has selected, and that the chat sees them
         (updateSelectionBadge). Its own presses stop there, so a click on
         it neither marks nor clears, and its tooltip shows. */
      #diagram-container .selection-badge {
        display: block;
        position: absolute;
        top: 8px;
        left: 8px;
        z-index: 2;
        padding: 2px 8px;
        border-radius: 10px;
        font: 12px/18px system-ui, -apple-system, "Segoe UI", sans-serif;
        white-space: nowrap;
        color: #ffffff;
        background: #0086cc;
        cursor: default;
      }
      /* Where the host takes messages from the app, the badge is a button
         that opens questions about the selection (toggleSelectionSuggestions),
         with an arrow that says so */
      #diagram-container .selection-badge.asks {
        cursor: pointer;
      }
      #diagram-container .selection-badge.asks::after {
        content: "";
        display: inline-block;
        width: 5px;
        height: 5px;
        margin: 0 1px 3px 7px;
        border: solid currentColor;
        border-width: 0 1.5px 1.5px 0;
        transform: rotate(45deg);
      }
      #diagram-container .selection-badge.asks:hover,
      #diagram-container .selection-badge.asks[aria-expanded="true"] {
        background: #006da6;
      }
      #diagram-container .selection-badge.asks:focus-visible {
        outline: 2px solid #0086cc;
        outline-offset: 2px;
      }
      #diagram-container.custom-viewer.select-tool {
        cursor: default;
      }
      /* A pen over the diagram with the cursor tool draws a band in any
         direction, inline too, where a finger's swipe scrolls the chat */
      #diagram-container.custom-viewer.select-tool.pen-near {
        touch-action: none;
      }
      /* The rubberband of the cursor tool */
      #diagram-container .rubberband {
        display: block;
        position: absolute;
        z-index: 2;
        border: 1px dashed #0086cc;
        background: rgba(0, 134, 204, 0.08);
        pointer-events: none;
      }
      #diagram-container .rubberband[hidden] {
        display: none;
      }
      /* When the user pans or zooms past the original SVG bbox, the
         CSS transform paints content outside the SVG's intrinsic box
         and outside the .mxgraph wrappers — the default overflow:hidden
         on those wrappers (set above to suppress horizontal scrollbars
         on oversized SVGs) clips the visible result and gives the
         truncated cell labels visible on mobile pan. Same trick as
         .morph-active: loosen overflow everywhere inside, but keep
         #diagram-container itself clipping so spillover doesn't bleed
         past the card edge. */
      #diagram-container.custom-viewer * {
        overflow: visible !important;
        max-width: none !important;
      }
      /* GraphViewer sets inline width on its wrappers based on the
         diagram's natural width, which can exceed the iframe width and
         create a horizontal scrollbar between the SVG and the toolbar.
         !important + descendant rules force everything to fit. */
      #diagram-container .mxgraph,
      #diagram-container .mxgraph > div,
      #diagram-container .mxgraph > div > div {
        max-width: 100% !important;
        overflow: hidden !important;
      }
      #diagram-container .mxgraph {
        width: 100% !important;
        color-scheme: light dark !important;
      }
      #diagram-container .mxgraph > svg,
      #diagram-container .mxgraph svg {
        max-width: 100% !important;
        height: auto;
      }
      /* During a layout-change mxMorphing, cells animate from old to
         new positions. The SVG element + its wrappers were sized for
         the OLD bbox, so cells passing through positions outside that
         box get clipped until the post-morph sizeDidChange/camera fit
         catches up. Blanket-override overflow + max-width on every
         descendant of #diagram-container so we don't miss a wrapper
         level — the outer #diagram-container itself keeps its
         overflow: hidden so spillover is still clipped to the card
         edge. */
      #diagram-container.morph-active * {
        overflow: visible !important;
        max-width: none !important;
      }

      /* The toolbar is a row of groups (.group): the tools, zoom, open and
         share, layout, fullscreen and expand, help. Each group is a
         pill, a rounded frame around its buttons, and a small gap sets the
         pills apart; a group with no button shown is left out (.empty,
         updateToolbarGroups). The pills are 34 px tall, so the toolbar's
         padding is 6 px where the 30 px buttons had 8. */
      #toolbar {
        display: none;
        align-items: center;
        padding: 6px 8px;
        gap: 6px;
        opacity: 0;
        transform: translateY(8px);
        transition: opacity 0.28s ease-out, transform 0.28s ease-out;
      }
      #toolbar.shown {
        opacity: 1;
        transform: translateY(0);
      }
      #toolbar .group {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: 2px;
        flex-shrink: 0;
        border: 1px solid var(--color-border, var(--viewer-btn-border));
        border-radius: 8px;
      }
      /* The groups with labels give way first, as their buttons do */
      #toolbar #file-group,
      #toolbar #layout-group {
        flex-shrink: 1;
        min-width: 0;
      }
      #toolbar .group.empty {
        display: none;
      }
      /* The tools of the finished diagram (showViewerTools): the hand pans,
         the cursor marks; the one in use is filled. */
      #toolbar #tool-group button[aria-pressed="true"],
      #toolbar #tool-group button[aria-pressed="true"]:hover {
        color: #ffffff;
        background: #0086cc;
      }
      /* The buttons have no frame of their own: their pill is the frame */
      #toolbar button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        padding: 0 10px;
        height: 28px;
        font-size: 12px;
        font-family: inherit;
        color: var(--color-text-primary, var(--viewer-btn-fg));
        border: 0;
        border-radius: 6px;
        background: transparent;
        cursor: pointer;
        white-space: nowrap;
        min-width: 0;
        transition: background 0.15s ease, color 0.15s ease,
                    transform 0.08s ease;
      }
      /* A label never wraps: squeezed, it ends in an ellipsis until
         fitToolbarLabels hides it. */
      #toolbar button span {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      /* No room for the button labels (fitToolbarLabels): icons only, square
         like the other buttons. Title and aria-label still name them. */
      #toolbar.compact button span {
        display: none;
      }
      #toolbar.compact button {
        width: 28px;
        padding: 0;
        flex-shrink: 0;
      }
      /* Narrower than the icons (about 420 px with every button shown): a
         second row instead of cutting off the last buttons. fitToolbarLabels
         measures without the class, so labels go before anything wraps. */
      #toolbar.compact {
        flex-wrap: wrap;
      }
      #toolbar button:hover {
        background: var(--color-bg-hover, var(--viewer-btn-bg-hover));
      }
      #toolbar button:active { transform: translateY(1px); }
      #toolbar button.icon-only {
        width: 28px;
        padding: 0;
        flex-shrink: 0;
      }
      #toolbar svg {
        width: 16px;
        height: 16px;
        stroke: currentColor;
        stroke-width: 2;
        stroke-linecap: round;
        stroke-linejoin: round;
        fill: none;
        flex-shrink: 0;
      }
      /* Shown only when the layout check found something (updateFixLayoutChip) */
      #toolbar #fix-layout-btn svg {
        color: var(--viewer-notice-fg);
      }
      #toolbar #fix-layout-btn:disabled {
        opacity: 0.6;
        cursor: default;
      }
      /* Tight toolbar: the chip's label goes first, before "Open in draw.io"
         and "Share" lose theirs (fitToolbarLabels) */
      #toolbar.chip-compact #fix-layout-btn span {
        display: none;
      }
      #toolbar.chip-compact #fix-layout-btn {
        width: 28px;
        padding: 0;
        flex-shrink: 0;
      }
      /* Icons only: a narrower gap between the pills, so that one row
         holds them a little longer. */
      #toolbar.compact {
        gap: 4px;
      }
      #toolbar.compact .group,
      #toolbar.compact #file-group,
      #toolbar.compact #layout-group {
        flex-shrink: 0;
      }
      /* While cells are marked, Share takes only them (updateExportButtons):
         its icon and label turn the blue of the badge and the arrow tool,
         and its tooltip says so. */
      #toolbar #share-btn.for-selection {
        color: #0086cc;
      }
      @media (prefers-color-scheme: dark) {
        #toolbar #share-btn.for-selection {
          color: #4db8ff;
        }
      }
      #toolbar-menu {
        display: none;
        position: fixed;
        z-index: 10;
        min-width: 140px;
        padding: 4px;
        font-size: 12px;
        color: var(--color-text-primary, var(--viewer-btn-fg));
        background: var(--viewer-card-bg);
        border: 1px solid var(--color-border, var(--viewer-btn-border));
        border-radius: 8px;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.16);
      }
      #toolbar-menu.shown {
        display: block;
      }
      /* Where the host refused to open a link (showOpenFallback): the link
         to copy, above the button, in the colors of the toolbar's menus. */
      #open-fallback {
        display: none;
        position: fixed;
        z-index: 15;
        box-sizing: border-box;
        width: min(360px, calc(100vw - 8px));
        padding: 8px;
        font: 12px/16px system-ui, -apple-system, "Segoe UI", sans-serif;
        color: var(--color-text-primary, var(--viewer-btn-fg));
        background: var(--viewer-card-bg);
        border: 1px solid var(--color-border, var(--viewer-btn-border));
        border-radius: 8px;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.16);
      }
      #open-fallback.shown {
        display: block;
      }
      #open-fallback .open-fallback-head {
        display: flex;
        align-items: flex-start;
        gap: 8px;
      }
      #open-fallback-msg {
        flex: 1;
      }
      #open-fallback-url {
        display: block;
        box-sizing: border-box;
        width: 100%;
        margin: 6px 0;
        padding: 4px 6px;
        font: 12px/16px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        color: inherit;
        background: transparent;
        border: 1px solid var(--color-border, var(--viewer-btn-border));
        border-radius: 6px;
        text-overflow: ellipsis;
      }
      #open-fallback .open-fallback-actions {
        display: flex;
        gap: 6px;
        justify-content: flex-end;
      }
      #open-fallback button {
        height: 26px;
        padding: 0 10px;
        font: inherit;
        color: inherit;
        background: transparent;
        border: 1px solid var(--color-border, var(--viewer-btn-border));
        border-radius: 6px;
        cursor: pointer;
      }
      #open-fallback button:hover {
        background: var(--viewer-btn-bg-hover);
      }
      #open-fallback #open-fallback-close {
        flex: none;
        width: 22px;
        height: 22px;
        padding: 0;
        font-size: 16px;
        line-height: 1;
        border-color: transparent;
      }
      /* The tooltips of the toolbar's buttons and of the selection badge,
         drawn in the page (showViewerTip): above the button, as the frame
         ends below the toolbar, and below the badge. Dark on a light page,
         light on a dark one. */
      #viewer-tip {
        position: fixed;
        left: 0;
        top: 0;
        z-index: 20;
        max-width: min(300px, calc(100vw - 12px));
        padding: 5px 8px;
        border-radius: 6px;
        font: 12px/16px system-ui, -apple-system, "Segoe UI", sans-serif;
        white-space: pre-line;
        overflow-wrap: break-word;
        color: #ffffff;
        background: #1f1f1f;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
        pointer-events: none;
        visibility: hidden;
        opacity: 0;
        transition: opacity 0.1s ease;
      }
      #viewer-tip.shown {
        visibility: visible;
        opacity: 1;
      }
      @media (prefers-color-scheme: dark) {
        #viewer-tip {
          color: #1a1a1a;
          background: #e6e6e6;
        }
      }
      #toolbar-menu button {
        display: block;
        width: 100%;
        padding: 6px 10px;
        font: inherit;
        color: inherit;
        text-align: left;
        white-space: nowrap;
        border: 0;
        border-radius: 4px;
        background: transparent;
        cursor: pointer;
      }
      #toolbar-menu button:hover,
      #toolbar-menu button:focus-visible {
        background: var(--color-bg-hover, var(--viewer-btn-bg-hover));
        outline: none;
      }
      /* The default entry: what a click on the button does */
      #toolbar-menu button.default {
        font-weight: 600;
      }
      /* The lines of the help button's menu (viewerDiagLines) */
      #toolbar-menu .menu-info {
        max-width: 280px;
        padding: 2px 10px;
        font-size: 11px;
        line-height: 15px;
        color: var(--color-text-secondary, var(--viewer-btn-fg));
        overflow-wrap: anywhere;
      }
      #toolbar-menu .separator {
        height: 1px;
        margin: 4px 6px;
        background: var(--color-border, var(--viewer-btn-border));
      }
      /* The Share menu (shareMenuEntries), grouped as draw.io's Share menu:
         a caption over each group, each entry with a glyph and a second
         line, its hint. Where the room above its button is lower than the
         menu, the hints go (no-hints), and a menu still too high scrolls
         (openToolbarMenu sets its max-height). */
      #toolbar-menu.share {
        width: max-content;
        max-width: min(300px, calc(100vw - 8px));
        overflow-y: auto;
      }
      #toolbar-menu .menu-group + .menu-group {
        margin-top: 4px;
        padding-top: 2px;
        border-top: 1px solid var(--color-border, var(--viewer-btn-border));
      }
      #toolbar-menu .menu-caption {
        padding: 6px 10px 3px;
        font-size: 10px;
        font-weight: 600;
        line-height: 12px;
        letter-spacing: 0.05em;
        text-transform: uppercase;
        color: var(--color-text-secondary, var(--viewer-btn-fg));
        opacity: 0.75;
      }
      #toolbar-menu button.with-glyph {
        display: grid;
        grid-template-columns: 18px minmax(0, 1fr);
        column-gap: 10px;
        align-items: center;
        padding: 5px 10px;
        line-height: 16px;
      }
      #toolbar-menu .menu-glyph {
        grid-row: 1 / span 2;
        width: 18px;
        height: 18px;
      }
      #toolbar-menu .menu-glyph svg {
        display: block;
        width: 18px;
        height: 18px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.8;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
      #toolbar-menu .menu-hint {
        font-size: 11px;
        line-height: 14px;
        white-space: normal;
        color: var(--color-text-secondary, var(--viewer-btn-fg));
        opacity: 0.75;
      }
      /* Too little room above the button: the hints go but the reason of an
         entry that can't run. Hidden, a hint stays the entry's description
         (aria-describedby) for a screen reader. */
      #toolbar-menu.no-hints button:not([aria-disabled="true"]) .menu-hint {
        display: none;
      }
      /* An entry that can't run now (a link too long, no connection to
         explore): it stays in the menu and its hint says why. It keeps the
         focus, so the keyboard reaches the hint too. */
      #toolbar-menu button[aria-disabled="true"] {
        cursor: default;
      }
      #toolbar-menu button[aria-disabled="true"] .menu-glyph,
      #toolbar-menu button[aria-disabled="true"] .menu-label {
        opacity: 0.45;
      }
      #toolbar-menu button[aria-disabled="true"]:hover {
        background: transparent;
      }
      #toolbar-menu button[aria-disabled="true"]:focus-visible {
        background: var(--color-bg-hover, var(--viewer-btn-bg-hover));
      }
      @media (pointer: coarse) {
        #toolbar-menu.share button {
          min-height: 44px;
        }
      }
      /* The questions about the selection, under the badge: a long label
         wraps, and each is tall enough for a finger */
      #toolbar-menu.suggestions {
        max-width: min(340px, calc(100vw - 8px));
      }
      #toolbar-menu.suggestions button {
        min-height: 32px;
        padding: 7px 10px;
        font-size: 13px;
        line-height: 18px;
        white-space: normal;
        overflow-wrap: anywhere;
      }
      @media (pointer: coarse) {
        #toolbar-menu.suggestions button {
          min-height: 40px;
        }
      }

      #error {
        display: none;
        padding: 16px; margin: 16px;
        border: 1px solid #e74c3c;
        border-radius: 8px;
        background: #fdf0ef;
        color: #c0392b;
        font-size: 13px;
      }

      /* not a failure: what happens instead (a description too large) */
      #error.notice {
        border-color: var(--color-border, var(--viewer-btn-border));
        background: transparent;
        color: inherit;
      }

      #mermaid-preview {
        display: none;
        padding: 16px;
        font-family: 'SF Mono', 'Menlo', 'Monaco', 'Consolas', monospace;
        font-size: 13px;
        line-height: 1.5;
        white-space: pre-wrap;
        word-break: break-word;
        overflow-y: auto;
        max-height: 500px;
        background: var(--color-bg-secondary, #f5f5f5);
        border-radius: 8px;
        margin: 8px;
        color: var(--color-text-primary, #1a1a1a);
      }
    </style>
    <script>
      window.__DRAWIO_BUILD = ${JSON.stringify(buildId)};
      window.__DRAWIO_EDITOR_URL = ${editorUrlJs};
      window.__DRAWIO_VIEWER_URL = ${viewerUrlJs};
      // The last error in this frame, from the first script on, for the help
      // button (viewerDiagLines): a failure nobody sees shows there
      window.__DRAWIO_LAST_ERROR = null;
      window.addEventListener('error', function(e)
      {
        window.__DRAWIO_LAST_ERROR = { message: String(e.message || 'error') +
          ((e.lineno) ? ' (line ' + e.lineno + ')' : ''), at: Date.now() };
      });
      window.addEventListener('unhandledrejection', function(e)
      {
        var reason = e.reason;
        window.__DRAWIO_LAST_ERROR = { message: 'unhandled rejection: ' +
          String((reason != null && reason.message) ? reason.message : reason), at: Date.now() };
      });
    </script>
  </head>
  <body>
    <div id="loading"><div class="spinner"></div>Creating diagram...</div>
    <div id="error"></div>
    <pre id="mermaid-preview"></pre>
    <div id="diagram-container"></div>
    <div id="toolbar">
      <div id="tool-group" class="group" role="group" aria-label="Tools" style="display:none">
        <button type="button" id="hand-tool-btn" class="icon-only" aria-pressed="true" title="Hand: drag to move the diagram" aria-label="Hand tool">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 11V6a2 2 0 0 0-4 0"/><path d="M14 10V4a2 2 0 0 0-4 0v2"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-6-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>
        </button>
        <button type="button" id="select-tool-btn" class="icon-only" aria-pressed="false" title="Select: click shapes to mark them for the chat, drag to mark an area" aria-label="Select tool">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3l14 7.5-6.2 1.7L9.5 18z"/></svg>
        </button>
      </div>
      <div id="zoom-group" class="group">
        <button id="zoom-out-btn" class="icon-only" style="display:none" title="Zoom out" aria-label="Zoom out">
          <svg viewBox="0 0 24 24" aria-hidden="true"><line x1="6" y1="12" x2="18" y2="12"/></svg>
        </button>
        <button id="zoom-in-btn" class="icon-only" style="display:none" title="Zoom in" aria-label="Zoom in">
          <svg viewBox="0 0 24 24" aria-hidden="true"><line x1="12" y1="6" x2="12" y2="18"/><line x1="6" y1="12" x2="18" y2="12"/></svg>
        </button>
        <button id="zoom-fit-btn" class="icon-only" style="display:none" title="Zoom in from the top" aria-label="Zoom in from the top">
          <svg id="zoom-fit-icon-zoomin" viewBox="0 0 24 24" aria-hidden="true"><text x="12" y="17" text-anchor="middle" font-family="-apple-system,system-ui,Segoe UI,sans-serif" font-size="13" font-weight="700" fill="currentColor" stroke="none">1:1</text></svg>
          <svg id="zoom-fit-icon-fit" viewBox="0 0 24 24" aria-hidden="true" style="display:none"><polyline points="4 8 4 4 8 4"/><polyline points="16 4 20 4 20 8"/><polyline points="4 16 4 20 8 20"/><polyline points="16 20 20 20 20 16"/><rect x="8" y="9" width="8" height="6" rx="1"/></svg>
        </button>
      </div>
      <div id="file-group" class="group">
        <button id="open-drawio" title="Open this diagram in draw.io to edit" aria-label="Open in draw.io">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6"/><path d="M10 14L20 4"/><path d="M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6"/></svg>
          <span>Open in draw.io</span>
        </button>
        <button id="share-btn" title="Share, copy or export the diagram" aria-label="Share" aria-haspopup="menu" aria-expanded="false">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14.5v-11M8.5 7 12 3.5 15.5 7"/><path d="M9 10H7a1.5 1.5 0 0 0-1.5 1.5V19A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5v-7.5A1.5 1.5 0 0 0 17 10h-2"/></svg>
          <span id="share-label">Share</span>
        </button>
      </div>
      <div id="layout-group" class="group">
        <button id="layout-btn" class="icon-only" style="display:none" title="Layout: as authored" aria-label="Cycle layout">
          <svg id="layout-icon-none" viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3" y="3" width="6" height="4" rx="1"/>
            <rect x="13" y="6" width="6" height="4" rx="1"/>
            <rect x="5" y="13" width="6" height="4" rx="1"/>
            <rect x="15" y="16" width="5" height="4" rx="1"/>
          </svg>
          <svg id="layout-icon-horizontal" viewBox="0 0 24 24" aria-hidden="true" style="display:none">
            <rect x="2" y="9" width="5" height="6" rx="1"/>
            <rect x="9.5" y="9" width="5" height="6" rx="1"/>
            <rect x="17" y="9" width="5" height="6" rx="1"/>
            <line x1="7" y1="12" x2="9.5" y2="12"/>
            <line x1="14.5" y1="12" x2="17" y2="12"/>
          </svg>
          <svg id="layout-icon-vertical" viewBox="0 0 24 24" aria-hidden="true" style="display:none">
            <rect x="9" y="2" width="6" height="5" rx="1"/>
            <rect x="9" y="9.5" width="6" height="5" rx="1"/>
            <rect x="9" y="17" width="6" height="5" rx="1"/>
            <line x1="12" y1="7" x2="12" y2="9.5"/>
            <line x1="12" y1="14.5" x2="12" y2="17"/>
          </svg>
        </button>
        <button id="fix-layout-btn" style="display:none" title="Fix layout issues" aria-label="Fix layout issues">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.3 3.9 2.4 17.6A2 2 0 0 0 4.1 20.6h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><line x1="12" y1="9.5" x2="12" y2="13.5"/><circle cx="12" cy="17" r="0.5" fill="currentColor"/></svg>
          <span id="fix-layout-label">Fix layout</span>
        </button>
      </div>
      <div id="view-group" class="group">
        <button id="fullscreen-btn" class="icon-only" title="Toggle fullscreen" aria-label="Toggle fullscreen">
          <svg id="fs-icon-enter" viewBox="0 -960 960 960" aria-hidden="true"><path fill="currentColor" stroke="none" d="M120-120v-320h80v184l504-504H520v-80h320v320h-80v-184L256-200h184v80H120Z"/></svg>
          <svg id="fs-icon-exit" viewBox="0 -960 960 960" aria-hidden="true" style="display:none"><path fill="currentColor" stroke="none" d="m136-80-56-56 264-264H160v-80h320v320h-80v-184L136-80Zm344-400v-320h80v184l264-264 56 56-264 264h184v80H480Z"/></svg>
        </button>
        <button id="expand-btn" class="icon-only" style="display:none" title="Expand vertically" aria-label="Expand vertically">
          <svg id="expand-icon-expand" viewBox="0 -960 960 960" aria-hidden="true"><path fill="currentColor" stroke="none" d="M440-520v-208l-64 64-56-56 160-160 160 160-56 56-64-62v206h-80ZM440-440v208l-64-64-56 56 160 160 160-160-56-56-64 62v-206h-80Z"/></svg>
          <svg id="expand-icon-collapse" viewBox="0 -960 960 960" aria-hidden="true" style="display:none"><path fill="currentColor" stroke="none" d="M440-880v208l-64-64-56 56 160 160 160-160-56-56-64 62v-206h-80ZM440-80v-208l-64 64-56-56 160-160 160 160-56 56-64-62v206h-80Z"/></svg>
        </button>
      </div>
      <div id="help-group" class="group">
        <button id="help-btn" class="icon-only" title="Viewer help" aria-label="Viewer help">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 1.1-1 1.7v.5"/><circle cx="12" cy="17" r="0.5" fill="currentColor"/></svg>
        </button>
      </div>
    </div>
    <div id="toolbar-menu" role="menu"></div>
    <div id="viewer-tip" role="tooltip"></div>
    <div id="open-fallback">
      <div class="open-fallback-head">
        <span id="open-fallback-msg" role="alert"></span>
        <button id="open-fallback-close" type="button" title="Close" aria-label="Close">&times;</button>
      </div>
      <input id="open-fallback-url" type="text" readonly aria-label="Link" spellcheck="false">
      <div class="open-fallback-actions">
        <button id="open-fallback-copy-link" type="button">Copy link</button>
        <button id="open-fallback-copy-xml" type="button">Copy XML</button>
      </div>
    </div>

    <!-- draw.io viewer -->
    <script>window.DRAWIO_BASE_URL = "https://app.diagrams.net";<\/script>
    ${viewerJs
      ? '<script>' + viewerJs + '<\/script>'
      : '<script src="https://viewer.diagrams.net/js/viewer-static.min.js"><\/script>'
    }

    <!-- pako deflate (inlined, for the "Open in draw.io" link) -->
    <script>${pakoDeflateJs}</script>

    <!-- drawio-elk. Defines var ELK + ElkLayout/ElkAdapter/ElkApplier (engine + mxGraph bridge), consumed by drawio-mermaid and the postLayout pass. Must come before drawio-mermaid. -->
    ${elkJs
      ? '<script>' + elkJs + '<\/script>'
      : '<script src="https://viewer.diagrams.net/js/elk/drawio-elk.min.js"><\/script>'
    }

    ${libavoidBlock}

    <!-- drawio-mermaid (inlined). Exposes mxMermaidToDrawio.parseText(text, config).
         Loaded after the viewer so mermaidShapes.js can see mxCellRenderer/mxActor,
         and after drawio-elk so it can read globalThis.ELK on init. -->
    <script>
      // mxMermaidToDrawio.parseText() reads EditorUi.prototype.emptyDiagramXml
      // as a fallback when a diagram type isn't supported. Stub it defensively
      // — the real value comes from the viewer, but parseText can be called
      // before that's wired up in some error paths.
      if (typeof EditorUi !== 'undefined' && EditorUi.prototype.emptyDiagramXml == null)
      {
        EditorUi.prototype.emptyDiagramXml = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>';
      }
    </script>
    ${mermaidJs
      ? '<script>' + mermaidJs + '<\/script>'
      : '<script src="https://viewer.diagrams.net/js/mermaid/drawio-mermaid.min.js"><\/script>'
    }

    <!-- drawio-plantuml, inlined only for local builds (options.plantumlJs). Otherwise
         the viewer loads it from PLANTUML_URL when a PlantUML diagram comes in. -->
    ${plantumlJs ? '<script>' + plantumlJs + '<\/script>' : ''}

    <!-- MCP Apps SDK (inlined, exports stripped, App alias added) -->
    <script>
${appWithDepsJs}
${normalizeDiagramXml.toString()}
${normalizeOptionValue.toString()}
${exploreRequested.toString()}
${absolutizeImageUrls.toString()}
${trimCsv.toString()}
${sourceArgument.toString()}

// The cells the user selected, described as the tool server's
// get_editor_selection describes them (shared/selection.js)
${describeSelection.toString()}
${fitSelection.toString()}

// The choice between two routings of the libavoid pass (shared/route-choice.js)
${createRouteChoice.toString()}

// Room for the arrowhead where a route of the libavoid pass turns back at its
// shape (shared/edge-end-room.js)
${createEndRoom.toString()}

// Which routing rules an edge was drawn for (shared/edge-version.js): an old
// chat's diagram is drawn anew here and has to look as it did
${createEdgeVersions.toString()}

// Which lines routed before stay when a diagram is routed again
// (shared/kept-routes.js)
${createKeptRoutes.toString()}

// Table rows (rows="PK id|…") and role styles (role=step, …) expanded into
// draw.io cells and styles, as the server does (shared/diagram-shorthand.js),
// so that the diagram draws the same from the raw tool input while it streams.
${createDiagramShorthand.toString()}
var expandDiagramShorthand = createDiagramShorthand().expand;

// --- Icons by name (shared/icon-resolver.js) ---
// \`icon=aws lambda\` in a style becomes the official icon while the XML
// streams in, as the server does for the result. The icons that are data URIs
// (some Google Cloud ones) stay on the server and show as a placeholder here
// until the result arrives.
${createIconResolver.toString()}
var ICON_TABLE = ${JSON.stringify(ICON_TABLE)};
var iconResolver = null;

function expandIcons(xml)
{
  if (typeof xml !== 'string' || !/(^|[;"'\\s])icon\\s*=/i.test(xml))
  {
    return xml;
  }

  try
  {
    if (iconResolver == null)
    {
      iconResolver = createIconResolver(ICON_TABLE);
    }

    return iconResolver.applyToXml(xml).xml;
  }
  catch (e)
  {
    return xml;
  }
}

// --- XML healing for partial/streaming XML ---

/**
 * Heals a truncated XML string so it can be parsed. Removes incomplete
 * tags at the end and closes any open container tags.
 *
 * @param {string} partialXml - Potentially truncated XML string.
 * @returns {string|null} - Valid XML string, or null if too incomplete.
 */
function healPartialXml(partialXml)
{
  if (partialXml == null || typeof partialXml !== 'string')
  {
    return null;
  }

  // Must have at least <mxGraphModel and <root to be useful
  if (partialXml.indexOf('<root') === -1)
  {
    return null;
  }

  // Truncate at the last complete '>' to remove any half-written tag
  var lastClose = partialXml.lastIndexOf('>');

  if (lastClose === -1)
  {
    return null;
  }

  var xml = partialXml.substring(0, lastClose + 1);

  // Strip XML comments to avoid confusing the tag scanner.
  // Comments may span multiple lines and contain '<' or '>'.
  // Also remove any incomplete comment at the end (opened but not closed).
  var stripped = xml.replace(/<!--[\\s\\S]*?-->/g, '').replace(/<!--[\\s\\S]*$/, '');

  // Track open tags using a simple stack-based approach.
  // We scan for opening and closing tags, ignoring self-closing ones.
  var tagStack = [];
  var tagRegex = new RegExp('\\x3c(\\/?[a-zA-Z][a-zA-Z0-9]*)[^>]*?(\\/?)\x3e', 'g');
  var match;

  while ((match = tagRegex.exec(stripped)) !== null)
  {
    var nameOrClose = match[1];
    var selfClose = match[2];

    // Skip processing instructions (<?xml ...?>)
    if (match[0].charAt(1) === '?')
    {
      continue;
    }

    if (selfClose === '/')
    {
      // Self-closing tag, ignore
      continue;
    }

    if (nameOrClose.charAt(0) === '/')
    {
      // Closing tag - pop from stack if matching
      var closeName = nameOrClose.substring(1);

      if (tagStack.length > 0 && tagStack[tagStack.length - 1] === closeName)
      {
        tagStack.pop();
      }
    }
    else
    {
      // Opening tag
      tagStack.push(nameOrClose);
    }
  }

  // Close all remaining open tags in reverse order
  for (var i = tagStack.length - 1; i >= 0; i--)
  {
    xml += '</' + tagStack[i] + '>';
  }

  return xml;
}

// --- Mermaid streaming: heal partial text + content-address cell IDs ---

// See MERMAID_DEFAULTS_VERSION in shared.js
var MERMAID_DEFAULTS_VERSION = ${JSON.stringify(MERMAID_DEFAULTS_VERSION)};
// The formats the server converts into draw.io cells (shared/convert): the
// preview runs the same conversion (DrawioSemantic.convertSource).
var CONVERT_FORMATS = ${JSON.stringify(convertFormats)};

// De-dupe: last healed+parsed text we merged. Reset on endStreaming.
var lastMergedMermaidText = null;

/**
 * Keeps only cell IDs whose parent is the default root ('1') — i.e.,
 * top-level cells, not nested children. Used to skip per-cell pop
 * animations on nested structures (ER table rows, flowchart subgraph
 * contents) so pops happen at the container level only.
 */
function filterTopLevelCellIds(graph, ids)
{
  if (graph == null || ids == null) return [];
  var model = graph.getModel();
  var out = [];

  for (var i = 0; i < ids.length; i++)
  {
    var cell = model.getCell(ids[i]);
    if (cell == null) continue;
    var p = cell.parent;
    if (p == null) continue;
    if (p.id === '1') out.push(ids[i]);
  }

  return out;
}

/**
 * Keeps only IDs whose cell is a vertex. Used to feed the smart-camera
 * focus tracker — edges can span the full diagram and would bloat the
 * "hot region" bbox, defeating the close-up focus on new content.
 */
function filterVertexCellIds(graph, ids)
{
  if (graph == null || ids == null) return [];
  var model = graph.getModel();
  var out = [];

  for (var i = 0; i < ids.length; i++)
  {
    var cell = model.getCell(ids[i]);
    if (cell != null && cell.vertex) out.push(ids[i]);
  }

  return out;
}

/**
 * Returns true for cells that are visual frames / containers
 * (swimlane, group, container=1) rather than content. We exclude these
 * from the smart-camera focus queue: a swimlane often spans the whole
 * page, so tracking it forces fit-whole and prevents the camera from
 * focusing on the actual content cells being inserted inside it.
 */
function isContainerVertex(cell)
{
  if (cell == null || !cell.vertex) return false;
  // A vertex with children is a container right now, no matter what
  // the style says.
  if (cell.children != null && cell.children.length > 0) return true;
  var s = cell.style || '';
  if (typeof s !== 'string') return false;
  // Generic drawio container marker
  if (s.indexOf('container=1') >= 0) return true;
  // Bare shape token: "swimlane;..." or "...;group;..."
  if (/(?:^|;)\\s*(?:swimlane|group)\\s*(?:;|$)/.test(s)) return true;
  // shape=anything-with-group / anything-with-swimlane: catches AWS
  // group shapes (mxgraph.aws4.group, mxgraph.aws4.groupCenter, …)
  // that don't carry container=1 explicitly.
  if (/(?:^|;)\\s*shape\\s*=\\s*[^;]*(?:group|swimlane)/i.test(s)) return true;
  return false;
}

/**
 * Like filterVertexCellIds, but for edges substitutes their source +
 * target vertex IDs. Used by the XML streaming path so that an edge
 * arriving in its own partial (after the connected vertices have aged
 * out of recentVertexQueue) still focuses the camera on the endpoints
 * being connected, instead of falling back to fit-whole zoom-out.
 *
 * Mermaid doesn't need this: a mermaid partial delivers vertices and
 * edges together, so the vertices are already tracked when the edges
 * land.
 */
function expandEdgesToEndpointVertexIds(graph, ids)
{
  if (graph == null || ids == null) return [];
  var model = graph.getModel();
  var out = [];
  var seen = Object.create(null);

  for (var i = 0; i < ids.length; i++)
  {
    var cell = model.getCell(ids[i]);
    if (cell == null) continue;

    if (cell.vertex)
    {
      if (!seen[ids[i]])
      {
        seen[ids[i]] = true;
        out.push(ids[i]);
      }
    }
    else if (cell.edge)
    {
      var src = cell.source;
      var tgt = cell.target;

      if (src != null && src.id != null && src.vertex && !seen[src.id])
      {
        seen[src.id] = true;
        out.push(src.id);
      }

      if (tgt != null && tgt.id != null && tgt.vertex && !seen[tgt.id])
      {
        seen[tgt.id] = true;
        out.push(tgt.id);
      }
    }
  }

  return out;
}

/**
 * Decide how the smart camera should focus based on what just landed
 * in this XML partial. Vertex-only partials append to recentVertexQueue
 * (preserves the soft-follow accumulation that lets the camera ease
 * across multiple incremental vertex partials). Partials that contain
 * any edge replace the queue with the new content's vertices + edge
 * endpoints, so the camera tightly tracks the edge being inserted
 * instead of holding a wide bbox dragged over from older vertices.
 */
function trackPartialFocus(graph, topNewIds)
{
  if (graph == null || topNewIds == null || topNewIds.length === 0)
  {
    return;
  }

  streamMode = 'xml';
  var model = graph.getModel();
  var vertexCount = 0;
  var edgeCount = 0;
  var otherCount = 0;
  var newVertexIds = [];
  var newEdgeIds = [];
  var filteredTopNew = [];

  for (var i = 0; i < topNewIds.length; i++)
  {
    var c = model.getCell(topNewIds[i]);
    if (c == null) { otherCount++; continue; }

    if (c.vertex)
    {
      // Containers are admitted to the queue: filterRecentAncestors
      // demotes them the moment a descendant joins, so a container's
      // bbox only contributes during the brief "new region" window
      // before its children stream in — exactly the widen we want.
      vertexCount++;
      newVertexIds.push(topNewIds[i]);
      filteredTopNew.push(topNewIds[i]);
    }
    else if (c.edge)
    {
      edgeCount++;
      newEdgeIds.push(topNewIds[i]);
      filteredTopNew.push(topNewIds[i]);
    }
    else
    {
      otherCount++;
    }
  }

  var ids = expandEdgesToEndpointVertexIds(graph, filteredTopNew);

  if (ids.length === 0)
  {
    return;
  }

  if (edgeCount > 0)
  {
    replaceRecentCells(ids);
  }
  else
  {
    trackRecentCells(ids);
  }
}

/**
 * Trims a partial mermaid string so the parser doesn't choke on a
 * half-typed last line. Returns null when there isn't enough content
 * to attempt a parse yet (no complete line, or no body after the type
 * declaration).
 *
 * @param {string} partialText
 * @returns {string|null}
 */
function healMermaidText(partialText)
{
  if (partialText == null || typeof partialText !== 'string') return null;

  var lastNewline = partialText.lastIndexOf('\\n');
  if (lastNewline < 0) return null; // single line, possibly incomplete

  var trimmed = partialText.substring(0, lastNewline);
  // Need at least a type declaration and one body line — i.e. another newline
  // somewhere in the trimmed prefix.
  if (trimmed.indexOf('\\n') < 0) return null;

  return trimmed;
}

/**
 * Returns the first significant Mermaid line — the diagram-type
 * directive (e.g. "flowchart TD") — with blank lines, %% comments, and
 * any leading "--- ... ---" frontmatter block skipped. Returns null if
 * no such line exists.
 */
function firstMermaidDirectiveLine(text)
{
  if (text == null || typeof text !== 'string') return null;
  var lines = text.split(/\\r?\\n/);
  var inFrontmatter = false;
  var sawOpener = false;
  for (var i = 0; i < lines.length; i++)
  {
    var line = lines[i].trim();
    if (line === '' || line.indexOf('%%') === 0) continue;
    if (inFrontmatter)
    {
      if (line === '---') inFrontmatter = false;
      continue;
    }
    if (!sawOpener && line === '---')
    {
      inFrontmatter = true;
      sawOpener = true;
      continue;
    }
    return line;
  }
  return null;
}

/**
 * Returns true if the Mermaid text declares a flowchart (or its legacy
 * "graph" synonym). Used to surface the layout-cycle button on
 * flowcharts even when the LLM didn't request a postLayout — they're
 * the diagram type that benefits most from re-layout.
 */
function isMermaidFlowchart(text)
{
  var line = firstMermaidDirectiveLine(text);
  if (line == null) return false;
  var first = line.split(/\\s+/)[0];
  return first === 'flowchart' || first === 'graph';
}

/**
 * Returns true if the Mermaid text is a flowchart/graph declared with a
 * horizontal orientation (LR or RL). Used to decide whether the layout
 * button's alternative state should be horizontal flow or vertical flow.
 */
function isMermaidHorizontalFlowchart(text)
{
  var line = firstMermaidDirectiveLine(text);
  if (line == null) return false;
  var parts = line.split(/\\s+/);
  var first = parts[0];
  if (first !== 'flowchart' && first !== 'graph') return false;
  var orient = (parts[1] || '').toUpperCase();
  return orient === 'LR' || orient === 'RL';
}

/**
 * Translates the public postLayout value (+ optional direction) into the
 * internal layered-flow algorithm string. The only supported value is "elk"
 * (ELK layered flow); its direction is, for Mermaid, taken from the flowchart
 * code (TD/TB vs LR/RL) so the on-screen layout always matches what the
 * round-trip ELK directive reproduces; for XML it comes from the optional
 * direction field (default vertical, since XML carries no inherent direction).
 * Returns null when postLayout is anything else (including unset).
 *
 * @param {string|null} postLayout  - "elk" (or null)
 * @param {string|null} direction   - "vertical" | "horizontal" (XML only)
 * @param {string|null} mermaidText - the Mermaid source, or null for XML
 */
function resolvePostLayout(postLayout, direction, mermaidText)
{
  if (postLayout !== 'elk') return null;

  var horizontal = (mermaidText != null)
    ? isMermaidHorizontalFlowchart(mermaidText)
    : (direction === 'horizontal');
  return horizontal ? 'horizontalFlow' : 'verticalFlow';
}

/**
 * 32-bit FNV-1a hash, hex string. Stable across runs and across browsers.
 * Used to derive content-addressed cell IDs.
 */
function hashString32(s)
{
  var h = 0x811c9dc5;
  for (var i = 0; i < s.length; i++)
  {
    h ^= s.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return ('00000000' + h.toString(16)).slice(-8);
}

/**
 * Rewrites every cell ID in a mermaid-emitted mxGraphModel XML string to
 * a deterministic content-addressed value, so prefix re-parses produce
 * stable IDs for shared cells. Internal ID references (parent, source,
 * target) are rewritten consistently.
 *
 * The hash key for each cell is built from properties that don't change
 * across prefix parses: parent's stable ID, value, style, and (for edges)
 * the source/target stable IDs. Collisions on identical content are
 * disambiguated with a #1, #2, ... suffix preserved by document order.
 *
 * Roots '0' and '1' are passed through verbatim — streamInsertCell
 * special-cases them.
 *
 * @param {string} xml - mxGraphModel XML returned by mxMermaidToDrawio.parseText
 * @returns {string} XML with stabilized IDs (or the original on error)
 */
function stabilizeMermaidIds(xml)
{
  if (xml == null || typeof xml !== 'string') return xml;
  if (typeof mxUtils === 'undefined' || typeof mxUtils.parseXml !== 'function') return xml;

  var doc;
  try { doc = mxUtils.parseXml(xml); }
  catch (e) { return xml; }

  var top = doc.documentElement;
  var rootEl = null;

  if (top.nodeName === 'root') rootEl = top;
  else if (top.nodeName === 'mxGraphModel')
  {
    var rs = top.getElementsByTagName('root');
    if (rs.length > 0) rootEl = rs[0];
  }

  if (rootEl == null) return xml;

  var idMap = { '0': '0', '1': '1' };
  var collisionCount = {};

  function makeStableId(prefix, contentKey)
  {
    var base = prefix + '_' + hashString32(contentKey);
    var n = collisionCount[base];

    if (n == null)
    {
      collisionCount[base] = 0;
      return base;
    }

    n += 1;
    collisionCount[base] = n;
    return base + '_' + n;
  }

  var children = rootEl.childNodes;

  // Resolve the (carrier, attrSrc) pair for a child node. UserObject /
  // object wrappers carry the id and label externally and everything
  // else on an inner <mxCell>; plain <mxCell> cells carry both on
  // themselves.
  function pair(node)
  {
    var inner = null;

    if (node.nodeName === 'UserObject' || node.nodeName === 'object')
    {
      var innerCells = node.getElementsByTagName('mxCell');
      if (innerCells.length > 0) inner = innerCells[0];
    }

    return { carrier: node, attrSrc: (inner != null) ? inner : node };
  }

  // Mirrors Graph.convertValueToString at the XML level: UserObject
  // wrappers store the label as the carrier's 'label' attribute; plain
  // mxCells store it as the 'value' attribute. Reading the wrong one
  // (the previous default to 'value' on every node) collapsed every
  // wrapped cell to the empty string and made the content hash
  // worthless for de-duping across re-parses.
  function nodeLabel(p)
  {
    if (p.carrier !== p.attrSrc)
    {
      return p.carrier.getAttribute('label') || '';
    }
    return p.carrier.getAttribute('value') || '';
  }

  // Two-pass rename. The gitgraph cell factory (and possibly others in
  // the future) re-orders cells after creation so edges can land before
  // the vertices they reference in document order. A single-pass rename
  // that processes cells in document order would hit each edge with an
  // empty idMap and silently skip the source/target rewrite, orphaning
  // the edge. Pass 1 populates idMap for every non-edge cell so pass 2
  // can always resolve source/target stable IDs — and so the edge's own
  // content key (which incorporates the stable source/target) remains
  // deterministic regardless of sibling order.
  for (var i = 0; i < children.length; i++)
  {
    var node = children[i];
    if (node.nodeType !== 1) continue;

    var p = pair(node);
    var oldId = p.carrier.getAttribute('id');

    if (oldId == null || oldId === '0' || oldId === '1') continue;
    if (p.attrSrc.getAttribute('edge') === '1') continue;

    var value = nodeLabel(p);
    var isVertex = p.attrSrc.getAttribute('vertex') === '1';
    var parentId = p.attrSrc.getAttribute('parent');

    var stableParent = (parentId != null && idMap[parentId] != null)
      ? idMap[parentId] : (parentId || '1');

    // NB: 'style' is intentionally NOT in the content key — mermaid
    // mutates a cell's style as more context arrives (classDef applied
    // later, theme adjustments) which would otherwise re-hash the cell
    // to a new ID and orphan the original in the model. Style changes
    // are still applied on each merge via the existing-cell update path.
    idMap[oldId] = makeStableId(isVertex ? 'v' : 'c', stableParent + '|' + value);
  }

  // Pass 2: rewrite IDs and references. Edges now see a complete idMap
  // and get deterministic source/target-derived content keys.
  for (var i = 0; i < children.length; i++)
  {
    var node = children[i];
    if (node.nodeType !== 1) continue;

    var p = pair(node);
    var oldId = p.carrier.getAttribute('id');

    if (oldId == null || oldId === '0' || oldId === '1') continue;

    var parentId = p.attrSrc.getAttribute('parent');
    var sourceId = p.attrSrc.getAttribute('source');
    var targetId = p.attrSrc.getAttribute('target');
    var isEdge = p.attrSrc.getAttribute('edge') === '1';

    var stableParent = (parentId != null && idMap[parentId] != null)
      ? idMap[parentId] : (parentId || '1');

    if (isEdge)
    {
      var value = nodeLabel(p);
      var stableSrc = (sourceId != null && idMap[sourceId] != null) ? idMap[sourceId] : (sourceId || '');
      var stableTgt = (targetId != null && idMap[targetId] != null) ? idMap[targetId] : (targetId || '');
      idMap[oldId] = makeStableId('e', stableSrc + '|' + stableTgt + '|' + value);
    }

    p.carrier.setAttribute('id', idMap[oldId]);

    if (parentId != null) p.attrSrc.setAttribute('parent', stableParent);
    if (sourceId != null && idMap[sourceId] != null) p.attrSrc.setAttribute('source', idMap[sourceId]);
    if (targetId != null && idMap[targetId] != null) p.attrSrc.setAttribute('target', idMap[targetId]);
  }

  return mxUtils.getXml(top);
}

// --- Client-side app logic ---

const loadingEl  = document.getElementById("loading");
const errorEl    = document.getElementById("error");
const containerEl = document.getElementById("diagram-container");
const toolbarEl  = document.getElementById("toolbar");
const mermaidPreviewEl = document.getElementById("mermaid-preview");
const openDrawioBtn  = document.getElementById("open-drawio");
const fullscreenBtn  = document.getElementById("fullscreen-btn");
const shareBtn       = document.getElementById("share-btn");
const toolbarMenuEl  = document.getElementById("toolbar-menu");
const layoutBtn     = document.getElementById("layout-btn");
const fixLayoutBtn  = document.getElementById("fix-layout-btn");
var drawioEditUrl = null;
var currentXml = null;
// Mermaid source backing the current diagram (null for plain-XML diagrams).
// Set whenever a Mermaid conversion runs; consumed by commitDiagramXml to
// wrap the export XML so the source round-trips when reopened in the editor.
var currentMermaidText = null;
var invalidDiagramXmlMessage = ${JSON.stringify(INVALID_DIAGRAM_XML_MESSAGE)};

// --- State ---
var streamingInitialized = false;
var customViewerInteractive = false;
// dblclick toggle: alternates between "zoomed in toward last cursor"
// and "fit-whole". Reset by the Fit toolbar button so the state stays
// in sync with what the user sees on screen.
var dblclickZoomedIn = false;
// Tracks the host's current display mode ("inline" | "fullscreen" | "pip").
// Updated from hostContext on connect and on host-context-changed events.
// Wheel/pinch behave differently per mode: in inline, plain wheel falls
// through to the chat so the page can scroll; in fullscreen we own the
// surface so wheel zooms the diagram directly.
var currentDisplayMode = 'inline';

var app = new App({ name: "draw.io Diagram Viewer", version: "1.0.0" });

// --- The user's selection, for the model ---
//
// The user switches the finished diagram from the hand tool (pan, the
// default) to the cursor tool, in the bar at its bottom: then a click marks
// or unmarks the cell under the pointer, a drag draws a rubberband that adds
// every cell it touches, and a click on the background or Escape clears the
// selection. The model gets the selection two ways, in the shape of the
// tool server's get_editor_selection (shared/selection.js): with the next
// message, added to the diagram's own update (ui/update-model-context keeps
// only the last one), and from get_selection, a tool of this app that the host
// can offer the model. Nothing changes until the user marks a cell.
var SELECTION_CONTEXT_DELAY_MS = 400;
// The selection's JSON, at most: XML first, then long styles, then cells are
// left out
var SELECTION_MAX_CHARS = 20000;
// An update with the selection that the host refused goes again after this,
// at most this often in a row
var SELECTION_RETRY_MS = 1000;
var SELECTION_RETRY_MAX = 3;
var SELECTION_COLOR = '#00a8ff';
var selectedCellIds = [];
var selectionHighlights = [];
var selectionContextTimer = null;
// The chat may have a selection from this viewer: an update with one went out,
// and no clear the host took since, so clearing it is sent too
var selectionContextSent = false;
// The updates with the selection sent so far, and the refused ones sent again
// in a row (selectionUpdateStarted, selectionUpdateDone)
var selectionUpdateSeq = 0;
var selectionRetries = 0;
var selectionRetryTimer = null;
// The cells of each update with the selection the host hasn't answered yet,
// by its seq, and of the newest one it took: the selection the chat has
var selectionUpdateIds = {};
var selectionTakenSeq = 0;
var selectionTakenIds = null;
// While a rubberband is dragged, the selection from before it: the band's
// cells are only drawn until it is let go (chatSelectionIds)
var selectionBandBase = null;
// What the last update for the diagram had, which the selection is added to
var modelContextBase = null;
var selectionBadge = null;
// A question about the selection is being sent (askAboutSelection), about
// these cells; an update with other cells waits for it (selectionHeld). It
// waits at most SELECTION_ASK_MAX_MS for the update with its cells
var selectionAsking = false;
var selectionAskedIds = null;
var selectionHeld = false;
var SELECTION_ASK_MAX_MS = 10000;
// The tool of the finished diagram (showViewerTools): 'hand' pans, the
// default, 'select' is the cursor tool, which selects
var viewerTool = 'hand';
var selectionPageXml = null;
var selectionPageValue = null;
// What the viewer saw last, for the help button: its tooltip and, after a
// tap with a finger or a pen, which shows no tooltip, its menu
// (viewerDiagLines). A user who can't select reads there whether their
// presses reach the diagram and what the cursor tool made of them (prototype)
var viewerDiag = { started: Date.now(), resets: 0, pointer: null, presses: 0, moves: 0,
  outcome: null, chat: null };

// Declared before connect: the SDK lists the app's tools in its
// capabilities from the handshake on
if (typeof app.registerTool === 'function')
{
  try
  {
    app.registerTool('get_selection', {
      title: 'Selected shapes',
      description: 'The cells the user has selected in the draw.io diagram shown in the chat, for when they say "this", "these" or "the selected shapes": ' +
        'per cell its id, type (node or edge), label, whether the user selected it (false for a cell inside a selected container), its container, ' +
        'the ends of a connector, metadata, style and XML. An empty selection means nothing is selected.',
      annotations: { readOnlyHint: true }
    }, function()
    {
      var result = currentSelectionResult();

      console.log('[selection] get_selection', result.status, result.selection.length);

      return selectionToolResult(result);
    });
  }
  catch (e)
  {
    console.log('[selection] registerTool failed', e && e.message);
  }
}

/**
 * Apply layout adjustments for the current display mode. In fullscreen
 * we reserve bottom space for the host's chat input overlay (Claude.ai
 * floats its prompt box over the iframe). Uses safeAreaInsets.bottom if
 * the host provides it, otherwise an 80 px fallback that clears the
 * Claude.ai composer at typical zoom levels.
 */
function applyDisplayModeLayout()
{
  var ctx = (app.getHostContext != null) ? app.getHostContext() : null;
  var newMode = (ctx != null && ctx.displayMode) || 'inline';
  // Detect mode transitions BEFORE writing currentDisplayMode so the
  // fit/reset block below knows whether this hostcontextchanged was a
  // real inline↔fullscreen transition or just an inset/viewport tweak
  // (Claude.ai fires hostcontextchanged on scroll as safeAreaInsets
  // shift around its prompt overlay — without this guard the camera
  // would re-fit and dblclickZoomedIn would reset on every wheel tick).
  var modeChanged = (newMode !== currentDisplayMode);
  currentDisplayMode = newMode;

  var insetBottom = 0;
  if (ctx != null && ctx.safeAreaInsets && typeof ctx.safeAreaInsets.bottom === 'number')
  {
    insetBottom = ctx.safeAreaInsets.bottom;
  }

  var fsEnter = document.getElementById('fs-icon-enter');
  var fsExit = document.getElementById('fs-icon-exit');

  if (currentDisplayMode === 'fullscreen')
  {
    var pad = Math.max(insetBottom, 80);
    document.body.style.paddingBottom = pad + 'px';
    document.body.style.boxSizing = 'border-box';
    document.body.classList.add('fullscreen');
    if (fsEnter != null) fsEnter.style.display = 'none';
    if (fsExit != null) fsExit.style.display = '';
    fullscreenBtn.setAttribute('title', 'Exit fullscreen');
    fullscreenBtn.setAttribute('aria-label', 'Exit fullscreen');
  }
  else
  {
    document.body.style.paddingBottom = '';
    document.body.style.boxSizing = '';
    document.body.classList.remove('fullscreen');
    if (fsEnter != null) fsEnter.style.display = '';
    if (fsExit != null) fsExit.style.display = 'none';
    fullscreenBtn.setAttribute('title', 'Toggle fullscreen');
    fullscreenBtn.setAttribute('aria-label', 'Toggle fullscreen');
  }

  // Re-fit the camera + reset dblclick state ONLY on a real mode
  // transition. Otherwise the user's manual zoom/pan would be wiped
  // by every host-context update (scroll, inset shifts, etc.).
  // Snap-fit (immediate=true) — user-initiated mode change should
  // feel instant, not animated.
  if (modeChanged)
  {
    if (streamGraph != null) streamFollowNewCells(streamGraph, true);
    dblclickZoomedIn = false;
    updateZoomFitButtonUi();
  }
}

/**
 * Live-measure everything that sits outside the diagram container in
 * the iframe document: body padding (top + bottom — bumped in
 * fullscreen for the prompt-overlay pad), the toolbar (when shown via
 * display:flex; offsetHeight is 0 while it's display:none), and the
 * container's vertical border. Reading offsetHeight forces a reflow
 * so this is accurate even immediately after toggling display.
 */
function measureChrome()
{
  var bodyStyle = window.getComputedStyle(document.body);
  var bodyPad = parseFloat(bodyStyle.paddingTop) +
                parseFloat(bodyStyle.paddingBottom);

  var tbH = (toolbarEl != null) ? toolbarEl.offsetHeight : 0;

  var contStyle = window.getComputedStyle(containerEl);
  var contBorder = parseFloat(contStyle.borderTopWidth) +
                   parseFloat(contStyle.borderBottomWidth);

  return bodyPad + tbH + contBorder;
}

/**
 * Compute the maximum height we should request for the diagram
 * container. Subtracts the live-measured chrome (toolbar + body
 * padding + container border) from the available iframe height so
 * the toolbar and padding never push the diagram off-screen.
 *
 * Available height: prefer host-provided containerDimensions in
 * inline mode (the chat's reserved area), otherwise window.innerHeight
 * (the iframe's actual visible height — accurate fallback when the
 * host doesn't expose dimensions).
 */
function maxViewportHeight()
{
  var ctx = (app.getHostContext != null) ? app.getHostContext() : null;

  var hostMaxH = null;
  var dims = ctx && ctx.containerDimensions;
  if (dims != null)
  {
    if (typeof dims.height === 'number') hostMaxH = dims.height;
    else if (typeof dims.maxHeight === 'number') hostMaxH = dims.maxHeight;
  }

  var available;
  if (currentDisplayMode === 'fullscreen')
  {
    available = window.innerHeight;
  }
  else
  {
    // Inline mode: cap at STREAM_VIEWPORT_MAX_HEIGHT_INLINE, or lower
    // when the host reports less. Claude.ai sometimes hands back a huge
    // containerDimensions.maxHeight (full viewport), and we don't want
    // to consume that — the prompt box still needs to be visible. Also
    // can't trust window.innerHeight as a fallback: it reflects the
    // iframe's own height after our last sendSizeChanged, which feeds
    // back to make us grow without bound.
    available = STREAM_VIEWPORT_MAX_HEIGHT_INLINE;
    if (hostMaxH != null && hostMaxH < available) available = hostMaxH;

    if (hostMaxH !== lastLoggedHostMaxH)
    {
      lastLoggedHostMaxH = hostMaxH;
      console.log('[inline-height] host maxHeight ' + hostMaxH +
                  ' px, cap ' + STREAM_VIEWPORT_MAX_HEIGHT_INLINE + ' px');
    }
  }

  return Math.max(STREAM_VIEWPORT_MIN_HEIGHT, available - measureChrome());
}

app.onhostcontextchanged = function()
{
  applyDisplayModeLayout();
};

function showError(message)
{
  loadingEl.style.display = "none";
  errorEl.classList.remove("notice");
  errorEl.style.display = "block";
  errorEl.textContent = message;
}

// What happens instead of the diagram, where that is no failure.
function showNotice(message)
{
  showError(message);
  errorEl.classList.add("notice");
}

function waitForGraphViewer()
{
  return new Promise(function(resolve, reject)
  {
    if (typeof GraphViewer !== "undefined") { resolve(); return; }

    var attempts = 0;
    var maxAttempts = 100; // 10 s
    var interval = setInterval(function()
    {
      attempts++;

      if (typeof GraphViewer !== "undefined")
      {
        clearInterval(interval);
        resolve();
      }
      else if (attempts >= maxAttempts)
      {
        clearInterval(interval);
        reject(new Error("draw.io viewer failed to load"));
      }
    }, 100);
  });
}

// ─── Layout gate ─────────────────────────────────────────────────
// The host may keep this iframe display:none while a tool result
// streams in (or when revisiting an old message). Without layout every
// DOM measurement reads 0x0, so a Mermaid parse done in that state
// sizes all nodes to their shape minimum — and the conversion cache
// would then serve that zero-sized parse as the final render. There is
// also nothing to see while hidden (streaming animation included), so
// all Mermaid parse/render work waits here until the document actually
// has layout. drawio-mermaid additionally guards measureText against
// degenerate 0x0 measurements as defense in depth.

function isDocumentLaidOut()
{
  return document.documentElement != null &&
    document.documentElement.clientWidth > 0;
}

var documentLaidOutPromise = null;

function whenDocumentLaidOut()
{
  if (documentLaidOutPromise != null) return documentLaidOutPromise;

  documentLaidOutPromise = new Promise(function(resolve)
  {
    if (isDocumentLaidOut()) { resolve(); return; }

    var observer = null;
    var timer = null;
    var finish = function()
    {
      if (observer != null) { observer.disconnect(); observer = null; }
      if (timer != null) { clearInterval(timer); timer = null; }
      resolve();
    };

    // IntersectionObserver fires on visibility changes even while rAF
    // is frozen in a hidden iframe; the interval is a fallback for
    // embedders where the observer never fires.
    try
    {
      observer = new IntersectionObserver(function()
      {
        if (isDocumentLaidOut()) finish();
      });
      observer.observe(document.documentElement);
    }
    catch (e) { /* fall back to polling below */ }

    timer = setInterval(function()
    {
      if (isDocumentLaidOut()) finish();
    }, 200);
  });

  return documentLaidOutPromise;
}

// Cache one (text, xml) pair so finalize doesn't re-parse the same
// Mermaid text the streaming path already parsed. parseText is
// expensive (50–300 ms for moderate diagrams) and the finalized text
// is almost always identical to the last streaming partial.
var lastConvertedMermaidText = null;
var lastConvertedMermaidXml = null;
// Whether the cached conversion measured its labels in the diagram's fonts
var lastConvertedMermaidFonts = false;

function rememberMermaidConversion(text, xml, fontsLoaded)
{
  lastConvertedMermaidText = text;
  lastConvertedMermaidXml = xml;
  lastConvertedMermaidFonts = fontsLoaded !== false;
  currentMermaidText = text;
  currentSourceFormat = null;
  currentPlantUmlText = null;
}

// ─── Mermaid fonts ───────────────────────────────────────────────
// parseText measures every label in the font the diagram is drawn in:
// Recursive, a Google font, for the redux themes of Mermaid 12. Measured
// before the font has loaded, labels are sized in a fallback font and then
// drawn wider in Recursive. So the final conversion waits for the fonts the
// bundle names (mxMermaidToDrawio.getFonts), at most MERMAID_FONT_TIMEOUT ms,
// as draw.io's EditorUi.loadMermaidFonts does before it converts. Streaming
// previews don't wait: they start the load, and the final conversion parses
// again when the last preview was measured without the fonts.
var MERMAID_FONT_TIMEOUT = 3000;
var mermaidFontLoads = {};

function mermaidFonts(text)
{
  try
  {
    var fonts = (typeof mxMermaidToDrawio !== 'undefined' &&
      typeof mxMermaidToDrawio.getFonts === 'function') ?
      mxMermaidToDrawio.getFonts(text, null, { version: MERMAID_DEFAULTS_VERSION }) : null;

    return Array.isArray(fonts) ? fonts : [];
  }
  catch (e)
  {
    // parseText reports the error
    return [];
  }
}

function loadMermaidFont(font)
{
  var key = font.name + '|' + font.url;

  if (mermaidFontLoads[key] == null)
  {
    var entry = { done: false };

    entry.promise = new Promise(function(resolve)
    {
      var finish = function()
      {
        entry.done = true;
        resolve();
      };

      setTimeout(finish, MERMAID_FONT_TIMEOUT);

      // The stylesheet only declares the font faces, which are fetched when
      // text uses them, so the family is loaded explicitly. Until the
      // stylesheet is in, document.fonts.load knows no face of the family
      // and resolves with none, so it is asked again: parseText adds the
      // stylesheet itself when it first converts such a diagram, and
      // Graph.addFont then calls back at once.
      var load = function()
      {
        if (entry.done)
        {
          return;
        }

        if (document.fonts != null && typeof document.fonts.load === 'function')
        {
          document.fonts.load('1em "' + font.name + '"').then(function(faces)
          {
            if (faces != null && faces.length > 0)
            {
              finish();
            }
            else
            {
              setTimeout(load, 100);
            }
          }, finish);
        }
        else
        {
          finish();
        }
      };

      try
      {
        if (typeof Graph !== 'undefined' && typeof Graph.addFont === 'function')
        {
          Graph.addFont(font.name, font.url, load);
        }
        else
        {
          load();
        }
      }
      catch (e)
      {
        finish();
      }
    });

    mermaidFontLoads[key] = entry;
  }

  return mermaidFontLoads[key];
}

// Resolves once the fonts of the diagram have loaded or timed out; never rejects
function loadMermaidFonts(text)
{
  return Promise.all(mermaidFonts(text).map(function(font)
  {
    return loadMermaidFont(font).promise;
  }));
}

// Whether parseText would measure the labels of this diagram in its fonts now.
// Starts loading the fonts that aren't.
function mermaidFontsReady(text)
{
  return mermaidFonts(text).every(function(font)
  {
    return loadMermaidFont(font).done;
  });
}

// EditorUi.parseMermaidDiagram's message for a conversion without cells
var MERMAID_NOTHING_TO_DRAW = 'Nothing to draw: the diagram is empty or its statements were not recognized';

function mermaidXmlHasCells(xml)
{
  return / (vertex|edge)="1"/.test(xml);
}

function convertMermaidToXml(mermaidText)
{
  return loadMermaidFonts(mermaidText).then(function()
  {
    return convertMermaidToXmlNow(mermaidText);
  });
}

function convertMermaidToXmlNow(mermaidText)
{
  // Cache hit — skip parseText entirely.
  if (mermaidText === lastConvertedMermaidText &&
      lastConvertedMermaidXml != null && lastConvertedMermaidFonts)
  {
    return Promise.resolve(lastConvertedMermaidXml);
  }

  // The drawio-mermaid bundle (inlined at load time) exposes
  // mxMermaidToDrawio.parseText(text, config), which runs the full
  // parse + layout pipeline synchronously and returns draw.io XML.
  // No upstream mermaid runtime, no listener plumbing, no timeout.
  if (typeof mxMermaidToDrawio === 'undefined' ||
      typeof mxMermaidToDrawio.parseText !== 'function')
  {
    return Promise.reject(new Error("drawio-mermaid bundle not loaded"));
  }

  // No theme is forced: the diagram gets the defaults of
  // MERMAID_DEFAULTS_VERSION (the theme draw.io gives a new diagram, and the
  // one it re-converts with on edit), and its own theme still wins. Never
  // pass the host's color-scheme as theme 'dark': that is mermaid's STATIC
  // dark palette, which renders wrong once the diagram is opened or exported
  // in light mode. draw.io adapts the light themes to dark hosts itself.
  var opts = { version: MERMAID_DEFAULTS_VERSION };

  try
  {
    var xml = mxMermaidToDrawio.parseText(mermaidText, null, opts);

    if (xml == null)
    {
      return Promise.reject(new Error("Unsupported Mermaid diagram type"));
    }

    // The parsers skip statements they don't recognize, so a diagram can
    // convert to no cells at all: say so, as draw.io does, instead of
    // showing an empty frame
    if (!mermaidXmlHasCells(xml))
    {
      return Promise.reject(new Error(MERMAID_NOTHING_TO_DRAW));
    }

    // Stabilize cell IDs so the streaming preview and the final render
    // share identity for the same cells. parseText auto-assigns sequential
    // IDs that shift across prefix re-parses; stabilizeMermaidIds rewrites
    // them to deterministic content-addressed values.
    var stabilized = stabilizeMermaidIds(xml);
    rememberMermaidConversion(mermaidText, stabilized);
    return Promise.resolve(stabilized);
  }
  catch (e)
  {
    return Promise.reject(e);
  }
}

// --- PlantUML and CSV: converted here, with draw.io's own converters ---
//
// As in draw.io's Arrange > Insert > Advanced: PlantUML with drawio-plantuml
// (mxPlantUmlToDrawio), CSV with the CSV import of the viewer bundle
// (EditorUi.prototype.doImportCsv). Both are drawn complete, like a Mermaid
// result: nothing is shown while the text streams in.

// The format the diagram was converted from here ('PlantUML' or 'CSV'), null
// otherwise (Mermaid has currentMermaidText), and the PlantUML source that
// "Open in draw.io" keeps in the diagram, as draw.io does, so it can be
// edited as PlantUML there.
var currentSourceFormat = null;
var currentPlantUmlText = null;

// The last conversion, so the tool input and the tool result convert once.
var lastSourceConversion = null;

// The PlantUML or CSV render in flight, a token of renderSourceDiagram. A
// newer render, the tool result and endStreaming replace or clear it, and a
// conversion that settles after that is dropped: the drawio-plantuml script
// alone takes a while, and an error the server returned meanwhile would be
// replaced by the diagram or by the converter's own error.
var sourceRender = null;

// drawio-plantuml is 1.2 MB, so it is loaded only for a PlantUML diagram,
// from the CDN the viewer comes from (or inlined by buildHtml's plantumlJs).
var PLANTUML_URL = ${JSON.stringify(PLANTUML_URL)};
var plantUmlLoading = null;

function isPlantUmlText(text)
{
  return typeof text === 'string' && /^\\s*@start[a-z]+\\b/im.test(text);
}

function loadPlantUml()
{
  if (typeof mxPlantUmlToDrawio !== 'undefined')
  {
    return Promise.resolve();
  }

  if (plantUmlLoading == null)
  {
    plantUmlLoading = new Promise(function(resolve, reject)
    {
      var script = document.createElement('script');

      script.onload = function()
      {
        if (typeof mxPlantUmlToDrawio !== 'undefined')
        {
          resolve();
        }
        else
        {
          reject(new Error('drawio-plantuml bundle not loaded'));
        }
      };

      script.onerror = function()
      {
        plantUmlLoading = null;
        reject(new Error('drawio-plantuml bundle failed to load'));
      };

      script.src = PLANTUML_URL;
      document.head.appendChild(script);
    });
  }

  return plantUmlLoading;
}

function convertPlantUmlToXml(text)
{
  return loadPlantUml().then(function()
  {
    // Uses the ELK of the page for class, state and component diagrams, as
    // in draw.io. Throws an Error written for the user (no @startuml, a
    // family it doesn't convert, a time limit).
    var xml = mxPlantUmlToDrawio.parseText(text, {});
    var warnings = mxPlantUmlToDrawio.lastWarnings;

    if (warnings != null && warnings.length > 0)
    {
      console.log('[plantuml] warnings', JSON.stringify(warnings));
    }

    return xml;
  });
}

// The CSV import of the viewer bundle on an offscreen graph, with a stand-in
// for the editor around it: the import reads editor.graph and csvToArray,
// runs its layouts through executeLayout(s) and reports errors through
// options.error. The container is in the page while the labels are measured.
// The orgchart layout needs a bundle the viewer doesn't load (the server
// turns it away).
function convertCsvToXml(text)
{
  return new Promise(function(resolve, reject)
  {
    if (typeof EditorUi === 'undefined' || typeof EditorUi.prototype.doImportCsv !== 'function')
    {
      reject(new Error('CSV import not available in this viewer'));
      return;
    }

    var graph = Graph.createOffscreenGraph(new Graph(document.createElement('div')).getStylesheet());
    var ui = Object.create(EditorUi.prototype);
    var settled = false;

    ui.editor = { graph: graph, csvToArray: Editor.prototype.csvToArray };
    ui.allowAnimation = false;
    ui.hideDialog = function() {};

    function done(err, xml)
    {
      if (!settled)
      {
        settled = true;

        if (graph.container.parentNode != null)
        {
          graph.container.parentNode.removeChild(graph.container);
        }

        if (err != null)
        {
          reject((err instanceof Error) ? err : new Error(String(err)));
        }
        else
        {
          resolve(xml);
        }
      }
    }

    ui.handleError = function(e)
    {
      done(e || new Error('CSV import failed'));
    };

    document.body.appendChild(graph.container);

    try
    {
      ui.doImportCsv(text, function()
      {
        try
        {
          done(null, mxUtils.getXml(new mxCodec().encode(graph.getModel())));
        }
        catch (e)
        {
          done(e);
        }
      }, graph, { error: ui.handleError });
    }
    catch (e)
    {
      done(e);
    }
  });
}

/**
 * The draw.io XML of a PlantUML or CSV diagram ('plantuml' or 'csv'). The
 * tool input and the tool result share one conversion.
 */
function convertSourceToXml(format, text)
{
  if (lastSourceConversion != null && lastSourceConversion.format === format &&
      lastSourceConversion.text === text)
  {
    return lastSourceConversion.promise;
  }

  var promise = (format === 'plantuml') ? convertPlantUmlToXml(text) : convertCsvToXml(text);

  lastSourceConversion = { format: format, text: text, promise: promise };
  promise.catch(function()
  {
    if (lastSourceConversion != null && lastSourceConversion.promise === promise)
    {
      lastSourceConversion = null;
    }
  });

  return promise;
}

/**
 * Converts a PlantUML or CSV diagram and shows it. Like a Mermaid result:
 * the cells of the conversion replace what is shown, and the XML passes
 * (postLayout, routing, the routing of placed XML) don't run, since the
 * converters lay the diagram out themselves.
 */
function renderSourceDiagram(format, text, layoutOpts)
{
  var name = (format === 'plantuml') ? 'PlantUML' : 'CSV';
  var opts = Object.assign({}, layoutOpts, { postLayout: null, routing: null,
    autoRoute: false, described: false, replaceMode: true });
  var render = {};

  sourceRender = render;
  mermaidPreviewEl.style.display = 'none';

  waitForGraphViewer()
    .then(whenDocumentLaidOut)
    .then(function() { return convertSourceToXml(format, text); })
    .then(function(xml)
    {
      if (sourceRender !== render)
      {
        return;
      }

      currentMermaidText = null;
      currentSourceFormat = name;
      currentPlantUmlText = (format === 'plantuml') ? text : null;
      finalizeStreamingView(xml, opts);
      sourceRender = null;
    })
    .catch(function(e)
    {
      if (sourceRender !== render)
      {
        return;
      }

      sourceRender = null;
      showError('Failed to convert ' + name + ' diagram: ' + ((e && e.message) || e));
    });
}

// Opens the diagram as #create={...} for its "pop" effect: the cells animate
// in as draw.io creates the diagram. #R (the raw compressed XML) opens without
// it and stays for the plain links (the fallback for clients without the app,
// the tool server). Up to draw.io 32.4.5, a #create link that a host
// re-encodes on the way to the browser (VS Code: encodeURI(uri.toString(true)),
// leaving ':' ',' '+' '/' '=' unescaped) made draw.io ask "All changes will be
// lost!"; the next draw.io release fixes that (drawio-dev 5170e37146,
// 6ee7e71444). The editor is the server's DRAWIO_BASE_URL (editorLinkBase).
function generateDrawioEditUrl(xml)
{
  var encoded = encodeURIComponent(xml);
  var compressed = pako.deflateRaw(encoded);
  var base64 = btoa(Array.from(compressed, function(b) { return String.fromCharCode(b); }).join(""));
  var createObj = { type: "xml", compressed: true, data: base64, effect: "pop" };

  return window.__DRAWIO_EDITOR_URL + "#create=" + encodeURIComponent(JSON.stringify(createObj));
}

// The diagram the viewer shows (currentXml, so a Mermaid diagram keeps its
// source) as an uncompressed .drawio file. An <mxGraphModel> is wrapped in
// the <mxfile><diagram> a .drawio file has; an <mxfile> the model sent is
// already one. The PNG and SVG exports carry the same file, so draw.io
// opens them for editing.
function drawioFileText(xml)
{
  if (xml.trim().indexOf("<mxfile") !== 0)
  {
    return '<mxfile><diagram name="Page-1" id="page-1">' + xml + "</diagram></mxfile>";
  }

  return xml;
}

// The ui/download-file request behind the Export button. The file is
// diagram.drawio, or selection.drawio (name) when only the marked cells go
// (exportSubject).
function drawioFileRequest(xml, name)
{
  return { contents: [{ type: "resource", resource:
    { uri: "file:///" + (name || "diagram") + ".drawio", mimeType: "application/vnd.jgraph.mxfile",
      text: drawioFileText(xml) } }] };
}

// The ui/download-file request behind the Export menu's image entries:
// an SVG goes as text, a PNG (a data URI) as the base64 blob. Both carry the
// .drawio file (exportPng, exportSvg), so they are named as draw.io names
// such files, diagram.drawio.png and diagram.drawio.svg (selection.drawio.png
// and selection.drawio.svg for the marked cells, name).
function imageFileRequest(format, data, name)
{
  var resource = { uri: "file:///" + (name || "diagram") + ".drawio." + format };

  if (format === "png")
  {
    resource.mimeType = "image/png";
    resource.blob = data.substring(data.indexOf(",") + 1);
  }
  else
  {
    resource.mimeType = "image/svg+xml";
    resource.text = data;
  }

  return { contents: [{ type: "resource", resource: resource }] };
}

// The image formats the Share menu offers to export and to copy, from what
// the host declares (caps, its MCP Apps capabilities) and what the browser
// can do. A host that lacks something gets no entry for it: no host is
// recognized by name. Export needs the host's downloadFile; Copy as Image and
// Copy as SVG need the host to grant clipboardWrite and the browser to write
// a ClipboardItem. PNG needs a canvas that an SVG with HTML labels doesn't
// taint (Editor.useCanvasForExport).
function toolbarMenuFormats(caps, browser)
{
  var files = [];
  var copy = [];

  if (caps != null && caps.downloadFile != null)
  {
    if (browser.canvasExport)
    {
      files.push("png");
    }

    files.push("svg");
  }

  var clipboardGranted = caps != null && caps.sandbox != null &&
    caps.sandbox.permissions != null && caps.sandbox.permissions.clipboardWrite != null;

  if (clipboardGranted && browser.clipboardItems)
  {
    if (browser.canvasExport)
    {
      copy.push("png");
    }

    copy.push("svg");
  }

  return { export: files, copy: copy };
}

// The longest link Share > Copy link copies, as draw.io's (EmbedDialog.
// maxLinkLength): the address bar of Chrome keeps 32 KiB, and mail and chat
// apps cut long links off. A longer diagram goes as a file or as XML. As in
// draw.io it counts the whole link, its base with the parameters too.
var SHARE_LINK_MAX_LENGTH = 32768;

// The link of Share > Copy link for a diagram (xml): base (viewerLinkBase,
// window.__DRAWIO_VIEWER_URL) with the diagram after the #, compressed as
// draw.io's #R links (Graph.compress, EditorUi.createLink). A browser sends
// no hash to a server, so the diagram stays in the link.
function shareLink(xml, base)
{
  var compressed = pako.deflateRaw(encodeURIComponent(xml));
  var base64 = btoa(Array.from(compressed, function(b) { return String.fromCharCode(b); }).join(""));

  return base + "#R" + encodeURIComponent(base64);
}

// The entries of the Share menu, grouped as draw.io's Share menu
// (Menus.getShareMenuGroups): a caption ({caption}) over Share and Present,
// then entries {action, label, hint, glyph, disabled}. Share has Copy link
// (shareLink), Copy as XML, the image formats (formats, from
// toolbarMenuFormats) and Export where the host saves files; Present has
// Explore. Copy link and Copy as XML need nothing from the host, so the menu
// has entries with every host. The labels are those of draw.io (its Edit menu
// has Copy as Image and Copy as SVG, its File menu Export as). While cells
// are marked (selected), every entry but Explore takes only them and says so.
// options: linkLength, the length of the link (longer than
// SHARE_LINK_MAX_LENGTH, Copy link is disabled and its hint points to Export
// or Copy as XML); explore, true where a shape has a connection, false where
// none has (disabled), null where the tool call didn't ask for it (its
// explore, exploreOffered) or the viewer has no explorer (no Present);
// lightImages, true where the PNG comes in dark colors (offersLightImages):
// a PNG can't follow light and dark mode as an SVG does, so Copy as Light
// Image and Export as Light PNG follow the PNG entries, and the hints say
// which is which.
function shareMenuEntries(formats, selected, options)
{
  options = options || {};
  var what = selected ? "Copy selection as " : "Copy as ";
  var saveAs = selected ? "Export selection as " : "Export as ";
  var entries = [{ caption: "Share" }];
  // The link opens draw.io's viewer, whose Edit button opens a copy in
  // draw.io: nothing edited there comes back to the chat
  var link = { action: "copy.link", label: selected ? "Copy selection as link" : "Copy link", glyph: "link",
    hint: "Opens a copy, edits aren't saved back" };

  if (options.linkLength > SHARE_LINK_MAX_LENGTH)
  {
    link.disabled = true;
    link.hint = "Too large for a link: use " + ((formats.export.length > 0) ? saveAs + ".drawio" : what + "XML");
  }

  entries.push(link);
  entries.push({ action: "copy.xml", label: what + "XML", hint: "To paste into draw.io", glyph: "copy" });

  var copyLabels = { png: "Image", svg: "SVG" };
  var copyHints = { png: "A picture to paste anywhere", svg: "A vector image to paste anywhere" };

  if (options.lightImages)
  {
    copyHints.png = "In dark colors, as shown";
  }

  formats.copy.forEach(function(format)
  {
    entries.push({ action: "copy." + format, label: what + copyLabels[format], hint: copyHints[format],
      glyph: "copy" });

    if (format == "png" && options.lightImages)
    {
      entries.push({ action: "copy.lightpng", label: what + "Light Image", hint: "In light colors, for light pages",
        glyph: "copy" });
    }
  });

  // Export as .drawio needs what the image formats need: the host's
  // downloadFile, which always brings SVG
  if (formats.export.length > 0)
  {
    var exportHints = { png: "A picture that opens in draw.io", svg: "A vector image that opens in draw.io" };

    if (options.lightImages)
    {
      exportHints.png = "In dark colors, opens in draw.io";
    }

    entries.push({ action: "export.drawio", label: saveAs + ".drawio", hint: "A file to edit in draw.io",
      glyph: "export" });

    formats.export.forEach(function(format)
    {
      entries.push({ action: "export." + format, label: saveAs + format.toUpperCase(), hint: exportHints[format],
        glyph: "export" });

      if (format == "png" && options.lightImages)
      {
        entries.push({ action: "export.lightpng", label: saveAs + "Light PNG",
          hint: "In light colors, opens in draw.io", glyph: "export" });
      }
    });
  }

  if (options.explore != null)
  {
    var explore = { action: "present.explore", label: "Explore", hint: "Follow the connections", glyph: "explore" };

    if (!options.explore)
    {
      explore.disabled = true;
      explore.hint = "No shape has a connection";
    }

    entries.push({ caption: "Present" });
    entries.push(explore);
  }

  return entries;
}

// The tooltip and accessible name of Share, by button id. With nothing
// marked (count 0) they are those of the HTML: it takes the whole diagram.
// While cells are marked they say that only the marked cells go, and how
// many.
function exportButtonTitles(count)
{
  if (count == 0)
  {
    return {
      "share-btn": { title: "Share, copy or export the diagram", label: "Share" }
    };
  }

  var shapes = (count == 1) ? "1 shape" : count + " shapes";

  return {
    "share-btn": { title: "Share, copy or export the selection (" + shapes + ")", label: "Share selection" }
  };
}

// What Copy as SVG puts on the clipboard for an SVG (svg, its markup;
// dataUri, the same as a data URI), by MIME type. As draw.io's Copy as SVG
// does, an <img> as HTML, and image/svg+xml only where the browser writes it
// (svgType, ClipboardItem.supports: Chrome from 124, not Firefox or Safari),
// since a ClipboardItem with a type the browser doesn't write fails as a
// whole. The markup also goes as text, for editors and a browser without
// the SVG type.
function svgClipboardTexts(svg, dataUri, svgType)
{
  var tag = svg.match(/<svg[^>]*>/);
  var size = function(name)
  {
    var value = (tag != null) ? tag[0].match(new RegExp(' ' + name + '="([0-9.]+)')) : null;

    return (value != null) ? ' ' + name + '="' + Math.round(parseFloat(value[1])) + '"' : '';
  };
  var texts = { 'text/html': '<img src="' + dataUri + '"' + size('width') + size('height') + '>',
    'text/plain': svg };

  if (svgType)
  {
    texts['image/svg+xml'] = svg;
  }

  return texts;
}

// Injects the ELK layout selector into the round-tripped Mermaid source so a
// re-edit in draw.io reproduces the layered ELK layout (drawio-dev's
// isMermaidElkFlowchart() trigger fires and re-renders through its ElkLayout
// post-pass instead of the dagre default).
//
// Since Mermaid v10.5.0 the %%{init}%% directive form is deprecated in favor of
// the YAML-frontmatter config block, so we emit a "config: { layout: elk }".
// drawio-mermaid maps config.layout === 'elk' to the same path the old
// flowchart.defaultRenderer:elk directive triggered, and drawio-dev still
// recognizes BOTH on re-edit (back-compat with already-saved diagrams).
//
// Placement rules: the config key must live INSIDE the frontmatter (Mermaid
// only honors frontmatter at the very start of the document). So:
//  - no frontmatter         -> emit a minimal "--- config: layout: elk ---" block
//  - frontmatter, no config -> append a config block before the closing ---
//  - frontmatter + config   -> nest "layout: elk" as the first child of config
// An explicit renderer/layout already present (old directive, or any layout key
// in the frontmatter) is respected and left untouched.
//
// Canonical implementation: shared/mermaid-elk.js (withElkLayout), used by the
// server side of this file and by the tool server. This copy lives inside the
// self-contained app HTML, which can't import — keep the two in sync.
function withElkRenderer(text)
{
  if (text == null) return text;
  // Old %%{init ... defaultRenderer: "elk"}%% directive is still honored on
  // re-edit; if present, leave the source untouched.
  if (/defaultRenderer/i.test(text)) return text;

  var fm = /^(---[ \\t]*\\r?\\n)([\\s\\S]*?)(---[ \\t]*\\r?\\n)/.exec(text);

  // No frontmatter: emit a minimal block carrying just the ELK layout config.
  if (fm == null)
  {
    return '---\\nconfig:\\n  layout: elk\\n---\\n' + text;
  }

  var open = fm[1], body = fm[2], close = fm[3];
  var rest = text.substring(fm[0].length);

  // Respect an explicit layout already declared in the frontmatter.
  if (/(?:^|\\n)[ \\t]*layout[ \\t]*:/.test(body)) return text;

  // Existing config: block -> nest "layout: elk" as its first child, matching
  // the indentation of the block's existing children (falls back to one level
  // deeper than config: when the block is empty).
  var cfg = /(?:^|\\n)([ \\t]*)config[ \\t]*:[ \\t]*\\r?\\n/.exec(body);

  if (cfg != null)
  {
    var at = cfg.index + cfg[0].length;
    var child = /^([ \\t]+)\\S/.exec(body.substring(at));
    var indent = child ? child[1] : (cfg[1] + '  ');
    body = body.substring(0, at) + indent + 'layout: elk\\n' + body.substring(at);
    return open + body + close + rest;
  }

  // Frontmatter present but no config: block -> append one before the closer.
  return open + body + 'config:\\n  layout: elk\\n' + close + rest;
}

/**
 * The page settings of a diagram, from its mxGraphModel node (or null): the
 * page color (background="#0f172a"), shadow="1" and adaptiveColors. The
 * viewer's graph has none of them, since it merges only the cells, so the
 * card shows the page color and the image exports take all three from here
 * (currentPage).
 */
function diagramPage(node)
{
  var bg = (node != null) ? node.getAttribute('background') : null;

  return {
    background: (bg != null && bg != '' && bg != 'none' && bg != 'default') ? bg : null,
    shadow: node != null && node.getAttribute('shadow') == '1',
    adaptiveColors: (node != null) ? node.getAttribute('adaptiveColors') : null
  };
}

// The page settings of the diagram shown (see applyDiagramBackground)
var currentPage = diagramPage(null);

/**
 * Paints the viewer's canvas with the diagram's page background
 * (mxGraphModel background="#0f172a"), as draw.io does: a dark or blueprint
 * theme puts light text on its own background, which the viewer's light
 * card would hide. Without one, the card keeps the host's theme. Keeps the
 * diagram's page settings in currentPage for the image exports.
 *
 * @param {string} xml - mxGraphModel or mxfile XML
 */
function applyDiagramBackground(xml)
{
  var node = null;

  try
  {
    var models = mxUtils.parseXml(xml).getElementsByTagName('mxGraphModel');
    node = (models.length > 0) ? models[0] : null;
  }
  catch (e)
  {
    node = null;
  }

  currentPage = diagramPage(node);

  if (currentPage.background != null)
  {
    containerEl.style.setProperty('--viewer-card-bg', currentPage.background);
  }
  else
  {
    containerEl.style.removeProperty('--viewer-card-bg');
  }
}

/**
 * Sets the authoritative diagram XML behind "Open in draw.io" and the
 * Share menu's Copy as XML. Mermaid-derived diagrams are wrapped via the bundle's
 * mxMermaidToDrawio.wrapGroup (same code path drawio-dev uses) so the source
 * round-trips on reopen; plain-XML diagrams (currentMermaidText == null) are
 * stored verbatim. The live streamGraph preview is intentionally left
 * unwrapped so the ELK post-layout pass keeps operating on the flat cells.
 *
 * When the viewer is currently showing a layered ELK layout (currentLayoutState
 * is 'vertical' / 'horizontal' — set by an explicit verticalFlow/horizontalFlow
 * postLayout or the layout-toggle button), the stored Mermaid source gets the
 * ELK layout config (frontmatter "config: { layout: elk }", via withElkRenderer)
 * so a re-edit in draw.io re-runs through ELK — drawio-dev already applies its
 * ElkLayout post-pass to elk-flowchart sources. Start/end pins are deliberately
 * NOT carried in the config: Mermaid's ELK renderer accepts no such hints, and
 * the baked geometry already round-trips on plain open/copy, so passing cell IDs
 * in metadata would only add a fragile coupling for no layout gain.
 */
function commitDiagramXml(xml)
{
  var out = xml;

  // PlantUML: wrapped in the group draw.io makes on insert, which keeps the
  // source, so the diagram can be edited as PlantUML in draw.io
  if (currentPlantUmlText != null && currentMermaidText == null &&
      typeof mxPlantUmlToDrawio !== 'undefined' &&
      typeof mxPlantUmlToDrawio.wrapGroup === 'function')
  {
    try
    {
      out = mxPlantUmlToDrawio.wrapGroup(xml, currentPlantUmlText, null);
    }
    catch (e)
    {
      out = xml;
    }
  }
  else if (currentMermaidText != null &&
      typeof mxMermaidToDrawio !== 'undefined' &&
      typeof mxMermaidToDrawio.wrapGroup === 'function')
  {
    var elkLive = (currentLayoutState === 'vertical' ||
                   currentLayoutState === 'horizontal');
    var wrapText = elkLive ? withElkRenderer(currentMermaidText) : currentMermaidText;

    try
    {
      // normalize: shift the wrapper's children so the padded
      // transparentBounds group starts exactly at (0,0) — without it the
      // padded bounds begin at (-groupPadding,-groupPadding) and draw.io
      // extends the page above/left of the origin on "Open in draw.io".
      // version: stored in mermaidData, so draw.io re-converts the source
      // with the defaults it was previewed with when it is edited
      out = mxMermaidToDrawio.wrapGroup(xml, wrapText, null,
        {normalize: true, version: MERMAID_DEFAULTS_VERSION});
    }
    catch (e)
    {
      out = xml;
    }
  }

  currentXml = out;
  drawioEditUrl = generateDrawioEditUrl(out);
  setOpenInAppUrl(drawioEditUrl);
  updateOpenFallbackUrl();
  // The selection follows the diagram: cells it no longer has are dropped,
  // and the update below carries what is left
  refreshSelectionHighlights();
  scheduleModelContext(xml);
}

// --- Links out of the sandbox ---
//
// The sandbox has no allow-popups, so links open through the host. In ChatGPT,
// ui/open-link shows a link check that prints the whole URL; for a #create
// link it is taller than the window, which cuts off its buttons. ChatGPT's
// window.openai.openExternal trusts the targets in openai/widgetCSP
// redirect_domains (see the app resource). redirectUrl: false keeps ChatGPT
// from appending ?redirectUrl=…, which would end up in the #create hash.
//
// Elsewhere ui/open-link can be refused, and nothing opens: Claude answers
// isError when the user dismisses its "Open external link" confirmation, and
// also without showing it while another approval waits; the spec allows a
// JSON-RPC error (-32000), and the SDK rejects when the host doesn't answer
// in time. Then onFailure(error) runs, which shows the link to copy
// (showOpenFallback). The request goes out within the click, since Claude
// skips its confirmation for the listing's allowed link URIs only after a
// user gesture. Returns a promise of whether the host took the link (ChatGPT
// excepted: openExternal answers nothing).
function openUrl(url, onFailure)
{
  if (window.openai != null && typeof window.openai.openExternal === 'function')
  {
    try
    {
      window.openai.openExternal({ href: url, redirectUrl: false });
      console.log('[open-link] openExternal', url.length);

      return;
    }
    catch (e)
    {
      console.log('[open-link] openExternal failed', e && e.message);
    }
  }

  // A host that doesn't declare openLinks may still answer ui/open-link, and
  // a refusal shows the fallback, so it is asked anyway
  var caps = (typeof app.getHostCapabilities === 'function') ? app.getHostCapabilities() : null;

  if (caps != null && caps.openLinks == null)
  {
    console.log('[open-link] the host does not declare openLinks', url.length);
  }

  function failed(error)
  {
    console.log('[open-link] failed', url.length, error);

    if (onFailure != null)
    {
      onFailure(error);
    }

    return false;
  }

  function describe(e)
  {
    if (e == null)
    {
      return 'unknown error';
    }

    return ((e.code != null) ? e.code + ' ' : '') + String(e.message || e);
  }

  // A request that throws fails as a refused one, after the click too
  var request;

  try
  {
    request = app.openLink({ url: url });
  }
  catch (e)
  {
    request = Promise.reject(e);
  }

  return Promise.resolve(request).then(function(result)
  {
    if (result != null && result.isError)
    {
      return failed('isError ' + JSON.stringify(result).substring(0, 300));
    }

    console.log('[open-link] ui/open-link', url.length);

    return true;
  }, function(e)
  {
    return failed(describe(e));
  });
}

// ChatGPT's fullscreen header has its own "Open in draw.io" button. Without a
// target it opens the component's iframe path on ui.domain, which is Claude's
// sandbox domain, so it answered "Not Found". It opens the diagram instead.
function setOpenInAppUrl(url)
{
  if (window.openai != null && typeof window.openai.setOpenInAppUrl === 'function')
  {
    try
    {
      window.openai.setOpenInAppUrl({ href: url });
    }
    catch (e)
    {
      console.log('[open-link] setOpenInAppUrl failed', e && e.message);
    }
  }
}

// --- The diagram as shown, for the model ---
//
// The model only has the arguments it sent. When the viewer shows something
// else, the model gets the diagram as shown, so a follow-up edits that instead
// of redrawing from its own input: Mermaid converted to draw.io XML, a layout
// or routing pass, the user's layout toggle (and the user's own edits, once
// the viewer has an editor). Plain XML shown as sent isn't repeated. Once
// sent, every later change is sent too, so the model's copy stays current;
// the host keeps only the last update and passes it on with the next message.

// Above this size the XML isn't sent: it would crowd the model's context.
var MODEL_CONTEXT_MAX_CHARS = 60000;
var modelContextSent = false;
var routingApplied = false;
var modelContextTimer = null;
// The last ui/update-model-context request, settled or not
var modelContextInFlight = Promise.resolve();

/**
 * The text the model gets: what the diagram is and how to change it, then
 * the flat draw.io XML as shown (for Mermaid, the converted cells, not the
 * wrapper "Open in draw.io" uses). Returns null when the model already has
 * the diagram (plain XML without a pass, nothing sent before) or the XML is
 * too large.
 */
function modelContextText(xml, mermaidText, layoutState, routed, alreadySent, maxChars, described, layoutKey, sourceFormat)
{
  var laidOut = (layoutState === 'vertical' || layoutState === 'horizontal');
  // The format the diagram was converted from: Mermaid, PlantUML or CSV
  var converted = (mermaidText != null) ? 'Mermaid' : (sourceFormat || null);

  if (xml == null || xml.length > maxChars ||
      (converted == null && !laidOut && !routed && !alreadySent))
  {
    return null;
  }

  var what = (converted != null) ? 'your ' + converted + ' diagram converted to draw.io XML' :
    described ? 'your description laid out as draw.io XML' : 'draw.io XML';

  if (laidOut)
  {
    what += ', laid out ' + ((layoutState === 'horizontal') ? 'left to right' : 'top to bottom');
  }

  if (routed)
  {
    what += ', with the connectors routed around the shapes';
  }

  var how = 'To change it, start from this XML and pass it to create_diagram as xml, without postLayout or routing so the positions stay.';

  if (converted != null)
  {
    how = 'Changes ' + converted + ' can express can still be made in the ' + converted + ' source. For others, such as positions or the style of single shapes, ' +
      'start from this XML and pass it to create_diagram as xml, without postLayout or routing so the positions stay.';
  }

  // A description is changed where it was written: a new layout of the
  // whole description keeps the ids. The XML is for what a description
  // can't say.
  // With the layout of the result, the shapes a change doesn't touch stay
  // where they are (shared/semantic/keep.js).
  if (described)
  {
    how = 'To change what it contains, call create_semantic_diagram again with the whole changed description and the same ids' +
      ((layoutKey != null) ? ', the same row and col for what stays where it is, and layout "' + layoutKey + '". ' : '. ') +
      'To move or restyle single shapes, start from this XML and pass it to create_diagram as xml, without postLayout or routing so the positions stay.';
  }

  return 'The draw.io diagram as the user sees it now (' + what + '). ' + how + '\\n\\n' + xml;
}

// Coalesces the commits of one render (the diagram, then its layout pass).
// The layout and routing state is taken with the XML: the first commit of a
// render comes before the layout state is set, and describes the XML before
// the pass.
function scheduleModelContext(xml)
{
  var mermaidText = currentMermaidText;
  var sourceFormat = currentSourceFormat;
  var layoutState = currentLayoutState;
  var routed = routingApplied;
  var described = shownFromDescription;
  var layoutKey = shownFromDescription ? shownLayoutKey : null;

  if (modelContextTimer != null)
  {
    clearTimeout(modelContextTimer);
  }

  // The chip waits for the check of what is shown now
  hideFixLayoutChip();

  modelContextTimer = setTimeout(function()
  {
    modelContextTimer = null;

    // The layout check measures the labels: a web font (Recursive in
    // Mermaid diagrams) still loading would make them the wrong width
    whenFontsReady(function()
    {
      sendModelContext(xml, mermaidText, layoutState, routed, described, layoutKey, sourceFormat);
    }, 2000);
  }, 500);
}

function whenFontsReady(fn, maxWait)
{
  var called = false;

  function once()
  {
    if (!called)
    {
      called = true;
      fn();
    }
  }

  if (document.fonts != null && document.fonts.ready != null &&
      typeof document.fonts.ready.then === 'function')
  {
    document.fonts.ready.then(once, once);
    setTimeout(once, maxWait);
  }
  else
  {
    once();
  }
}

// A PNG of the diagram as shown, for hosts that accept images in
// ui/update-model-context (hostCapabilities.updateModelContext.image): the
// model can't tell from the XML how wide a label comes out, where draw.io
// routes a line or what overlaps (#92). Made with draw.io's own client-side
// export (Editor.prototype.exportToCanvas, in the viewer bundle) on an
// Editor object without an editor.
var MODEL_IMAGE_MAX_SIDE = 1568;
var MODEL_IMAGE_MAX_SCALE = 2;
var modelImageSeq = 0;
var modelContextCapsLogged = false;

// ChatGPT shows every context block as an attachment in the message box;
// until that is tested with an image, it gets the text only.
function hostAcceptsContextImages(caps, isChatGpt)
{
  return !isChatGpt && caps != null && caps.updateModelContext != null &&
    caps.updateModelContext.image != null;
}

// The scheme the diagram is painted in: adaptive colors are light-dark()
// values, so a probe's resolved color says which side is used, whatever set
// it (the host's color-scheme on the iframe, the system setting).
function graphUsesDarkScheme(graph)
{
  try
  {
    var probe = document.createElement('div');
    probe.style.color = 'light-dark(rgb(1, 2, 3), rgb(4, 5, 6))';
    graph.container.appendChild(probe);
    var used = window.getComputedStyle(probe).color;
    probe.parentNode.removeChild(probe);

    if (used == 'rgb(4, 5, 6)' || used == 'rgb(1, 2, 3)')
    {
      return used == 'rgb(4, 5, 6)';
    }
  }
  catch (e)
  {
    // falls through
  }

  return window.matchMedia != null &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
}

var GENERIC_FONT_FAMILIES = ['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui'];
var FONT_FALLBACK = 'Helvetica, Arial, sans-serif';

function withGenericFontFallback(family)
{
  var names = String(family).split(',');

  for (var i = 0; i < names.length; i++)
  {
    var name = names[i].trim().toLowerCase().split('"').join('').split("'").join('');

    if (GENERIC_FONT_FAMILIES.indexOf(name) >= 0)
    {
      return family;
    }
  }

  return family + ', ' + FONT_FALLBACK;
}

function addGenericFontFallbacks(svgRoot)
{
  var nodes = svgRoot.querySelectorAll('[font-family], [style*="font-family"]');

  for (var i = 0; i < nodes.length; i++)
  {
    var node = nodes[i];
    var attr = node.getAttribute('font-family');

    if (attr != null && attr != '')
    {
      node.setAttribute('font-family', withGenericFontFallback(attr));
    }

    if (node.style != null && node.style.fontFamily != null && node.style.fontFamily != '')
    {
      node.style.fontFamily = withGenericFontFallback(node.style.fontFamily);
    }
  }
}

// The viewer repaints in the other scheme when it changes, so the image is
// sent again (the host keeps only the last update).
var lastModelImageArgs = null;

if (window.matchMedia != null)
{
  var modelImageSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
  var onModelImageSchemeChange = function()
  {
    if (lastModelImageArgs != null)
    {
      console.log('[model-image] color scheme changed, sending again');
      sendModelContextWithImage.apply(null, lastModelImageArgs);
    }
  };

  if (typeof modelImageSchemeQuery.addEventListener === 'function')
  {
    modelImageSchemeQuery.addEventListener('change', onModelImageSchemeChange);
  }
}

// Calls back with { data, width, height, ms } (data: base64 PNG without the
// data: prefix) or null. Remote images are loaded with CORS and inlined; one
// that can't be (no CORS) is left out of the image instead of tainting it.
function renderModelContextImage(graph, callback)
{
  var t0 = Date.now();
  var done = false;

  function finish(result, reason)
  {
    if (!done)
    {
      done = true;

      if (result == null)
      {
        console.log('[model-image] not rendered', reason);
      }

      callback(result);
    }
  }

  if (graph == null || typeof Editor === 'undefined' ||
      typeof Editor.prototype.exportToCanvas !== 'function')
  {
    finish(null, 'no graph or export');
    return;
  }

  try
  {
    var editor = Object.create(Editor.prototype);
    editor.graph = graph;
    // An SVG image can't use the page's web fonts (Recursive of Mermaid
    // diagrams), and without a generic fallback their labels came out in Times.
    editor.convertImages = function(svgRoot, cb, cache, conv)
    {
      addGenericFontFallbacks(svgRoot);
      Editor.prototype.convertImages.call(this, svgRoot, cb, cache, conv);
    };
    var vs = graph.view.scale;
    var b = graph.getGraphBounds();
    var w = b.width / vs;
    var h = b.height / vs;

    if (!(w > 0 && h > 0))
    {
      finish(null, 'empty');
      return;
    }

    var scale = Math.min(MODEL_IMAGE_MAX_SCALE, MODEL_IMAGE_MAX_SIDE / (Math.max(w, h) + 16));
    var dark = graphUsesDarkScheme(graph);
    // No proxy: the editor's converter sends remote images it can't load with
    // CORS through draw.io's image proxy.
    var converter = { convert: function(src) { return src; } };

    // (callback, width, imageCache, background, error, limitHeight,
    // ignoreSelection, scale, transparentBackground, addShadow, converter,
    // graph, border, noCrop, grid, theme)
    editor.exportToCanvas(function(canvas)
    {
      try
      {
        var uri = canvas.toDataURL('image/png');
        finish({ data: uri.substring(uri.indexOf(',') + 1),
          width: canvas.width, height: canvas.height, ms: Date.now() - t0 });
      }
      catch (e)
      {
        finish(null, 'toDataURL ' + (e && e.message));
      }
    }, null, null, null, function(e)
    {
      finish(null, 'export ' + (e && (e.message || e.type)));
    }, false, true, scale, false, false, converter, graph, 8, false, false,
      dark ? 'dark' : null);
  }
  catch (e)
  {
    finish(null, 'exception ' + (e && e.message));
  }
}

// The layout check: what the rendering shows and the XML doesn't, measured
// in the viewer, as text for the model (every host that takes model context
// gets it, the image only some): labels that don't fit their shapes, labelled
// shapes on each other, labels on labels or shapes, connectors through
// shapes, and what goes wrong with a connector itself (edgeLayoutIssues), in
// one line per edge. Sizes in diagram units. It leaves out what overlaps by
// design (unlabelled shapes, frames, sequence messages across lifelines,
// lines that aren't connected at both ends); the rules were tuned on ~600
// generated and hand-made diagrams, where what was left were real defects.
var LAYOUT_CHECK_MAX_ITEMS = 20;
var LAYOUT_CHECK_MAX_CELLS = 400;

function plainLabel(graph, cell)
{
  var label = graph.getLabel(cell);
  var text = (label == null) ? '' : String(label);

  if (graph.isHtmlLabel(cell) && text.indexOf('<') >= 0)
  {
    try
    {
      // DOMParser runs no scripts and loads no images
      text = new DOMParser().parseFromString(text, 'text/html').body.textContent || '';
    }
    catch (e)
    {
      // keeps the markup
    }
  }

  text = text.split(String.fromCharCode(10)).join(' ').trim();

  return (text.length > 40) ? text.substring(0, 37) + '...' : text;
}

function reportCellName(graph, cell)
{
  var text = plainLabel(graph, cell);

  return (text != '') ? '"' + text + '" (id ' + cell.id + ')' : 'id ' + cell.id;
}

function reportShortName(graph, cell)
{
  if (cell == null)
  {
    return 'nothing';
  }

  var text = plainLabel(graph, cell);

  return (text != '') ? '"' + text + '"' : 'id ' + cell.id;
}

function reportEdgeName(graph, edge)
{
  var model = graph.getModel();
  var text = plainLabel(graph, edge);

  return 'The edge ' + ((text != '') ? '"' + text + '" ' : '') + '(id ' + edge.id + ') from ' +
    reportShortName(graph, model.getTerminal(edge, true)) + ' to ' +
    reportShortName(graph, model.getTerminal(edge, false));
}

// The connectors the layout check follows: connected at both ends, not a
// sequence message (they cross the lifelines between their ends), not
// curved (its points are control points, not the line), and not a line
// between unlabelled anchors (sankey flows, git branches, chart axes)
function layoutCheckedConnector(graph, edge, style)
{
  var model = graph.getModel();
  var src = model.getTerminal(edge, true);
  var tgt = model.getTerminal(edge, false);

  return src != null && tgt != null && style.edgeStyle != 'sequenceEdgeStyle' &&
    mxUtils.getValue(style, 'curved', 0) != 1 && (layoutCheckAnchor(graph, src) || layoutCheckAnchor(graph, tgt));
}

// A shape with a label, or one that holds a labelled shape (a card whose
// text is in boxes of its own), as opposed to a dot or a bar
function layoutCheckAnchor(graph, cell)
{
  var model = graph.getModel();
  var st = graph.view.getState(cell);

  if (graph.getLabel(cell) != '')
  {
    return true;
  }

  if (st == null || !model.isVertex(cell))
  {
    return false;
  }

  for (var id in model.cells)
  {
    var c = model.cells[id];
    var cs = (c != cell && model.isVertex(c) && !model.isEdge(model.getParent(c))) ? graph.view.getState(c) : null;

    if (cs != null && graph.getLabel(c) != '' && (model.isAncestor(cell, c) || (cs.x >= st.x && cs.y >= st.y &&
      cs.x + cs.width <= st.x + st.width && cs.y + cs.height <= st.y + st.height)))
    {
      return true;
    }
  }

  return false;
}

function reportOtherEdgeName(graph, edge)
{
  var text = plainLabel(graph, edge);

  return 'the edge ' + ((text != '') ? '"' + text + '" ' : '') + '(id ' + edge.id + ')';
}

// What the layout check finds on edges, besides crossings: an arrowhead
// without room (its last piece of line too short), small steps in a line,
// lines along the border of a container or in a narrow gap between two,
// lines on top of each other, and edge labels on a container's border, on
// another edge's line or turned. Returns [{ edge, kind, text }], in the
// order of the edges.
function edgeLayoutIssues(graph)
{
  var model = graph.getModel();
  var view = graph.view;
  var s = view.scale || 1;
  var edges = [];
  var vertices = [];
  var frames = [];
  var found = [];
  var seen = 0;

  function u(px)
  {
    return Math.round(px / s);
  }

  function len(g)
  {
    return Math.abs(g.q.x - g.p.x) + Math.abs(g.q.y - g.p.y);
  }

  // The pieces of line as drawn: points less than half a unit apart are one
  // point (draw.io skips them for the direction of an arrowhead), and
  // pieces in one direction are one piece
  function segments(state)
  {
    var pts = [];
    var result = [];

    for (var k = 0; k < state.absolutePoints.length; k++)
    {
      var p = state.absolutePoints[k];
      var prev = pts[pts.length - 1];

      if (p != null && (prev == null || Math.abs(p.x - prev.x) >= 0.5 * s || Math.abs(p.y - prev.y) >= 0.5 * s))
      {
        pts.push(p);
      }
    }

    for (var k = 1; k < pts.length; k++)
    {
      var g = { p: pts[k - 1], q: pts[k] };
      var last = result[result.length - 1];

      g.vert = Math.abs(g.p.x - g.q.x) < 0.5;
      g.hor = Math.abs(g.p.y - g.q.y) < 0.5;

      if (last != null && ((g.vert && last.vert && (g.q.y - g.p.y) * (last.q.y - last.p.y) > 0) ||
        (g.hor && last.hor && (g.q.x - g.p.x) * (last.q.x - last.p.x) > 0)))
      {
        last.q = g.q;
        g = last;
      }
      else
      {
        result.push(g);
      }

      g.len = len(g);
    }

    return result;
  }

  // Does the segment touch the box (Liang-Barsky)?
  function hits(p, q, r)
  {
    var dx = q.x - p.x, dy = q.y - p.y, t0 = 0, t1 = 1;
    var P = [-dx, dx, -dy, dy];
    var Q = [p.x - r.x, r.x + r.w - p.x, p.y - r.y, r.y + r.h - p.y];

    if (r.w <= 0 || r.h <= 0) return false;

    for (var i = 0; i < 4; i++)
    {
      if (P[i] == 0)
      {
        if (Q[i] < 0) return false;
      }
      else
      {
        var t = Q[i] / P[i];

        if (P[i] < 0)
        {
          if (t > t1) return false;
          if (t > t0) t0 = t;
        }
        else
        {
          if (t < t0) return false;
          if (t < t1) t1 = t;
        }
      }
    }

    return t0 <= t1;
  }

  // How far two axis-parallel segments run on top of each other
  function shared(a, b)
  {
    if (a.vert && b.vert && Math.abs(a.p.x - b.p.x) < 1.5 * s)
    {
      return Math.min(Math.max(a.p.y, a.q.y), Math.max(b.p.y, b.q.y)) -
        Math.max(Math.min(a.p.y, a.q.y), Math.min(b.p.y, b.q.y));
    }

    if (a.hor && b.hor && Math.abs(a.p.y - b.p.y) < 1.5 * s)
    {
      return Math.min(Math.max(a.p.x, a.q.x), Math.max(b.p.x, b.q.x)) -
        Math.max(Math.min(a.p.x, a.q.x), Math.min(b.p.x, b.q.x));
    }

    return 0;
  }

  // Lines of one look: color, width and dash (arrowheads are only at the
  // ends, so lines that differ in them still read as one where they meet)
  function looksSame(a, b)
  {
    return String(a.strokeColor) == String(b.strokeColor) &&
      (parseFloat(a.strokeWidth) || 1) == (parseFloat(b.strokeWidth) || 1) && (a.dashed == 1) == (b.dashed == 1);
  }

  function report(e, kind, text)
  {
    found.push({ edge: e.cell, kind: kind, text: text });
  }

  for (var id in model.cells)
  {
    var cell = model.cells[id];
    var state = view.getState(cell);

    if (state == null || cell == model.getRoot() || model.getParent(cell) == model.getRoot() ||
      !graph.isCellVisible(cell))
    {
      continue;
    }

    if (++seen > LAYOUT_CHECK_MAX_CELLS)
    {
      break;
    }

    if (model.isEdge(cell))
    {
      if (state.absolutePoints != null && state.absolutePoints.length > 1 &&
        layoutCheckedConnector(graph, cell, state.style))
      {
        edges.push({ cell: cell, style: state.style, pts: state.absolutePoints, segs: segments(state),
          text: state.text });
      }
    }
    else if (model.isVertex(cell) && !model.isEdge(model.getParent(cell)))
    {
      vertices.push(state);
    }
  }

  // Frames: containers and shapes drawn around smaller shapes, with an
  // outline whose sides are the bounds
  for (var i = 0; i < vertices.length; i++)
  {
    var a = vertices[i];
    var perimeter = a.style.perimeter;
    var square = perimeter == null || perimeter == 'rectanglePerimeter' ||
      (typeof mxPerimeter !== 'undefined' && perimeter == mxPerimeter.RectanglePerimeter);

    if (!square || mxUtils.getValue(a.style, 'strokeColor', 'none') == 'none' || a.style.shape == 'image' ||
      a.style.shape == 'text')
    {
      continue;
    }

    for (var j = 0; j < vertices.length; j++)
    {
      var b = vertices[j];

      if (b != a && (model.getParent(b.cell) == a.cell || (b.x >= a.x && b.y >= a.y &&
        b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height &&
        4 * b.width * b.height < a.width * a.height)))
      {
        frames.push({ cell: a.cell, x: a.x, y: a.y, w: a.width, h: a.height });
        break;
      }
    }
  }

  function inside(f, g)
  {
    return g.x >= f.x && g.y >= f.y && g.x + g.w <= f.x + f.w && g.y + g.h <= f.y + f.h;
  }

  for (var i = 0; i < edges.length; i++)
  {
    var e = edges[i];
    var sg = e.segs;
    var tgt = model.getTerminal(e.cell, false);

    if (sg.length == 0)
    {
      continue;
    }

    // An arrowhead takes its direction from the piece of line it sits on:
    // shorter than the arrowhead, it points along the side or over the bend
    var sw = parseFloat(mxUtils.getValue(e.style, 'strokeWidth', 1)) || 1;
    var ends = [{ key: 'endArrow', size: 'endSize', g: sg[sg.length - 1], k: sg.length - 1,
      term: model.getTerminal(e.cell, false), text: 'ends with only ' },
      { key: 'startArrow', size: 'startSize', g: sg[0], k: 0, term: model.getTerminal(e.cell, true),
      text: 'starts with only ' }];
    var short = {};

    for (var k = 0; k < ends.length && sg.length > 1; k++)
    {
      // (from half its length on, it reads)
      var need = (parseFloat(mxUtils.getValue(e.style, ends[k].size, 6)) + sw) * s / 2;

      if (mxUtils.getValue(e.style, ends[k].key, 'none') != 'none' && ends[k].g.len < need && short[ends[k].k] == null)
      {
        short[ends[k].k] = 1;
        report(e, 'arrow', ends[k].text + (Math.round(ends[k].g.len / s * 10) / 10) + ' of straight line at ' +
          reportShortName(graph, ends[k].term) + ', too short for its arrowhead');
      }
    }

    // A step of a unit or two: on a rounded line its two corners make an S,
    // on a square one it shows from 1.5
    var minStep = ((mxUtils.getValue(e.style, 'rounded', 0) == 1) ? 1 : 1.5) * s;

    for (var k = 0; k < sg.length; k++)
    {
      if (sg.length > 1 && sg[k].len >= minStep && sg[k].len < 3 * s && short[k] == null)
      {
        report(e, 'step', 'has a step of ' + (Math.round(sg[k].len / s * 10) / 10) + ' in its line ' +
          ((k == 0) ? 'at its start' : ((k == sg.length - 1) ? 'at its end' : 'between two bends')));
        break;
      }
    }

    // Along a frame's border, or in a narrow gap between two frames side by
    // side. Keyed by cell id, without a prototype: an id such as
    // "constructor" is a key like any other.
    var along = Object.create(null);
    var gaps = Object.create(null);

    for (var k = 0; k < sg.length; k++)
    {
      var g = sg[k];

      if ((!g.vert && !g.hor) || g.len < 20 * s)
      {
        continue;
      }

      var at = g.vert ? g.p.x : g.p.y;
      var lo = g.vert ? Math.min(g.p.y, g.q.y) : Math.min(g.p.x, g.q.x);
      var hi = g.vert ? Math.max(g.p.y, g.q.y) : Math.max(g.p.x, g.q.x);
      var beside = [];

      for (var f = 0; f < frames.length; f++)
      {
        var fr = frames[f];
        var from = g.vert ? fr.x : fr.y;
        var to = from + (g.vert ? fr.w : fr.h);
        var flo = g.vert ? fr.y : fr.x;
        var fhi = flo + (g.vert ? fr.h : fr.w);

        if (Math.min(hi, fhi) - Math.max(lo, flo) < 20 * s)
        {
          continue;
        }

        var d = Math.min(Math.abs(at - from), Math.abs(at - to));

        if (d <= 4 * s && along[fr.cell.id] == null)
        {
          along[fr.cell.id] = 1;
          report(e, 'border', ((d < 1 * s) ? 'runs on the border of ' : 'runs along the border of ') +
            reportCellName(graph, fr.cell) + ((d < 1 * s) ? '' : ', ' + u(d) + ' away'));
        }

        if (at > to || at < from)
        {
          beside.push({ fr: fr, side: (at > to) ? to : from, left: at > to });
        }
      }

      for (var m = 0; m < beside.length; m++)
      {
        for (var n = 0; n < beside.length; n++)
        {
          var A = beside[m], B = beside[n];
          var gap = B.side - A.side;

          if (A.left && !B.left && gap < 30 * s && !inside(A.fr, B.fr) && !inside(B.fr, A.fr) &&
            gaps[A.fr.cell.id + ' ' + B.fr.cell.id] == null)
          {
            gaps[A.fr.cell.id + ' ' + B.fr.cell.id] = 1;
            report(e, 'gap', 'runs in the gap of ' + u(gap) + ' between the borders of ' +
              reportCellName(graph, A.fr.cell) + ' and ' + reportCellName(graph, B.fr.cell));
          }
        }
      }
    }

    // On top of another edge: one hides the other, or both join the same two
    // shapes. Lines of one look that meet on their way (a bus, a merge into
    // one point, the trunk of a tree) are drawn so on purpose.
    for (var j = i + 1; j < edges.length; j++)
    {
      var o = edges[j];
      var run = 0;

      for (var k = 0; k < sg.length; k++)
      {
        for (var m = 0; m < o.segs.length; m++)
        {
          run += Math.max(0, shared(sg[k], o.segs[m]));
        }
      }

      if (run <= 10 * s)
      {
        continue;
      }

      var es = model.getTerminal(e.cell, true), et = model.getTerminal(e.cell, false);
      var os = model.getTerminal(o.cell, true), ot = model.getTerminal(o.cell, false);
      var merge = looksSame(e.style, o.style) && !((es == os && et == ot) || (es == ot && et == os));

      if (!merge)
      {
        report(e, 'overlap', 'runs on top of ' + reportOtherEdgeName(graph, o.cell) + ' for ' + u(run));
      }
    }

    // The label: turned, on a frame's border or on another edge's line
    var bb = (e.text != null && plainLabel(graph, e.cell) != '') ? e.text.boundingBox : null;

    if (bb == null || bb.width <= 4 * s || bb.height <= 4 * s)
    {
      continue;
    }

    if (mxUtils.getValue(e.style, 'horizontal', 1) == 0)
    {
      report(e, 'turned', 'has a turned label (horizontal=0) that covers ' + u(Math.max(bb.width, bb.height)) +
        ' of its line');
    }

    // (the box has the spacing around the text)
    var r = { x: bb.x + 2 * s, y: bb.y + 2 * s, w: bb.width - 4 * s, h: bb.height - 4 * s };

    for (var f = 0; f < frames.length; f++)
    {
      var fr = frames[f];

      if (hits({ x: fr.x, y: fr.y }, { x: fr.x, y: fr.y + fr.h }, r) ||
        hits({ x: fr.x + fr.w, y: fr.y }, { x: fr.x + fr.w, y: fr.y + fr.h }, r) ||
        hits({ x: fr.x, y: fr.y }, { x: fr.x + fr.w, y: fr.y }, r) ||
        hits({ x: fr.x, y: fr.y + fr.h }, { x: fr.x + fr.w, y: fr.y + fr.h }, r))
      {
        report(e, 'labelBorder', 'has its label on the border of ' + reportCellName(graph, fr.cell));
        break;
      }
    }

    for (var j = 0; j < edges.length; j++)
    {
      var o = edges[j];
      var hit = false;

      for (var m = 0; m < o.segs.length && o != e && !hit; m++)
      {
        var q = o.segs[m];
        var own = false;

        // (where the other edge runs on this one, it is this line)
        for (var k = 0; k < sg.length && !own; k++)
        {
          own = shared(sg[k], q) > 0;
        }

        hit = !own && hits(q.p, q.q, r);
      }

      if (hit)
      {
        report(e, 'labelLine', 'has its label on the line of ' + reportOtherEdgeName(graph, o.cell));
        break;
      }
    }
  }

  return found;
}

// Returns { text, count } or null.
function layoutCheck(graph)
{
  if (graph == null)
  {
    return null;
  }

  var model = graph.getModel();
  var view = graph.view;
  var s = view.scale || 1;
  var tol = 2 * s;
  var items = [];
  var leaves = [];
  var labels = [];
  var seen = 0;

  function u(px)
  {
    return Math.round(px / s);
  }

  function overlap(a, b, min)
  {
    var w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    var h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    min = (min != null) ? min : tol;

    return (w > min && h > min) ? { w: w, h: h } : null;
  }

  function contains(a, b)
  {
    return a.x <= b.x + tol && a.y <= b.y + tol && a.x + a.w >= b.x + b.w - tol && a.y + a.h >= b.y + b.h - tol;
  }

  function related(a, b)
  {
    return a == b || model.isAncestor(a, b) || model.isAncestor(b, a);
  }

  function owner(cell)
  {
    // the edge of an edge label cell
    return model.isEdge(model.getParent(cell)) ? model.getParent(cell) : cell;
  }

  function isTextLike(style)
  {
    return style.shape == 'text' || (mxUtils.getValue(style, 'fillColor', 'none') == 'none' &&
      mxUtils.getValue(style, 'strokeColor', 'none') == 'none' && style.shape != 'image' &&
      String(style.shape || '').indexOf('mxgraph.') != 0);
  }

  function vertexChildren(cell)
  {
    var n = 0;

    for (var i = 0; i < model.getChildCount(cell); i++)
    {
      if (model.isVertex(model.getChildAt(cell, i))) n++;
    }

    return n;
  }

  for (var id in model.cells)
  {
    var cell = model.cells[id];
    var state = view.getState(cell);

    if (state == null || cell == model.getRoot() || model.getParent(cell) == model.getRoot() ||
      !graph.isCellVisible(cell))
    {
      continue;
    }

    if (++seen > LAYOUT_CHECK_MAX_CELLS)
    {
      break;
    }

    var bb = (state.text != null && plainLabel(graph, cell) != '') ? state.text.boundingBox : null;
    var isVertex = model.isVertex(cell) && !model.isEdge(model.getParent(cell));
    var style = state.style;
    var children = isVertex ? vertexChildren(cell) : 0;
    var textLike = isVertex && isTextLike(style);
    var inside = isVertex && !textLike && children == 0 &&
      mxUtils.getValue(style, 'labelPosition', 'center') == 'center' &&
      mxUtils.getValue(style, 'verticalLabelPosition', 'middle') == 'middle';

    if (bb != null && bb.width > 0 && bb.height > 0)
    {
      labels.push({ cell: cell, r: { x: bb.x, y: bb.y, w: bb.width, h: bb.height }, inside: inside, container: children > 0 });
    }

    if (!isVertex)
    {
      continue;
    }

    if (children == 0 && !textLike)
    {
      // A lifeline is its head: the line below it is crossed by design
      var lh = (style.shape == 'umlLifeline') ?
        Math.min(state.height, parseFloat(mxUtils.getValue(style, 'size', 40)) * s) : state.height;
      leaves.push({ cell: cell, r: { x: state.x, y: state.y, w: state.width, h: lh },
        labeled: plainLabel(graph, cell) != '' });
    }

    // (not on lines drawn as thin shapes)
    if (bb != null && inside && style.shape != 'image' && state.width > 8 * s && state.height > 8 * s &&
      mxUtils.getValue(style, 'overflow', 'visible') == 'visible' &&
      mxUtils.getValue(style, 'rotation', 0) == 0 && mxUtils.getValue(style, 'horizontal', 1) == 1)
    {
      var dw = bb.width - state.width;
      var dh = bb.height - state.height;

      if (dw > tol || dh > tol)
      {
        items.push('The label of ' + reportCellName(graph, cell) + ' is ' +
          ((dw > tol) ? u(dw) + ' wider' : '') + ((dw > tol && dh > tol) ? ' and ' : '') +
          ((dh > tol) ? u(dh) + ' taller' : '') + ' than its shape (' + u(state.width) + ' x ' +
          u(state.height) + ').');
      }
    }
  }

  var crossings = [];
  var edgeIssues = [];

  try
  {
    edgesCrossShapes(graph, crossings);
  }
  catch (e)
  {
    console.log('[layout-check] crossings failed', e && e.message);
  }

  try
  {
    edgeIssues = edgeLayoutIssues(graph);
  }
  catch (e)
  {
    console.log('[layout-check] edge rules failed', e && e.message);
  }

  // One line per edge, with everything found on it: a single misplaced line
  // gave up to ten (a crossing per shape, its arrowhead, its label), and the
  // count on the chip is the number of lines
  var byEdge = [];
  var edgeIndex = Object.create(null);

  function edgeEntry(edge)
  {
    if (edgeIndex[edge.id] == null)
    {
      edgeIndex[edge.id] = byEdge.length;
      byEdge.push({ edge: edge, through: [], issues: [] });
    }

    return byEdge[edgeIndex[edge.id]];
  }

  for (var c = 0; c < crossings.length; c++)
  {
    edgeEntry(crossings[c].edge).through.push((crossings[c].label ? 'the label of ' : '') +
      reportCellName(graph, crossings[c].cell));
  }

  for (var c = 0; c < edgeIssues.length; c++)
  {
    edgeEntry(edgeIssues[c].edge).issues.push(edgeIssues[c].text);
  }

  for (var c = 0; c < byEdge.length; c++)
  {
    var through = byEdge[c].through;
    var parts = (through.length == 0) ? [] : ['runs through ' + ((through.length == 1) ? through[0] :
      through.slice(0, through.length - 1).join(', ') + ' and ' + through[through.length - 1])];

    items.push(reportEdgeName(graph, byEdge[c].edge) + ' ' + parts.concat(byEdge[c].issues).join('; ') + '.');
  }

  for (var i = 0; i < leaves.length; i++)
  {
    for (var j = i + 1; j < leaves.length; j++)
    {
      var a = leaves[i];
      var b = leaves[j];

      // Unlabelled shapes overlap by design: walls and doors, chairs at a
      // table, the bands and cells behind a chart
      if (!a.labeled || !b.labeled)
      {
        continue;
      }

      var o = overlap(a.r, b.r);

      if (o != null && !related(a.cell, b.cell) && !contains(a.r, b.r) && !contains(b.r, a.r))
      {
        items.push('The shapes ' + reportCellName(graph, a.cell) + ' and ' + reportCellName(graph, b.cell) +
          ' overlap by ' + u(o.w) + ' x ' + u(o.h) + '.');
      }
    }
  }

  // Labels outside a shape (edge labels, icon names, free text) on other
  // labels or on shapes; labels inside overlapping shapes are reported above
  for (var i = 0; i < labels.length; i++)
  {
    var la = labels[i];

    if (la.container)
    {
      continue;
    }

    for (var j = i + 1; j < labels.length; j++)
    {
      var lb = labels[j];

      if (lb.container || (la.inside && lb.inside) || related(owner(la.cell), owner(lb.cell)))
      {
        continue;
      }

      // (a few pixels are the line height, not text on text)
      if (overlap(la.r, lb.r, 4 * s) != null)
      {
        items.push('The labels of ' + reportCellName(graph, owner(la.cell)) + ' and ' +
          reportCellName(graph, owner(lb.cell)) + ' overlap.');
      }
    }

    if (la.inside)
    {
      continue;
    }

    var own = owner(la.cell);
    var src = model.isEdge(own) ? model.getTerminal(own, true) : null;
    var tgt = model.isEdge(own) ? model.getTerminal(own, false) : null;
    var ownState = model.isVertex(own) ? view.getState(own) : null;

    for (var k = 0; k < leaves.length; k++)
    {
      var leaf = leaves[k];

      // Unlabelled shapes are backgrounds (bands, chart cells), and a label
      // inside a much larger shape sits in a frame (a subnet, an alt block)
      if (!leaf.labeled || related(leaf.cell, own) || leaf.cell == src || leaf.cell == tgt ||
        leaf.r.w * leaf.r.h > 16 * la.r.w * la.r.h)
      {
        continue;
      }

      // a shape drawn behind the labelled shape (a background band)
      if (ownState != null && contains(leaf.r, { x: ownState.x, y: ownState.y, w: ownState.width, h: ownState.height }))
      {
        continue;
      }

      if (overlap(la.r, leaf.r) != null)
      {
        items.push('The label of ' + reportCellName(graph, own) + ' lies on the shape ' +
          reportCellName(graph, leaf.cell) + '.');
      }
    }
  }

  if (items.length == 0)
  {
    return { count: 0, text: 'Layout check of the diagram as rendered: no problems found. Labels fit ' +
      'their shapes, no shapes or labels overlap, and no edge runs through a shape, along a border or on ' +
      'another edge.' };
  }

  var more = items.length - LAYOUT_CHECK_MAX_ITEMS;

  // The model acts on the list only when asked to; offering once keeps an
  // unrelated next request from turning into a round of diagram fixes
  return { count: items.length, text: 'Layout check of the diagram as rendered (' + items.length +
    ((items.length == 1) ? ' problem' : ' problems') + ', sizes in diagram units). When you next change ' +
    'this diagram, fix these as well; if the user asks for something else, offer once to fix them.\\n- ' +
    items.slice(0, LAYOUT_CHECK_MAX_ITEMS).join('\\n- ') + ((more > 0) ? '\\n- and ' + more + ' more.' : '') };
}

function safeLayoutCheck(graph)
{
  try
  {
    var t0 = Date.now();
    var report = layoutCheck(graph);

    if (report != null)
    {
      console.log('[layout-check] ' + report.count + ' problem(s) in ' + (Date.now() - t0) + ' ms');
    }

    return report;
  }
  catch (e)
  {
    console.log('[layout-check] failed', e && e.message);

    return null;
  }
}

// --- Layout issues: a toolbar chip that asks the model for a fix ---
//
// Model context reaches the model only with the user's next message. When
// the layout check finds something, a chip in the toolbar offers to send
// that message (ui/message, ChatGPT's sendFollowUpMessage): the click starts
// the model's turn, with the image and the check already in its context.
// Only a click sends it: a message of its own would start a turn the user
// didn't ask for, and after each fix the check would send the next one.
// The chip shows only with something to fix, and follows what is shown: a
// layout toggle hides it until the check of the new layout, and each layout
// of the toggle is asked about once.
var layoutIssueCount = 0;
var fixLayoutSending = false;
// The layout states ('none', 'vertical', 'horizontal') already asked about
var fixLayoutAskedFor = {};
var FIX_LAYOUT_MESSAGE = 'Fix the layout issues the draw.io viewer found in this diagram.';

function hostSendsMessages()
{
  var caps = app.getHostCapabilities();

  return (caps != null && caps.message != null) ||
    (window.openai != null && typeof window.openai.sendFollowUpMessage === 'function');
}

function fixLayoutIssueText(count)
{
  return count + ' layout ' + ((count == 1) ? 'issue' : 'issues');
}

// Short, since its label is the first to go when the toolbar is tight
function fixLayoutLabel(count)
{
  return 'Fix ' + count + ((count == 1) ? ' issue' : ' issues');
}

function updateFixLayoutChip(report)
{
  layoutIssueCount = (report != null) ? report.count : 0;

  if (fixLayoutBtn == null)
  {
    return;
  }

  if (layoutIssueCount > 0 && !fixLayoutAskedFor[currentLayoutState] && !fixLayoutSending &&
      hostSendsMessages())
  {
    var issues = fixLayoutIssueText(layoutIssueCount);
    document.getElementById('fix-layout-label').textContent = fixLayoutLabel(layoutIssueCount);
    fixLayoutBtn.title = 'The viewer found ' + issues + ' in this diagram (labels that ' +
      'overflow their shapes, overlaps, lines through shapes). Click to ask for a fix.';
    fixLayoutBtn.setAttribute('aria-label', 'Fix ' + issues);
    fixLayoutBtn.disabled = false;
    fixLayoutBtn.style.display = '';
    console.log('[fix-layout] chip shown', layoutIssueCount);
  }
  else
  {
    fixLayoutBtn.style.display = 'none';
  }
}

function hideFixLayoutChip()
{
  layoutIssueCount = 0;

  if (fixLayoutBtn != null)
  {
    fixLayoutBtn.style.display = 'none';
  }
}

// Sends text as the user's message, for the chip and the questions about
// the selection (ui/message, ChatGPT's sendFollowUpMessage); tag names the
// sender in the console. Resolves true when the host took the message,
// false otherwise; never rejects.
function sendUserMessage(text, tag)
{
  var caps = app.getHostCapabilities();

  // A call to the host that throws at once fails as one that rejects
  function hostCall(fn)
  {
    return new Promise(function(resolve)
    {
      resolve(fn());
    });
  }

  if (caps != null && caps.message != null)
  {
    return hostCall(function()
    {
      return app.sendMessage({ role: 'user', content: [{ type: 'text', text: text }] });
    }).then(function(result)
    {
      return !(result != null && result.isError);
    }, function(e)
    {
      console.log(tag + ' send failed', e && e.message);

      return false;
    });
  }

  if (window.openai != null && typeof window.openai.sendFollowUpMessage === 'function')
  {
    return hostCall(function()
    {
      return window.openai.sendFollowUpMessage({ prompt: text });
    }).then(function()
    {
      return true;
    }, function(e)
    {
      console.log(tag + ' follow-up failed', e && e.message);

      return false;
    });
  }

  return Promise.resolve(false);
}

if (fixLayoutBtn != null)
{
  fixLayoutBtn.addEventListener('click', function()
  {
    if (fixLayoutSending || layoutIssueCount == 0)
    {
      return;
    }

    var count = layoutIssueCount;
    var layoutState = currentLayoutState;
    var label = document.getElementById('fix-layout-label');
    fixLayoutSending = true;
    fixLayoutBtn.disabled = true;
    console.log('[fix-layout] clicked', count);

    // The message must not overtake the update with the check and image
    modelContextInFlight.then(function()
    {
      return sendUserMessage(FIX_LAYOUT_MESSAGE, '[fix-layout]');
    }).then(function(ok)
    {
      fixLayoutSending = false;
      console.log('[fix-layout] message ' + (ok ? 'sent' : 'not taken'), count);

      if (ok)
      {
        // Asked once for this layout; the other one of the toggle can still be
        fixLayoutAskedFor[layoutState] = true;
        hideFixLayoutChip();
      }
      else
      {
        label.textContent = 'Could not send';
        setTimeout(function()
        {
          fixLayoutBtn.disabled = false;
          label.textContent = fixLayoutLabel(count);
        }, 2000);
      }
    });
  });
}

function sendModelContext(xml, mermaidText, layoutState, routed, described, layoutKey, sourceFormat)
{
  var caps = app.getHostCapabilities();

  if (!modelContextCapsLogged)
  {
    modelContextCapsLogged = true;
    console.log('[model-context] host', JSON.stringify(app.getHostVersion != null ? app.getHostVersion() : null),
      'updateModelContext', JSON.stringify(caps != null ? caps.updateModelContext : null),
      'message', JSON.stringify(caps != null ? caps.message : null),
      'followUp', window.openai != null && typeof window.openai.sendFollowUpMessage === 'function');
  }

  if (hostAcceptsContextImages(caps, window.openai != null))
  {
    sendModelContextWithImage(xml, mermaidText, layoutState, routed, described, layoutKey, sourceFormat);
    return;
  }

  var xmlText = modelContextText(xml, mermaidText, layoutState, routed,
    modelContextSent, MODEL_CONTEXT_MAX_CHARS, described, layoutKey, sourceFormat);
  var report = safeLayoutCheck(streamGraph);
  var text = modelContextTextWithCheck(report, xmlText);
  // The user's selection goes with every update, which replaces the last one
  var selectionText = selectionContextBlockText();

  modelContextBase = (text != null) ? [{ type: 'text', text: text }] : null;

  if (text == null && selectionText == null)
  {
    updateFixLayoutChip(report);
    console.log('[model-context] not sent', xml != null ? xml.length : 0);
    return;
  }

  var content = modelContextWithSelection(modelContextBase, selectionText);
  var length = modelContextPlainText(content).length;

  var selectionCount = chatSelectionIds().length;

  if (caps != null && caps.updateModelContext != null)
  {
    modelContextSent = modelContextSent || xmlText != null;

    var selectionSeq = (selectionText != null) ? selectionUpdateStarted(selectionCount) : null;

    // Set before the chip shows, so a click waits for this update
    modelContextInFlight = app.updateModelContext({ content: content }).then(function()
    {
      if (selectionSeq != null)
      {
        selectionUpdateDone(selectionSeq, selectionCount, true);
      }

      console.log('[model-context] updated', length);
    }, function(e)
    {
      if (selectionSeq != null)
      {
        selectionUpdateDone(selectionSeq, selectionCount, false);
      }

      console.log('[model-context] update failed', e && e.message);
    });
  }
  // ChatGPT's own channel, for when it doesn't declare the MCP Apps one.
  else if (window.openai != null && typeof window.openai.setWidgetState === 'function')
  {
    modelContextSent = modelContextSent || xmlText != null;

    if (selectionText != null)
    {
      selectionUpdateDone(selectionUpdateStarted(selectionCount), selectionCount, true);
    }

    window.openai.setWidgetState({ modelContent: modelContextPlainText(content) });
    console.log('[model-context] widget state', length);
  }
  else
  {
    console.log('[model-context] no channel', JSON.stringify(caps));
  }

  updateFixLayoutChip(report);
}

// For a host that takes text only: the layout check before the XML; alone
// only when it found something, since the XML as sent isn't repeated.
// report: { text, count } or null; text: from modelContextText or null.
function modelContextTextWithCheck(report, text)
{
  if (report == null || (text == null && report.count == 0))
  {
    return text;
  }

  return (text != null) ? report.text + '\\n\\n' + text : report.text;
}

// For a host that takes images: the picture, the layout check and, when it
// differs from what the model sent, the XML. img: { data, width, height }
// (data: base64 PNG) or null. described: the model sent a description
// (create_semantic_diagram), not the XML.
function modelContextContent(img, report, text, described)
{
  var content = [];

  if (img != null)
  {
    content.push({ type: 'text', text: 'The draw.io diagram as the user sees it now, as a PNG image (' +
      img.width + ' x ' + img.height + ' px)' + ((text != null) ? '.' :
        described ? ', laid out from your description.' : ', from the XML as you sent it.') });
    content.push({ type: 'image', data: img.data, mimeType: 'image/png' });
  }

  if (report != null)
  {
    content.push({ type: 'text', text: report.text });
  }

  if (text != null)
  {
    content.push({ type: 'text', text: text });
  }

  return content;
}

// The image and the check are new on every render (the viewer's own layout
// and routing, how the labels fit), so they are sent even when the XML is as
// the model wrote it; the XML itself still only when it differs.
function sendModelContextWithImage(xml, mermaidText, layoutState, routed, described, layoutKey, sourceFormat)
{
  var seq = ++modelImageSeq;
  lastModelImageArgs = [xml, mermaidText, layoutState, routed, described, layoutKey, sourceFormat];
  var text = modelContextText(xml, mermaidText, layoutState, routed,
    modelContextSent, MODEL_CONTEXT_MAX_CHARS, described, layoutKey, sourceFormat);

  renderModelContextImage(streamGraph, function(img)
  {
    if (seq != modelImageSeq)
    {
      console.log('[model-image] stale, dropped', seq);
      return;
    }

    var report = safeLayoutCheck(streamGraph);
    var content = modelContextContent(img, report, text, described);
    // The user's selection goes with every update, which replaces the last one
    var selectionText = selectionContextBlockText();

    modelContextBase = content;

    if (content.length == 0 && selectionText == null)
    {
      updateFixLayoutChip(report);
      console.log('[model-context] not sent', xml != null ? xml.length : 0);
      return;
    }

    content = modelContextWithSelection(content, selectionText);
    modelContextSent = modelContextSent || text != null;

    var selectionCount = chatSelectionIds().length;
    var selectionSeq = (selectionText != null) ? selectionUpdateStarted(selectionCount) : null;

    // Set before the chip shows, so a click waits for this update
    modelContextInFlight = app.updateModelContext({ content: content }).then(function()
    {
      if (selectionSeq != null)
      {
        selectionUpdateDone(selectionSeq, selectionCount, true);
      }

      console.log('[model-context] updated with image', img != null ? (img.width + 'x' + img.height +
        ' ' + img.data.length + ' b64 chars ' + img.ms + ' ms') : 'none', 'text', text != null ? text.length : 0,
        'viewer', window.__DRAWIO_BUILD);
    }, function(e)
    {
      if (selectionSeq != null)
      {
        selectionUpdateDone(selectionSeq, selectionCount, false);
      }

      console.log('[model-context] update with image failed', e && e.message);
    });
    updateFixLayoutChip(report);
  });
}

// --- The user's selection (see get_selection above) ---

// The ids selected after a click with the cursor tool on hitId: the cell is
// marked or unmarked, so several are selected by clicking each, and a click
// on the background (null) clears the selection
function selectionAfterClick(ids, hitId)
{
  if (hitId == null)
  {
    return [];
  }

  var index = ids.indexOf(hitId);

  if (index >= 0)
  {
    return ids.slice(0, index).concat(ids.slice(index + 1));
  }

  return ids.concat([hitId]);
}

// The ids selected after a rubberband: what was selected, and the cells it
// touched added after them
function selectionAfterRubberband(ids, hitIds)
{
  return ids.concat(hitIds.filter(function(id)
  {
    return ids.indexOf(id) < 0;
  }));
}

// Two rectangles ({ x, y, width, height }) overlap or touch
function rectsOverlap(a, b)
{
  return a.x <= b.x + b.width && b.x <= a.x + a.width &&
    a.y <= b.y + b.height && b.y <= a.y + a.height;
}

// The rectangle a lies wholly inside b, its edges included
function rectInside(a, b)
{
  return b.x <= a.x && b.y <= a.y && a.x + a.width <= b.x + b.width &&
    a.y + a.height <= b.y + b.height;
}

// A cell the rubberband takes only whole: a lane or swimlane (also an empty
// one), a container, or any cell with cells inside (a group, a table), from
// its computed style and its number of children
function isContainerCell(style, childCount)
{
  return childCount > 0 || (style != null && (style.shape == 'swimlane' || style.container == '1'));
}

// The line from p to q crosses or touches the rectangle (Liang-Barsky)
function segmentHitsRect(p, q, r)
{
  var t0 = 0;
  var t1 = 1;
  var dx = q.x - p.x;
  var dy = q.y - p.y;
  var checks = [[-dx, p.x - r.x], [dx, r.x + r.width - p.x], [-dy, p.y - r.y], [dy, r.y + r.height - p.y]];

  for (var i = 0; i < checks.length; i++)
  {
    var d = checks[i][0];
    var n = checks[i][1];

    if (d == 0)
    {
      if (n < 0)
      {
        return false;
      }
    }
    else
    {
      var t = n / d;

      if (d < 0)
      {
        t0 = Math.max(t0, t);
      }
      else
      {
        t1 = Math.min(t1, t);
      }

      if (t0 > t1)
      {
        return false;
      }
    }
  }

  return true;
}

// The line a curved connector (curved=1) draws through its points, as
// mxPolyline.paintCurvedLine paints it: quadratic curves bent by the inner
// points, from the middle between two of them to the next middle, each as
// short straight pieces
function curvedLinePoints(points)
{
  var n = points.length;

  if (n < 3)
  {
    return points.slice();
  }

  var result = [points[0]];
  var start = points[0];

  function curve(from, bend, to)
  {
    for (var k = 1; k <= 12; k++)
    {
      var t = k / 12;
      var u = 1 - t;

      result.push({ x: u * u * from.x + 2 * u * t * bend.x + t * t * to.x,
        y: u * u * from.y + 2 * u * t * bend.y + t * t * to.y });
    }
  }

  for (var i = 1; i < n - 2; i++)
  {
    var middle = { x: (points[i].x + points[i + 1].x) / 2, y: (points[i].y + points[i + 1].y) / 2 };

    curve(start, points[i], middle);
    start = middle;
  }

  curve(start, points[n - 2], points[n - 1]);

  return result;
}

// The corners of a shape turned by degrees about its middle, clockwise as
// draw.io turns it (rotation in its style), in order around it
function turnedCorners(x, y, width, height, degrees)
{
  var angle = degrees * Math.PI / 180;
  var cos = Math.cos(angle);
  var sin = Math.sin(angle);
  var cx = x + width / 2;
  var cy = y + height / 2;

  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(function(k)
  {
    var dx = k[0] * width / 2;
    var dy = k[1] * height / 2;

    return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
  });
}

// The shape with these corners touches the rectangle r: one of its sides
// crosses r, or r lies inside it
function cornersTouchRect(corners, r)
{
  for (var i = 0; i < corners.length; i++)
  {
    if (segmentHitsRect(corners[i], corners[(i + 1) % corners.length], r))
    {
      return true;
    }
  }

  // r's corner inside the shape, counted by crossings
  var inside = false;

  for (var j = 0, k = corners.length - 1; j < corners.length; k = j++)
  {
    var a = corners[j];
    var b = corners[k];

    if ((a.y > r.y) != (b.y > r.y) && r.x < (b.x - a.x) * (r.y - a.y) / (b.y - a.y) + a.x)
    {
      inside = !inside;
    }
  }

  return inside;
}

// The box around the corners
function cornersBounds(corners)
{
  var xs = corners.map(function(p) { return p.x; });
  var ys = corners.map(function(p) { return p.y; });
  var x = Math.min.apply(null, xs);
  var y = Math.min.apply(null, ys);

  return { x: x, y: y, width: Math.max.apply(null, xs) - x, height: Math.max.apply(null, ys) - y };
}

// The ids of the cells a rubberband takes, in the order given. A cell is
// { id, x, y, width, height } for a shape and { id, points } for a line, the
// points as drawn (curvedLinePoints for a curved one); a turned shape has
// its corners as drawn in corners (turnedCorners).
// Shapes and lines are taken when the band touches them, also only partly,
// and the box of their label ({ x, y, width, height } in label) counts as the
// cell. container: true marks a lane, a group or another cell with cells
// inside (isContainerCell): it is taken only when the band holds it whole, so
// a band drawn inside it or across it takes the cells in it, not the
// container.
function cellsInRubberband(cells, band)
{
  var ids = [];

  for (var i = 0; i < cells.length; i++)
  {
    var cell = cells[i];
    var hit = false;

    if (cell.container)
    {
      hit = rectInside((cell.corners != null) ? cornersBounds(cell.corners) : cell, band);
    }
    else if (cell.label != null && rectsOverlap(cell.label, band))
    {
      hit = true;
    }
    else if (cell.points != null)
    {
      for (var j = 1; j < cell.points.length && !hit; j++)
      {
        hit = segmentHitsRect(cell.points[j - 1], cell.points[j], band);
      }
    }
    else if (cell.corners != null)
    {
      hit = cornersTouchRect(cell.corners, band);
    }
    else
    {
      hit = rectsOverlap(cell, band);
    }

    if (hit)
    {
      ids.push(cell.id);
    }
  }

  return ids;
}

// The label as the user reads it, in full: HTML labels as their text
function selectionLabel(graph, cell)
{
  var label = null;

  try
  {
    label = graph.getLabel(cell);
  }
  catch (e)
  {
    label = null;
  }

  var text = (label == null) ? '' : String(label);

  if (graph.isHtmlLabel(cell) && text.indexOf('<') >= 0)
  {
    var breaks = ['<br>', '<br/>', '<br />', '<BR>'];

    for (var i = 0; i < breaks.length; i++)
    {
      text = text.split(breaks[i]).join(String.fromCharCode(10));
    }

    try
    {
      // DOMParser runs no scripts and loads no images
      text = new DOMParser().parseFromString(text, 'text/html').body.textContent || '';
    }
    catch (e)
    {
      // keeps the markup
    }
  }

  return text.trim();
}

// The cell's own XML as draw.io writes it, without its children
function selectionCellXml(cell)
{
  try
  {
    var enc = new mxCodec(mxUtils.createXmlDocument());

    return mxUtils.getXml(enc.encode(cell));
  }
  catch (e)
  {
    return null;
  }
}

// The page shown: the first diagram of the file, the only one the viewer shows
function selectionPage(xml)
{
  if (xml !== selectionPageXml)
  {
    selectionPageXml = xml;
    selectionPageValue = { index: 0 };

    try
    {
      var doc = new DOMParser().parseFromString(xml, 'text/xml');
      var diagram = doc.getElementsByTagName('diagram')[0];

      if (diagram != null)
      {
        var page = {};

        if (diagram.getAttribute('id'))
        {
          page.id = diagram.getAttribute('id');
        }

        if (diagram.getAttribute('name'))
        {
          page.name = diagram.getAttribute('name');
        }

        page.index = 0;
        selectionPageValue = page;
      }
    }
    catch (e)
    {
      // no page name
    }
  }

  return Object.assign({}, selectionPageValue);
}

// The selection the chat and get_selection get: while a rubberband is
// dragged, the one from before it, since the band's cells are only drawn
function chatSelectionIds()
{
  return (selectionBandBase != null) ? selectionBandBase : selectedCellIds;
}

// The selection as get_selection returns it and the model context carries it
function currentSelectionResult()
{
  if (streamGraph == null || currentXml == null)
  {
    return { status: 'unavailable', reason: 'no diagram is shown yet', selection: [] };
  }

  var graph = streamGraph;
  var model = graph.getModel();
  var ids = chatSelectionIds();
  var cells = [];

  for (var i = 0; i < ids.length; i++)
  {
    var cell = model.getCell(ids[i]);

    if (cell != null)
    {
      cells.push(cell);
    }
  }

  var described = describeSelection(model, cells, {
    label: function(c)
    {
      return selectionLabel(graph, c);
    },
    xml: selectionCellXml
  });
  var result = { status: 'ok', page: selectionPage(currentXml), selection: described.selection };

  if (described.omittedCells != null)
  {
    result.omittedCells = described.omittedCells;
  }

  return fitSelection(result, SELECTION_MAX_CHARS);
}

// What the model reads with the next message: what the selection means,
// then the selection as get_selection returns it. count: the cells the user
// selected, which a selection too long for the model has fewer of
// (fitSelection)
function selectionContextText(result, count)
{
  var text;

  if (count == 0)
  {
    text = 'The user has nothing selected in the draw.io diagram shown in the chat any more: ' +
      'the cells they had selected before are no longer selected.';
  }
  else
  {
    text = 'The user has selected ' + ((count == 1) ? 'one cell' : count + ' cells') +
      ' in the draw.io diagram shown in the chat. When they say "this", "these" or "the selected" shapes, they mean ' +
      ((count == 1) ? 'it' : 'these cells') + '. Below is the selection as the tool get_selection of the diagram returns it ' +
      '(selected: false for a cell that is only there because its container is selected); call that tool for the current selection. ' +
      'To change these cells, keep their ids.';

    if (result.omittedCells > 0)
    {
      text += ' The selection is too long to pass on whole: it leaves out ' + result.omittedCells +
        ((result.omittedCells == 1) ? ' cell' : ' cells') + ' (omittedCells), selected ones or cells inside selected containers.';
    }
  }

  return text + '\\n\\n' + JSON.stringify(result);
}

// The diagram's own context with the selection added: the host keeps only
// the last update, so the selection can't go out on its own
function modelContextWithSelection(base, selectionText)
{
  var content = (base != null) ? base.slice() : [];

  if (selectionText != null)
  {
    content.push({ type: 'text', text: selectionText });
  }

  return content;
}

// The selection's block for the next update, or null without a selection
// and without one sent before
function selectionContextBlockText()
{
  var ids = chatSelectionIds();

  if (ids.length == 0 && !selectionContextSent)
  {
    return null;
  }

  var result = currentSelectionResult();

  return selectionContextText(result, (result.status === 'ok') ? ids.length : 0);
}

// An update with the selection goes out: the chat may have a selection from
// now on, and has none only once the host took a clear (selectionUpdateDone)
function selectionUpdateStarted(count)
{
  selectionUpdateSeq++;
  selectionUpdateIds[selectionUpdateSeq] = chatSelectionIds().slice();

  if (count > 0)
  {
    selectionContextSent = true;
  }

  return selectionUpdateSeq;
}

// The host took the update, or refused it: a refused one goes again, with
// the selection as it is then, unless a newer one went out meanwhile. The
// retry of the newest refused update replaces one still pending, which
// waits for an older update and would send nothing
function selectionUpdateDone(seq, count, ok)
{
  var ids = selectionUpdateIds[seq] || null;
  delete selectionUpdateIds[seq];

  // The host keeps the newest update it took
  if (ok && seq > selectionTakenSeq)
  {
    selectionTakenSeq = seq;
    selectionTakenIds = ids;
  }

  if (seq !== selectionUpdateSeq)
  {
    return;
  }

  if (ok)
  {
    selectionRetries = 0;

    if (count == 0)
    {
      selectionContextSent = false;
    }
  }
  else if (selectionContextSent && selectionRetries < SELECTION_RETRY_MAX)
  {
    if (selectionRetryTimer != null)
    {
      clearTimeout(selectionRetryTimer);
    }

    selectionRetries++;
    selectionRetryTimer = setTimeout(function()
    {
      selectionRetryTimer = null;

      if (seq === selectionUpdateSeq)
      {
        scheduleSelectionContext();
      }
    }, SELECTION_RETRY_MS);
  }
}

// The texts of an update as one, for ChatGPT's widget state
function modelContextPlainText(content)
{
  var texts = [];

  for (var i = 0; i < content.length; i++)
  {
    if (content[i].type === 'text')
    {
      texts.push(content[i].text);
    }
  }

  return texts.join('\\n\\n');
}

function selectionToolResult(result)
{
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
}

// Sends the diagram's last update again with the selection as it is now
function sendSelectionContext()
{
  var selectionText = selectionContextBlockText();

  if (selectionText == null)
  {
    return;
  }

  var caps = app.getHostCapabilities();
  var content = modelContextWithSelection(modelContextBase, selectionText);
  var count = chatSelectionIds().length;

  if (caps != null && caps.updateModelContext != null)
  {
    var seq = selectionUpdateStarted(count);

    modelContextInFlight = app.updateModelContext({ content: content }).then(function()
    {
      selectionUpdateDone(seq, count, true);
      console.log('[selection] context updated', count, selectionText.length);
      noteViewerChat(count + ' marked, sent');
    }, function(e)
    {
      selectionUpdateDone(seq, count, false);
      console.log('[selection] context update failed', e && e.message);
      noteViewerChat(count + ' marked, the host refused it: ' + (e && e.message));
    });
  }
  else if (window.openai != null && typeof window.openai.setWidgetState === 'function')
  {
    selectionUpdateDone(selectionUpdateStarted(count), count, true);
    window.openai.setWidgetState({ modelContent: modelContextPlainText(content) });
    console.log('[selection] widget state', count, selectionText.length);
    noteViewerChat(count + ' marked, in the widget state');
  }
  else
  {
    console.log('[selection] no channel', count);
    noteViewerChat(count + ' marked, but the host has no way to tell the chat');
  }
}

function scheduleSelectionContext()
{
  if (selectionContextTimer != null)
  {
    clearTimeout(selectionContextTimer);
  }

  selectionContextTimer = setTimeout(function()
  {
    selectionContextTimer = null;

    // A question waits for the update with its cells: other cells would
    // change what it is about, and go after it
    if (selectionAskedIds != null && !sameIds(chatSelectionIds(), selectionAskedIds))
    {
      selectionHeld = true;

      return;
    }

    // An update of the diagram is on its way, with the selection
    if (modelContextTimer == null)
    {
      sendSelectionContext();
    }
  }, SELECTION_CONTEXT_DELAY_MS);
}

function sameIds(a, b)
{
  return a.length == b.length && a.every(function(id, i) { return id === b[i]; });
}

// preview: only drawn, while a rubberband is dragged; the model is told
// when it ends
function setSelection(ids, preview)
{
  if (sameIds(ids, selectedCellIds))
  {
    return;
  }

  selectedCellIds = ids;
  refreshSelectionHighlights();

  if (!preview)
  {
    selectionRetries = 0;
    console.log('[selection]', selectedCellIds.length, JSON.stringify(selectedCellIds.slice(0, 10)));
    scheduleSelectionContext();
  }
}

// Draws the selection again on the graph shown, dropping the cells it no
// longer has (after a change of the diagram)
function refreshSelectionHighlights()
{
  for (var i = 0; i < selectionHighlights.length; i++)
  {
    try
    {
      selectionHighlights[i].destroy();
    }
    catch (e)
    {
      // the graph is gone
    }
  }

  selectionHighlights = [];

  if (streamGraph == null)
  {
    selectedCellIds = [];
  }
  else
  {
    var graph = streamGraph;
    var model = graph.getModel();

    selectedCellIds = selectedCellIds.filter(function(id)
    {
      return model.getCell(id) != null;
    });

    if (typeof mxCellHighlight !== 'undefined')
    {
      selectedCellIds.forEach(function(id)
      {
        var state = graph.view.getState(model.getCell(id));

        if (state != null)
        {
          var highlight = new mxCellHighlight(graph, SELECTION_COLOR, 3, false);

          highlight.highlight(state);

          // Clicks go to the shape under it
          if (highlight.shape != null && highlight.shape.node != null)
          {
            highlight.shape.node.style.pointerEvents = 'none';
          }

          selectionHighlights.push(highlight);
        }
      });
    }
  }

  updateSelectionBadge();
  updateExportButtons();
}

// The badge says how many cells are marked and what they are for: the chat
// can see them (in its context, or with get_selection). It takes the longest text that needs at
// most half the diagram's width (SELECTION_BADGE_ENDINGS), measured, and
// says the rest in its tooltip.
var SELECTION_BADGE_ENDINGS = [
  function() { return ' · Ask about your selection'; },
  function(count) { return (count == 1) ? ' · Ask about it' : ' · Ask about them'; },
  function() { return ''; }];

// asks: a click on the badge opens questions to send (hostSendsMessages)
function selectionBadgeTitle(count, asks)
{
  var them = (count == 1) ? 'it' : 'them';

  return 'The chat can see the ' + ((count == 1) ? 'marked shape' : count + ' marked shapes') +
    ': ask about ' + them + ', or ask to change ' + them + '.' + (asks ? ' Click for questions to ask.' : '');
}

// The questions the badge offers, made here from the marked cells without
// asking the model. items: one per cell, { type: 'node' or 'edge', label,
// container (a node with children), source and target (an edge's end
// labels) }. One cell is named by its label (or its ends), several are
// counted; shapes, connectors and both get questions of their own, and
// missing labels get suggested.
function selectionSuggestions(items)
{
  // One line, without the control and invisible direction characters that
  // would show it other than it is sent, and with its double quotes as
  // single ones, so it stays inside the quotes of the question. The joiners
  // (U+200C, U+200D) stay: some scripts and emoji need them
  function text(value)
  {
    return (value == null) ? '' : String(value).replace(/[\\u0000-\\u001F\\u007F-\\u009F]/g, ' ')
      .replace(/[\\u00AD\\u061C\\u180E\\u200B\\u200E\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u206F\\uFEFF]/g, '')
      .replace(/[“”„‟"]/g, "'").replace(/\\s+/g, ' ').trim();
  }

  // In quotes, cut at a word to stay one short line
  function quote(value)
  {
    var label = text(value);

    if (label.length > 32)
    {
      var cut = label.lastIndexOf(' ', 31);
      label = label.substring(0, (cut > 0) ? cut : 31) + '…';
    }

    return '“' + label + '”';
  }

  var nodes = items.filter(function(item) { return item.type !== 'edge'; });
  var edges = items.filter(function(item) { return item.type === 'edge'; });
  var labelled = items.filter(function(item) { return text(item.label) != ''; });

  if (items.length == 1 && nodes.length == 1)
  {
    var node = nodes[0];

    if (labelled.length == 1)
    {
      var name = quote(node.label);

      return ['Explain ' + name,
        node.container ? 'What is inside ' + name + '?' : 'What is ' + name + ' connected to?',
        'Suggest a clearer label for ' + name];
    }

    return ['Explain the selected shape',
      node.container ? 'What is inside the selected shape?' : 'What is the selected shape connected to?',
      'Suggest a label for the selected shape'];
  }

  if (items.length == 1)
  {
    var edge = edges[0];
    var ends = text(edge.source) != '' && text(edge.target) != '';

    return [ends ? 'Explain the connector from ' + quote(edge.source) + ' to ' + quote(edge.target) :
        'Explain the selected connector',
      (labelled.length == 1) ? 'What does ' + quote(edge.label) + ' mean on this connector?' :
        'Suggest a label for the selected connector',
      'What would change without this connector?'];
  }

  var count = items.length;

  if (edges.length == 0)
  {
    var labels = 'Suggest clearer labels for these shapes';

    if (labelled.length == 0)
    {
      labels = 'Suggest labels for these ' + count + ' shapes';
    }
    else if (labelled.length < count)
    {
      labels = 'Suggest labels where they are missing';
    }
    else if (count <= 3)
    {
      var names = nodes.map(function(item) { return quote(item.label); });
      labels = 'Compare ' + names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
    }

    return ['Explain the selection', 'Summarize these ' + count + ' shapes', 'What connects these shapes?', labels];
  }

  if (nodes.length == 0)
  {
    return ['Explain the selection', 'Summarize these ' + count + ' connectors',
      'Which shapes do these connectors join?',
      (labelled.length > 0) ? 'What do the labels on these connectors mean?' :
        'Suggest labels for these ' + count + ' connectors'];
  }

  return ['Explain the selection', 'Summarize these ' + count + ' shapes and connectors',
    'Walk me through this part of the diagram',
    (labelled.length > 0) ? 'Suggest clearer labels for the selection' : 'Suggest labels for the selection'];
}

// The marked cells as selectionSuggestions takes them
function selectionSuggestionItems(graph, ids)
{
  var model = graph.getModel();
  var items = [];

  for (var i = 0; i < ids.length; i++)
  {
    var cell = model.getCell(ids[i]);

    if (cell == null)
    {
      continue;
    }

    if (model.isEdge(cell))
    {
      var source = model.getTerminal(cell, true);
      var target = model.getTerminal(cell, false);

      items.push({ type: 'edge', label: selectionLabel(graph, cell),
        source: (source != null) ? selectionLabel(graph, source) : '',
        target: (target != null) ? selectionLabel(graph, target) : '' });
    }
    else
    {
      items.push({ type: 'node', label: selectionLabel(graph, cell), container: model.getChildCount(cell) > 0 });
    }
  }

  return items;
}

function updateSelectionBadge()
{
  var count = selectedCellIds.length;

  if (count == 0)
  {
    if (selectionBadge != null)
    {
      selectionBadge.style.display = 'none';
    }

    return;
  }

  if (selectionBadge == null)
  {
    // A span: the container's divs are stretched to its size
    selectionBadge = document.createElement('span');
    selectionBadge.className = 'selection-badge';

    // Its presses stop here: a click to read it neither marks nor clears
    ['pointerdown', 'pointerup', 'pointermove', 'touchstart', 'mousedown', 'dblclick'].forEach(function(name)
    {
      selectionBadge.addEventListener(name, function(e)
      {
        e.stopPropagation();
      });
    });

    // Where the host takes messages, a click opens questions to send
    selectionBadge.addEventListener('click', function(e)
    {
      e.stopPropagation();
      toggleSelectionSuggestions();
    });

    selectionBadge.addEventListener('keydown', function(e)
    {
      if ((e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') &&
        selectionBadge.classList.contains('asks'))
      {
        e.preventDefault();
        e.stopPropagation();

        if (openMenuBtn !== selectionBadge)
        {
          toggleSelectionSuggestions();
        }
      }
    });
  }

  if (selectionBadge.parentNode !== containerEl)
  {
    containerEl.appendChild(selectionBadge);
  }

  // A button only where a question can be sent; elsewhere it tells, as before
  var asks = hostSendsMessages();
  selectionBadge.classList.toggle('asks', asks);

  if (asks)
  {
    selectionBadge.setAttribute('role', 'button');
    selectionBadge.setAttribute('tabindex', '0');
    selectionBadge.setAttribute('aria-haspopup', 'menu');

    if (!selectionBadge.hasAttribute('aria-expanded'))
    {
      selectionBadge.setAttribute('aria-expanded', 'false');
    }
  }
  else
  {
    selectionBadge.setAttribute('role', 'status');
    selectionBadge.removeAttribute('tabindex');
    selectionBadge.removeAttribute('aria-haspopup');
    selectionBadge.removeAttribute('aria-expanded');
  }

  selectionBadge.style.display = '';
  selectionBadge.title = selectionBadgeTitle(count, asks);

  // It says so while a question is on its way, or wasn't taken
  if (selectionAsking)
  {
    return;
  }

  var room = (containerEl.clientWidth - 16) / 2;

  for (var i = 0; i < SELECTION_BADGE_ENDINGS.length; i++)
  {
    selectionBadge.textContent = count + ' selected' + SELECTION_BADGE_ENDINGS[i](count);

    if (selectionBadge.offsetWidth <= room)
    {
      break;
    }
  }
}

// A narrower or wider frame may take another text
window.addEventListener('resize', function()
{
  if (selectedCellIds.length > 0)
  {
    updateSelectionBadge();
  }
});

// Opens the questions about the selection under the badge, or closes them
function toggleSelectionSuggestions()
{
  if (openMenuBtn != null && openMenuBtn === selectionBadge)
  {
    closeToolbarMenu();

    return;
  }

  if (selectionAsking || streamGraph == null || selectionBadge == null || !hostSendsMessages())
  {
    return;
  }

  var items = selectionSuggestionItems(streamGraph, chatSelectionIds());

  if (items.length == 0)
  {
    return;
  }

  var questions = selectionSuggestions(items);
  var entries = [];
  var actions = {};

  questions.forEach(function(question, i)
  {
    entries.push({ label: question, action: 'q' + i });
    actions['q' + i] = function()
    {
      askAboutSelection(question);
      selectionBadge.focus();
    };
  });

  console.log('[selection] questions', items.length, questions.length);
  noteViewerOutcome('opened ' + questions.length + ' questions about the selection');
  openToolbarMenu(selectionBadge, entries, actions,
    { below: true, className: 'suggestions', label: 'Ask about your selection' });
}

// Sends a question about the selection as the user's message once the host
// took an update with the cells it is about, so the model reads it with
// them: a pending update goes out at once, and the question waits for those
// on their way (a retry, an update of the diagram that is due). If the host
// doesn't take one, the question isn't sent and the badge says so. Cells
// marked meanwhile go to the host after the question.
function askAboutSelection(text)
{
  if (selectionAsking)
  {
    return;
  }

  selectionAsking = true;
  selectionAskedIds = chatSelectionIds().slice();
  console.log('[selection] asking', text);

  var started = Date.now();
  var flushed = false;

  if (selectionContextTimer != null)
  {
    clearTimeout(selectionContextTimer);
    selectionContextTimer = null;

    // An update of the diagram is on its way, with the selection
    if (modelContextTimer == null)
    {
      flushed = true;
      sendSelectionContext();
    }
  }

  function finish(ok)
  {
    console.log('[selection] question ' + (ok ? 'sent' : 'not taken'));
    noteViewerChat(ok ? 'asked: ' + text : 'the host did not take the question');
    selectionAskedIds = null;

    if (selectionHeld)
    {
      selectionHeld = false;
      scheduleSelectionContext();
    }

    if (ok)
    {
      selectionAsking = false;
      updateSelectionBadge();
    }
    else
    {
      if (selectionBadge != null)
      {
        selectionBadge.textContent = 'Could not send';
      }

      setTimeout(function()
      {
        selectionAsking = false;
        updateSelectionBadge();
      }, 2000);
    }
  }

  function send()
  {
    sendUserMessage(text, '[selection]').then(finish, function(e)
    {
      console.log('[selection] question failed', e && e.message);
      finish(false);
    });
  }

  function check()
  {
    var caps = app.getHostCapabilities();
    var channel = (caps != null && caps.updateModelContext != null) ||
      (window.openai != null && typeof window.openai.setWidgetState === 'function');
    // An update older than the one the host took last changes nothing
    var due = modelContextTimer != null || selectionContextTimer != null || selectionRetryTimer != null ||
      Object.keys(selectionUpdateIds).some(function(seq) { return Number(seq) > selectionTakenSeq; });

    // A host that can't be told the selection gets the question alone
    if (!channel || (!due && selectionTakenIds != null && sameIds(selectionTakenIds, selectionAskedIds)))
    {
      send();
    }
    else if (due && Date.now() - started < SELECTION_ASK_MAX_MS)
    {
      setTimeout(check, 50);
    }
    else if (!due && !flushed && sameIds(chatSelectionIds(), selectionAskedIds))
    {
      flushed = true;
      sendSelectionContext();
      setTimeout(check, 50);
    }
    else
    {
      finish(false);
    }
  }

  check();
}

// A cell the user can select: not the root, not a layer
function isSelectableCell(graph, cell)
{
  var model = graph.getModel();
  var parent = (cell != null) ? model.getParent(cell) : null;

  return parent != null && model.getParent(parent) != null;
}

// The cell under the pointer: the shape or label the click landed on, else
// the cell draw.io finds at that point (a line hit beside its stroke)
function selectableCellAt(graph, target, clientX, clientY)
{
  var owners = new Map();

  graph.view.states.visit(function(id, state)
  {
    if (state.shape != null && state.shape.node != null)
    {
      owners.set(state.shape.node, state.cell);
    }

    if (state.text != null && state.text.node != null)
    {
      owners.set(state.text.node, state.cell);
    }
  });

  for (var node = target; node != null && node !== containerEl; node = node.parentNode)
  {
    var owner = owners.get(node);

    if (owner != null)
    {
      return isSelectableCell(graph, owner) ? owner : null;
    }
  }

  var svg = graph.container.querySelector('svg');

  if (svg == null)
  {
    return null;
  }

  var rect = svg.getBoundingClientRect();
  var vis = readVisibleTransform(svg);
  var s = (vis != null) ? vis.scale : 1;
  var tolerance = graph.tolerance;
  var cell = null;

  try
  {
    graph.tolerance = Math.max(tolerance, 6 / s);
    cell = graph.getCellAt((clientX - rect.left) / s, (clientY - rect.top) / s);
  }
  catch (e)
  {
    cell = null;
  }
  finally
  {
    graph.tolerance = tolerance;
  }

  return isSelectableCell(graph, cell) ? cell : null;
}

// The viewer is reset (endStreaming): the selection goes, and a chat that
// may have marks from it is told they are gone, while the graph is still
// there to say on which page
function clearSelectionState()
{
  if (selectionContextTimer != null)
  {
    clearTimeout(selectionContextTimer);
    selectionContextTimer = null;
  }

  if (selectionRetryTimer != null)
  {
    clearTimeout(selectionRetryTimer);
    selectionRetryTimer = null;
  }

  selectedCellIds = [];
  selectionBandBase = null;
  selectionRetries = 0;
  refreshSelectionHighlights();
  modelContextBase = null;

  if (selectionContextSent)
  {
    sendSelectionContext();
  }
}

// The cells a rubberband over the given part of the page (client
// coordinates) touches, in the order of the model
function cellsUnderRubberband(graph, left, top, right, bottom)
{
  var svg = graph.container.querySelector('svg');

  if (svg == null)
  {
    return [];
  }

  var rect = svg.getBoundingClientRect();
  var vis = readVisibleTransform(svg);
  var s = (vis != null) ? vis.scale : 1;
  var band = { x: (left - rect.left) / s, y: (top - rect.top) / s, width: (right - left) / s, height: (bottom - top) / s };
  var model = graph.getModel();
  var cells = [];

  (function visit(cell)
  {
    var state = graph.view.getState(cell);
    var count = model.getChildCount(cell);

    if (state != null && isSelectableCell(graph, cell))
    {
      var label = (state.text != null && state.text.boundingBox != null) ? state.text.boundingBox : null;

      if (model.isEdge(cell))
      {
        var points = (state.absolutePoints || []).filter(function(p)
        {
          return p != null;
        });

        // As mxPolyline paints it
        if (state.style != null && state.style.curved == 1)
        {
          points = curvedLinePoints(points);
        }

        cells.push({ id: String(cell.id), label: label, points: points });
      }
      else
      {
        var entry = { id: String(cell.id), label: label, x: state.x, y: state.y, width: state.width,
          height: state.height, container: isContainerCell(state.style, count) };
        var rotation = (state.style != null) ? Number(state.style.rotation) || 0 : 0;

        if (rotation % 360 != 0)
        {
          entry.corners = turnedCorners(state.x, state.y, state.width, state.height, rotation);
        }

        cells.push(entry);
      }
    }

    for (var i = 0; i < count; i++)
    {
      visit(model.getChildAt(cell, i));
    }
  })(model.getRoot());

  return cellsInRubberband(cells, band);
}

// The tools of the finished diagram, the first group of the toolbar: the hand
// (pan, the default; nothing is selected) and the cursor, which selects. The
// group shows once the diagram takes presses, and the hand is pressed until
// the user picks the cursor.
var toolGroupEl = document.getElementById('tool-group');

document.getElementById('hand-tool-btn').addEventListener('click', function()
{
  setViewerTool('hand');
  noteViewerOutcome('hand tool on');
});

document.getElementById('select-tool-btn').addEventListener('click', function()
{
  setViewerTool('select');
  noteViewerOutcome('cursor tool on');
});

function showViewerTools()
{
  toolGroupEl.style.display = '';
  setViewerTool(viewerTool);
}

function hideViewerTools()
{
  toolGroupEl.style.display = 'none';
}

function setViewerTool(tool)
{
  viewerTool = tool;
  containerEl.classList.toggle('select-tool', tool === 'select');
  document.getElementById('hand-tool-btn').setAttribute('aria-pressed', String(tool === 'hand'));
  document.getElementById('select-tool-btn').setAttribute('aria-pressed', String(tool === 'select'));
}

// The cursor tool on the finished diagram (customViewerInteractive): a press
// with the mouse, a finger or a pen that moves less than its tap slop is a
// click, which marks or unmarks the cell under it or, on the background,
// clears the selection; a longer drag with the mouse or a pen draws a
// rubberband that adds every cell it touches. A finger only taps: its drag
// scrolls the chat or pans, as with the hand tool, which leaves touch and pen
// alone. A finger or a pen moves a little while it taps, more than a mouse
// does while it clicks, so their slop is wider.
var TAP_SLOP_PX = { mouse: 4, pen: 10, touch: 10 };

(function()
{
  var down = null;
  var band = null;

  // From the press to the pointer, inside the diagram's frame: the pointer
  // can leave it (the press captures it), and the cells beyond its edge are
  // hidden, for instance under the toolbar
  function bandBounds(press, e)
  {
    var rect = containerEl.getBoundingClientRect();
    var left = rect.left + containerEl.clientLeft;
    var top = rect.top + containerEl.clientTop;
    var x = Math.max(left, Math.min(left + containerEl.clientWidth, e.clientX));
    var y = Math.max(top, Math.min(top + containerEl.clientHeight, e.clientY));

    return { left: Math.min(press.x, x), top: Math.min(press.y, y),
      right: Math.max(press.x, x), bottom: Math.max(press.y, y) };
  }

  function drawBand(b)
  {
    if (band == null)
    {
      band = document.createElement('span');
      band.className = 'rubberband';
    }

    if (band.parentNode !== containerEl)
    {
      containerEl.appendChild(band);
    }

    var rect = containerEl.getBoundingClientRect();

    band.style.left = (b.left - rect.left - containerEl.clientLeft) + 'px';
    band.style.top = (b.top - rect.top - containerEl.clientTop) + 'px';
    band.style.width = (b.right - b.left) + 'px';
    band.style.height = (b.bottom - b.top) + 'px';
    band.hidden = false;
  }

  function hideBand()
  {
    if (band != null)
    {
      band.hidden = true;
    }
  }

  // The base selection and what the band touches now
  function bandSelection(press, e)
  {
    var b = bandBounds(press, e);

    drawBand(b);

    return selectionAfterRubberband(press.base, cellsUnderRubberband(streamGraph, b.left, b.top, b.right, b.bottom));
  }

  // The press ends: the band goes, and the chat gets the selection again
  function endPress()
  {
    down = null;
    selectionBandBase = null;
    hideBand();
  }

  // Whether the event belongs to the press under way
  function isPress(e)
  {
    return down != null && e.pointerId === down.pointerId;
  }

  containerEl.addEventListener('pointerdown', function(e)
  {
    // Another pointer while one is pressed, such as a finger during a drag
    // with the mouse or a pen, leaves that press alone
    if (down != null && e.pointerId !== down.pointerId)
    {
      noteViewerOutcome('ignored: another pointer is pressed');
      return;
    }

    endPress();

    // A press beside the open questions about the selection only closes
    // them: the selection they are about stays
    if (openMenuBtn != null && openMenuBtn === selectionBadge)
    {
      closeToolbarMenu();
      noteViewerOutcome('closed the questions about the selection');
      return;
    }

    if (!customViewerInteractive || streamGraph == null)
    {
      noteViewerOutcome('ignored: the diagram is not ready');
      return;
    }

    if (viewerTool !== 'select')
    {
      noteViewerOutcome('hand tool: it pans, the cursor tool marks');
      return;
    }

    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0))
    {
      noteViewerOutcome('ignored: ' + ((!e.isPrimary) ? 'not the first finger' : 'mouse button ' + e.button));
      return;
    }

    down = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, target: e.target, type: e.pointerType,
      slop: TAP_SLOP_PX[e.pointerType] || TAP_SLOP_PX.touch, base: selectedCellIds.slice(), moved: false };

    if (e.pointerType !== 'touch')
    {
      try { containerEl.setPointerCapture(e.pointerId); } catch (_) {}
    }
  });

  containerEl.addEventListener('pointermove', function(e)
  {
    if (!isPress(e) || streamGraph == null)
    {
      return;
    }

    if (!down.moved && Math.abs(e.clientX - down.x) < down.slop && Math.abs(e.clientY - down.y) < down.slop)
    {
      return;
    }

    down.moved = true;

    if (down.type !== 'touch')
    {
      selectionBandBase = down.base;
      setSelection(bandSelection(down, e), true);
    }
  });

  containerEl.addEventListener('pointerup', function(e)
  {
    if (!isPress(e))
    {
      return;
    }

    var press = down;

    try { containerEl.releasePointerCapture(e.pointerId); } catch (_) {}
    endPress();

    if (streamGraph == null || !customViewerInteractive)
    {
      noteViewerOutcome('ignored: the diagram was reset during the press');
      return;
    }

    if (press.moved)
    {
      if (press.type !== 'touch')
      {
        var ids = bandSelection(press, e);

        hideBand();
        setSelection(ids, true);
        noteViewerOutcome('rubberband: ' + ids.length + ' marked');

        if (!sameIds(ids, press.base))
        {
          console.log('[selection] rubberband', ids.length, JSON.stringify(ids.slice(0, 10)));
          scheduleSelectionContext();
        }
      }
      else
      {
        noteViewerOutcome('finger drag: it scrolls, a tap marks');
      }

      return;
    }

    var cell = selectableCellAt(streamGraph, press.target, press.x, press.y);
    var hitId = (cell != null) ? String(cell.id) : null;
    var before = selectedCellIds.length;

    setSelection(selectionAfterClick(selectedCellIds, hitId));
    noteViewerOutcome((hitId == null) ? ((before > 0) ? 'background: cleared' : 'background: nothing there') :
      ((selectedCellIds.indexOf(hitId) >= 0) ? 'marked ' : 'unmarked ') + hitId);
  });

  containerEl.addEventListener('pointercancel', function(e)
  {
    if (!isPress(e))
    {
      return;
    }

    var press = down;

    noteViewerOutcome((press.type === 'touch') ? 'finger drag: it scrolls, a tap marks' :
      'cancelled: the browser or the host took the press');
    endPress();

    // The band's cells were only drawn
    if (press.moved && press.type !== 'touch')
    {
      setSelection(press.base, true);
    }
  });

  // An open toolbar menu or link fallback takes Escape first, and the
  // marked cells stay
  document.addEventListener('keydown', function(e)
  {
    if (e.key === 'Escape' && openMenuBtn == null && openFallbackKind == null &&
      (selectedCellIds.length > 0 || down != null))
    {
      // A band under way ends too, so the selection from before it isn't
      // what the chat gets
      endPress();
      setSelection([]);
    }
  });

  // A pen draws bands, also inline, where a finger's swipe scrolls the chat
  // (touch-action: pan-y): while a pen is over the diagram with the cursor
  // tool its touch-action is none (.pen-near), and the touchmoves of a pen
  // that the browser decided on before that (an Apple Pencil without hover,
  // a pen pressed) are kept from scrolling, so the browser doesn't cancel
  // the press
  function penNear(near)
  {
    containerEl.classList.toggle('pen-near', near);
  }

  ['pointerover', 'pointermove', 'pointerdown'].forEach(function(name)
  {
    containerEl.addEventListener(name, function(e)
    {
      if (e.pointerType === 'pen')
      {
        penNear(viewerTool === 'select');
      }
    });
  });

  containerEl.addEventListener('pointerleave', function(e)
  {
    if (e.pointerType === 'pen')
    {
      penNear(false);
    }
  });

  containerEl.addEventListener('touchmove', function(e)
  {
    if (viewerTool !== 'select' || !e.cancelable)
    {
      return;
    }

    var stylus = false;

    for (var i = 0; i < e.touches.length; i++)
    {
      stylus = stylus || e.touches[i].touchType === 'stylus';
    }

    if (stylus || (down != null && down.type === 'pen'))
    {
      e.preventDefault();
    }
  }, { passive: false });
})();

/**
 * Serialize the current graph model to draw.io XML. Used after a post-
 * layout pass so currentXml and drawioEditUrl reflect what the user
 * sees in the viewer — not the pre-pass XML from the server. mxCodec
 * writes no attributes on mxGraphModel, so the diagram's own (the page
 * background, adaptiveColors, grid, ...) are copied from the XML it
 * replaces; without them a dark theme lost its page on "Open in draw.io".
 */
function serializeGraphXml(graph)
{
  try
  {
    var codec = new mxCodec();
    var node = codec.encode(graph.getModel());
    copyModelAttributes(currentXml, node);

    return mxUtils.getXml(node);
  }
  catch (e)
  {
    return null;
  }
}

/**
 * Copies the attributes of the mxGraphModel in the given XML to the given
 * mxGraphModel node, where the node doesn't have them.
 */
function copyModelAttributes(xml, node)
{
  if (xml == null || node == null)
  {
    return;
  }

  try
  {
    var models = mxUtils.parseXml(xml).getElementsByTagName('mxGraphModel');

    if (models.length > 0)
    {
      var attrs = models[0].attributes;

      for (var i = 0; i < attrs.length; i++)
      {
        if (!node.hasAttribute(attrs[i].name))
        {
          node.setAttribute(attrs[i].name, attrs[i].value);
        }
      }
    }
  }
  catch (e)
  {
    // keep the node as encoded
  }
}

/**
 * Stopgap until the next draw.io release ships the drawio-elk fix: ELK's
 * layered pass stacks the unconnected top-level cells above the flow and,
 * in the CDN bundle up to 32.6.10, narrows every one of them to the flow's
 * width, so a lone Sensor → Hub pair turned all other boxes 80 wide and
 * their labels stopped fitting. With resizeParent:false nothing else
 * resizes a cell without children, so applyPostLayout saves those sizes
 * before ELK applies and puts back any width it changed, keeping the box
 * centred where ELK put it. Text cells whose label doesn't wrap (a Mermaid
 * title) may still be narrowed, as in the fixed bridge, since their label
 * draws the same at any width. A no-op once the bundle has the fix.
 */
function isUnwrappedTextCell(graph, cell)
{
  var tokens = (graph.getModel().getStyle(cell) || '').split(';');
  var text = false;

  for (var i = 0; i < tokens.length; i++)
  {
    var token = tokens[i].trim();

    if (token == 'text' || token == 'shape=text')
    {
      text = true;
      break;
    }
  }

  return text && graph.getCellStyle(cell)['whiteSpace'] != 'wrap';
}

function saveLeafWidths(graph, parent)
{
  var model = graph.getModel();
  var widths = [];
  var count = model.getChildCount(parent);

  for (var i = 0; i < count; i++)
  {
    var cell = model.getChildAt(parent, i);
    var geo = model.getGeometry(cell);

    if (model.isVertex(cell) && model.getChildCount(cell) == 0 &&
      geo != null && geo.width > 0 && !isUnwrappedTextCell(graph, cell))
    {
      widths.push({ cell: cell, width: geo.width });
    }
  }

  return widths;
}

function restoreLeafWidths(graph, widths)
{
  var model = graph.getModel();

  for (var i = 0; i < widths.length; i++)
  {
    var geo = model.getGeometry(widths[i].cell);

    if (geo != null && Math.abs(geo.width - widths[i].width) > 0.5)
    {
      geo = geo.clone();
      geo.x -= (widths[i].width - geo.width) / 2;
      geo.width = widths[i].width;
      model.setGeometry(widths[i].cell, geo);
    }
  }
}

/**
 * Apply a post-render layout to the given graph and animate the
 * vertices morphing from their original positions to the new ones.
 *
 * ELK runs async via the drawio-elk ElkLayout facade: prepare() snapshots
 * the model, runs ELK off the render path, and hands back a synchronous
 * apply() closure (DEFAULTS merge + mermaid policy + isolated-node
 * handling + edge style/corners + applier). We bracket apply() in a
 * beginUpdate block deferred by mxMorphing — mirroring drawio's
 * EditorUi.executeLayout so the view stays on pre-layout positions during
 * the morph. The algorithm name + canonical edge treatment come from
 * ElkLayout.MENU_PRESETS / ElkLayout.CANONICAL_EDGE in the bundle, the
 * single source shared with the editor's menu and mermaid-edit post-pass.
 *
 * @param {Graph} graph
 * @param {string} algorithm - Enum value from the postLayout schema.
 * @param {function(boolean)} [onDone] - Called with true when the
 *   layout was applied, false when it was skipped or ELK errored.
 */

function applyPostLayout(graph, algorithm, onDone, onMorphStart, awaitBeforeMorph, fadeEdges)
{
  var done = function(applied)
  {
    if (typeof onDone === 'function') onDone(applied);
  };

  if (graph == null) { done(false); return; }

  if (typeof ElkLayout === 'undefined' || typeof ELK === 'undefined')
  {
    done(false);
    return;
  }

  // Resolve the menu name (verticalFlow / horizontalFlow / …) to an ELK
  // algorithm + the direction it pins. The per-algorithm option baseline,
  // mermaid hierarchy policy, isolated-node handling, edge style and
  // corners all live in the drawio-elk ElkLayout facade now — this used to
  // be hand-rolled here via the mxElkLayout shim, which is gone.
  var preset = (ElkLayout.MENU_PRESETS || {})[algorithm];
  if (preset == null) { done(false); return; }

  var model = graph.getModel();
  var parent = graph.getDefaultParent();

  // Nothing to lay out → bail (matches the old empty-elkGraph guard).
  var hasVertex = false;
  var childCount = model.getChildCount(parent);
  for (var ci = 0; ci < childCount; ci++)
  {
    if (model.isVertex(model.getChildAt(parent, ci))) { hasVertex = true; break; }
  }
  if (!hasVertex) { done(false); return; }

  // Canonical edge treatment (strict orthogonalEdgeStyle connectors +
  // rounded corners since drawio-elk f1af7db; the value ships with the CDN
  // bundle), shared with the editor's mermaid-edit post-pass and Arrange >
  // Layout dialog default. Safe to merge unconditionally here: this pass
  // only ever runs the layered flow presets (see resolvePostLayout and the
  // layout-cycle button), and the canonical MODE is layered-only by
  // contract — the editor's resolveLayoutList guards non-layered presets.
  // resizeParent:false pins the mermaid-measured node sizes — drawio-
  // mermaid is the authority on sizing (its measureText falls back to a
  // calibrated estimate when the iframe isn't rendered yet), and the
  // bridge couples this flag to its vertex-label sizing so ELK lays out
  // with the pinned sizes instead of reserving room for grown boxes it
  // would never write back.
  var elkOptions = { mermaidPolicy: true, applierOptions: { resizeParent: false } };
  if (ElkLayout.CANONICAL_EDGE != null)
  {
    elkOptions.edgeStyleMode = ElkLayout.CANONICAL_EDGE.edgeStyleMode;
    elkOptions.corners = ElkLayout.CANONICAL_EDGE.corners;
  }

  var layout = new ElkLayout(graph, preset.algorithm,
    Object.assign({}, preset.options), elkOptions);

  // ELK gates layout application; awaitBeforeMorph gates mxMorphing
  // separately. ELK is the variable cost (100–500 ms for big diagrams).
  // The camera ease is decoupled from mxMorphing's snapshot, so it
  // fires as soon as ELK has applied — no need to wait for pop-in
  // animations to settle. mxMorphing still waits, because it snapshots
  // cell opacity and would otherwise capture a half-faded view.
  // prepare() runs ELK async and returns a synchronous apply() closure
  // (DEFAULTS merge, mermaid policy, isolated-node extract/replace, edge
  // style + corners, applier). We bracket apply() with beginUpdate so the
  // mxMorphing animation below picks up the pre/post diff — the same shape
  // the editor's ElkLayout.run + executeLayout uses.
  layout.prepare(parent, function(err, apply)
  {
    if (err != null) { done(false); return; }

    model.beginUpdate();

    var committed = false;

    try
    {
      var leafWidths = saveLeafWidths(graph, parent);
      apply();
      restoreLeafWidths(graph, leafWidths);
      committed = true;
    }
    catch (e)
    {
      // ELK application failed.
    }

    if (!committed)
    {
      model.endUpdate();
      done(false);
      return;
    }

    // Commit with morph animation — morph captures the current
    // view state (pre-ELK positions) and animates to the new
    // model state, calling endUpdate on DONE.
    //
    // Don't call graph.fit() here: graph.fit mutates view.scale
    // and view.translate, which would compose with our CSS
    // viewTransform and double-scale the diagram. The caller
    // re-runs streamFollowNewCells(graph) after done(true) to
    // ease the CSS transform to the new fit. sizeDidChange is
    // still needed so the SVG dims track the new bbox.
    var refit = function()
    {
      try { graph.sizeDidChange(); } catch (_) {}
    };

    // Camera ease fires NOW — model has new positions so the caller's
    // computeFitWholeTransform sees the post-ELK bbox. The camera path
    // doesn't depend on cell opacity, so we don't have to wait for
    // pop-in to finish. The cell morph will follow whenever the
    // animations-settled gate resolves.
    if (typeof onMorphStart === 'function')
    {
      try { onMorphStart(); } catch (_) {}
    }

    (awaitBeforeMorph || Promise.resolve()).then(function()
    {
      try
      {
        // 12 steps × ~30 ms ≈ 360 ms of cell morphing. Long enough
        // to feel like a real layout transition, short enough to
        // not drag.
        var morph = new mxMorphing(graph, 12, 1.5, 30);
        morph.addListener(mxEvent.DONE, function()
        {
          model.endUpdate();
          refit();
          // After endUpdate the view re-renders edges with their new
          // waypoints/styles. Hide them synchronously so a paint
          // can't sneak in showing stale-looking edges, then animate
          // them back in. The first post-stream layout pairs with
          // vertex pop-in so we pen-draw along the BFS schedule;
          // subsequent layout-button toggles fade everything in
          // together — the topological wipe is too slow on a model
          // whose vertices are just morphing positions.
          hideAllEdgesForMorph(graph);
          requestAnimationFrame(function()
          {
            if (fadeEdges) fadeInAllEdgesAfterMorph(graph);
            else penDrawAllEdgesAfterMorph(graph);
          });
          notifySize('postLayout');
          try { containerEl.classList.remove('morph-active'); } catch (_) {}
          done(true);
        });
        // Hide edges immediately before startAnimation so vertex
        // animation isn't visually polluted by misaligned waypoints
        // during the move. Deferred until now (rather than at ELK-done)
        // so streaming pen-draws aren't cut short while we wait for
        // awaitBeforeMorph to settle.
        hideAllEdgesForMorph(graph);
        // Relax overflow on the SVG + mxgraph wrappers so cells
        // passing through positions outside the OLD bbox aren't
        // clipped before sizeDidChange/camera fit catches up.
        try { containerEl.classList.add('morph-active'); } catch (_) {}
        morph.startAnimation();
      }
      catch (e)
      {
        model.endUpdate();
        refit();
        notifySize('postLayout');
        done(true);
      }
    });
  });
}

/**
 * Absolute model-coordinate offset of a cell's parent chain. Edge waypoints
 * and vertex geometries are stored relative to their parent; for flat diagrams
 * (parent = the default layer) this is {0,0}, but a cell nested in a container
 * needs its ancestors' positions summed. Stops at the layer (non-vertex).
 */
function getAbsoluteParentOffset(graph, cell)
{
  var model = graph.getModel();
  var x = 0, y = 0;
  var p = model.getParent(cell);
  while (p != null && model.isVertex(p))
  {
    var pg = model.getGeometry(p);
    if (pg != null) { x += pg.x; y += pg.y; }
    p = model.getParent(p);
  }
  return { x: x, y: y };
}

/**
 * A vertex's bounds in absolute model coordinates (geometry + parent offset).
 */
function getAbsoluteModelBounds(graph, cell)
{
  var geo = graph.getModel().getGeometry(cell);
  if (geo == null) return null;
  var off = getAbsoluteParentOffset(graph, cell);
  return { x: geo.x + off.x, y: geo.y + off.y, w: geo.width, h: geo.height };
}

/**
 * A fixed connection point on one end of an edge (exitX/exitY for the source,
 * entryX/entryY for the target) as {x, y, dir} via
 * AvoidRouting.constraintForPoint (from the vendored libavoid-routing.js —
 * clamps to the pin's [0,1] domain, derives the ConnDirFlags from the
 * original values). null for a floating endpoint. Mirrors
 * LibavoidRouting.fixedConstraint in the draw.io editor.
 */
function libavoidFixedConstraint(style, source)
{
  // exitPerimeter/entryPerimeter=0 lets a flip move the point on a
  // transformed terminal (see libavoidShapeFrame); older cores ignore it.
  return AvoidRouting.constraintForPoint(
    parseFloat(mxUtils.getValue(style, source ? 'exitX' : 'entryX', null)),
    parseFloat(mxUtils.getValue(style, source ? 'exitY' : 'entryY', null)),
    mxUtils.getValue(style, source ? 'exitPerimeter' : 'entryPerimeter', 1) != 0);
}

// The transform a vertex's style applies to its connection points
// (rotation, direction, flips — AvoidRouting.shapeFrame), so the core routes
// around the box the shape is drawn in and pins each end where the shape
// draws its connection point. A core from before rotation support (an older
// CDN release) has no shapeFrame: the shape then routes unrotated.
function libavoidShapeFrame(graph, cell)
{
  if (typeof AvoidRouting.shapeFrame !== 'function') return null;

  var state = graph.view.getState(cell);

  return AvoidRouting.shapeFrame(graph.getCellStyle(cell),
    state != null && state.shape != null && state.shape.stencil != null);
}

/**
 * Resolved jetty size (minimum first/last segment length, px) for one end of
 * an edge, mirroring mxEdgeStyle.getJettySize: sourceJettySize/targetJettySize
 * over jettySize, with 'auto' derived from the end's arrow size. A missing
 * jettySize resolves as 'auto' — that's what the write-back sets, so the route
 * matches a later in-editor re-route.
 */
function libavoidJettyFor(style, source)
{
  var value = mxUtils.getValue(style, source ? 'sourceJettySize' : 'targetJettySize',
    mxUtils.getValue(style, 'jettySize', 'auto'));

  if (value == 'auto')
  {
    var type = mxUtils.getValue(style, source ? 'startArrow' : 'endArrow', 'none');

    if (type != 'none')
    {
      var size = mxUtils.getNumber(style, source ? 'startSize' : 'endSize', 6);
      value = Math.max(2, Math.ceil((size + 10) / 10)) * 10; // orthBuffer 10
    }
    else
    {
      value = 20; // 2 * orthBuffer
    }
  }

  value = parseFloat(value);
  return isNaN(value) ? 0 : value;
}

/**
 * Run libavoid over the current graph: register every vertex as an obstacle,
 * route every edge (whose endpoints are known vertices) around them with
 * orthogonal obstacle-avoiding paths, and write the resulting bend points
 * back as edge waypoints. Vertices are NOT moved — this is pure edge routing,
 * the complement to applyPostLayout (which moves vertices). Synchronous once
 * Avoid is ready; the caller awaits readiness via applyRouting().
 *
 * The libavoid-driving core is AvoidRouting.computeRoutes from the vendored
 * libavoid-routing.js (canonical source: drawio-dev js/libavoid-js/ — the same
 * artifact the draw.io editor and the mcp-tool-server run), inlined with the
 * libavoid glue. Here we only do the mxGraph-specific extract (vertices/edges
 * in absolute coords) and write-back — incl. fixed connection points (directed
 * pins) and per-end jetty stubs, like the editor's routeCells.
 */
// Candidate pins of a floating edge end for libavoid: the middle of each
// side, directed off it (AvoidRouting.DIR: up 1, right 8, down 2, left 4).
var LIBAVOID_SIDE_MIDPOINTS = [{ x: 0.5, y: 0, dir: 1 }, { x: 1, y: 0.5, dir: 8 },
  { x: 0.5, y: 1, dir: 2 }, { x: 0, y: 0.5, dir: 4 }];

/**
 * Whether the routing pass reroutes an edge: right-angle edges (an
 * orthogonal, elbow, entity-relation or segment edge style) are routed.
 * Straight and curved lines are a choice the diagram type makes (use cases,
 * network links, state transitions, mind maps) that orthogonal routes would
 * undo, so they stay as drawn.
 *
 * @param {Object} style - the edge's cell style
 * @returns {boolean}
 */
function libavoidRoutesEdge(style)
{
  var es = mxUtils.getValue(style, 'edgeStyle', 'none');

  return style.curved != 1 && (es == 'orthogonalEdgeStyle' || es == 'elbowEdgeStyle' ||
    es == 'entityRelationEdgeStyle' || es == 'segmentEdgeStyle' || es == 'sideToSideEdgeStyle' ||
    es == 'topToBottomEdgeStyle');
}

/**
 * Whether a connection point sits off its side's middle.
 *
 * @param {{x:number,y:number}|null} pin
 * @returns {boolean}
 */
function libavoidOffMidPin(pin)
{
  return pin != null && ((pin.y == 0 || pin.y == 1) ? pin.x != 0.5 : pin.y != 0.5);
}

/**
 * Whether a cell is a row of a table: an ER column or a class attribute in a
 * stacked container. A row's top and bottom border the rows next to it, so an
 * edge may only meet it on its left or right side.
 *
 * @param {Graph} graph
 * @param {mxCell} cell
 * @returns {boolean}
 */
function libavoidIsTableRow(graph, cell)
{
  var parent = (cell != null) ? graph.getModel().getParent(cell) : null;

  if (parent == null || !graph.getModel().isVertex(parent))
  {
    return false;
  }

  var ps = graph.getCellStyle(parent);

  return ps.childLayout == 'stackLayout' || ps.childLayout == 'tableLayout' || ps.shape == 'table' ||
    ps.shape == 'tableRow';
}

/**
 * The side pins of a table row towards the other end: the facing side when
 * the other end is beside the table, both sides when it is above or below.
 *
 * @param {{x:number,y:number,w:number,h:number}} rb - the row's bounds
 * @param {{x:number,y:number,w:number,h:number}} ob - the other end's bounds
 * @returns {Array}
 */
function libavoidRowPins(rb, ob)
{
  var east = LIBAVOID_SIDE_MIDPOINTS[1], west = LIBAVOID_SIDE_MIDPOINTS[3];

  if (ob.x > rb.x + rb.w)
  {
    return [east];
  }
  else if (ob.x + ob.w < rb.x)
  {
    return [west];
  }

  return [east, west];
}

/**
 * The side midpoints a floating end may use: the sides of each shape that face
 * the other, as draw.io's orthogonal edge style draws them. Shapes stacked
 * vertically connect bottom to top, shapes side by side connect side to side,
 * and a diagonal pair gets both facing sides (an L). Libavoid alone takes the
 * route with the fewest bends, which enters a shape below from its side, so a
 * load balancer's edges to the two servers under it come out of its bottom
 * and turn into the servers' sides. When another shape blocks the corridor
 * between the two (a loop back along a flowchart's column), every side is
 * allowed, so the route can go around.
 *
 * @param {{x:number,y:number,w:number,h:number}} sb - source bounds
 * @param {{x:number,y:number,w:number,h:number}} tb - target bounds
 * @param {Array<{id:string,x:number,y:number,w:number,h:number}>} vertices
 * @param {string} sid - source id
 * @param {string} tid - target id
 * @returns {{source: Array, target: Array}}
 */
function libavoidFacingPins(sb, tb, vertices, sid, tid)
{
  var all = { source: LIBAVOID_SIDE_MIDPOINTS, target: LIBAVOID_SIDE_MIDPOINTS };
  var gapX = Math.max(tb.x - (sb.x + sb.w), sb.x - (tb.x + tb.w));
  var gapY = Math.max(tb.y - (sb.y + sb.h), sb.y - (tb.y + tb.h));
  var down = tb.y > sb.y + sb.h;
  var right = tb.x > sb.x + sb.w;
  var top = LIBAVOID_SIDE_MIDPOINTS[0], east = LIBAVOID_SIDE_MIDPOINTS[1];
  var bottom = LIBAVOID_SIDE_MIDPOINTS[2], west = LIBAVOID_SIDE_MIDPOINTS[3];
  var corridor = null;
  var pins = null;

  // Shapes that overlap across the gap connect with a straight line through
  // the middle of the overlap (a service under a wide gateway bar), as
  // draw.io's orthogonal edge style does; a narrow overlap uses the sides'
  // midpoints and bends
  var ox0 = Math.max(sb.x, tb.x), ox1 = Math.min(sb.x + sb.w, tb.x + tb.w);
  var oy0 = Math.max(sb.y, tb.y), oy1 = Math.min(sb.y + sb.h, tb.y + tb.h);

  if (gapY > 0 && gapX <= 0)
  {
    if (ox1 - ox0 >= 20)
    {
      var cx = (ox0 + ox1) / 2;
      pins = { source: [{ x: (cx - sb.x) / sb.w, y: down ? 1 : 0, dir: down ? 2 : 1 }],
        target: [{ x: (cx - tb.x) / tb.w, y: down ? 0 : 1, dir: down ? 1 : 2 }] };
    }
    else
    {
      pins = { source: [down ? bottom : top], target: [down ? top : bottom] };
    }

    corridor = { x: ox0, y: Math.min(sb.y + sb.h, tb.y + tb.h), w: ox1 - ox0, h: gapY };
  }
  else if (gapX > 0 && gapY <= 0)
  {
    if (oy1 - oy0 >= 20)
    {
      var cy = (oy0 + oy1) / 2;
      pins = { source: [{ x: right ? 1 : 0, y: (cy - sb.y) / sb.h, dir: right ? 8 : 4 }],
        target: [{ x: right ? 0 : 1, y: (cy - tb.y) / tb.h, dir: right ? 4 : 8 }] };
    }
    else
    {
      pins = { source: [right ? east : west], target: [right ? west : east] };
    }

    corridor = { x: Math.min(sb.x + sb.w, tb.x + tb.w), y: oy0, w: gapX, h: oy1 - oy0 };
  }
  else if (gapX > 0 && gapY > 0)
  {
    return { source: [down ? bottom : top, right ? east : west],
      target: [down ? top : bottom, right ? west : east] };
  }
  else
  {
    return all;
  }

  for (var i = 0; i < vertices.length; i++)
  {
    var v = vertices[i];

    if (v.id == sid || v.id == tid)
    {
      continue;
    }

    // Shapes around the source or target (containers, background bands)
    // don't block the way between them
    var enclosing = function(b)
    {
      return v.x <= b.x && v.y <= b.y && v.x + v.w >= b.x + b.w && v.y + v.h >= b.y + b.h;
    };

    if (!enclosing(sb) && !enclosing(tb) && v.x < corridor.x + corridor.w && v.x + v.w > corridor.x &&
      v.y < corridor.y + corridor.h && v.y + v.h > corridor.y)
    {
      return all;
    }
  }

  return pins;
}

// The label of a vertex with labelPerimeter=1 placed outside the shape on one
// side, as the routing core takes it (AvoidRouting.withOutsideLabels): the
// side and the label box in absolute model coordinates, placed relative to
// the vertex bounds b. The core then routes around the label and ends edges
// on that side at its far edge, where draw.io ends them. null for other
// vertices, for a label box out of the core's range, and with a viewer from
// before labelPerimeter.
function libavoidOutsideLabel(graph, cell, b)
{
  var view = graph.view;

  if (typeof view.getLabelPerimeterSide !== 'function')
  {
    return null;
  }

  var state = view.getState(cell);
  var side = view.getLabelPerimeterSide(state);

  if (side == null)
  {
    return null;
  }

  var bb = state.text.boundingBox;
  var sc = view.scale;

  var label = { side: (side == mxConstants.DIRECTION_SOUTH) ? 'S' :
    ((side == mxConstants.DIRECTION_NORTH) ? 'N' :
    ((side == mxConstants.DIRECTION_EAST) ? 'E' : 'W')),
    x: b.x + (bb.x - state.x) / sc, y: b.y + (bb.y - state.y) / sc,
    w: bb.width / sc, h: bb.height / sc };

  // The core grows the shape over the label, but checks only the shape itself
  // against its range (AvoidRouting.maxCoordinate). Written so that NaN fails.
  var inRange = [label.x, label.y, label.w, label.h].every(function(value)
  {
    return Math.abs(value) <= 1e9;
  });

  return inRange ? label : null;
}

/**
 * Routes the edges of the diagram shown (the comment above
 * LIBAVOID_SIDE_MIDPOINTS says how).
 *
 * @param {Graph} graph
 * @param {Object} Avoid - the router
 * @param {Object} [rules] - which rules the edges were drawn for: versions,
 *   the version of each edge by id (createEdgeVersions().take; an edge without
 *   one is routed as before there were versions), and choose, true to choose
 *   between two routings also with such edges (choseRoutingUnmarked), and keep,
 *   true where such an edge that was routed before keeps its line while it
 *   fits the shapes (keepRoutes in the result; shared/kept-routes.js)
 * @returns {boolean} whether the edges have routes, new ones or those they came with
 */
function routeWithLibavoid(graph, Avoid, rules)
{
  var model = graph.getModel();
  var versions = (rules != null && rules.versions != null) ? rules.versions : {};
  var id;

  // Extract obstacles + edges in absolute model coordinates.
  var vertices = [];
  var edges = [];
  var edgeCells = Object.create(null);
  var endRoom = createEndRoom();
  var keptRoutes = createKeptRoutes();
  var keep = rules != null && rules.keep === true;

  // The waypoints of an edge in absolute coordinates
  function lineOf(edge)
  {
    var geo = model.getGeometry(edge);
    var off = getAbsoluteParentOffset(graph, edge);

    return ((geo != null && geo.points) || []).map(function(p)
    {
      return { x: p.x + off.x, y: p.y + off.y };
    });
  }

  for (id in model.cells)
  {
    var c = model.cells[id];
    if (c == null) continue;

    if (c.vertex)
    {
      var b = getAbsoluteModelBounds(graph, c);
      if (b != null && b.w > 0 && b.h > 0)
      {
        // Unrotated bounds plus the style's transform: the core turns them
        // into the drawn box.
        var v = { id: id, x: b.x, y: b.y, w: b.w, h: b.h,
          frame: libavoidShapeFrame(graph, c) };
        var label = libavoidOutsideLabel(graph, c, b);

        if (label != null)
        {
          v.label = label;
        }

        vertices.push(v);
      }
    }
    else if (c.edge && libavoidRoutesEdge(graph.getCellStyle(c)))
    {
      var s = model.getTerminal(c, true);
      var t = model.getTerminal(c, false);
      if (s != null && t != null && s.vertex && t.vertex)
      {
        // Fixed connection points (exitX/entryX…) route via directed pins and
        // the per-end jettySize gives their minimum stub — like the editor.
        // A floating end gets a pin at the middle of each side instead of the
        // shape's centre, where every edge leaving the shape would share its
        // first segment; the core nudges those apart (nudgeShapeSegments).
        var st = graph.getCellStyle(c);
        var sc = libavoidFixedConstraint(st, true);
        var tc = libavoidFixedConstraint(st, false);
        // The resolved style never says none: without an arrow the key is gone
        var arrows = Object.assign({ endArrow: 'none' }, st);
        edges.push({ id: id, source: s.id, target: t.id,
          sourceConstraint: sc,
          targetConstraint: tc,
          sourcePoints: (sc == null) ? LIBAVOID_SIDE_MIDPOINTS : null,
          targetPoints: (tc == null) ? LIBAVOID_SIDE_MIDPOINTS : null,
          sourceJetty: libavoidJettyFor(st, true),
          targetJetty: libavoidJettyFor(st, false),
          room: { source: endRoom.roomFor(arrows, true, false), target: endRoom.roomFor(arrows, false, false) },
          fixed: !(versions[id] >= 1),
          line: (keep && !(versions[id] >= 1) && keptRoutes.wasRouted(model.getStyle(c))) ? lineOf(c) : null });
        edgeCells[id] = c;
      }
    }
  }

  // The shapes as they are drawn, with their labels beside them: a line that was
  // routed before stays where it still fits them
  var asDrawn = (typeof AvoidRouting.toWorldFrame === 'function') ? AvoidRouting.toWorldFrame(vertices, edges) :
    { vertices: vertices, edges: edges };
  var fitting = keptRoutes.keep(asDrawn.vertices, asDrawn.edges);

  if (edges.length > 0 && edges.every(function(e) { return fitting[e.id]; }))
  {
    return true;
  }

  // Floating ends use the sides that face the other end (see
  // libavoidFacingPins); needs every vertex's bounds, so after the loop
  var boundsById = Object.create(null);

  for (var i = 0; i < vertices.length; i++)
  {
    boundsById[vertices[i].id] = vertices[i];
  }

  for (var i = 0; i < edges.length; i++)
  {
    var e = edges[i];
    var sb = boundsById[e.source], tb = boundsById[e.target];

    if (sb != null && tb != null && (e.sourcePoints != null || e.targetPoints != null))
    {
      var facing = libavoidFacingPins(sb, tb, vertices, e.source, e.target);

      if (e.sourcePoints != null)
      {
        e.sourcePoints = libavoidIsTableRow(graph, model.getCell(e.source)) ?
          libavoidRowPins(sb, tb) : facing.source;
      }

      if (e.targetPoints != null)
      {
        e.targetPoints = libavoidIsTableRow(graph, model.getCell(e.target)) ?
          libavoidRowPins(tb, sb) : facing.target;
      }
    }
  }

  // What the author wrote: every attempt below starts from it
  var written = Object.create(null);

  for (id in edgeCells)
  {
    written[id] = { style: model.getStyle(edgeCells[id]) || '', geometry: model.getGeometry(edgeCells[id]) };
  }

  // The shapes and the connection points as the router has them: a shape with
  // a label outside grown over it, a turned one as the box it is drawn in
  function shapesDrawn(solve)
  {
    var world = { vertices: vertices, edges: solve };

    ['withOutsideLabels', 'toWorldFrame'].forEach(function(name)
    {
      if (typeof AvoidRouting[name] === 'function')
      {
        world = AvoidRouting[name](world.vertices, world.edges);
      }
    });

    return world;
  }

  var choice = createRouteChoice();
  // A diagram with an edge that was there before the choice between two
  // routings is routed once, as it always was (shared/edge-version.js)
  var once = (rules == null || !rules.choose) && edges.some(function(e) { return e.fixed; });
  var routed = 0;
  var touched = false;
  var drawnPins;
  var firstRouted = [];

  // Edges that aren't routed count too: a straight or a loose one that was
  // there before says as well that the diagram is an existing one
  if (rules == null || !rules.choose)
  {
    once = once || Object.keys(model.cells).some(function(key)
    {
      return model.cells[key].edge && !(versions[key] >= 1);
    });
  }

  // Routes the edges and writes the routes, with the connection points in
  // pins for the ends the author left open, or with the candidates above for
  // null. Returns what the view then shows (libavoidScene), or null, with
  // nothing written, where the pins cost an edge the route it has without.
  function draw(pins)
  {
    var solve = [];
    var pinned = Object.create(null);

    drawnPins = undefined;

    for (var i = 0; i < edges.length; i++)
    {
      var e = edges[i];
      var own = (pins != null) ? pins[e.id] : null;

      pinned[e.id] = e;

      if (own != null)
      {
        pinned[e.id] = Object.assign({}, e);

        if (own.source != null)
        {
          pinned[e.id].sourceConstraint = own.source;
          pinned[e.id].sourcePoints = null;
        }

        if (own.target != null)
        {
          pinned[e.id].targetConstraint = own.target;
          pinned[e.id].targetPoints = null;
        }
      }

      solve.push(pinned[e.id]);
    }

    var routes = AvoidRouting.computeRoutes(Avoid, vertices, solve,
      { nudgeShapeSegments: true });

    if (pins == null)
    {
      firstRouted = Object.keys(routes);
    }
    else if (firstRouted.some(function(id) { return !Object.prototype.hasOwnProperty.call(routes, id); }))
    {
      return null; // an edge would lose its route
    }

    // The router keeps a constant distance to the shape where a line turns
    // back beside it: out until the arrowhead has room (not for existing edges)
    var drawn = shapesDrawn(solve);

    // Before that the kept lines take the place of their routes, and the
    // others move off them
    var staying = keptRoutes.keep(asDrawn.vertices, asDrawn.edges, routes);

    routes = keptRoutes.apart(drawn.vertices, drawn.edges, routes, staying);
    routes = endRoom.widenRoutes(drawn.vertices, drawn.edges, routes);

    // With points of its own a straight line gets two waypoints, so that its
    // ends stay floating and still meet the shapes at these points
    for (var id in pins)
    {
      var e = pinned[id];
      var from = e.sourceConstraint || (e.sourcePoints || [])[0], to = e.targetConstraint || (e.targetPoints || [])[0];

      if (Object.prototype.hasOwnProperty.call(routes, id) && routes[id].length == 0 && from != null && to != null &&
        boundsById[e.source].frame == null && boundsById[e.target].frame == null)
      {
        routes[id] = choice.straight(boundsById[e.source], from, boundsById[e.target], to,
          { source: pins[id].source == null && e.sourcePoints == null, target: pins[id].target == null && e.targetPoints == null });
      }
    }

    routed = Object.keys(routes).length;

    // Without a new route the edge gets back what it came with
    for (var id in staying)
    {
      delete routes[id];
    }

    if (routed > 0 || touched)
    {
      touched = true;
      writeLibavoidRoutes(graph, edgeCells, written, routes, function(id, source)
      {
        // The one connection point an open end has in this attempt
        var e = pinned[id];
        var own = (pins != null && pins[id] != null) ? pins[id][source ? 'source' : 'target'] : null;
        var points = source ? e.sourcePoints : e.targetPoints;

        return (own != null) ? own : ((points != null && points.length == 1) ? points[0] : null);
      });
    }

    drawnPins = pins;

    if (once || edges.length > choice.maxEdges)
    {
      return null;
    }

    try
    {
      return libavoidScene(graph);
    }
    catch (e)
    {
      // Not measured, so nothing to choose between: the routes above stay
      return null;
    }
  }

  // Whether an end can get another point: the rows of a table keep their left
  // and right middle, and the points of a turned or flipped shape turn with
  // it, so they aren't the ones on the sides of its box
  function isOpen(id, points)
  {
    return points != null && boundsById[id] != null && boundsById[id].frame == null &&
      !libavoidIsTableRow(graph, model.getCell(id));
  }

  var kept = choice.choose(edges.map(function(e)
  {
    return { id: e.id, source: e.source, target: e.target,
      openSource: isOpen(e.source, e.sourcePoints), openTarget: isOpen(e.target, e.targetPoints) };
  }), draw);

  if (drawnPins !== kept.pins)
  {
    draw(kept.pins);
  }

  if (routed == 0)
  {
    return false;
  }

  console.log('[libavoid] routed ' + routed + ' edge(s)' + ((kept.pins != null) ?
    ', each with a connection point of its own' : ''));
  return true;
}

/**
 * Writes the routes of routeWithLibavoid into the graph, starting from what
 * the author wrote, and draws them. We keep orthogonalEdgeStyle (libavoid is
 * already orthogonal) so the segments stay draggable in the draw.io editor, and
 * tag each edge with libavoidRouting=1 (plus the editor's paired rounded/
 * orthogonalLoop/jettySize defaults) so that if the diagram is opened in the
 * full editor and a shape is later moved, the edge re-routes live via libavoid
 * instead of reverting to the basic router. The flag is inert in this inline
 * viewer (no libavoid extension) — the baked waypoints render as-is, so there
 * is no shift on open. We leave the endpoints FLOATING: a floating orthogonal
 * end connects where its first segment meets the shape, which is where the
 * route starts. The helper's waypoints are absolute; convert to the edge's
 * parent frame.
 *
 * @param {Graph} graph
 * @param {Object} edgeCells - the edges by id
 * @param {Object} written - { style, geometry } of each before the pass
 * @param {Object} routes - waypoints by edge id; an edge without gets back what the author wrote
 * @param {function(string, boolean): Object|null} pinOf - the connection point of an open end
 */
function writeLibavoidRoutes(graph, edgeCells, written, routes, pinOf)
{
  var model = graph.getModel();

  model.beginUpdate();
  try
  {
    for (var id in edgeCells)
    {
      var edge = edgeCells[id];
      var wpsAbs = Object.prototype.hasOwnProperty.call(routes, id) ? routes[id] : null;

      if (wpsAbs == null)
      {
        model.setGeometry(edge, written[id].geometry);
        model.setStyle(edge, written[id].style);
        continue;
      }

      var off = getAbsoluteParentOffset(graph, edge);

      var wps = [];
      for (var k = 0; k < wpsAbs.length; k++)
      {
        wps.push(new mxPoint(wpsAbs[k].x - off.x, wpsAbs[k].y - off.y));
      }

      var geo = written[id].geometry;
      geo = (geo != null) ? geo.clone() : new mxGeometry();
      geo.points = wps;
      model.setGeometry(edge, geo);

      var style = written[id].style;
      style = mxUtils.setStyle(style, mxConstants.STYLE_EDGE, 'orthogonalEdgeStyle');
      style = mxUtils.setStyle(style, 'rounded', '0');
      style = mxUtils.setStyle(style, 'curved', null);
      style = mxUtils.setStyle(style, 'libavoidRouting', '1');
      style = mxUtils.setStyle(style, 'orthogonalLoop', '1');
      // Preserve an explicit jettySize (the route was computed with it — see
      // libavoidJettyFor); only a missing one gets the editor default 'auto'.
      if (!(/(^|;)jettySize=/.test(style)))
      {
        style = mxUtils.setStyle(style, 'jettySize', 'auto');
      }
      style = mxUtils.setStyle(style, 'html', '1');

      // A straight route has no bend points to write, and a floating end
      // would then connect centre to centre; when it leaves or enters off a
      // side's middle (aligned on the overlap of two shapes, see
      // libavoidFacingPins), its pins become the edge's connection points
      if (wps.length == 0)
      {
        var from = pinOf(id, true), to = pinOf(id, false);

        if (libavoidOffMidPin(from) || libavoidOffMidPin(to))
        {
          if (from != null)
          {
            style = mxUtils.setStyle(style, 'exitX', from.x);
            style = mxUtils.setStyle(style, 'exitY', from.y);
          }

          if (to != null)
          {
            style = mxUtils.setStyle(style, 'entryX', to.x);
            style = mxUtils.setStyle(style, 'entryY', to.y);
          }
        }
      }

      model.setStyle(edge, style);
    }
  }
  finally
  {
    model.endUpdate();
  }

  graph.view.validate();
}

/**
 * The lines, shapes and labels the view shows, in model units, for the choice
 * between two routings (shared/route-choice.js describes the format).
 *
 * @param {Graph} graph
 * @returns {{lines: Array, boxes: Array, issues: number}}
 */
function libavoidScene(graph)
{
  var model = graph.getModel();
  var view = graph.view;
  var s = view.scale || 1;
  var tr = view.translate;
  var scene = { lines: [], boxes: [], issues: edgeLayoutIssues(graph).length };

  function box(r)
  {
    return { x: r.x / s - tr.x, y: r.y / s - tr.y, w: r.width / s, h: r.height / s };
  }

  function labelBox(state)
  {
    return (state != null && state.text != null && state.text.boundingBox != null &&
      graph.getLabel(state.cell) != '') ? box(state.text.boundingBox) : null;
  }

  function vertexChildren(cell)
  {
    var n = 0;

    for (var i = 0; i < model.getChildCount(cell); i++)
    {
      if (model.isVertex(model.getChildAt(cell, i))) n++;
    }

    return n;
  }

  for (var id in model.cells)
  {
    var cell = model.cells[id];
    var state = view.getState(cell);

    if (state == null || !graph.isCellVisible(cell))
    {
      continue;
    }

    if (model.isEdge(cell))
    {
      if (state.absolutePoints == null)
      {
        continue;
      }

      var source = model.getTerminal(cell, true), target = model.getTerminal(cell, false);
      var labels = [labelBox(state)];

      for (var i = 0; i < model.getChildCount(cell); i++)
      {
        labels.push(labelBox(view.getState(model.getChildAt(cell, i))));
      }

      scene.lines.push({ id: id, source: (source != null) ? source.id : null, target: (target != null) ? target.id : null,
        points: state.absolutePoints.filter(function(p) { return p != null; }).map(function(p)
        {
          return { x: p.x / s - tr.x, y: p.y / s - tr.y };
        }),
        labels: labels.filter(function(label) { return label != null; }) });
    }
    else if (model.isVertex(cell) && !model.isEdge(model.getParent(cell)))
    {
      var style = state.style;
      var b = box(mxUtils.getBoundingBox(state, Number(style.rotation) || 0) || state);
      var label = labelBox(state);

      b.id = id;
      b.container = vertexChildren(cell) > 0;
      b.text = style.shape == 'text' || (mxUtils.getValue(style, 'fillColor', 'none') == 'none' &&
        mxUtils.getValue(style, 'strokeColor', 'none') == 'none' && style.shape != 'image' &&
        String(style.shape || '').indexOf('mxgraph.') != 0);
      b.inset = (style.shape == 'rhombus') ? 0.25 : (/ellipse|cloud/i.test(style.shape + ' ' + style.perimeter) ? 0.15 : 0);
      b.parents = [];

      for (var p = model.getParent(cell); p != null; p = model.getParent(p))
      {
        b.parents.push(p.id);
      }

      // A label inside its shape is part of it
      b.label = (label != null && (b.container || b.text || label.x >= b.x + b.w - 2 || label.x + label.w <= b.x + 2 ||
        label.y >= b.y + b.h - 2 || label.y + label.h <= b.y + 2)) ? label : null;
      scene.boxes.push(b);
    }
  }

  return scene;
}

/**
 * Whether an edge, as the built-in router draws it, runs through a shape it
 * doesn't connect, through the label of a shape that sits outside it (an
 * icon's name) or through the title of a lane. Placed XML without a routing
 * pass is routed with libavoid when this holds: the model can't see where
 * the basic router draws its lines, and a wire through a box is the defect a
 * reader notices first.
 *
 * @param {Graph} graph
 * @param {Array} [found] - for the layout check: every crossing is collected
 *   as { edge, cell, label } instead of stopping at the first, and the edges
 *   are the connectors it follows (see layoutCheckedConnector), not the ones the
 *   routing pass would reroute.
 * @returns {boolean}
 */
function edgesCrossShapes(graph, found)
{
  var model = graph.getModel();
  var view = graph.view;
  var s = view.scale || 1;
  var obstacles = [];
  var edges = [];

  function vertexChildren(cell)
  {
    var n = 0;

    for (var i = 0; i < model.getChildCount(cell); i++)
    {
      if (model.isVertex(model.getChildAt(cell, i))) n++;
    }

    return n;
  }

  function isTextLike(style)
  {
    return style.shape == 'text' || (mxUtils.getValue(style, 'fillColor', 'none') == 'none' &&
      mxUtils.getValue(style, 'strokeColor', 'none') == 'none' && style.shape != 'image' &&
      String(style.shape || '').indexOf('mxgraph.') != 0);
  }

  function isTable(style)
  {
    return style.childLayout == 'stackLayout' || style.childLayout == 'tableLayout' || style.shape == 'table';
  }

  function related(a, b)
  {
    return a != null && b != null && (model.isAncestor(a, b) || model.isAncestor(b, a));
  }

  // Does the segment p-q pass through the box r (Liang-Barsky)?
  function crosses(p, q, r)
  {
    var dx = q.x - p.x, dy = q.y - p.y, t0 = 0, t1 = 1;
    var P = [-dx, dx, -dy, dy];
    var Q = [p.x - r.x, r.x + r.w - p.x, p.y - r.y, r.y + r.h - p.y];

    if (r.w <= 0 || r.h <= 0) return false;

    for (var i = 0; i < 4; i++)
    {
      if (P[i] == 0)
      {
        if (Q[i] <= 0) return false;
      }
      else
      {
        var t = Q[i] / P[i];

        if (P[i] < 0)
        {
          if (t > t1) return false;
          if (t > t0) t0 = t;
        }
        else
        {
          if (t < t0) return false;
          if (t < t1) t1 = t;
        }
      }
    }

    return t1 - t0 > 1e-6;
  }

  function box(x, y, w, h, d)
  {
    return { x: x + d, y: y + d, w: w - 2 * d, h: h - 2 * d };
  }

  function encloses(r, cell)
  {
    var st = (cell != null) ? view.getState(cell) : null;

    return st != null && r.x <= st.x && r.y <= st.y && r.x + r.w >= st.x + st.width && r.y + r.h >= st.y + st.height;
  }

  for (var id in model.cells)
  {
    var cell = model.cells[id];
    var state = view.getState(cell);

    if (state == null || !graph.isCellVisible(cell))
    {
      continue;
    }

    // Straight and curved lines are a choice (use cases, mind maps) that the
    // orthogonal routes of the pass would undo. The layout check (found)
    // looks at every connector, straight lines too, but not at lines that
    // aren't connected at both ends (axes, wires, timelines) nor at sequence
    // messages, which cross the lifelines between their ends by design.
    if (model.isEdge(cell))
    {
      if (state.absolutePoints != null && state.absolutePoints.length > 1 &&
        ((found == null && libavoidRoutesEdge(state.style)) ||
        (found != null && layoutCheckedConnector(graph, cell, state.style))))
      {
        edges.push(state);
      }

      continue;
    }

    if (!model.isVertex(cell) || model.isEdge(model.getParent(cell)))
    {
      continue;
    }

    var style = state.style;
    var parentState = view.getState(model.getParent(cell));
    var inTable = parentState != null && model.isVertex(parentState.cell) && isTable(parentState.style);
    var children = vertexChildren(cell);
    var textLike = isTextLike(style);

    if (!inTable && ((children == 0 && !textLike) || (children > 0 && isTable(style))))
    {
      var r = box(state.x, state.y, state.width, state.height, 3 * s);

      // The layout check tests round and diamond shapes by the box inside
      // them: a line past the corner of the bounds doesn't touch the shape
      if (found != null && (style.shape == 'ellipse' || style.shape == 'doubleEllipse' ||
        style.shape == 'rhombus' || style.ellipse == 1 || String(style.perimeter).indexOf('ellipse') == 0))
      {
        var f = (style.shape == 'rhombus') ? 0.25 : 0.15;
        r = box(state.x + f * state.width, state.y + f * state.height,
          (1 - 2 * f) * state.width, (1 - 2 * f) * state.height, s);
      }

      obstacles.push({ cell: cell, r: r, own: false });
    }

    // Outside labels and the text of titles and notes
    var bb = (state.text != null && graph.getLabel(cell) != '') ? state.text.boundingBox : null;

    if (bb != null && children == 0 && !inTable && (textLike || bb.y >= state.y + state.height - 2 ||
      bb.y + bb.height <= state.y + 2 || bb.x >= state.x + state.width - 2 || bb.x + bb.width <= state.x + 2))
    {
      obstacles.push({ cell: cell, r: box(bb.x, bb.y, bb.width, bb.height, 2 * s), own: !textLike });
    }

    // The title of a lane or titled container (its text, not the whole
    // band: an edge to a member crosses the band)
    if (children > 0 && !isTable(style) && style.shape == 'swimlane' && bb != null)
    {
      obstacles.push({ cell: cell, r: box(bb.x, bb.y, bb.width, bb.height, 1), own: true });
    }
  }

  for (var i = 0; i < edges.length; i++)
  {
    var e = edges[i];
    var pts = e.absolutePoints;
    var src = model.getTerminal(e.cell, true);
    var tgt = model.getTerminal(e.cell, false);

    for (var j = 0; j < obstacles.length; j++)
    {
      var o = obstacles[j];

      // An edge may cross the outside label of its own end; it may not
      // cross its own shapes or their containers, nor shapes drawn around an
      // end (a background band)
      if (!o.own && (related(o.cell, src) || related(o.cell, tgt) || encloses(o.r, src) || encloses(o.r, tgt)))
      {
        continue;
      }

      for (var k = 1; k < pts.length; k++)
      {
        if (pts[k - 1] != null && pts[k] != null && crosses(pts[k - 1], pts[k], o.r))
        {
          if (found == null)
          {
            return true;
          }

          found.push({ edge: e.cell, cell: o.cell, label: o.own });
          break;
        }
      }
    }
  }

  return found != null && found.length > 0;
}

/**
 * Whether a diagram was made by app server 1.16.2 (its commit in the result's
 * _buildId), live from 26 December 2026 until the edges got their version. It
 * chose between two routings for every diagram, so the chats of that time show
 * the better one and keep it. A self-hosted 1.16.2 without git (the Docker
 * image) says 'no-git@<time>', as all its versions do: its chats can't be told
 * apart and are routed once.
 */
function choseRoutingUnmarked(buildId)
{
  return typeof buildId === 'string' && /^8b2ee2c/.test(buildId);
}

/**
 * Async wrapper around routeWithLibavoid: await router readiness, then route.
 * Degrades gracefully — calls onDone(false) (diagram stays unrouted) when
 * libavoid isn't present, failed to load, or routing throws.
 *
 * @param {Graph} graph
 * @param {Object} rules - see routeWithLibavoid
 * @param {function(boolean)} [onDone] - true when routes were applied.
 */
function applyRouting(graph, rules, onDone)
{
  var done = function(applied)
  {
    if (typeof onDone === 'function') onDone(applied);
  };

  if (graph == null || typeof window === 'undefined' || window.__libavoidReady == null)
  {
    done(false);
    return;
  }

  window.__libavoidReady.then(function(Avoid)
  {
    if (Avoid == null) { done(false); return; }
    try { done(routeWithLibavoid(graph, Avoid, rules)); }
    catch (e) { console.error('[libavoid] routing failed:', (e && e.message), e); done(false); }
  }).catch(function() { done(false); });
}

/**
 * Run the libavoid routing pass and, when it applies, re-reveal the edges
 * with a fade (the re-route changes every edge's waypoints) and persist the
 * routed XML. routeWithLibavoid renders the new edges synchronously inside
 * the same microtask, so hiding them here happens before the next paint —
 * no flash of the un-faded routes. Vertices never move, so there is no
 * camera change. onComplete(applied) fires after the pass either way.
 */
function runRoutingPass(graph, rules, onComplete)
{
  applyRouting(graph, rules, function(applied)
  {
    if (applied)
    {
      hideAllEdgesForMorph(graph);
      requestAnimationFrame(function()
      {
        fadeInAllEdgesAfterMorph(graph);
      });

      routingApplied = true;

      try
      {
        var nx = serializeGraphXml(graph);
        if (nx != null) commitDiagramXml(nx);
      }
      catch (_) {}

      try { graph.sizeDidChange(); } catch (_) {}
      notifySize('routing');
    }

    if (typeof onComplete === 'function') onComplete(applied);
  });
}

function notifySize(tag)
{
  // GraphViewer renders asynchronously; nudge the SDK's ResizeObserver
  // by explicitly sending size after the SVG is in the DOM.
  requestAnimationFrame(function()
  {
    var el = document.documentElement;
    var w = Math.ceil(el.scrollWidth);
    var h = Math.ceil(el.scrollHeight);
    var containerH = containerEl.clientHeight;
    var containerStyle = containerEl.style.height;
    var containerDisplay = containerEl.style.display;
    var svgEl = containerEl.querySelector('svg');
    var svgH = svgEl ? svgEl.getBoundingClientRect().height : 0;

    if (app.sendSizeChanged)
    {
      app.sendSizeChanged({ width: w, height: h });
    }
  });
}

// --- Streaming: raw Graph + standalone merge (no GraphViewer) ---

var streamGraph = null;
var streamPendingEdges = null;
var streamFitRaf = null;
var pendingToolInputTimer = null;
// Set once we've fired the early finalize from ontoolinputpartial after
// detecting the mermaid string closed (sibling JSON key appeared). Avoids
// re-running convertMermaidToXml + finalizeStreamingView on subsequent
// trailing-JSON partials. Reset by endStreaming() and on stream init.
var mermaidEarlyFinalizeFired = false;
// Set once we've fired the one-time eased fit-whole triggered by the first
// classDef appearance in the streamed Mermaid text. classDef typically
// arrives near the tail of a diagram source and restyles existing nodes
// without adding new geometry, so the recent-vertex follow keeps the
// camera zoomed in even though styling now affects the whole diagram.
// Reset by endStreaming() and on stream init.
var mermaidClassDefFitFired = false;

/**
 * Standalone merge: inserts or updates cells from xmlNode into the graph
 * model without any GraphViewer viewport side effects. Returns updated
 * pendingEdges array. Ported from GraphViewer.prototype.mergeXmlDelta.
 */
function streamMergeXmlDelta(graph, pendingEdges, xmlNode, moveCells)
{
  if (graph == null || xmlNode == null) return pendingEdges;

  var modelNode = xmlNode;

  if (modelNode.nodeName !== 'mxGraphModel') return pendingEdges;

  var model = graph.getModel();
  var codec = new mxCodec(modelNode.ownerDocument);

  // Resolve parent/source/target references against the live model so
  // mxCellCodec wires up edges as cells stream in. updateElements is
  // no-op'd because we manage IDs ourselves and don't want the codec
  // mutating the source XML's id attributes.
  codec.lookup = function(id) { return model.getCell(id); };
  codec.updateElements = function() {};

  if (pendingEdges == null) pendingEdges = [];

  var rootNode = modelNode.getElementsByTagName('root')[0];

  if (rootNode == null) return pendingEdges;

  var cellNodes = rootNode.childNodes;

  model.beginUpdate();
  try
  {
    for (var i = 0; i < cellNodes.length; i++)
    {
      var cellNode = cellNodes[i];

      if (cellNode.nodeType !== 1) continue;

      // codec.decodeCell handles <mxCell>, <UserObject>, and <object>
      // uniformly: it walks children to find the cell codec for wrapper
      // elements (no codec is registered under 'UserObject' in the
      // viewer build) and returns an mxCell whose .value is the wrapper
      // DOM node — which is what Graph.convertValueToString reads the
      // 'label' attribute off of, and what carries any custom attrs
      // (mermaidId, mermaidBaseStyle, …) through to the model.
      //
      // The second arg is restoreStructures=false: insertIntoGraph
      // would call parent.insert() directly, bypassing model.cellAdded
      // and leaving the cell unregistered in model.cells. We re-attach
      // via model.add / model.setTerminal below so the lookup map and
      // edge-list invariants are maintained.
      var decoded = null;
      try { decoded = codec.decodeCell(cellNode, false); }
      catch (e) { continue; }

      if (decoded == null) continue;
      var id = decoded.id;
      if (id == null) continue;

      var existing = model.getCell(id);

      if (existing != null)
      {
        // Promote a cell that was first inserted as a plain (non-vertex,
        // non-edge) cell once its real role finally streams in. This
        // happens with <object>/<UserObject> wrappers: the id lives on
        // the wrapper but vertex/edge="1" lives on the inner <mxCell>.
        // healPartialXml can close the wrapper before that inner cell
        // arrives, so decodeCell yields an id-only cell with vertex=false.
        // setStyle/setGeometry below would then update a cell the renderer
        // never builds a shape for — it renders as blank space. Flip the
        // flags and invalidate so the view rebuilds it as a real shape.
        if ((decoded.vertex && !existing.vertex) ||
            (decoded.edge && !existing.edge))
        {
          existing.vertex = decoded.vertex;
          existing.edge = decoded.edge;
          graph.view.clear(existing, false, false);
          graph.view.invalidate(existing, true, false);
        }

        // A cell that changed its parent. A description is laid out whole
        // each time it grows (create_semantic_diagram), and a node names
        // its lane or group, or the lanes themselves arrive, only later in
        // the stream; an edge follows its terminals into their container.
        // Streamed XML only grows and never moves a cell, so only the
        // merges of a description ask for this. The parent is looked up in
        // the live model, as in streamInsertCell.
        if (moveCells && decoded.parent != null && decoded.parent.id != null)
        {
          var movedTo = model.getCell(decoded.parent.id);

          if (movedTo != null && movedTo !== existing && movedTo !== model.getParent(existing) &&
              !model.isAncestor(existing, movedTo))
          {
            model.add(movedTo, existing);
          }
        }

        if (decoded.style != null && decoded.style !== existing.style)
        {
          model.setStyle(existing, decoded.style);
        }

        if (cellValueChanged(decoded.value, existing.value))
        {
          model.setValue(existing, decoded.value);
        }

        if (decoded.geometry != null)
        {
          var hadZeroBounds = existing.geometry == null ||
            (existing.geometry.width === 0 && existing.geometry.height === 0);
          var hasNonZeroBounds = (decoded.geometry.width > 0 || decoded.geometry.height > 0);

          // Capture pre-merge rendered position for any existing cell
          // that's already been laid out (non-zero bounds) and is
          // moving. The pop-animation path handles the 0×0 → non-zero
          // promotion separately; we only morph cells that already
          // had a real position.
          if (!hadZeroBounds && existing.geometry != null &&
              (Math.abs(existing.geometry.x - decoded.geometry.x) > 0.5 ||
               Math.abs(existing.geometry.y - decoded.geometry.y) > 0.5))
          {
            var preState = graph.view.getState(existing);

            if (preState != null)
            {
              morphPrePositions[id] = { x: preState.x, y: preState.y };
            }
          }

          model.setGeometry(existing, decoded.geometry);

          // If geometry went from 0x0 to non-zero and cell hasn't been
          // animated yet, queue it for deferred pop animation
          if (hadZeroBounds && hasNonZeroBounds && !animatedCellIds[id])
          {
            // Make cell visible in model (was hidden in streamInsertCell)
            if (!existing.visible)
            {
              model.setVisible(existing, true);
            }

            var dIdx = deferredAnimCellIds.indexOf(id);

            if (dIdx >= 0)
            {
              deferredAnimCellIds.splice(dIdx, 1);
            }

            // Avoid duplicate: only queue if not already pending
            if (pendingAnimCellIds.indexOf(id) === -1)
            {
              pendingAnimCellIds.push(id);
            }
          }
        }
      }
      else
      {
        streamInsertCell(model, decoded, pendingEdges);
      }
    }

    // Resolve pending edges
    var stillPending = [];
    for (var j = 0; j < pendingEdges.length; j++)
    {
      var entry = pendingEdges[j];

      if (!model.contains(entry.cell)) continue;

      var resolved = true;

      if (entry.sourceId != null && entry.cell.source == null)
      {
        var src = model.getCell(entry.sourceId);
        if (src != null) model.setTerminal(entry.cell, src, true);
        else resolved = false;
      }

      if (entry.targetId != null && entry.cell.target == null)
      {
        var tgt = model.getCell(entry.targetId);
        if (tgt != null) model.setTerminal(entry.cell, tgt, false);
        else resolved = false;
      }

      if (resolved) model.setVisible(entry.cell, true);
      else stillPending.push(entry);
    }

    pendingEdges = stillPending;
  }
  finally
  {
    model.endUpdate();
  }

  // Run morph animations for cells whose existing geometry shifted in
  // this delta. Must run BEFORE the pre-hide pass below so that we
  // see the freshly-validated state positions (the pre-hide pass also
  // calls view.validate, but applyMorphAnimations needs to read state
  // before any other code touches inline styles on shape/text nodes).
  applyMorphAnimations(graph);

  // Pre-hide cells that just got geometry to prevent flash before pop animation.
  // endUpdate() triggers view revalidation which renders them visible — we must
  // hide synchronously before the browser paints.
  if (pendingAnimCellIds.length > 0)
  {
    graph.view.validate();

    for (var ph = 0; ph < pendingAnimCellIds.length; ph++)
    {
      var phCell = model.getCell(pendingAnimCellIds[ph]);

      if (phCell != null)
      {
        var phState = graph.view.getState(phCell);

        if (phState != null && phState.shape != null && phState.shape.node != null)
        {
          phState.shape.node.style.opacity = '0';
        }

        if (phState != null && phState.text != null && phState.text.node != null)
        {
          phState.text.node.style.opacity = '0';
        }
      }
    }
  }

  // No positionGraph()/sizeDidChange() — we control the viewport ourselves.
  return pendingEdges;
}

function streamInsertCell(model, decoded, pendingEdges)
{
  var id = decoded.id;
  if (id == null) return;

  // The default model already has roots '0' and '1' from createRoot().
  if (id === '0') return;
  if (id === '1' && model.getCell('1') != null) return;

  // Resolve parent through the live model. codec.decodeCell sets
  // decoded.parent via its internal codec.objects cache, which after
  // an earlier decode of <mxCell id="1"/> in the same merge points at
  // an orphan mxCell — using it directly would attach this cell to a
  // node that isn't reachable from model.root, and model.cellAdded
  // would skip the cells-map registration.
  var parent = null;
  if (decoded.parent != null && decoded.parent.id != null)
  {
    parent = model.getCell(decoded.parent.id);
  }
  if (parent == null && model.root != null)
  {
    if (id === '1') parent = model.root;
    else parent = model.getCell('1') || model.root;
  }
  if (parent == null) return;

  // Hide vertices without geometry to prevent label flash at (0,0).
  // They become visible when geometry arrives via the update path.
  var hasGeo = decoded.geometry != null &&
    ((decoded.geometry.width > 0 || decoded.geometry.height > 0) ||
     decoded.geometry.relative);

  if (decoded.vertex && !hasGeo)
  {
    decoded.visible = false;
  }

  // Capture the codec-set source/target ids before we null them. The
  // codec consumes (mutates) the source XML node during decode — the
  // inner <mxCell> is removed from <UserObject> wrappers — so we can't
  // re-read source/target from cellNode after this point.
  var sourceId = (decoded.source != null) ? decoded.source.id : null;
  var targetId = (decoded.target != null) ? decoded.target.id : null;

  // Detach the codec-set parent/source/target before model.add. The
  // change machinery decides whether to fire cellAdded / insertEdge by
  // comparing the previous links against the new ones — if the codec
  // already wired them up (against its own objects cache, which may
  // hold orphan decode-time mxCells from earlier in this same merge),
  // those side effects are skipped and the cell ends up unregistered.
  decoded.parent = null;
  decoded.source = null;
  decoded.target = null;

  model.add(parent, decoded);

  if (decoded.edge)
  {
    // Resolve terminals against the live model so we land on the
    // actual model cell, not a codec-cached orphan. Unresolved
    // terminals — referenced vertex hasn't streamed in yet — get
    // queued for retry once a later partial brings it in.
    if (sourceId != null)
    {
      var src = model.getCell(sourceId);
      if (src != null) model.setTerminal(decoded, src, true);
    }
    if (targetId != null)
    {
      var tgt = model.getCell(targetId);
      if (tgt != null) model.setTerminal(decoded, tgt, false);
    }

    var hasMissing = (sourceId != null && decoded.source == null) ||
                     (targetId != null && decoded.target == null);

    if (hasMissing)
    {
      model.setVisible(decoded, false);
      pendingEdges.push({ cell: decoded, sourceId: sourceId, targetId: targetId });
    }
  }
}

/**
 * Compare an incoming cell value to the existing one. Strings compare
 * by identity; UserObject DOM nodes compare by serialized form so a
 * fresh node with the same label + custom attributes is a no-op (no
 * wasted re-render of unchanged labels during streaming).
 */
function cellValueChanged(newValue, oldValue)
{
  if (newValue === oldValue) return false;
  if (newValue == null || oldValue == null) return true;

  if (typeof newValue === 'string' || typeof oldValue === 'string')
  {
    return newValue !== oldValue;
  }

  if (newValue.outerHTML != null && oldValue.outerHTML != null)
  {
    return newValue.outerHTML !== oldValue.outerHTML;
  }

  return true;
}

/**
 * Returns set of cell IDs in the model (excluding root cells 0 and 1).
 */
function getModelCellIds(model)
{
  // Without a prototype: an id such as "constructor" is a key like any other
  var ids = Object.create(null);

  if (model.cells != null)
  {
    for (var id in model.cells)
    {
      if (id !== '0' && id !== '1') ids[id] = true;
    }
  }

  return ids;
}

/**
 * Returns array of cell IDs that are in the model but not in prevIds.
 */
function findNewCellIds(model, prevIds)
{
  var result = [];

  if (model.cells != null)
  {
    for (var id in model.cells)
    {
      if (id !== '0' && id !== '1' && !prevIds[id]) result.push(id);
    }
  }

  return result;
}

/**
 * Collect the set of cell IDs declared in an mxGraphModel XML node.
 * Used after a Mermaid re-parse to find orphans: cells we previously
 * inserted whose stable IDs (which hash on content) changed because
 * the parser produced a different value for the same logical node —
 * e.g. a Sankey total that grows as more flows are streamed in.
 */
function collectCellIdsFromXml(xmlNode)
{
  var ids = Object.create(null);
  var list = listCellIdsFromXml(xmlNode);

  for (var i = 0; i < list.length; i++)
  {
    ids[list[i]] = true;
  }

  return ids;
}

/**
 * Moves the cells of the model into the order of an mxGraphModel XML
 * node, under each parent. Streaming adds every new cell at the end of
 * its parent, so a cell that first appears in a later partial is drawn
 * over cells the XML puts in front of it: the edges of a Mermaid git
 * graph, which the converter places behind the commits and their
 * labels, ended up on top of them. Cells that aren't in the XML follow
 * the ones that are.
 */
function orderCellsAsInXml(graph, xmlNode)
{
  var model = graph.getModel();
  var ids = listCellIdsFromXml(xmlNode);
  var nextIndex = Object.create(null);

  model.beginUpdate();
  try
  {
    for (var i = 0; i < ids.length; i++)
    {
      var cell = model.getCell(ids[i]);
      var parent = (cell != null) ? model.getParent(cell) : null;

      if (parent == null) continue;

      var index = nextIndex[parent.id] || 0;

      if (model.getChildAt(parent, index) !== cell)
      {
        model.add(parent, cell, index);
      }

      nextIndex[parent.id] = index + 1;
    }
  }
  finally
  {
    model.endUpdate();
  }
}

/**
 * Returns the cell IDs declared in an mxGraphModel XML node, in
 * document order.
 */
function listCellIdsFromXml(xmlNode)
{
  var ids = [];
  if (xmlNode == null) return ids;

  var rootEl = null;
  if (xmlNode.nodeName === 'mxGraphModel')
  {
    var rs = xmlNode.getElementsByTagName('root');
    if (rs.length > 0) rootEl = rs[0];
  }
  else if (xmlNode.nodeName === 'root')
  {
    rootEl = xmlNode;
  }

  if (rootEl == null) return ids;

  var children = rootEl.childNodes;
  for (var i = 0; i < children.length; i++)
  {
    var n = children[i];
    if (n.nodeType !== 1) continue;
    // UserObject / object wrappers carry the id externally; the inner
    // mxCell only has the visual attributes.
    var idAttr = n.getAttribute('id');
    if (idAttr == null && (n.nodeName === 'UserObject' || n.nodeName === 'object'))
    {
      var inner = n.getElementsByTagName('mxCell');
      if (inner.length > 0) idAttr = inner[0].getAttribute('id');
    }
    if (idAttr != null) ids.push(idAttr);
  }
  return ids;
}

/**
 * Remove cells from the model whose IDs are NOT in keepIds. Only
 * meaningful for re-parse-style streaming (Mermaid) where every
 * partial is the complete current state — so anything in the model
 * but not in the new parse is stale.
 *
 * Returns the array of removed IDs so callers can clear animation
 * tracking state for them.
 */
function removeOrphanCells(graph, keepIds)
{
  var model = graph.getModel();
  var toRemove = [];

  for (var id in model.cells)
  {
    if (id === '0' || id === '1') continue;
    if (!keepIds[id]) toRemove.push(model.cells[id]);
  }

  if (toRemove.length === 0) return [];

  var removedIds = [];
  model.beginUpdate();
  try
  {
    for (var i = 0; i < toRemove.length; i++)
    {
      removedIds.push(toRemove[i].id);
      // model.remove also detaches edges/children.
      model.remove(toRemove[i]);
    }
  }
  finally
  {
    model.endUpdate();
  }

  // Clear animation tracking for removed cells so a future cell with
  // the same ID (unlikely with content hashing, but defensive) animates
  // afresh and isn't skipped because we marked it animated earlier.
  for (var r = 0; r < removedIds.length; r++)
  {
    delete animatedCellIds[removedIds[r]];
    delete popInEndsAt[removedIds[r]];
    var pi = pendingAnimCellIds.indexOf(removedIds[r]);
    if (pi >= 0) pendingAnimCellIds.splice(pi, 1);
    var di = deferredAnimCellIds.indexOf(removedIds[r]);
    if (di >= 0) deferredAnimCellIds.splice(di, 1);
  }

  // Marked cells that are gone leave the selection now, not at the next
  // commit, so the badge and Share stop saying the selection
  if (removedIds.some(function(id) { return selectedCellIds.indexOf(id) >= 0; }))
  {
    refreshSelectionHighlights();
  }

  return removedIds;
}

/**
 * Animate newly added cells with wipe-in/pop-in animation.
 * Uses Graph's createPopAnimations and executeAnimations.
 */
var pendingAnimCellIds = [];
var animDebounceTimer = null;
var animBatchStartT = 0;
var deferredAnimCellIds = [];
var deferredAnimTimer = null;
var animatedCellIds = {};
// Per-cell timestamp when the in-flight pop-in animation (opacity +
// transform on the shape node) will be settled. Used by applyMorphAnimations
// to skip CSS-translate morphs on cells whose pop-in hasn't finished —
// otherwise morphNodeBy overwrites the style.transition that drives the
// pop-in, causing the cell to snap to its final pop-in state before
// starting to slide.
var popInEndsAt = {};
// Absolute timestamp when the most-recently-flushed batch's pop-in
// animations are fully settled (opacity has reached 1 on every cell).
// waitForPendingAnimationsToSettle uses this to gate mxMorphing so it
// doesn't snapshot a half-faded view.
var lastAnimEndT = 0;

// Morph animation: when a re-parsed mermaid (or XML) delta moves an
// existing cell to a new position, we GPU-animate the visual offset
// back to zero via the CSS 'translate' property — the cell appears to
// slide from its old position to its new one. CSS 'translate' (Level
// 2) is independent of the SVG 'transform' attribute that mxGraph
// writes for cell positioning, so the two compose cleanly without
// fighting each other.
//
// morphPrePositions[id] = { x, y }  captured BEFORE setGeometry runs.
// applyMorphAnimations consumes the map after endUpdate + validate.
var morphPrePositions = {};
var MORPH_DURATION_MS = 220;

// Settle-debounce: wait this long after the most recent partial
// before flushing. Short enough to feel responsive, long enough to
// batch the cells inside a tight burst (mermaid often arrives in
// a single burst of partials).
var ANIM_SETTLE_MS = 60;
// Max wait from the FIRST partial in a batch before we flush anyway.
// Without this cap, a continuous partial stream would keep extending
// the settle timer and animations would only fire once streaming
// stops. With it, a long stream still produces incremental batches.
var ANIM_MAX_WAIT_MS = 220;

/**
 * Queue cell IDs for animation. Flush is debounced so rapid partials
 * coalesce into one topologically-ordered batch, but capped at
 * ANIM_MAX_WAIT_MS so a long stream still yields incremental flushes.
 *
 * Also synchronously sets opacity:0 on the cells' shape and text
 * nodes so they don't briefly paint at their default position
 * (often the SVG origin for edge labels, before edge routing places
 * them) before flushCellAnimations runs the fade-in.
 */
function queueCellAnimation(graph, cellIds)
{
  // Pre-hide synchronously to avoid the origin-flash for new cells
  // (especially edge labels, which mxGraph initializes at (0, 0)
  // before routing computes the midpoint).
  if (cellIds.length > 0)
  {
    graph.view.validate();
    for (var p = 0; p < cellIds.length; p++)
    {
      var pCell = graph.model.getCell(cellIds[p]);
      if (pCell == null) continue;
      var pState = graph.view.getState(pCell);
      if (pState == null) continue;
      if (pState.shape != null && pState.shape.node != null)
      {
        pState.shape.node.style.opacity = '0';
      }
      if (pState.text != null && pState.text.node != null)
      {
        pState.text.node.style.opacity = '0';
      }
    }
  }

  for (var i = 0; i < cellIds.length; i++)
  {
    pendingAnimCellIds.push(cellIds[i]);
  }

  var now = (typeof performance !== 'undefined' && performance.now)
    ? performance.now() : Date.now();
  if (animBatchStartT === 0) animBatchStartT = now;

  // Cap the wait at ANIM_MAX_WAIT_MS from batch start. Within that
  // ceiling, settle-debounce by ANIM_SETTLE_MS so a quiet partial gap
  // still produces an early flush.
  var elapsed = now - animBatchStartT;
  var remaining = Math.max(0, ANIM_MAX_WAIT_MS - elapsed);
  var delay = Math.min(ANIM_SETTLE_MS, remaining);

  if (animDebounceTimer != null) clearTimeout(animDebounceTimer);

  animDebounceTimer = setTimeout(function()
  {
    animDebounceTimer = null;
    animBatchStartT = 0;
    flushCellAnimations(graph);
  }, delay);
}

/**
 * Run pop/fade animations on all batched cells.
 *
 * Animations are scheduled in BFS topological order across the batch:
 * vertices with no in-batch incoming edges animate first (level 0),
 * their outgoing edges pen-draw a beat later, target vertices pop on
 * the next level, and so on. The result reads like a flow diagram
 * being authored from upstream to downstream.
 */
function flushCellAnimations(graph)
{
  if (graph == null || pendingAnimCellIds.length === 0) return;

  var ids = pendingAnimCellIds;
  pendingAnimCellIds = [];

  graph.view.validate();

  var readyCells = [];
  var readyVertices = [];
  var readyEdges = [];
  var deferred = [];

  for (var i = 0; i < ids.length; i++)
  {
    var cell = graph.model.getCell(ids[i]);

    if (cell == null) continue;

    var state = graph.view.getState(cell);
    var hasBounds = state != null && (state.width > 1 || state.height > 1);

    // A label on an edge (a child vertex with a relative geometry, like a
    // UML multiplicity) has no size of its own: it is ready once it has a
    // state, or it would stay hidden for good
    var onEdge = graph.model.isEdge(graph.model.getParent(cell));

    if (!cell.edge && !hasBounds && !(onEdge && state != null))
    {
      // Vertex without proper bounds — geometry not yet streamed
      deferred.push(ids[i]);
      continue;
    }

    readyCells.push(cell);

    if (cell.edge) readyEdges.push(cell);
    else readyVertices.push(cell);
  }

  if (deferred.length > 0)
  {
    for (var d = 0; d < deferred.length; d++)
    {
      deferredAnimCellIds.push(deferred[d]);
    }
  }

  if (readyCells.length === 0) return;

  for (var a = 0; a < readyCells.length; a++)
  {
    animatedCellIds[readyCells[a].id] = true;
  }

  var schedule = computeAnimSchedule(readyVertices, readyEdges);

  // Track when this batch's animations will be fully settled, so the
  // postLayout morph can wait for opacity to reach 1 before snapshotting.
  // Vertex pop-in is 400 ms; edge pen-draw is 500 ms; edge label fade is
  // an additional 0.4 s offset + 0.3 s duration after the edge.
  var maxEndMs = 0;
  for (var v2 = 0; v2 < readyVertices.length; v2++)
  {
    var vEnd = (schedule.vertexDelay[readyVertices[v2].id] || 0) + 400;
    if (vEnd > maxEndMs) maxEndMs = vEnd;
  }
  for (var e3 = 0; e3 < readyEdges.length; e3++)
  {
    var eEnd = (schedule.edgeDelay[readyEdges[e3].id] || 0) + 700;
    if (eEnd > maxEndMs) maxEndMs = eEnd;
  }
  var nowFlush = (typeof performance !== 'undefined' && performance.now)
    ? performance.now() : Date.now();
  var batchEndT = nowFlush + maxEndMs;
  if (batchEndT > lastAnimEndT) lastAnimEndT = batchEndT;

  // Vertices: pop-scale + fade keyed by topological level.
  for (var v = 0; v < readyVertices.length; v++)
  {
    var vCell = readyVertices[v];
    var vs = graph.view.getState(vCell);
    if (vs == null) continue;
    var delaySec = (schedule.vertexDelay[vCell.id] || 0) / 1000;
    var vParent = graph.model.getParent(vCell);

    // A label on an edge appears with the edge's own label, after the line
    if (graph.model.isEdge(vParent) && schedule.edgeDelay[vParent.id] != null)
    {
      delaySec = schedule.edgeDelay[vParent.id] / 1000 + 0.4;
    }

    // 400 ms = pop-in transition duration in popInVertexNode. Cells whose
    // geometry shifts inside this window get their morph deferred until
    // after pop-in settles (see applyMorphAnimations).
    popInEndsAt[vCell.id] = nowFlush + (delaySec * 1000) + 400;

    if (vs.shape != null && vs.shape.node != null)
    {
      popInVertexNode(vs.shape.node, vs, delaySec);
    }
    if (vs.text != null && vs.text.node != null)
    {
      fadeInWithDelay(vs.text.node, delaySec);
    }
  }

  // Edges: pen-draw a beat after their source vertex; labels follow.
  for (var ec = 0; ec < readyEdges.length; ec++)
  {
    var eCell = readyEdges[ec];
    var es = graph.view.getState(eCell);
    if (es == null) continue;
    var eDelaySec = (schedule.edgeDelay[eCell.id] || 0) / 1000;

    if (es.shape != null && es.shape.node != null)
    {
      drawInEdgeNode(es.shape.node, eDelaySec);
    }
    if (es.text != null && es.text.node != null)
    {
      fadeInWithDelay(es.text.node, eDelaySec + 0.4);
    }
  }
}

/**
 * Resolve once any queued / in-flight pop-in animations have fully
 * settled (opacity has reached 1 on every cell). Used by the postLayout
 * path to gate mxMorphing without imposing a fixed delay — short
 * animations don't have to wait, deep diagrams get exactly as long as
 * they need. Has a 2.5 s safety cap so a stuck deferred queue can't
 * deadlock the morph.
 */
function waitForPendingAnimationsToSettle()
{
  return new Promise(function(resolve)
  {
    var nowFn = function()
    {
      return (typeof performance !== 'undefined' && performance.now)
        ? performance.now() : Date.now();
    };
    var deadline = nowFn() + 2500;

    var check = function()
    {
      var now = nowFn();
      if (now > deadline) { resolve(); return; }

      // Still cells queued or a debounce timer pending — come back
      // shortly. queueCellAnimation will eventually flush and update
      // lastAnimEndT, at which point the next branch handles waiting
      // for the in-flight transitions to complete.
      if (pendingAnimCellIds.length > 0 || animDebounceTimer != null)
      {
        setTimeout(check, 30);
        return;
      }

      var remaining = lastAnimEndT - now;
      if (remaining > 0)
      {
        setTimeout(resolve, remaining);
      }
      else
      {
        resolve();
      }
    };

    check();
  });
}

// --- Topological animation scheduling ---

// Time between successive levels (vertex-edge-vertex-edge-...).
var ANIM_LEVEL_STEP_MS = 120;
// Edge starts this much after its source vertex begins popping.
var ANIM_EDGE_OFFSET_MS = 60;
// Cap on level so a long linear flowchart doesn't take forever.
var ANIM_MAX_LEVEL = 6;

/**
 * Build per-cell animation delays via Kahn's topological sort across
 * the in-batch vertex/edge subgraph. Cells outside the batch are
 * ignored; cycle members default to level 0.
 */
function computeAnimSchedule(readyVertices, readyEdges)
{
  // Keyed by cell id, without a prototype: an id such as "constructor" is a
  // key like any other.
  var inDeg = Object.create(null);
  var outAdj = Object.create(null);
  var inBatch = Object.create(null);

  for (var v = 0; v < readyVertices.length; v++)
  {
    var id = readyVertices[v].id;
    inDeg[id] = 0;
    outAdj[id] = [];
    inBatch[id] = true;
  }

  for (var e = 0; e < readyEdges.length; e++)
  {
    var edge = readyEdges[e];
    var s = edge.source != null ? edge.source.id : null;
    var t = edge.target != null ? edge.target.id : null;
    if (s != null && t != null && inBatch[s] && inBatch[t])
    {
      outAdj[s].push(t);
      inDeg[t]++;
    }
  }

  var level = Object.create(null);
  var queue = [];

  for (var rId in inDeg)
  {
    if (inDeg[rId] === 0)
    {
      level[rId] = 0;
      queue.push(rId);
    }
  }

  // Pure cycle in batch: seed any vertex as a root so BFS still runs.
  if (queue.length === 0)
  {
    for (var seedId in inDeg)
    {
      level[seedId] = 0;
      queue.push(seedId);
      break;
    }
  }

  while (queue.length > 0)
  {
    var u = queue.shift();
    var nbrs = outAdj[u];
    for (var n = 0; n < nbrs.length; n++)
    {
      var tId = nbrs[n];
      var newL = Math.min(level[u] + 1, ANIM_MAX_LEVEL);
      if (level[tId] == null || level[tId] < newL)
      {
        level[tId] = newL;
      }
      inDeg[tId]--;
      if (inDeg[tId] === 0)
      {
        queue.push(tId);
      }
    }
  }

  for (var leftId in outAdj)
  {
    if (level[leftId] == null) level[leftId] = 0;
  }

  var vertexDelay = Object.create(null);
  for (var vid in level) vertexDelay[vid] = level[vid] * ANIM_LEVEL_STEP_MS;

  var edgeDelay = Object.create(null);
  for (var e2 = 0; e2 < readyEdges.length; e2++)
  {
    var edge2 = readyEdges[e2];
    var s2 = edge2.source != null ? edge2.source.id : null;
    var sLevel = (s2 != null && level[s2] != null) ? level[s2] : 0;
    edgeDelay[edge2.id] = sLevel * ANIM_LEVEL_STEP_MS + ANIM_EDGE_OFFSET_MS;
  }

  return { vertexDelay: vertexDelay, edgeDelay: edgeDelay };
}

/**
 * Pop-in animation for a vertex: opacity 0→1 with a subtle scale
 * 0.95→1.0 around the cell's center. The CSS transform composes with
 * mxGraph's SVG transform attribute via transform-box: fill-box, so
 * the cell stays where mxGraph placed it.
 */
function popInVertexNode(node, state, delaySec)
{
  node.style.opacity = '0';
  node.style.visibility = 'visible';
  node.style.transformBox = 'fill-box';
  node.style.transformOrigin = 'center';
  node.style.transform = 'scale(0.95)';
  node.style.transition =
    'opacity 0.4s ease-out ' + delaySec + 's, ' +
    'transform 0.4s cubic-bezier(0.34, 1.56, 0.64, 1) ' + delaySec + 's';

  requestAnimationFrame(function()
  {
    node.style.opacity = '1';
    node.style.transform = 'scale(1)';
  });

  setTimeout(function()
  {
    node.style.transition = '';
    node.style.transform = '';
    node.style.transformBox = '';
    node.style.transformOrigin = '';
  }, 450 + delaySec * 1000);
}

/**
 * Pen-draw an edge by animating SVG stroke-dashoffset from the path's
 * total length to 0. Applies to every <path> descendant of the edge's
 * shape node, so arrowheads pen-draw together with the body. delaySec
 * staggers the start so edges from a topologically-earlier vertex
 * draw before those from later ones.
 */
function drawInEdgeNode(edgeNode, delaySec)
{
  if (edgeNode == null) return;
  delaySec = delaySec || 0;

  // streamMergeXmlDelta's pre-hide pass sets opacity:0 on every shape
  // node whose ID is in pendingAnimCellIds — including edges. The
  // pen-draw path doesn't otherwise touch group opacity, so the edge
  // group would stay invisible while stroke-dashoffset transitions
  // underneath. Force opacity back to 1 here.
  edgeNode.style.opacity = '1';
  edgeNode.style.visibility = 'visible';

  var paths = edgeNode.querySelectorAll('path');
  for (var i = 0; i < paths.length; i++)
  {
    drawInPath(paths[i], delaySec);
  }
}

function drawInPath(path, delaySec)
{
  delaySec = delaySec || 0;

  var len = 0;
  try { len = path.getTotalLength(); } catch (e) {}

  if (!isFinite(len) || len <= 0)
  {
    // No measurable length (e.g. zero-length filler segment) — fade.
    fadeInWithDelay(path, delaySec);
    return;
  }

  // Clear any in-flight pen-draw state on this path before we start.
  // If a prior drawInPath is still mid-animation when we get here
  // (streaming pen-draw still running while postLayout's pen-draw
  // kicks off), capturing path.style as "previous" would lock in
  // dasharray = "len len" — i.e. the path stays invisible forever
  // after both cleanups fire. Clearing first guarantees we're working
  // from a clean slate.
  path.style.transition = '';
  path.style.strokeDasharray = '';
  path.style.strokeDashoffset = '';

  path.style.strokeDasharray  = String(len);
  path.style.strokeDashoffset = String(len);
  // Force reflow so the start state is captured before we transition.
  path.getBoundingClientRect();
  path.style.transition = 'stroke-dashoffset 0.5s ease-out ' + delaySec + 's';

  // Per-path token: when overlapping deltas pen-draw the same path,
  // only the latest scheduled cleanup is allowed to clear the inline
  // dash state. Otherwise an older setTimeout fires mid-flight and
  // wipes strokeDasharray/strokeDashoffset on the newer animation,
  // causing a visible flicker.
  var token = (path.__penDrawToken || 0) + 1;
  path.__penDrawToken = token;

  requestAnimationFrame(function()
  {
    path.style.strokeDashoffset = '0';
  });

  // Always reset to '' on cleanup. Original dashing for styles like
  // dashed=1 comes from SVG attributes, not inline CSS — clearing the
  // inline values lets the underlying attribute take over again.
  setTimeout(function()
  {
    if (path.__penDrawToken !== token) return;
    path.style.transition = '';
    path.style.strokeDasharray = '';
    path.style.strokeDashoffset = '';
  }, 600 + delaySec * 1000);
}

function fadeInWithDelay(node, delaySec)
{
  node.style.opacity = '0';
  node.style.visibility = 'visible';
  node.style.transition = 'opacity 0.3s ease-out ' + delaySec + 's';

  requestAnimationFrame(function()
  {
    node.style.opacity = '1';
  });

  setTimeout(function()
  {
    node.style.transition = '';
  }, 350 + delaySec * 1000);
}

/**
 * Drain morphPrePositions: for each cell whose pre-merge rendered
 * position differs from its post-merge rendered position, animate the
 * visual offset back to zero via the CSS 'translate' property. This
 * runs entirely on the compositor (transform/translate are GPU-promoted
 * properties) and is per-cell, so overlapping morphs from rapid deltas
 * do not collide with each other or with the camera animation.
 *
 * Edges connected to a morphing endpoint are hidden immediately and
 * pen-drawn after the morph settles — without this they'd dangle
 * between the new model endpoint and the visually-offset vertex.
 */
function applyMorphAnimations(graph)
{
  var ids = Object.keys(morphPrePositions);
  if (ids.length === 0) return;

  graph.view.validate();

  var model = graph.getModel();
  var morphedIdSet = {};
  var nowMorph = (typeof performance !== 'undefined' && performance.now)
    ? performance.now() : Date.now();

  for (var i = 0; i < ids.length; i++)
  {
    var id = ids[i];
    var pre = morphPrePositions[id];
    var cell = model.getCell(id);

    if (cell == null) continue;

    var state = graph.view.getState(cell);
    if (state == null) continue;

    var dx = pre.x - state.x;
    var dy = pre.y - state.y;

    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;

    // Skip morph if the cell's pop-in transition hasn't settled yet —
    // morphNodeBy would overwrite style.transition and snap opacity /
    // transform to their final pop-in values, producing a visible flicker.
    // The cell stays at its new model position (slight teleport) which is
    // imperceptible during a fade-in. Edges connected to it are routed to
    // the new endpoint already, so we don't queue a pen-redraw either.
    if (popInEndsAt[id] != null && popInEndsAt[id] > nowMorph) continue;

    morphedIdSet[id] = true;

    if (state.shape != null && state.shape.node != null)
    {
      morphNodeBy(state.shape.node, dx, dy);
    }

    if (state.text != null && state.text.node != null)
    {
      morphNodeBy(state.text.node, dx, dy);
    }
  }

  morphPrePositions = {};

  hideAndRedrawEdgesForMorph(graph, morphedIdSet);
}

/**
 * Apply a CSS 'translate' of (dx, dy) to a single SVG node and animate
 * it back to (0, 0) over MORPH_DURATION_MS. If a previous morph is
 * still mid-flight, snapshot its current visual offset and use that as
 * the new starting point so the cell continues smoothly from where it
 * was instead of snapping back to identity.
 */
function morphNodeBy(node, dx, dy)
{
  // If a prior morph is still transitioning, the computed translate
  // is somewhere between (priorDx, priorDy) and (0, 0). Read it and
  // add to the new delta so the start of THIS animation is exactly
  // where the cell is currently visible.
  var current = parseTranslate(node);

  // Compose with any existing transition (e.g. an in-flight pop-in
  // animating opacity / transform) instead of overwriting — overwriting
  // would kill the other transitions and snap them to their final inline
  // values, producing a visible flicker. We drop only the prior
  // 'translate' entry so our new translate transition replaces it cleanly.
  var prior = (node.style.transition || '')
    .split(',')
    .map(function(s) { return s.trim(); })
    .filter(function(s)
    {
      return s.length > 0 && s.indexOf('translate') !== 0;
    });

  // Cancel any in-flight translate transition before we set the new
  // start value, otherwise the assignment itself would animate.
  node.style.transition = (prior.length > 0 ? prior.join(', ') + ', ' : '') + 'translate 0s';
  node.style.translate = (dx + current.x) + 'px ' + (dy + current.y) + 'px';

  // Force layout flush so the start state is captured before we
  // re-enable transitions.
  node.getBoundingClientRect();

  var newTranslate = 'translate ' + MORPH_DURATION_MS + 'ms ease-out';
  node.style.transition = (prior.length > 0 ? prior.join(', ') + ', ' : '') + newTranslate;

  // Per-node token: a stale setTimeout from a prior morph must not
  // clear transition/translate while a fresh morph is mid-flight.
  // String-comparing node.style.transition doesn't work because
  // every morph sets the same canonical transition string.
  var token = (node.__morphToken || 0) + 1;
  node.__morphToken = token;

  requestAnimationFrame(function()
  {
    node.style.translate = '0 0';
  });

  setTimeout(function()
  {
    if (node.__morphToken !== token) return;
    node.style.transition = '';
    node.style.translate = '';
  }, MORPH_DURATION_MS + 50);
}

function parseTranslate(node)
{
  var raw = '';
  try { raw = window.getComputedStyle(node).translate; }
  catch (e) { return { x: 0, y: 0 }; }

  if (raw == null || raw === '' || raw === 'none') return { x: 0, y: 0 };

  // Computed value format: "Xpx", "Xpx Ypx", or "Xpx Ypx Zpx".
  var parts = raw.split(/\\s+/);
  var x = parseFloat(parts[0]);
  var y = (parts.length > 1) ? parseFloat(parts[1]) : 0;

  return {
    x: isFinite(x) ? x : 0,
    y: isFinite(y) ? y : 0
  };
}

/**
 * For every edge whose source or target was morphed, hide the edge
 * group immediately and fade it back in after the morph settles.
 * Without hiding, the edge path is laid out from the NEW model terminal
 * positions while the vertex visually sits at its OLD position, leaving
 * a brief gap or dangling segment. A full pen-draw was the original
 * recovery, but Mermaid re-layouts shift many cells per partial and
 * the repeated stroke-dashoffset wipes read as noisy; a quick opacity
 * fade hides the disconnect just as well.
 */
function hideAndRedrawEdgesForMorph(graph, morphedIdSet)
{
  var morphedIds = Object.keys(morphedIdSet);
  if (morphedIds.length === 0) return;

  var model = graph.getModel();
  // Per-node redraw token: when overlapping morphs hide the same edge
  // shape/label, only the LATEST scheduled pen-draw owns the redraw.
  // Older setTimeouts find a mismatched token and skip — without this
  // gate, an older callback would re-trigger drawInEdgeNode and reset
  // a newer in-flight stroke from opacity 0, producing the flicker.
  var pendingShape = []; // [{ node, token }]
  var pendingText  = []; // [{ node, token }]
  var seen = [];

  for (var m = 0; m < morphedIds.length; m++)
  {
    var cell = model.getCell(morphedIds[m]);
    if (cell == null || cell.edges == null) continue;

    for (var e = 0; e < cell.edges.length; e++)
    {
      var edge = cell.edges[e];
      if (edge == null) continue;
      // Skip edges that are about to pop-animate (new this delta) —
      // queueCellAnimation owns their visibility lifecycle.
      if (pendingAnimCellIds.indexOf(edge.id) !== -1) continue;
      if (seen.indexOf(edge) !== -1) continue;
      seen.push(edge);

      var es = graph.view.getState(edge);
      if (es == null) continue;

      if (es.shape != null && es.shape.node != null)
      {
        var sn = es.shape.node;
        sn.style.opacity = '0';
        var st = (sn.__edgeRedrawToken || 0) + 1;
        sn.__edgeRedrawToken = st;
        pendingShape.push({ node: sn, token: st });
      }
      if (es.text != null && es.text.node != null)
      {
        var tn = es.text.node;
        tn.style.opacity = '0';
        var tt = (tn.__edgeRedrawToken || 0) + 1;
        tn.__edgeRedrawToken = tt;
        pendingText.push({ node: tn, token: tt });
      }
    }
  }

  if (pendingShape.length === 0 && pendingText.length === 0) return;

  // Fade back in after the vertex morph has settled — the edge geometry
  // is already correct (laid out from the new terminal positions);
  // we just need it offscreen until the vertex visuals catch up.
  setTimeout(function()
  {
    for (var i = 0; i < pendingShape.length; i++)
    {
      var es = pendingShape[i];
      if (es.node.__edgeRedrawToken !== es.token) continue;
      fadeInWithDelay(es.node, 0);
    }
    for (var j = 0; j < pendingText.length; j++)
    {
      var et = pendingText[j];
      if (et.node.__edgeRedrawToken !== et.token) continue;
      fadeInWithDelay(et.node, 0);
    }
  }, MORPH_DURATION_MS);
}

/**
 * Hide every edge (and its label) by setting opacity:0 on its SVG
 * shape and text nodes. Used right before a layout-change mxMorphing:
 * vertices animate cleanly to their new positions without dragging
 * around stale waypoints. Pen-draw later fades them back in.
 */
function hideAllEdgesForMorph(graph)
{
  if (graph == null) return;
  graph.view.validate();
  var model = graph.getModel();
  for (var id in model.cells)
  {
    var cell = model.cells[id];
    if (cell == null || !cell.edge) continue;
    var state = graph.view.getState(cell);
    if (state == null) continue;
    if (state.shape != null && state.shape.node != null)
    {
      state.shape.node.style.opacity = '0';
    }
    if (state.text != null && state.text.node != null)
    {
      state.text.node.style.opacity = '0';
    }
  }
}

/**
 * Pen-draw every edge using the streaming schedule (BFS levels via
 * computeAnimSchedule). Called after a layout-change mxMorphing
 * completes, so edges fade in along the topological order rather than
 * snapping in all at once.
 */
function penDrawAllEdgesAfterMorph(graph)
{
  if (graph == null) return;
  graph.view.validate();
  var model = graph.getModel();
  var edges = [];
  var vertices = [];
  for (var id in model.cells)
  {
    if (id === '0' || id === '1') continue;
    var cell = model.cells[id];
    if (cell == null) continue;
    if (cell.edge) edges.push(cell);
    else if (cell.vertex) vertices.push(cell);
  }
  if (edges.length === 0) return;
  var schedule = computeAnimSchedule(vertices, edges);
  for (var i = 0; i < edges.length; i++)
  {
    var eCell = edges[i];
    var es = graph.view.getState(eCell);
    if (es == null) continue;
    var eDelaySec = (schedule.edgeDelay[eCell.id] || 0) / 1000;
    if (es.shape != null && es.shape.node != null)
    {
      drawInEdgeNode(es.shape.node, eDelaySec);
    }
    if (es.text != null && es.text.node != null)
    {
      fadeInWithDelay(es.text.node, eDelaySec + 0.4);
    }
  }
}

/**
 * Simple fade-in for every edge. Used after the layout-button morph
 * where the topological pen-draw "wipe" feels too slow — we just want
 * the edges to reappear quickly once the vertices have settled.
 */
function fadeInAllEdgesAfterMorph(graph)
{
  if (graph == null) return;
  graph.view.validate();
  var model = graph.getModel();
  for (var id in model.cells)
  {
    var cell = model.cells[id];
    if (cell == null || !cell.edge) continue;
    var state = graph.view.getState(cell);
    if (state == null) continue;
    if (state.shape != null && state.shape.node != null)
    {
      fadeInWithDelay(state.shape.node, 0);
    }
    if (state.text != null && state.text.node != null)
    {
      fadeInWithDelay(state.text.node, 0);
    }
  }
}

// --- Streaming camera ---
//
// CSS-transform based soft-follow. mxGraph's view stays at scale=1,
// translate=(0,0) so cell DOM positions don't churn during animation.
// The visible camera lives in viewTransform and is applied as
// "transform: scale(s) translate(tx, ty)" on the SVG element, with
// a CSS transition handling the easing — no rAF loop, no spring math.
//
// During streaming we soft-follow the leading edge: each partial,
// recentVertexQueue holds the cells added in roughly the last
// STREAM_RECENT_TTL_MS, plus a length cap. The camera fits the bbox
// of those cells inflated by a generous context padding so the user
// sees the new content with breathing room rather than a tight zoom.
// We never zoom IN beyond fit-whole — the fit-whole scale is a hard
// upper bound, so as the diagram grows the camera only zooms out.
//
// At finalize / Fit / postLayout, we clear recentVertexQueue; the
// focus bbox falls back to the whole diagram and the same code path
// produces a fit-whole target. The CSS transition eases the camera
// from the leading-edge view to the whole view in one smooth pull-back.

// Minimum height — keeps trivial diagrams from collapsing to a sliver
// while staying compact enough that the user doesn't see a big empty
// frame for one or two cells.
var STREAM_VIEWPORT_MIN_HEIGHT = 200;
// Cap on the iframe height in inline mode. The iframe grows to the
// diagram's natural height up to this cap; above it, the camera scales
// the diagram down. A fixed 480 px shrank tall flowcharts and sequence
// diagrams until their labels were unreadable (the 2026-10-16 benchmark
// spike scored draw.io's readability below Excalidraw's 621 px view for
// exactly that), so the cap is now up to STREAM_VIEWPORT_MAX_HEIGHT_INLINE_MAX,
// at most STREAM_VIEWPORT_INLINE_SCREEN_SHARE of the screen so a small
// laptop still shows the prompt box below the diagram, and never below
// the old 480 px (see inlineHeightCap). Diagrams that need less still
// take only their natural height. Hosts resize the iframe both ways on
// sendSizeChanged, Claude.ai included, so a tall start costs nothing.
// --inline-max-h (the CSS max-height of #diagram-container.streaming) is
// set to the same value so the JS fit math agrees with the rendered
// height. The Expand toolbar button switches to STREAM_VIEWPORT_MAX_HEIGHT_EXPANDED.
var STREAM_VIEWPORT_MAX_HEIGHT_INLINE_MIN = 480;
var STREAM_VIEWPORT_MAX_HEIGHT_INLINE_MAX = 800;
var STREAM_VIEWPORT_INLINE_SCREEN_SHARE = 0.9;
// Smallest scale a diagram settles at inline: 12 px labels stay 9 px.
// When fitting a tall diagram whole would shrink it further, the view
// shows its top at this scale instead (see computeDefaultViewTransform),
// with a fade at the bottom edge; dragging or the Fit button shows the rest.
var STREAM_READABLE_MIN_SCALE = 0.75;
var STREAM_VIEWPORT_MAX_HEIGHT_INLINE_DEFAULT = inlineHeightCap();
var STREAM_VIEWPORT_MAX_HEIGHT_INLINE = STREAM_VIEWPORT_MAX_HEIGHT_INLINE_DEFAULT;
var STREAM_VIEWPORT_MAX_HEIGHT_EXPANDED = 1000;
// The host's containerDimensions height last written to the console.
var lastLoggedHostMaxH;
document.documentElement.style.setProperty('--inline-max-h',
  STREAM_VIEWPORT_MAX_HEIGHT_INLINE_DEFAULT + 'px');

/**
 * The inline height cap for this screen: STREAM_VIEWPORT_MAX_HEIGHT_INLINE_MAX,
 * at most STREAM_VIEWPORT_INLINE_SCREEN_SHARE of the screen's available
 * height, and never below STREAM_VIEWPORT_MAX_HEIGHT_INLINE_MIN. It reads
 * the screen, not the iframe: the iframe's height follows our own
 * sendSizeChanged and would feed back.
 */
function inlineHeightCap()
{
  var cap = STREAM_VIEWPORT_MAX_HEIGHT_INLINE_MAX;
  var screenH = (window.screen != null) ? window.screen.availHeight : 0;

  if (screenH > 0)
  {
    cap = Math.min(cap, Math.round(screenH * STREAM_VIEWPORT_INLINE_SCREEN_SHARE));
  }

  cap = Math.max(cap, STREAM_VIEWPORT_MAX_HEIGHT_INLINE_MIN);
  console.log('[inline-height] cap ' + cap + ' px (screen.availHeight ' + screenH + ')');

  return cap;
}
// Padding around the focus bbox at fit-whole, in container pixels.
var STREAM_VIEWPORT_PADDING = 24;
// Minimum scale clamp — large diagrams need to zoom out enough that
// the whole bbox fits inside the container.
var STREAM_MIN_SCALE = 0.05;
// Hard cap on queue length. Kept small so the focus bbox tracks just
// the latest few cells — if it includes most of the diagram, the
// inflated rect clips back to wholeBBox and there's no soft-follow.
// No TTL: see getRecentVertexIds for why time-based aging was removed
// (caused fit-whole yo-yos during LLM pauses between vertex partials).
// Limit of 1: focus on the single most recent cell. Two leaves at
// opposite ends of the diagram (e.g. a top-level service and a far-
// right S3 bucket) would otherwise unite into a wide bbox and force a
// big zoom-out. With limit=1 the camera simply pans between leaves
// in the slow XML streaming case.
var STREAM_RECENT_LIMIT = 1;
// Mermaid streams differently: the parser fires once with all of
// the diagram's cells in a single call. Limiting the queue to 1
// would discard 15 of 16 cells and give the camera nothing useful
// to focus on. Restore the original 4-cell cap for that path so
// the camera sits on the most recently-added cluster of nodes.
var STREAM_RECENT_LIMIT_MERMAID = 4;
// Context padding around the recent-cells bbox, expressed as a
// fraction of the larger of (bbox width, bbox height). 0.4 keeps the
// recent cells filling most of the camera with a comfortable margin —
// large enough that the next cell usually still appears inside the
// view, small enough that there's a visible pull-back at finalize.
var STREAM_FOCUS_CONTEXT_FACTOR = 0.4;
// CSS transition timing for camera moves during streaming. Drag
// disables the transition for direct response. The cubic-bezier is
// a gentle ease-in-out — small acceleration off the previous target,
// smooth landing on the new one. No overshoot.
// Duration scales with the magnitude of the camera change. Bumped
// the floor up so rapid retargeting (LLM streaming partials every
// ~100 ms) blends through CSS interpolation instead of jumping
// between targets — every new transition has enough runway to look
// continuous instead of stuttery.
var STREAM_TRANSITION_MIN_MS = 520;
var STREAM_TRANSITION_MAX_MS = 1100;
var STREAM_TRANSITION_EASING = 'cubic-bezier(0.4, 0, 0.6, 1)';
// Per-extra-cell zoom-out coefficient. lastBatchSize=1 produces
// no pull-back; larger batches multiply targetScale down so the
// camera "moves out more" — Mermaid arrives in a single big
// partial, so without this the focus rect saturates to wholeBBox
// and there's no visible pull-back.
var STREAM_BATCH_PULLBACK_K = 0.06;
var STREAM_BATCH_PULLBACK_MIN = 0.45;
// Cap on close-up zoom while soft-following recent cells. Allowing
// up to 1:1 lets the camera focus on a small recent area when the
// diagram is bigger than the viewport. We never zoom IN past 1:1 —
// that would inflate text past native size and look broken.
var STREAM_FOLLOW_MAX_SCALE = 1.0;
// Per-step zoom-out cap: when a new partial wants to widen the view,
// the new target scale can drop to at most this fraction of the
// previous target. Without this, a fresh container introduced after
// a tight leaf focus would yank the camera all the way out to fit
// the whole container; with it, the camera does a "slight pull-back
// to show structure" then zooms back in on the next leaf.
var STREAM_ZOOM_OUT_CAP = 0.7;
// Extra space reserved at the bottom of the container so the diagram
// never visually touches the toolbar / card edge.
var STREAM_BOTTOM_GUTTER = 16;

// Insertion-ordered queue of recent vertex additions: [{id, t}, ...].
// Cleared by endStreaming and by customFitView / finalize so the
// focus bbox falls back to the whole diagram.
var recentVertexQueue = [];
// Size of the most recent partial's batch. Drives the batch
// pull-back multiplier so big Mermaid partials zoom out further
// than incremental XML appends.
var lastBatchSize = 0;
// Ring buffer of last N partial-arrival timestamps. Used to derive
// the streaming cadence so transition durations adapt to how quickly
// cells are being added (slow stream → longer transitions).
var streamArrivalTimes = [];
// Target scale of the previous streamFollowNewCells retarget. Drives
// the per-step zoom-out cap (STREAM_ZOOM_OUT_CAP).
var streamLastTargetScale = null;
// The cap baseline frozen for the current partial: captured from
// streamLastTargetScale on the FIRST call after queuedIds changes,
// then held constant across subsequent calls (rAF / resize) so the
// cap doesn't decay against its own just-applied output.
var streamPartialBaseline = null;
var streamLastQueueSig = '';
// Threshold above which we treat a partial as "big batch" (Mermaid's
// one-shot full diagram). Big batches skip the per-step cap and need
// a wide focus to fit the whole new content.
var STREAM_BIG_BATCH_THRESHOLD = 3;
// 'xml' or 'mermaid' — set by trackPartialFocus / handleMermaidPartial
// before they call trackRecentCells, so trackRecentCells can pick the
// right queue limit and streamFollowNewCells can skip XML-specific
// camera tweaks for the Mermaid path.
var streamMode = null;


/**
 * Median delta between recent partial arrivals, in ms. Returns a
 * sensible default when the buffer is too small to estimate.
 */
function getStreamCadenceMs()
{
  if (streamArrivalTimes.length < 2) return 1200;
  var deltas = [];
  for (var i = 1; i < streamArrivalTimes.length; i++)
  {
    deltas.push(streamArrivalTimes[i] - streamArrivalTimes[i - 1]);
  }
  deltas.sort(function(a, b) { return a - b; });
  return deltas[Math.floor(deltas.length / 2)];
}

// Visible camera transform applied via CSS transform on the SVG. The
// math matches mxGraph's scaleAndTranslate: a model point (Mx, My)
// maps to screen (s*(Mx + tx), s*(My + ty)) when transform-origin
// is at the SVG's top-left.
var viewTransform = { scale: 1, tx: 0, ty: 0 };
var viewTransformSvg = null;

/**
 * The box of a vertex's label in diagram units when the label is drawn
 * outside the shape (verticalLabelPosition / labelPosition), or null: also
 * while the cell has no rendered label yet. x and y are the cell's absolute
 * position.
 */
function outsideLabelBox(model, cell, x, y)
{
  if (streamGraph == null || streamGraph.getModel() !== model || !model.isVertex(cell))
  {
    return null;
  }

  var state = streamGraph.view.getState(cell);

  if (state == null || state.text == null || state.text.boundingBox == null || state.style == null)
  {
    return null;
  }

  var vertical = mxUtils.getValue(state.style, 'verticalLabelPosition', 'middle');
  var horizontal = mxUtils.getValue(state.style, 'labelPosition', 'center');

  if (vertical == 'middle' && horizontal == 'center')
  {
    return null;
  }

  var bb = state.text.boundingBox;
  var sc = streamGraph.view.scale || 1;

  if (!(bb.width > 0) || !(bb.height > 0) || !isFinite(bb.x) || !isFinite(bb.y))
  {
    return null;
  }

  return { x: x + (bb.x - state.x) / sc, y: y + (bb.y - state.y) / sc, w: bb.width / sc, h: bb.height / sc };
}

/**
 * Compute the bbox of cells (in model-space, with parent offsets) from
 * an array of cell IDs: the shapes, the labels drawn outside of them and the
 * bends of the edges. Returns null when no usable geometry was found.
 */
function computeCellsBBox(model, ids)
{
  var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  var any = false;
  var bends = [];

  for (var i = 0; i < ids.length; i++)
  {
    var cell = model.getCell(ids[i]);
    if (cell == null || !cell.visible) continue;
    var geo = cell.geometry;
    if (geo == null) continue;

    var ox = 0, oy = 0;
    var p = model.getParent(cell);

    while (p != null && p.id !== '0' && p.id !== '1')
    {
      if (p.geometry != null && !p.geometry.relative)
      {
        ox += p.geometry.x;
        oy += p.geometry.y;
      }

      p = model.getParent(p);
    }

    // The bends of an edge: a line that runs around the shapes is part of
    // the diagram too, and a fit by the shapes alone cuts it off.
    if (model.isEdge(cell))
    {
      for (var j = 0; geo.points != null && j < geo.points.length; j++)
      {
        var wx = geo.points[j].x + ox;
        var wy = geo.points[j].y + oy;

        if (isFinite(wx) && isFinite(wy))
        {
          bends.push({ x: wx, y: wy });
        }
      }

      continue;
    }

    if (geo.relative) continue;

    var x1 = geo.x + ox;
    var y1 = geo.y + oy;
    var x2 = x1 + (geo.width || 0);
    var y2 = y1 + (geo.height || 0);

    if (x1 < minX) minX = x1;
    if (y1 < minY) minY = y1;
    if (x2 > maxX) maxX = x2;
    if (y2 > maxY) maxY = y2;
    any = true;

    // A label outside its shape (an icon's name below it) belongs to the
    // shape: without it the fit cuts the names of the bottom row off.
    var lb = outsideLabelBox(model, cell, x1, y1);

    if (lb != null)
    {
      if (lb.x < minX) minX = lb.x;
      if (lb.y < minY) minY = lb.y;
      if (lb.x + lb.w > maxX) maxX = lb.x + lb.w;
      if (lb.y + lb.h > maxY) maxY = lb.y + lb.h;
    }
  }

  if (!any) return null;

  for (var k = 0; k < bends.length; k++)
  {
    if (bends[k].x < minX) minX = bends[k].x;
    if (bends[k].y < minY) minY = bends[k].y;
    if (bends[k].x > maxX) maxX = bends[k].x;
    if (bends[k].y > maxY) maxY = bends[k].y;
  }

  return { minX: minX, minY: minY, maxX: maxX, maxY: maxY };
}

/**
 * Compute the bbox of all visible cells in the graph model.
 */
function computeWholeBBox(model)
{
  var ids = [];
  for (var id in model.cells)
  {
    if (id === '0' || id === '1') continue;
    ids.push(id);
  }
  return computeCellsBBox(model, ids);
}

/**
 * Record vertex IDs as recently added so the soft-follow camera
 * focuses on them. Edges are excluded by the caller (a long edge
 * can span the whole diagram and would defeat the close-up).
 */
function trackRecentCells(ids)
{
  if (ids == null || ids.length === 0) return;
  var now = (typeof performance !== 'undefined' && performance.now)
    ? performance.now() : Date.now();

  for (var i = 0; i < ids.length; i++)
  {
    recentVertexQueue.push({ id: ids[i], t: now });
  }

  // Per-mode queue cap. Mermaid's one-shot batch needs its original
  // 4-cell window so the camera can focus on the latest cluster
  // instead of the whole diagram. XML's incremental stream caps at 1
  // (latest cell only), expanded by the partial's batch size for
  // edge-endpoint pairs.
  var effectiveLimit;
  if (streamMode === 'mermaid')
  {
    effectiveLimit = STREAM_RECENT_LIMIT_MERMAID;
  }
  else
  {
    effectiveLimit = Math.max(STREAM_RECENT_LIMIT, ids.length);
  }
  if (recentVertexQueue.length > effectiveLimit)
  {
    recentVertexQueue = recentVertexQueue.slice(-effectiveLimit);
  }

  streamArrivalTimes.push(now);
  if (streamArrivalTimes.length > 5)
  {
    streamArrivalTimes = streamArrivalTimes.slice(-5);
  }

  lastBatchSize = ids.length;

}

/**
 * Replace recentVertexQueue with the given IDs. Used when an edge-only
 * (or edge+vertex) XML partial arrives: we want the camera to focus
 * tightly on the new edge being inserted, not on a wide bbox that
 * mixes the new endpoints with stale vertices left over from earlier
 * partials. Vertex-only partials keep the soft-follow append behavior.
 */
function replaceRecentCells(ids)
{
  recentVertexQueue = [];
  if (ids == null || ids.length === 0)
  {
    lastBatchSize = 0;
    return;
  }
  trackRecentCells(ids);
}

/**
 * Return the IDs currently in recentVertexQueue. The queue is bounded
 * by STREAM_RECENT_LIMIT (newest cells push out older ones) and is
 * cleared at finalizeStreamingView / endStreaming / customFitView.
 *
 * No time-based pruning: previously a 2 s TTL aged the queue out
 * during LLM pauses, which made the camera glide to fit-whole between
 * vertex partials and then snap back when the next cell arrived — a
 * visible zoom-out / zoom-in yo-yo. The queue now just holds the most
 * recent N cells until streaming finishes, so the camera stays on the
 * latest content during pauses instead of repeatedly reverting to the
 * overview.
 */
function getRecentVertexIds()
{
  if (recentVertexQueue.length === 0) return [];
  var ids = [];
  for (var i = 0; i < recentVertexQueue.length; i++)
  {
    ids.push(recentVertexQueue[i].id);
  }
  return ids;
}

/**
 * Drop any queued cell that is an ancestor of another queued cell.
 * Without this, a queued container's bbox swallows its queued children
 * (the union equals the container's own bounds) and the camera can't
 * zoom in on action happening inside the group. With it, the deepest
 * descendants win — when sibling groups are queued together neither is
 * an ancestor of the other, so the union still grows and produces the
 * brief pull-back at sibling-group boundaries.
 */
function filterRecentAncestors(model, ids)
{
  if (ids.length < 2) return ids;
  // Without a prototype: an id such as "constructor" is a key like any other
  var idSet = Object.create(null);
  for (var i = 0; i < ids.length; i++)
  {
    idSet[ids[i]] = true;
  }
  var drop = Object.create(null);
  for (var i = 0; i < ids.length; i++)
  {
    var cell = model.getCell(ids[i]);
    if (cell == null) continue;
    var p = model.getParent(cell);
    while (p != null)
    {
      if (p.id != null && idSet[p.id]) drop[p.id] = true;
      p = model.getParent(p);
    }
  }
  var out = [];
  for (var i = 0; i < ids.length; i++)
  {
    if (!drop[ids[i]]) out.push(ids[i]);
  }
  return out;
}

/**
 * Pick a transition duration that scales with the magnitude of the
 * camera change. Tiny nudges stay snappy (~MIN_MS); big finalize-style
 * settles get a longer, graceful transition (~MAX_MS) — long enough
 * for the SVG to keep up with rendering during streaming.
 */
function computeTransitionDuration(curS, curTx, curTy, tgtS, tgtTx, tgtTy, viewportSpan)
{
  var dS = Math.abs(curS - tgtS) / Math.max(curS, tgtS, 0.001);
  var span = Math.max(viewportSpan || 1, 1);
  // Translation magnitude in screen pixels (approx).
  var s = Math.max(curS, tgtS);
  var dPx = (Math.abs(curTx - tgtTx) + Math.abs(curTy - tgtTy)) * s;
  // Normalize: scale change of 50% or translate of viewport-span both
  // count as "big" change (factor ~ 1).
  var factor = Math.min(1, Math.max(dS * 2, dPx / span));
  // Cadence-aware ceiling: aim for transitions that complete just as
  // the next partial arrives, so the camera glides continuously
  // instead of sprinting + waiting. 0.9 leaves a tiny rest at the
  // target before retargeting; clamped to a sane band so unusually
  // fast or slow streams still behave.
  var cadence = getStreamCadenceMs();
  var maxMs = Math.max(STREAM_TRANSITION_MIN_MS,
                       Math.min(2200, cadence * 0.9));
  var dur = STREAM_TRANSITION_MIN_MS +
            (maxMs - STREAM_TRANSITION_MIN_MS) * factor;
  return Math.round(dur);
}

/**
 * Clamp a pan target (tx, ty at the given scale) so the diagram bbox
 * always keeps at least PAN_KEEP_MARGIN px visible on every container
 * edge. Without this, drag-with-pointer-capture lets the user panning
 * mouse outside the window pull the SVG completely off-screen with no
 * way to recover (the pointermove keeps firing with extreme coords).
 *
 * Pure-pan (drag) calls this; the streaming/finalize/Fit camera math
 * already produces in-bounds targets, so they don't need it.
 */
var PAN_KEEP_MARGIN = 80;

function clampPan(scale, tx, ty)
{
  if (streamGraph == null) return { tx: tx, ty: ty };
  var bbox = computeWholeBBox(streamGraph.getModel());
  if (bbox == null) return { tx: tx, ty: ty };
  var cw = containerEl.clientWidth;
  var ch = containerEl.clientHeight;
  if (cw <= 0 || ch <= 0) return { tx: tx, ty: ty };

  // Constraint: visible bbox in container = [scale*(minX+tx), scale*(maxX+tx)]
  // must overlap [0, cw] by at least PAN_KEEP_MARGIN px.
  var minTx = PAN_KEEP_MARGIN / scale - bbox.maxX;
  var maxTx = (cw - PAN_KEEP_MARGIN) / scale - bbox.minX;
  var minTy = PAN_KEEP_MARGIN / scale - bbox.maxY;
  var maxTy = (ch - PAN_KEEP_MARGIN) / scale - bbox.minY;

  // Defensive when range collapses (margin > visible width/height).
  if (minTx > maxTx) { var midX = (minTx + maxTx) / 2; minTx = midX; maxTx = midX; }
  if (minTy > maxTy) { var midY = (minTy + maxTy) / 2; minTy = midY; maxTy = midY; }

  return {
    tx: Math.max(minTx, Math.min(maxTx, tx)),
    ty: Math.max(minTy, Math.min(maxTy, ty))
  };
}

/**
 * Apply { scale, tx, ty } as a CSS transform on the streaming SVG.
 * mxGraph's view stays at (1, 0, 0) — the cell DOM nodes only get
 * laid out when the model changes, not when the camera moves, which
 * is what kills the label flicker that view.scaleAndTranslate caused.
 *
 * The "immediate" arg skips the CSS transition (used by drag and
 * explicit snap-fits). Otherwise the browser eases the transform
 * change over a duration scaled by magnitude.
 */
function applyViewTransform(graph, scale, tx, ty, immediate, durationMs)
{
  // External call cancels any in-flight streaming spring so drag/fit/
  // finalize callers don't get fought over by the rAF lerp loop.
  // The spring's own per-frame writes go through writeSvgTransform
  // directly, not this entry point.
  cancelStreamCameraSpring();

  if (graph == null || graph.container == null)
  {
    return;
  }

  var svg = viewTransformSvg;
  var rebound = false;
  if (svg == null || !svg.isConnected)
  {
    svg = graph.container.querySelector('svg');
    viewTransformSvg = svg;
    rebound = true;
    if (svg != null) svg.style.transformOrigin = '0 0';
  }
  if (svg == null)
  {
    return;
  }

  var dur = (durationMs != null) ? durationMs : STREAM_TRANSITION_MIN_MS;
  svg.style.transition = immediate
    ? 'none'
    : 'transform ' + dur + 'ms ' + STREAM_TRANSITION_EASING;
  svg.style.transform =
    'scale(' + scale + ') ' +
    'translate(' + tx + 'px, ' + ty + 'px)';

  viewTransform.scale = scale;
  viewTransform.tx = tx;
  viewTransform.ty = ty;
}

// --- Streaming camera spring (two-stage rAF lerp) ---
//
// During streaming the camera follows a target that updates ~10x/sec
// as new partials arrive. The *target itself* oscillates: each partial
// recomputes a focus bbox from the recent-vertex queue, and as cells
// enter/leave the bounded queue the bbox jumps — sometimes growing
// (zoom out), sometimes shrinking (zoom in). A single lerp on the
// camera follows those jumps faithfully, which reads as visible
// in/out/in/out steps.
//
// Two-stage filter fixes that:
//   raw target  --(STREAM_TARGET_LERP)-->  smoothed target  --(STREAM_LERP)-->  camera
//
// The smoothed target acts as a low-pass filter on the per-partial
// jumps; the camera then follows the smoothed target. Combined, the
// camera responds to a step in raw target as a 2nd-order low-pass —
// short jitters die out before the camera moves much, longer-term
// trends get followed continuously. Velocity is naturally continuous
// at every stage; no transition restarts.
//
// Tuning:
//   STREAM_TARGET_LERP_FACTOR (raw → smoothed): 0.10 ≈ 6.6-frame
//     half-life. Filters out 2-3 partial worth of jitter.
//   STREAM_LERP_FACTOR (smoothed → camera): 0.07 ≈ 9.5-frame half-life.
//     Adds the steady-cam lag.
//   Combined response to a target step is ~25 frames half-life, ~420 ms.
//   Convergence: only when camera matches the raw target within tight
//   thresholds (so all stages have settled).

// Equal factors → critically-damped 2nd-order response (like a movie
// steady-cam: natural S-curve velocity profile, no overshoot, no
// oscillation). Slightly slower than before so big target jumps from
// far-spanning edges fade out across more frames.
var STREAM_TARGET_LERP_FACTOR = 0.07;
var STREAM_LERP_FACTOR = 0.06;
var streamCamTarget = null;
// Smoothed target: initialized lazily on first setStreamCameraTarget,
// reset on cancelStreamCameraSpring.
var streamCamSmoothScale = null;
var streamCamSmoothTx = 0;
var streamCamSmoothTy = 0;
var streamCamRaf = 0;
// Reentrancy guard: writeSvgTransform calls from inside the spring
// loop must not cancel the spring (cancelStreamCameraSpring is called
// from applyViewTransform on every external set).
var streamCamTickActive = false;

function writeSvgTransform(graph, scale, tx, ty)
{
  if (graph == null || graph.container == null) return;
  var svg = viewTransformSvg;
  if (svg == null || !svg.isConnected)
  {
    svg = graph.container.querySelector('svg');
    viewTransformSvg = svg;
    if (svg != null) svg.style.transformOrigin = '0 0';
  }
  if (svg == null) return;
  // No CSS transition — the rAF loop is the animation.
  svg.style.transition = 'none';
  svg.style.transform =
    'scale(' + scale + ') translate(' + tx + 'px, ' + ty + 'px)';
  viewTransform.scale = scale;
  viewTransform.tx = tx;
  viewTransform.ty = ty;
}

function setStreamCameraTarget(graph, scale, tx, ty)
{
  streamCamTarget = { graph: graph, scale: scale, tx: tx, ty: ty };

  // Initialize the smoothed target lazily on the first call after a
  // clean state (or after cancelStreamCameraSpring). Seeding it from
  // the current camera position avoids a step jolt — the smoothed
  // target then lerps from camera-position toward the raw target,
  // which the camera also follows. After the first frame the smoothed
  // target tracks raw target updates as a low-pass filter.
  if (streamCamSmoothScale == null)
  {
    streamCamSmoothScale = viewTransform.scale;
    streamCamSmoothTx = viewTransform.tx;
    streamCamSmoothTy = viewTransform.ty;
  }

  if (streamCamRaf == 0)
  {
    streamCamRaf = requestAnimationFrame(streamCamTick);
  }
}

function streamCamTick()
{
  streamCamRaf = 0;
  if (streamCamTarget == null) return;

  var t = streamCamTarget;

  streamCamTickActive = true;

  // Cadence-aware slowdown: on slow streams (XML at ~3 s / cell) the
  // default factors converge in ~1 s and the camera then sits idle for
  // ~2 s before the next partial. Stretching the lerp factor keeps the
  // camera drifting until the next target arrives, producing one
  // continuous tracking motion. Gated to XML mode so Mermaid's one-
  // shot fit isn't slowed by the cadence default.
  var camCadenceMs = getStreamCadenceMs();
  var camSlowFactor = (streamMode === 'xml' && camCadenceMs > 1500)
    ? Math.max(0.4, 1500 / camCadenceMs)
    : 1.0;

  // Stage 1: smoothed target lerps toward raw target. This filters
  // out per-partial bbox jumps (e.g. a far-spanning edge that
  // momentarily expands the focus rect) so the camera doesn't have to
  // chase them all the way before the next partial overrides.
  var kT = STREAM_TARGET_LERP_FACTOR * camSlowFactor;
  streamCamSmoothScale += (t.scale - streamCamSmoothScale) * kT;
  streamCamSmoothTx += (t.tx - streamCamSmoothTx) * kT;
  streamCamSmoothTy += (t.ty - streamCamSmoothTy) * kT;

  // Stage 2: camera lerps toward the smoothed target.
  var dsRaw = t.scale - viewTransform.scale;
  var dtxRaw = t.tx - viewTransform.tx;
  var dtyRaw = t.ty - viewTransform.ty;
  var s2 = Math.max(viewTransform.scale, t.scale, 0.001);
  var dPxXRaw = Math.abs(dtxRaw) * s2;
  var dPxYRaw = Math.abs(dtyRaw) * s2;

  // Convergence: only when camera AND smoothed have both reached the
  // raw target. Stopping early would leave a stale smoothed target
  // around for the next setStreamCameraTarget call to resume from.
  var dsSmooth = t.scale - streamCamSmoothScale;
  var dPxXSmooth = Math.abs(t.tx - streamCamSmoothTx) * s2;
  var dPxYSmooth = Math.abs(t.ty - streamCamSmoothTy) * s2;

  if (Math.abs(dsRaw) < 0.0008 && dPxXRaw < 0.4 && dPxYRaw < 0.4 &&
      Math.abs(dsSmooth) < 0.0008 && dPxXSmooth < 0.4 && dPxYSmooth < 0.4)
  {
    // Snap everything to target and stop.
    streamCamSmoothScale = t.scale;
    streamCamSmoothTx = t.tx;
    streamCamSmoothTy = t.ty;
    writeSvgTransform(t.graph, t.scale, t.tx, t.ty);
    streamCamTarget = null;
    streamCamTickActive = false;
    return;
  }

  var kC = STREAM_LERP_FACTOR * camSlowFactor;
  writeSvgTransform(
    t.graph,
    viewTransform.scale + (streamCamSmoothScale - viewTransform.scale) * kC,
    viewTransform.tx + (streamCamSmoothTx - viewTransform.tx) * kC,
    viewTransform.ty + (streamCamSmoothTy - viewTransform.ty) * kC);

  streamCamTickActive = false;
  streamCamRaf = requestAnimationFrame(streamCamTick);
}

function cancelStreamCameraSpring()
{
  if (streamCamTickActive) return;
  if (streamCamRaf != 0)
  {
    cancelAnimationFrame(streamCamRaf);
    streamCamRaf = 0;
  }
  streamCamTarget = null;
  streamCamSmoothScale = null;
  streamCamSmoothTx = 0;
  streamCamSmoothTy = 0;
}

/**
 * Recompute container size + camera target for the current model and
 * apply via CSS transform. The container height tracks the WHOLE
 * diagram's natural-fit height (so the iframe grows as the diagram
 * grows). The CAMERA tracks the bbox of recently-added vertices,
 * inflated by a context margin, so the user sees the leading edge
 * with breathing room. When recentVertexQueue is empty (cleared by
 * finalize/Fit), the focus bbox falls back to the whole diagram.
 *
 * The "immediate" arg bypasses the CSS transition — used by Fit,
 * drag, and the window-resize / displayMode handlers where a snap
 * is the correct response.
 */
function streamFollowNewCells(graph, immediate, skipResize)
{
  if (graph == null) return;

  var model = graph.getModel();
  var wholeBBox = computeWholeBBox(model);
  if (wholeBBox == null) return;

  var cw = containerEl.clientWidth;
  if (cw <= 0) return;

  var wholeW = Math.max(wholeBBox.maxX - wholeBBox.minX, 1);
  var wholeH = Math.max(wholeBBox.maxY - wholeBBox.minY, 1);

  // Container height: shrink-to-fit when the diagram naturally fits
  // in less than the available viewport, otherwise cap at viewport
  // and let the camera scale further down. Skipped when skipResize
  // is true (Fit button: scale into the existing container).
  var maxH = maxViewportHeight();
  var availW0 = Math.max(cw - STREAM_VIEWPORT_PADDING * 2, 1);
  var widthFitScale = Math.min(availW0 / wholeW, 1);
  var naturalH = Math.ceil(wholeH * widthFitScale +
                           STREAM_VIEWPORT_PADDING * 2 +
                           STREAM_BOTTOM_GUTTER);
  var desiredH;
  if (currentDisplayMode === 'fullscreen')
  {
    desiredH = maxH;
  }
  else
  {
    desiredH = Math.max(STREAM_VIEWPORT_MIN_HEIGHT,
                        Math.min(naturalH, maxH));
  }

  if (!skipResize && Math.abs(containerEl.clientHeight - desiredH) > 1)
  {
    containerEl.style.height = desiredH + 'px';
    notifySize('container-resize');
  }

  // Use the ACTUAL container height for fit math — CSS constraints
  // (max-height, viewport, etc.) can clamp our requested height,
  // and using desiredH there would compute a fit that overshoots
  // the visible area and crops the bottom.
  var ch = containerEl.clientHeight || desiredH;

  var availW = Math.max(cw - STREAM_VIEWPORT_PADDING * 2, 1);
  // Reserve extra gutter below the diagram so it doesn't visually
  // touch the toolbar / card border.
  var availH = Math.max(ch - STREAM_VIEWPORT_PADDING * 2 -
                        STREAM_BOTTOM_GUTTER, 1);
  var fitWholeS = Math.min(availW / wholeW, availH / wholeH, 1);
  fitWholeS = Math.max(fitWholeS, STREAM_MIN_SCALE);

  // Pick the focus rect: recent vertices when present (with context
  // padding), otherwise the whole diagram. Ancestors of other queued
  // cells are filtered out so a container's bbox doesn't swallow its
  // queued children — the camera tightens on the deepest descendants.
  // Fresh containers (no descendants yet) are kept in focus so groups
  // briefly widen the camera when introduced; the per-step scale-drop
  // cap below limits how far the widen actually goes.
  var queuedIds = getRecentVertexIds();
  var recentIds = filterRecentAncestors(model, queuedIds);

  // Freeze the cap baseline on the first call for each new queue
  // signature. Subsequent calls within the same partial (rAF spring
  // ticks, resize events) reuse the same baseline so the cap stays
  // stable instead of decaying against its own just-applied output.
  var qSig = queuedIds.join('|');
  if (qSig !== streamLastQueueSig)
  {
    streamPartialBaseline = streamLastTargetScale;
    streamLastQueueSig = qSig;
  }

  var focusRect;

  if (recentIds.length > 0)
  {
    var rb = computeCellsBBox(model, recentIds);
    if (rb != null)
    {
      var rw = Math.max(rb.maxX - rb.minX, 1);
      var rh = Math.max(rb.maxY - rb.minY, 1);
      var ctx = Math.max(rw, rh) * STREAM_FOCUS_CONTEXT_FACTOR;
      focusRect = {
        minX: rb.minX - ctx,
        minY: rb.minY - ctx,
        maxX: rb.maxX + ctx,
        maxY: rb.maxY + ctx
      };
      // Don't extend beyond the whole diagram — keeps the camera
      // from showing dead space outside any actual content.
      focusRect.minX = Math.max(focusRect.minX, wholeBBox.minX);
      focusRect.minY = Math.max(focusRect.minY, wholeBBox.minY);
      focusRect.maxX = Math.min(focusRect.maxX, wholeBBox.maxX);
      focusRect.maxY = Math.min(focusRect.maxY, wholeBBox.maxY);
    }
    else
    {
      // Cell IDs are in the queue but their model entries haven't
      // landed yet — there's a brief gap between trackPartialFocus
      // appending to the queue and the cell being inserted into the
      // streamGraph. Falling back to wholeBBox here would zoom the
      // camera out for ~300ms before the cell finally registers and
      // we tighten back in: the visible "strange zoom-out" between
      // siblings. Keep the previous target instead.
      return;
    }
  }
  else
  {
    focusRect = wholeBBox;
  }

  var fw = Math.max(focusRect.maxX - focusRect.minX, 1);
  var fh = Math.max(focusRect.maxY - focusRect.minY, 1);

  // When following recent cells, allow close-up zoom up to 1:1 so
  // the camera actually focuses on small new content (instead of
  // just panning at fit-whole scale). When falling back to whole
  // (recentIds empty), still cap at fit-whole — the diagram should
  // never be zoomed past what shows everything.
  var followCap = (recentIds.length > 0)
    ? STREAM_FOLLOW_MAX_SCALE
    : fitWholeS;
  var targetScale = Math.min(availW / fw, availH / fh, followCap);
  targetScale = Math.max(targetScale, STREAM_MIN_SCALE);

  // Batch pull-back: bigger partials zoom out further. Without
  // this, Mermaid (which arrives in one ~16-cell partial) ends up
  // with focusRect ≈ wholeBBox and no visible pull-back. The
  // multiplier only kicks in when there's an active recent set.
  var batchPullBack = 1;
  if (recentIds.length > 0 && lastBatchSize > 1)
  {
    batchPullBack = Math.max(
      STREAM_BATCH_PULLBACK_MIN,
      1 / (1 + STREAM_BATCH_PULLBACK_K * (lastBatchSize - 1))
    );
    targetScale = Math.max(STREAM_MIN_SCALE, targetScale * batchPullBack);
  }

  // Per-step zoom-out cap: limit how far the camera can pull back in
  // a single retarget when streaming incrementally. Skipped for big-
  // batch partials (Mermaid arrives in one ~16-cell chunk and
  // genuinely wants to fit the whole new content). The baseline is
  // frozen for the duration of this partial so the cap stays stable
  // across rAF / resize re-invocations.
  if (recentIds.length > 0 && lastBatchSize <= STREAM_BIG_BATCH_THRESHOLD &&
      streamPartialBaseline != null && targetScale < streamPartialBaseline)
  {
    var minAllowedScale = streamPartialBaseline * STREAM_ZOOM_OUT_CAP;
    if (targetScale < minAllowedScale) targetScale = minAllowedScale;
  }

  var cx = (focusRect.minX + focusRect.maxX) / 2;
  var cy = (focusRect.minY + focusRect.maxY) / 2;
  var targetTx = (cw / targetScale) / 2 - cx;
  var targetTy = (ch / targetScale) / 2 - cy;

  // When showing the whole diagram, bias the camera UP slightly so
  // the bottom gutter is honored (otherwise centered fit would put
  // half the gutter as extra top padding).
  if (recentIds.length === 0)
  {
    targetTy -= (STREAM_BOTTOM_GUTTER / 2) / targetScale;

    // Nothing left to follow: settle on the default view, which is the
    // readable top view for a tall diagram inline. Without this, the
    // window resize that follows the host's size change zooms the
    // camera back out to fit-whole and the labels shrink again.
    var defaultView = computeDefaultViewTransform();
    if (defaultView != null)
    {
      targetScale = defaultView.s;
      targetTx = defaultView.tx;
      targetTy = defaultView.ty;
    }
  }

  // Skip when the target equals the current transform. CRITICAL for
  // smoothness: applies to BOTH eased and immediate calls. Skipping
  // when nothing changed leaves the in-flight spring undisturbed.
  var dS = Math.abs(viewTransform.scale - targetScale);
  var dTx = Math.abs(viewTransform.tx - targetTx) * targetScale;
  var dTy = Math.abs(viewTransform.ty - targetTy) * targetScale;
  if (dS < 0.003 && dTx < 1.5 && dTy < 1.5)
  {
    return;
  }

  // Remember the committed target so the next retarget's zoom-out
  // cap has a baseline. Only track during soft-follow; the empty-
  // queue (fit-whole) path shouldn't influence streaming caps.
  if (recentIds.length > 0)
  {
    streamLastTargetScale = targetScale;
  }

  if (immediate)
  {
    // Snap-fits, drag, fit-button, resize handlers — apply directly.
    // applyViewTransform will cancel any in-flight streaming spring.
    applyViewTransform(graph, targetScale, targetTx, targetTy, true, 0);
  }
  else
  {
    // Smooth streaming follow: hand off to the rAF spring so the
    // camera lerps continuously toward the latest target. New
    // partials updating the target mid-flight produce one connected
    // motion instead of repeatedly restarting CSS transitions.
    setStreamCameraTarget(graph, targetScale, targetTx, targetTy);
  }
}


/**
 * End streaming mode: destroy raw graph, remove fixed container,
 * reset state. Called on error paths to fully reset the viewer.
 */
function endStreaming()
{
  if (animDebounceTimer != null)
  {
    clearTimeout(animDebounceTimer);
    animDebounceTimer = null;
  }

  pendingAnimCellIds = [];
  deferredAnimCellIds = [];
  animatedCellIds = {};
  popInEndsAt = {};
  lastAnimEndT = 0;

  if (deferredAnimTimer != null)
  {
    clearTimeout(deferredAnimTimer);
    deferredAnimTimer = null;
  }

  // Before the graph goes: the highlights are drawn on it
  clearSelectionState();
  hideViewerTools();

  if (customViewerInteractive)
  {
    viewerDiag.resets++;
  }

  if (streamGraph != null)
  {
    streamGraph.destroy();
    streamGraph = null;
  }

  streamPendingEdges = null;
  containerEl.classList.remove("streaming");
  containerEl.classList.remove("custom-viewer");
  containerEl.style.height = '';
  streamingInitialized = false;
  customViewerInteractive = false;
  refreshViewerDiag();
  mermaidEarlyFinalizeFired = false;
  mermaidClassDefFitFired = false;
  lastMergedMermaidText = null;
  lastConvertedMermaidText = null;
  lastConvertedMermaidXml = null;
  currentMermaidText = null;
  currentSourceFormat = null;
  currentPlantUmlText = null;
  lastSourceConversion = null;
  sourceRender = null;
  lastConvertKey = null;
  originalCellGeometries = null;
  originalCellStyles = null;
  currentLayoutState = 'none';
  routingApplied = false;
  modelContextSent = false;
  fixLayoutAskedFor = {};
  hideFixLayoutChip();
  if (layoutBtn != null) layoutBtn.style.display = 'none';
  dblclickZoomedIn = false;
  updateZoomFitButtonUi();
  recentVertexQueue = [];
  lastBatchSize = 0;
  streamArrivalTimes = [];
  streamLastTargetScale = null;
  streamPartialBaseline = null;
  streamLastQueueSig = '';
  streamMode = null;
  viewTransform = { scale: 1, tx: 0, ty: 0 };
  viewTransformSvg = null;
  lastFinalizedKey = null;
  cancelZoomAnim();
  cancelStreamCameraSpring();
}

// --- Custom viewer: finalize from stream + interactivity ---

/**
 * Promote the streaming Graph instance to be the final viewer.
 *
 *  - If no streamGraph exists yet (server returned faster than first
 *    streaming partial), build one from the XML and animate every cell
 *    in as if it had just streamed.
 *  - Otherwise merge the final XML — idempotent for shared IDs (mermaid
 *    stable IDs, AI-authored XML IDs) — so cells we already drew don't
 *    re-animate. Newly arrived cells animate.
 *  - Settle the soft-follow camera to fit-whole: clear the recent
 *    queue so the focus bbox falls back to the whole diagram, then
 *    let streamFollowNewCells ease the CSS transform there.
 *  - Show the toolbar (zoom buttons + open/copy/fullscreen) and enable
 *    wheel/drag/zoom interaction.
 *  - If postLayout is set, run it after the camera + cell animations
 *    have had time to settle, with mxMorphing animating cells into
 *    their new positions.
 */
// Both app.ontoolinput and app.ontoolresult fire for the same
// invocation (SDK contract), and both code paths call this function.
// Without dedupe we run the merge + camera-settle twice — the second
// call also wipes lastFinalizedKey so a brand-new tool call with
// different XML will still trigger a fresh finalize.
var lastFinalizedKey = null;

function finalizeStreamingView(xml, opts)
{
  opts = opts || {};

  // The mark of newly drawn edges is for the routing below only: what is
  // shown, opened, copied or told to the model doesn't have it.
  var taken = createEdgeVersions().take(expandDiagramShorthand(absolutizeImageUrls(xml)).xml);
  var rules = { versions: taken.versions, choose: opts.chooseRouting === true, keep: opts.keepRoutes === true };

  xml = taken.xml;

  var key = (xml || '') + '|' + (opts.postLayout || '') + '|' + (opts.routing || '') + '|' + (opts.replaceMode ? 'r' : '') +
    '|' + (opts.autoRoute ? 'a' : '') + '|' + JSON.stringify(rules);
  if (key === lastFinalizedKey)
  {
    return;
  }
  lastFinalizedKey = key;

  try
  {
    if (streamGraph == null)
    {
      initStreamGraphFromXml(xml);
    }
    else
    {
      var doc = mxUtils.parseXml(xml);
      var prevIds = getModelCellIds(streamGraph.getModel());
      streamPendingEdges = streamMergeXmlDelta(streamGraph, streamPendingEdges, doc.documentElement, opts.described);
      var newIds = findNewCellIds(streamGraph.getModel(), prevIds);

      // Mermaid finalize: each parse is the complete state. Streaming
      // partials emit content-hashed IDs that change when values change
      // (e.g. accumulating Sankey totals), and the final parse may use
      // a different healing prefix than any partial — so cells from
      // earlier partials must be evicted before fitting, or the fit
      // bbox includes stale geometry and Fit doesn't actually fit. The
      // same after the preview of a description, whose last partial may
      // hold a node with an id that was still being written.
      if (opts.replaceMode || opts.described)
      {
        var keepIds = collectCellIdsFromXml(doc.documentElement);
        removeOrphanCells(streamGraph, keepIds);
      }

      orderCellsAsInXml(streamGraph, doc.documentElement);

      if (newIds.length > 0)
      {
        queueCellAnimation(streamGraph, newIds);
      }
    }
  }
  catch (e)
  {
    showError("Failed to render diagram: " + e.message);
    return;
  }

  commitDiagramXml(xml);
  applyDiagramBackground(xml);

  // Reveal the toolbar BEFORE the final fit. The toolbar adds ~50 px
  // to the body, which the host then reflects back as a smaller
  // available area for the diagram. Doing the fit first computed
  // against a container that didn't yet account for the toolbar, so
  // the diagram extended underneath it.
  toolbarEl.style.display = "flex";
  document.getElementById('zoom-in-btn').style.display = '';
  document.getElementById('zoom-out-btn').style.display = '';
  document.getElementById('zoom-fit-btn').style.display = '';
  document.getElementById('expand-btn').style.display = '';

  // Layout button: shown for diagrams where re-layout is meaningful —
  // explicit verticalFlow/horizontalFlow postLayout, or any mermaid
  // flowchart (whose default is mermaid's own layout). The button
  // toggles between "as authored" and a single alternative — horizontal
  // flow when the request was horizontal (postLayout=horizontalFlow or
  // mermaid flowchart with LR/RL orientation), vertical flow otherwise.
  // Capture original geometries BEFORE any postLayout runs so we can
  // restore them when the user toggles back to "as authored".
  var showLayoutBtn = (opts.postLayout === 'verticalFlow' ||
                       opts.postLayout === 'horizontalFlow' ||
                       opts.isFlowchart === true);
  if (showLayoutBtn)
  {
    captureOriginalCellGeometries(streamGraph);
    var isHorizontal = (opts.postLayout === 'horizontalFlow') || opts.isHorizontal === true;
    layoutAlternativeState = isHorizontal ? 'horizontal' : 'vertical';
    if (opts.postLayout === 'verticalFlow') currentLayoutState = 'vertical';
    else if (opts.postLayout === 'horizontalFlow') currentLayoutState = 'horizontal';
    else currentLayoutState = 'none';
    layoutBtn.style.display = '';
    updateLayoutButtonUi();
  }
  else
  {
    layoutBtn.style.display = 'none';
  }

  // Double rAF so the browser computes layout at opacity:0/translateY(8)
  // before we toggle the .shown class — otherwise the transition is
  // skipped and the toolbar pops in.
  requestAnimationFrame(function()
  {
    requestAnimationFrame(function()
    {
      toolbarEl.classList.add('shown');
    });
  });

  enableViewerInteractivity(streamGraph);

  // Settle the camera to fit-whole. Clearing the recent queue makes
  // the focus bbox fall back to the whole diagram. We use the rAF
  // animateCameraTo helper (affine fixed-point + ease-in-out) so the
  // path is a clean zoom out, no CSS-decomposition curve. Wait one
  // rAF first so the toolbar layout commits and clientHeight is live.
  // If postLayout is set, SKIP this fit — the layout step below will
  // run its own combined camera + morph animation and we don't want
  // two competing camera moves.
  if (!opts.postLayout)
  {
    requestAnimationFrame(function()
    {
      if (streamGraph == null) return;
      recentVertexQueue = [];
      lastBatchSize = 0;
      // Resize container to its natural-fit height (no camera move),
      // then animate the camera from the current leading-edge view to
      // fit-whole with ease-in-out. animateCameraTo uses the affine
      // fixed point so the path is a clean zoom out, not a CSS
      // component-decomposition curve.
      resizeContainerToFit();
      var t = computeDefaultViewTransform();
      if (t != null)
      {
        animateCameraTo(t.s, t.tx, t.ty, 600, easeInOutCubic);
      }
    });
  }

  // Post-layout: morph cells from current positions to ELK output.
  // Kick off ELK immediately and let it run in parallel with the tail
  // of the pop-in animations. applyPostLayout fires the camera ease
  // (onMorphStart) as soon as ELK has applied — decoupled from pop-in
  // settle, so the zoom-to-fit doesn't sit idle waiting for the last
  // edge label to fade. mxMorphing itself still waits for pop-in to
  // settle so the snapshot captures a fully-opaque view.
  if (opts.postLayout)
  {
    var awaitAnims = waitForPendingAnimationsToSettle();

    try
    {
      applyPostLayout(streamGraph, opts.postLayout, function(applied)
      {
        if (!applied) return;

        try
        {
          var newXml = serializeGraphXml(streamGraph);
          if (newXml != null)
          {
            commitDiagramXml(newXml);
          }
        }
        catch (_) {}

        // Combined ELK + libavoid: ELK has placed the vertices, now route
        // the edges around them on the final positions. Runs after the
        // morph so it sees where things actually landed.
        if (opts.routing)
        {
          runRoutingPass(streamGraph, rules);
        }

        // Second-stage fit: cells have just morphed into place and
        // sizeDidChange has run, so the SVG/container bounds are now
        // final. The ELK-done fit was based on the pre-morph view
        // dimensions; a rAF later we re-measure and adjust. If the
        // bounds didn't move, animateCameraTo no-ops (~1 px tolerance).
        requestAnimationFrame(function()
        {
          if (streamGraph == null) return;
          resizeContainerToFit();
          var t2 = computeDefaultViewTransform();
          if (t2 != null)
          {
            animateCameraTo(t2.s, t2.tx, t2.ty, 220, easeInOutCubic);
          }
        });
      }, function()
      {
        // First-stage fit: ELK has just applied, so the model has the
        // post-layout positions. Fire the camera ease now rather than
        // waiting for pop-in animations to settle — this is the visible
        // zoom-to-fit, and decoupling it from the opacity gate removes
        // the dead time between the last cell popping and the camera
        // moving. A second adjust fires from onDone once bounds are
        // pixel-final.
        recentVertexQueue = [];
        lastBatchSize = 0;
        resizeContainerToFit();
        var t = computeDefaultViewTransform();
        if (t != null)
        {
          // Match mxMorphing duration (12 steps × 30 ms = 360 ms).
          animateCameraTo(t.s, t.tx, t.ty, 360, easeInOutCubic);
        }
      }, awaitAnims);
    }
    catch (e) {}
  }
  else if (opts.routing || (opts.autoRoute && edgesCrossShapes(streamGraph)))
  {
    // Routing without ELK: the author's (LLM's) vertex positions are kept;
    // libavoid only computes obstacle-avoiding paths for the edges. The
    // normal fit above already ran (no postLayout), and routing doesn't move
    // vertices, so no extra camera move is needed. applyRouting awaits router
    // readiness internally, so no rAF gate here. Placed XML without a pass
    // gets one when a wire would run through a shape (edgesCrossShapes).
    if (!opts.routing)
    {
      console.log('[libavoid] an edge crosses a shape, routing');
    }

    runRoutingPass(streamGraph, rules);
  }

  notifySize('finalize');
}

/**
 * Cold-start init: build a streamGraph from a complete XML when no
 * partials were received first. Mirrors the streaming-init path but
 * treats every cell as new so they all animate in.
 */
function initStreamGraphFromXml(xml)
{
  containerEl.innerHTML = "";
  containerEl.classList.add("streaming");

  var graphDiv = document.createElement("div");
  graphDiv.style.width = "100%";
  graphDiv.style.height = "100%";
  graphDiv.style.overflow = "hidden";
  containerEl.appendChild(graphDiv);

  loadingEl.style.display = "none";
  containerEl.style.display = "block";

  streamGraph = new Graph(graphDiv);
  streamGraph.setEnabled(false);
  streamGraph.panGraph = function() {};
  // Hover tooltips on UserObject cells dump every attribute
  // (mermaidBaseStyle, mermaidBaseValue, mermaidId, …) under the
  // toolbar — fine for the editor, distracting in the inline viewer.
  streamGraph.setTooltips(false);
  // No fold/unfold toggles either — this is a read-only viewer, the
  // +/- icons on container cells just add visual noise.
  streamGraph.foldingEnabled = false;
  streamPendingEdges = [];
  streamingInitialized = true;
  lastFinalizedKey = null;

  var doc = mxUtils.parseXml(xml);
  streamPendingEdges = streamMergeXmlDelta(streamGraph, streamPendingEdges, doc.documentElement);

  // Treat every non-root cell as new and animate it in.
  var newIds = [];
  var model = streamGraph.getModel();
  for (var id in model.cells)
  {
    if (id !== '0' && id !== '1') newIds.push(id);
  }

  if (newIds.length > 0)
  {
    queueCellAnimation(streamGraph, newIds);
  }
}

/**
 * Wire mouse-drag panning, modifier-wheel zoom, and double-click zoom
 * into the streaming container.
 *
 *   - Drag (left mouse): pan. Touch passes through so the chat scrolls.
 *   - Ctrl/Cmd+wheel: zoom toward cursor. Plain wheel bubbles to parent
 *     so the chat scrolls naturally over the diagram.
 *   - Double-click: toggles between fit-whole and 100% (or 200% if fit
 *     is already at 100%) zoomed under the cursor.
 *
 * All input drives viewTransform (the CSS transform on the SVG).
 * Drag uses immediate=true to bypass the streaming transition; zoom
 * uses immediate=false so it eases like the streaming camera.
 */
function enableViewerInteractivity(graph)
{
  showViewerTools();
  if (customViewerInteractive) return;
  customViewerInteractive = true;
  refreshViewerDiag();
  containerEl.classList.add("custom-viewer");

  var dragging = false, dragMoved = false;
  var sx = 0, sy = 0, stx = 0, sty = 0, sscale = 1;
  var lastClickT = 0, lastClickX = 0, lastClickY = 0;
  // A press only becomes a pan after this much pointer travel.
  // Cancelling the camera animation on the bare pointerdown froze an
  // in-flight fit/zoom ease mid-flight, so a plain click during the
  // Fit ease left the diagram at a half-way scale/offset.
  var DRAG_START_THRESHOLD_PX = 4;

  containerEl.addEventListener('pointerdown', function(e)
  {
    // Mouse left-button only. Touch passes through to parent (page
    // scroll); pen and other pointer types are ignored.
    if (e.pointerType !== 'mouse') return;
    if (e.button !== 0) return;
    // The cursor tool selects instead: a click marks, a drag draws a
    // rubberband, and a double-click doesn't zoom
    if (viewerTool === 'select') return;

    // Manual double-click detection — the browser's dblclick event
    // fires unreliably once we call setPointerCapture, and we want
    // each dblclick to immediately re-target the camera (interrupt
    // any animation already in flight).
    var now = (typeof performance !== 'undefined' && performance.now)
      ? performance.now() : Date.now();
    var dt = now - lastClickT;
    var ddx = Math.abs(e.clientX - lastClickX);
    var ddy = Math.abs(e.clientY - lastClickY);

    if (dt < 350 && ddx < 6 && ddy < 6)
    {
      if (dblclickZoomedIn)
      {
        customFitView();
        dblclickZoomedIn = false;
      }
      else
      {
        // Target scale follows zoomInTargetScale() — fit-to-width for
        // tall/narrow diagrams, 100% (or 200% for tiny ones) otherwise.
        // Anchor at the cursor so the dblclicked spot stays put.
        var rectD = containerEl.getBoundingClientRect();
        var pxD = e.clientX - rectD.left;
        var pyD = e.clientY - rectD.top;
        customZoomToScaleAt(pxD, pyD, zoomInTargetScale());
        dblclickZoomedIn = true;
      }
      updateZoomFitButtonUi();
      lastClickT = 0;
      return; // suppress drag start for the second click
    }

    lastClickT = now;
    lastClickX = e.clientX;
    lastClickY = e.clientY;

    dragging = true;
    dragMoved = false;
    sx = e.clientX; sy = e.clientY;
    // Camera sampling + animation cancel happen at the drag threshold
    // in pointermove, so a press that never moves (a click) leaves an
    // in-flight fit/zoom ease undisturbed.
    containerEl.classList.add('dragging');
    try { containerEl.setPointerCapture(e.pointerId); } catch(_) {}
  });

  containerEl.addEventListener('pointermove', function(e)
  {
    if (!dragging) return;
    if (!dragMoved)
    {
      if (Math.abs(e.clientX - sx) < DRAG_START_THRESHOLD_PX &&
          Math.abs(e.clientY - sy) < DRAG_START_THRESHOLD_PX)
      {
        return;
      }
      // Threshold crossed: this is a pan. Stop any camera animation
      // and anchor the drag at the VISUALLY current transform — mid-
      // ease, viewTransform can hold the end of an in-flight CSS
      // transition rather than what the eye sees — then freeze it
      // there so the takeover is jump-free.
      dragMoved = true;
      cancelZoomAnim();
      var vis = readVisibleTransform(viewTransformSvg);
      sscale = (vis != null) ? vis.scale : viewTransform.scale;
      stx    = (vis != null) ? vis.tx    : viewTransform.tx;
      sty    = (vis != null) ? vis.ty    : viewTransform.ty;
      sx = e.clientX; sy = e.clientY;
      applyViewTransform(graph, sscale, stx, sty, true);
      return;
    }
    var dx = (e.clientX - sx) / sscale;
    var dy = (e.clientY - sy) / sscale;
    // Clamp so the diagram can never be dragged entirely off-screen.
    // setPointerCapture keeps delivering pointermove events with coords
    // far outside the window, which would otherwise pan the SVG into
    // oblivion with no way to recover.
    var c = clampPan(sscale, stx + dx, sty + dy);
    applyViewTransform(graph, sscale, c.tx, c.ty, true);
  });

  var endDrag = function(e)
  {
    if (!dragging) return;
    dragging = false;
    containerEl.classList.remove('dragging');
    try { containerEl.releasePointerCapture(e.pointerId); } catch(_) {}
    if (dragMoved)
    {
      dragMoved = false;
      // The pan moved the camera off the fitted view — refresh the fit
      // button so it offers "Fit to view" (state tracks the camera).
      updateZoomFitButtonUi();
    }
  };

  containerEl.addEventListener('pointerup', endDrag);
  containerEl.addEventListener('pointercancel', endDrag);

  // Wheel / pinch zoom. In inline mode, plain wheel falls through so
  // the chat keeps scrolling over the diagram — only modifier-wheel
  // zooms. In fullscreen we own the surface, so any wheel zooms.
  // Pinch on macOS/Windows trackpads emits wheel events with ctrlKey
  // already set, so it works under either branch.
  // exp() handles trackpad (many small deltas) and mouse wheel (few
  // large deltas) per-event, but the SAME multiplier feels sluggish for
  // pinch and right for wheel — pinch fires at 60 Hz with deltaY ~1-30
  // while a wheel click is one ~100 px delta. Split the constant by
  // delta magnitude so pinch feels responsive without making each
  // wheel click zoom too far.
  containerEl.addEventListener('wheel', function(e)
  {
    var fullscreen = currentDisplayMode === 'fullscreen';
    if (!fullscreen && !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    cancelZoomAnim();
    var rect = containerEl.getBoundingClientRect();
    var px = e.clientX - rect.left;
    var py = e.clientY - rect.top;
    var k = Math.abs(e.deltaY) < 50 ? 0.010 : 0.0015;
    customZoomAt(px, py, Math.exp(-e.deltaY * k));
  }, { passive: false });

  // Touch gestures. Mouse stays on the pointer-event handlers above —
  // those ignore non-mouse pointers so all touch input is owned here.
  //   Inline + 1 finger:  passthrough — chat scrolls normally.
  //   Inline + 2 fingers: claim — pinch zoom + pan the diagram.
  //   Fullscreen + 1:     pan.
  //   Fullscreen + 2:     pinch zoom + pan.
  // preventDefault() is only called once a gesture is claimed, so a
  // 1-finger touch in inline mode reaches the parent scroller. Once
  // claimed, every subsequent touchmove keeps preventing default until
  // the last finger lifts — so raising one finger of a two-finger
  // pinch never falls through to a surprise page scroll.
  var touchPan = null;     // { sx, sy, sscale, stx, sty }
  var touchPinch = null;   // { startDist, startMidX, startMidY, startScale, startTx, startTy }
  var touchClaimed = false;

  function touchPointsRel(touchList)
  {
    var rect = containerEl.getBoundingClientRect();
    var arr = [];
    for (var i = 0; i < touchList.length; i++)
    {
      arr.push({
        x: touchList[i].clientX - rect.left,
        y: touchList[i].clientY - rect.top
      });
    }
    return arr;
  }

  function startPinch(touches)
  {
    var pts = touchPointsRel(touches);
    var dx = pts[1].x - pts[0].x;
    var dy = pts[1].y - pts[0].y;
    touchPinch = {
      startDist: Math.max(1, Math.hypot(dx, dy)),
      startMidX: (pts[0].x + pts[1].x) / 2,
      startMidY: (pts[0].y + pts[1].y) / 2,
      startScale: viewTransform.scale,
      startTx: viewTransform.tx,
      startTy: viewTransform.ty
    };
  }

  function startPan(touch)
  {
    touchPan = {
      sx: touch.clientX,
      sy: touch.clientY,
      sscale: viewTransform.scale,
      stx: viewTransform.tx,
      sty: viewTransform.ty
    };
  }

  containerEl.addEventListener('touchstart', function(e)
  {
    var fullscreen = currentDisplayMode === 'fullscreen';

    // Cancel any in-flight rAF camera animation on ANY touchstart,
    // even ones we won't claim. Without this, a still-running anim
    // (e.g. the post-streaming fit-settle or a recent toolbar zoom)
    // keeps painting while the browser claims the gesture for chat
    // scroll — visible as the viewer "panning a short distance" at
    // the start of an inline drag.
    cancelZoomAnim();

    if (e.touches.length >= 2)
    {
      e.preventDefault();
      touchClaimed = true;
      touchPan = null;
      startPinch(e.touches);
    }
    else if (e.touches.length === 1 && fullscreen)
    {
      e.preventDefault();
      touchClaimed = true;
      startPan(e.touches[0]);
    }
  }, { passive: false });

  containerEl.addEventListener('touchmove', function(e)
  {
    if (!touchClaimed) return;
    e.preventDefault();

    if (touchPinch != null && e.touches.length >= 2)
    {
      var pts = touchPointsRel(e.touches);
      var dx = pts[1].x - pts[0].x;
      var dy = pts[1].y - pts[0].y;
      var dist = Math.max(1, Math.hypot(dx, dy));
      var midX = (pts[0].x + pts[1].x) / 2;
      var midY = (pts[0].y + pts[1].y) / 2;

      var newScale = Math.max(0.05, Math.min(4,
        touchPinch.startScale * (dist / touchPinch.startDist)));

      // Keep the model point that was under the start midpoint
      // anchored under the current midpoint — same invariant as
      // customZoomAt, but with a moving anchor.
      var modelX = touchPinch.startMidX / touchPinch.startScale - touchPinch.startTx;
      var modelY = touchPinch.startMidY / touchPinch.startScale - touchPinch.startTy;
      var newTx = midX / newScale - modelX;
      var newTy = midY / newScale - modelY;

      var c = clampPan(newScale, newTx, newTy);
      applyViewTransform(graph, newScale, c.tx, c.ty, true);
      markUserZoomed();
    }
    else if (e.touches.length === 1
             && currentDisplayMode === 'fullscreen')
    {
      // Lazy rebase: if a pinch just ended (touchPan was nulled in
      // endTouch on the 2→1 transition), we capture the baseline
      // HERE using this touchmove's own clientX/Y. iOS reports
      // slightly different clientX/Y for the same finger between
      // a touchend and the next touchmove (event coalescing /
      // retiming), so eagerly capturing in endTouch produces a
      // small offset jump on the first pan frame. Capturing here
      // makes the first frame's ddx/ddy exactly zero by construction.
      if (touchPan == null)
      {
        startPan(e.touches[0]);
        return;
      }
      var t = e.touches[0];
      var ddx = (t.clientX - touchPan.sx) / touchPan.sscale;
      var ddy = (t.clientY - touchPan.sy) / touchPan.sscale;
      var c2 = clampPan(touchPan.sscale,
        touchPan.stx + ddx, touchPan.sty + ddy);
      applyViewTransform(graph, touchPan.sscale, c2.tx, c2.ty, true);
    }
  }, { passive: false });

  function endTouch(e)
  {
    if (e.touches.length === 0)
    {
      touchPan = null;
      touchPinch = null;
      touchClaimed = false;
      // Touch pans (and the eager touchstart animation cancel) can
      // leave the camera off the fitted view — refresh the fit button.
      updateZoomFitButtonUi();
    }
    else if (e.touches.length === 1 && touchPinch != null)
    {
      // Lifted one of two fingers. End the pinch and drop the pan
      // baseline — the next touchmove will lazily rebaseline using
      // its own event coordinates (see touchmove handler), avoiding
      // the iOS touchend↔touchmove clientX/Y skew.
      touchPinch = null;
      touchPan = null;
    }
  }

  containerEl.addEventListener('touchend', endTouch);
  containerEl.addEventListener('touchcancel', endTouch);

  // iOS Safari / WKWebView fires non-standard gesture events alongside
  // touch events when it detects a two-finger gesture. Once WebKit
  // decides the gesture is "page pinch zoom", it fires touchcancel on
  // our touchmoves — the user reports this as "pinch starts and then
  // immediately stops". Preventing the gesture events keeps the touch
  // stream alive so our touch handlers can do the math.
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(function(name)
  {
    containerEl.addEventListener(name, function(e)
    {
      if (currentDisplayMode === 'fullscreen' || touchClaimed)
      {
        e.preventDefault();
      }
    }, { passive: false });
  });
}

/**
 * Zoom toward (px, py) in container coords by factor. The point stays
 * under the cursor across the zoom — same anchor math as draw.io's
 * wheel zoom (screen = scale * (model + translate)).
 *
 * Applied IMMEDIATELY (no CSS transition). Wheel events stream at
 * frame rate, so any per-event easing creates an independent-component
 * curve and overlapping in-flight transitions. Snapping per event lets
 * the natural event cadence carry the smoothness.
 */
function customZoomAt(px, py, factor)
{
  if (streamGraph == null) return;

  var s = viewTransform.scale;
  var newScale = Math.max(0.05, Math.min(4, s * factor));
  var gx = px / s - viewTransform.tx;
  var gy = py / s - viewTransform.ty;

  applyViewTransform(streamGraph, newScale,
    px / newScale - gx,
    py / newScale - gy,
    true);
  markUserZoomed();
}

// Flip the zoom-fit toggle to "fit" state. Called by every zoom path
// EXCEPT the fit path itself, so any manual zoom (wheel, pinch,
// toolbar +/-, dblclick zoom-in) leaves the button offering "Fit to
// view" as the natural next action. Guarded so wheel-rate updates
// don't churn the DOM.
function markUserZoomed()
{
  if (dblclickZoomedIn) return;
  dblclickZoomedIn = true;
  updateZoomFitButtonUi();
}

/**
 * Toolbar +/- buttons: zoom toward the container center, animated via
 * the rAF helper so the path stays clean even at large step factors.
 */
function customZoomBy(factor)
{
  if (streamGraph == null) return;
  var rect = containerEl.getBoundingClientRect();
  var px = rect.width / 2;
  var py = rect.height / 2;
  customZoomToScaleAt(px, py, viewTransform.scale * factor);
}

/**
 * Animate the camera from the current (scale, tx, ty) to a target
 * state, pinning the AFFINE FIXED POINT throughout — the model point
 * that maps to the same screen position in both states. This is the
 * mathematically clean zoom path: a linear scale interpolation with
 * tx/ty derived per frame from the anchor invariant.
 *
 * Why not CSS transition: CSS interpolates scale and translate
 * independently, but holding any anchor fixed requires
 * tx(t) = px/s(t) - anchorM, which is non-linear in s. The endpoints
 * land correctly but the path curves. Driving in rAF lets us derive
 * tx/ty from s every frame.
 */
var zoomAnimRaf = null;

function cancelZoomAnim()
{
  if (zoomAnimRaf != null)
  {
    cancelAnimationFrame(zoomAnimRaf);
    zoomAnimRaf = null;
  }
}

// Easing curves for animateCameraTo. Default is ease-out cubic
// (snappy launch, gentle landing) for click/zoom interactions.
// Pass easeInOutCubic for fit / settle animations where both ends
// should feel calm.
function easeOutCubic(t)
{
  return 1 - Math.pow(1 - t, 3);
}

function easeInOutCubic(t)
{
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * Sample the SVG's currently-visible scale/translate from the computed
 * transform matrix. Works mid-CSS-transition — that's the point: the
 * value reflects where the eye is right now, not the END of the in-
 * flight transition that viewTransform.scale/tx/ty hold.
 *
 * Returns null if the SVG is missing, the transform isn't a simple
 * uniform scale + translate, or parsing fails.
 */
function readVisibleTransform(svg)
{
  if (svg == null || typeof window === 'undefined' ||
      typeof window.getComputedStyle !== 'function') return null;
  var t;
  try { t = window.getComputedStyle(svg).transform; } catch (_) { return null; }
  if (!t || t === 'none') return null;
  var m = t.match(/matrix\\(\\s*([^,]+),\\s*([^,]+),\\s*([^,]+),\\s*([^,]+),\\s*([^,]+),\\s*([^,]+)\\s*\\)/);
  if (!m) return null;
  var a = parseFloat(m[1]);
  var b = parseFloat(m[2]);
  var c = parseFloat(m[3]);
  var d = parseFloat(m[4]);
  var e = parseFloat(m[5]);
  var f = parseFloat(m[6]);
  // We only ever set scale(s) translate(tx, ty), which yields
  // matrix(s, 0, 0, s, s*tx, s*ty). Bail on anything else.
  if (Math.abs(b) > 0.001 || Math.abs(c) > 0.001) return null;
  if (Math.abs(a - d) > 0.001) return null;
  if (a === 0) return null;
  return { scale: a, tx: e / a, ty: f / a };
}

function animateCameraTo(toS, toTx, toTy, dur, easing)
{
  if (streamGraph == null) return;
  cancelZoomAnim();

  // Bind the SVG ref (and re-assert transform-origin) before sampling.
  // applyViewTransform normally does this, but we need it now so we
  // can sample + lock the visible position BEFORE any rAF fires.
  var svg = viewTransformSvg;
  if (svg == null || !svg.isConnected)
  {
    svg = streamGraph.container ? streamGraph.container.querySelector('svg') : null;
    viewTransformSvg = svg;
    if (svg != null) svg.style.transformOrigin = '0 0';
  }

  // Lock in the visually-current transform before we set transition:
  // none in the rAF step. Without this, the next applyViewTransform
  // (immediate=true) snaps the SVG from its mid-transition interpolated
  // position to the END of the in-flight CSS transition (the value
  // viewTransform holds), then animates from there — a visible jolt
  // at the join from streaming-follow to fit. We force a sync reflow
  // after the cancel so the browser commits the transition:none to the
  // compositor before the rAF loop starts mutating transforms — without
  // this, the in-flight composited interpolation can paint for one or
  // two frames *alongside* the JS-driven transforms, which composes the
  // CSS-curved path with the rAF-straight path and shows as curving.
  var visible = readVisibleTransform(svg);
  if (svg != null && visible != null &&
      (Math.abs(visible.scale - viewTransform.scale) > 0.003 ||
       Math.abs(visible.tx - viewTransform.tx) * visible.scale > 1.5 ||
       Math.abs(visible.ty - viewTransform.ty) * visible.scale > 1.5))
  {
    svg.style.transition = 'none';
    svg.style.transform =
      'scale(' + visible.scale + ') ' +
      'translate(' + visible.tx + 'px, ' + visible.ty + 'px)';
    viewTransform.scale = visible.scale;
    viewTransform.tx = visible.tx;
    viewTransform.ty = visible.ty;
    // Force commit. Reading offsetWidth flushes pending style changes
    // synchronously, so the compositor sees transition:none + the
    // visible-locked transform on its next composite — not the
    // tail end of the cancelled CSS interpolation.
    void svg.offsetWidth;
  }

  var fromS = viewTransform.scale;
  var fromTx = viewTransform.tx;
  var fromTy = viewTransform.ty;

  // No-op when already there (≈1 px tolerance at current scale).
  var maxS = Math.max(fromS, toS);
  if (Math.abs(toS - fromS) < 0.003 &&
      Math.abs(toTx - fromTx) * maxS < 1.5 &&
      Math.abs(toTy - fromTy) * maxS < 1.5)
  {
    return;
  }

  dur = Math.max(50, dur || 320);
  var ease = easing || easeOutCubic;
  var t0 = (typeof performance !== 'undefined' && performance.now)
    ? performance.now() : Date.now();

  var ds = fromS - toS;

  // Pure pan: no fixed point exists. Linearly interpolate tx/ty —
  // there's no curve concern when scale is constant.
  if (Math.abs(ds) < 0.0001)
  {
    var stepPan = function(now)
    {
      zoomAnimRaf = null;
      var t = Math.min(1, (now - t0) / dur);
      var k = ease(t);
      var tx = fromTx + (toTx - fromTx) * k;
      var ty = fromTy + (toTy - fromTy) * k;
      applyViewTransform(streamGraph, fromS, tx, ty, true);
      if (t < 1)
      {
        zoomAnimRaf = requestAnimationFrame(stepPan);
        return;
      }
      // Landed — refresh the fit button (its state tracks the camera).
      updateZoomFitButtonUi();
    };
    zoomAnimRaf = requestAnimationFrame(stepPan);
    return;
  }

  // Affine fixed point: solve s_from*(M+tx_from) = s_to*(M+tx_to).
  var anchorMx = (toS * toTx - fromS * fromTx) / ds;
  var anchorMy = (toS * toTy - fromS * fromTy) / ds;
  // Screen position of that point — invariant in both end-states.
  var anchorPx = fromS * (anchorMx + fromTx);
  var anchorPy = fromS * (anchorMy + fromTy);

  var step = function(now)
  {
    zoomAnimRaf = null;
    var t = Math.min(1, (now - t0) / dur);
    var k = ease(t);
    var s = fromS + (toS - fromS) * k;
    var tx = anchorPx / s - anchorMx;
    var ty = anchorPy / s - anchorMy;
    applyViewTransform(streamGraph, s, tx, ty, true);
    if (t < 1)
    {
      zoomAnimRaf = requestAnimationFrame(step);
      return;
    }
    // Landed — refresh the fit button (its state tracks the camera).
    updateZoomFitButtonUi();
  };

  zoomAnimRaf = requestAnimationFrame(step);
}

/**
 * Zoom to an absolute scale (e.g. 1.0 for 100 %), keeping (px, py)
 * pinned under the cursor. Used by the dblclick toggle and zoom-button
 * paths. Anchor at the cursor naturally becomes the affine fixed point.
 */
function customZoomToScaleAt(px, py, targetScale)
{
  if (streamGraph == null) return;
  var fromS = viewTransform.scale;
  var anchorMx = px / fromS - viewTransform.tx;
  var anchorMy = py / fromS - viewTransform.ty;
  var toS = Math.max(0.05, Math.min(4, targetScale));
  if (Math.abs(toS - fromS) < 0.001) return;
  var toTx = px / toS - anchorMx;
  var toTy = py / toS - anchorMy;
  // Same PAN_KEEP_MARGIN clamp as drag-pan so a dblclick near the edge
  // can't push the bbox so far off-screen there's no recovery.
  var c = clampPan(toS, toTx, toTy);
  animateCameraTo(toS, c.tx, c.ty, 320);
  markUserZoomed();
}

/**
 * Resize the streaming container to fit the diagram's natural-fit
 * height (without animating the camera). Mirrors the resize logic
 * inside streamFollowNewCells but doesn't touch the SVG transform.
 * Used by the finalize camera-settle so we can animate the camera
 * from the leading-edge view to fit-whole instead of snap-then-ease.
 */
function resizeContainerToFit()
{
  if (streamGraph == null) return;
  var bbox = computeWholeBBox(streamGraph.getModel());
  if (bbox == null) return;
  var cw = containerEl.clientWidth;
  if (cw <= 0) return;
  var wholeW = Math.max(bbox.maxX - bbox.minX, 1);
  var wholeH = Math.max(bbox.maxY - bbox.minY, 1);
  var maxH = maxViewportHeight();
  var availW0 = Math.max(cw - STREAM_VIEWPORT_PADDING * 2, 1);
  var widthFitScale = Math.min(availW0 / wholeW, 1);
  var naturalH = Math.ceil(wholeH * widthFitScale +
                           STREAM_VIEWPORT_PADDING * 2 +
                           STREAM_BOTTOM_GUTTER);
  var desiredH;
  if (currentDisplayMode === 'fullscreen')
  {
    desiredH = maxH;
  }
  else
  {
    desiredH = Math.max(STREAM_VIEWPORT_MIN_HEIGHT,
                        Math.min(naturalH, maxH));
  }
  if (Math.abs(containerEl.clientHeight - desiredH) > 1)
  {
    containerEl.style.height = desiredH + 'px';
    notifySize('container-resize');
  }
}

/**
 * The part of the card the user sees: the last report of an
 * IntersectionObserver on the container, { top, bottom, left, right } in
 * px from the top left of its border box with the box's size then, or
 * null before the first report and while none of it shows. With the
 * implicit root the report is clipped by every frame and scrolling
 * element around the card, also across origins. Inline, the host's chat
 * scrolls the card, and Claude.ai leaves the chat at its end after
 * fullscreen, so the top of a tall card is above what the chat shows:
 * Fit and 1:1 placed the diagram in the whole card, with its title and
 * first shapes out of sight and the visible part empty at the bottom.
 */
var containerSeen = null;
var containerSeenTimer = null;

// Thresholds every half percent, so a report comes every few px of
// scrolling (4 px on an 800 px card)
var CONTAINER_SEEN_STEPS = 200;

// A visible part smaller than this is too small to fit into: Fit and
// 1:1 use the whole card then, as before
var VISIBLE_AREA_MIN = 160;

// The observer, and what waits for its next report (withVisibleContainerArea)
var containerSeenObserver = null;
var containerSeenWaiting = [];
var containerSeenAskedAt = 0;
var containerSeenWaitTimer = null;

// How long Fit and 1:1 wait for that report before they use the whole card
var CONTAINER_SEEN_WAIT_MS = 200;

function watchContainerVisibility()
{
  if (typeof IntersectionObserver !== 'function') return;

  var thresholds = [];

  for (var i = 0; i <= CONTAINER_SEEN_STEPS; i++)
  {
    thresholds.push(i / CONTAINER_SEEN_STEPS);
  }

  try
  {
    var observer = new IntersectionObserver(function(entries)
    {
      var e = entries[entries.length - 1];
      var b = e.boundingClientRect;
      var r = e.intersectionRect;

      containerSeen = (e.isIntersecting) ? { top: r.top - b.top, bottom: r.bottom - b.top,
        left: r.left - b.left, right: r.right - b.left, w: b.width, h: b.height } : null;

      if (containerSeenWaitTimer != null && e.time >= containerSeenAskedAt)
      {
        runContainerSeenWaiting(true);
      }

      // The fit button says "Fit to view" again once the fitted part
      // scrolls; at most every 100 ms while it does
      if (containerSeenTimer == null)
      {
        containerSeenTimer = setTimeout(function()
        {
          containerSeenTimer = null;
          updateZoomFitButtonUi();
        }, 100);
      }
    }, { threshold: thresholds });

    observer.observe(containerEl);
    containerSeenObserver = observer;

    // Reports come only when the visible share crosses a threshold, so a
    // card that changes size is observed anew for a fresh first report
    if (typeof ResizeObserver === 'function')
    {
      new ResizeObserver(function()
      {
        observer.unobserve(containerEl);
        observer.observe(containerEl);
      }).observe(containerEl);
    }
  }
  catch (e)
  {
    console.log('[fit] no visibility observer: ' + e.message);
  }
}

watchContainerVisibility();

/**
 * Calls fn with the part of the card the user sees now, as
 * visibleContainerArea gives it, for Fit and 1:1. A report comes only when
 * the visible share crosses a threshold: while a card taller than the
 * chat's view scrolls with both of its edges out of view, the share stays
 * the same and the last report goes stale, and Fit put the diagram in a
 * part the user had scrolled away from. Observing the card anew brings a
 * report of the moment with the next frame. Without one in time (a frame
 * the host doesn't paint), fn gets null: the whole card, as before.
 */
function withVisibleContainerArea(fn)
{
  if (containerSeenObserver == null)
  {
    fn(visibleContainerArea());
    return;
  }

  containerSeenWaiting.push(fn);

  if (containerSeenWaitTimer == null)
  {
    containerSeenAskedAt = performance.now();
    containerSeenWaitTimer = setTimeout(function()
    {
      console.log('[fit] no report of the visible part in time, the whole card');
      runContainerSeenWaiting(false);
    }, CONTAINER_SEEN_WAIT_MS);

    try
    {
      containerSeenObserver.unobserve(containerEl);
      containerSeenObserver.observe(containerEl);
    }
    catch (e)
    {
      runContainerSeenWaiting(false);
    }
  }
}

// fresh: a report came after the request; otherwise the whole card
function runContainerSeenWaiting(fresh)
{
  if (containerSeenWaitTimer != null)
  {
    clearTimeout(containerSeenWaitTimer);
    containerSeenWaitTimer = null;
  }

  var waiting = containerSeenWaiting;
  var area = (fresh) ? visibleContainerArea() : null;

  containerSeenWaiting = [];

  for (var i = 0; i < waiting.length; i++)
  {
    try
    {
      waiting[i](area);
    }
    catch (e)
    {
      console.log('[fit] ' + e.message);
    }
  }
}

/**
 * The part of the container the user sees, { x, y, w, h } in px of its
 * padding box (the camera's frame), for Fit and 1:1. Null when all of it
 * shows, when there is no report for its current size, and when the part
 * is too small to fit into: the whole container then.
 */
function visibleContainerArea()
{
  var seen = containerSeen;
  var cw = containerEl.clientWidth;
  var ch = containerEl.clientHeight;

  if (seen == null || cw <= 0 || ch <= 0 ||
      Math.abs(seen.w - containerEl.offsetWidth) > 1 ||
      Math.abs(seen.h - containerEl.offsetHeight) > 1)
  {
    return null;
  }

  var top = Math.max(0, seen.top - containerEl.clientTop);
  var bottom = Math.min(ch, seen.bottom - containerEl.clientTop);
  var left = Math.max(0, seen.left - containerEl.clientLeft);
  var right = Math.min(cw, seen.right - containerEl.clientLeft);

  if ((top < 1 && bottom > ch - 1 && left < 1 && right > cw - 1) ||
      bottom - top < Math.min(ch, VISIBLE_AREA_MIN) ||
      right - left < Math.min(cw, VISIBLE_AREA_MIN))
  {
    return null;
  }

  return { x: left, y: top, w: right - left, h: bottom - top };
}

/**
 * Compute the (scale, tx, ty) that fits the whole diagram centered in
 * the current container, or in the part of it given as area ({ x, y,
 * w, h } in container px, from visibleContainerArea). Mirrors the math
 * in streamFollowNewCells for the empty-recent-queue case.
 */
function computeFitWholeTransform(area)
{
  if (streamGraph == null) return null;
  var bbox = computeWholeBBox(streamGraph.getModel());
  if (bbox == null) return null;
  var cw = containerEl.clientWidth;
  var ch = containerEl.clientHeight;
  if (cw <= 0 || ch <= 0) return null;
  if (area == null) area = { x: 0, y: 0, w: cw, h: ch };
  var wholeW = Math.max(bbox.maxX - bbox.minX, 1);
  var wholeH = Math.max(bbox.maxY - bbox.minY, 1);
  var availW = Math.max(area.w - STREAM_VIEWPORT_PADDING * 2, 1);
  var availH = Math.max(area.h - STREAM_VIEWPORT_PADDING * 2 -
                        STREAM_BOTTOM_GUTTER, 1);
  var s = Math.min(availW / wholeW, availH / wholeH, 1);
  s = Math.max(s, STREAM_MIN_SCALE);
  var cx = (bbox.minX + bbox.maxX) / 2;
  var cy = (bbox.minY + bbox.maxY) / 2;
  var tx = (area.x + area.w / 2) / s - cx;
  var ty = (area.y + area.h / 2) / s - cy - (STREAM_BOTTOM_GUTTER / 2) / s;
  return { s: s, tx: tx, ty: ty };
}

/**
 * The view a diagram settles at after drawing, a layout pass or Expand:
 * fit-whole, except inline when fitting a tall diagram whole would
 * shrink it below STREAM_READABLE_MIN_SCALE. Then the top of the diagram
 * shows at that scale (never wider than the frame), centered, and the
 * user drags down or presses Fit for the whole. A diagram limited by its
 * width gains nothing from this and keeps fit-whole, and so does every
 * diagram in fullscreen. The Fit button always fits whole.
 */
function computeDefaultViewTransform()
{
  var fit = computeFitWholeTransform();

  if (fit == null || currentDisplayMode === 'fullscreen' ||
      fit.s >= STREAM_READABLE_MIN_SCALE)
  {
    return fit;
  }

  var s = Math.min(fitToWidthScale(), STREAM_READABLE_MIN_SCALE);

  if (s <= fit.s * 1.05)
  {
    return fit;
  }

  console.log('[inline-height] top view at scale ' + s.toFixed(2) +
              ' (fit-whole ' + fit.s.toFixed(2) + ')');

  return computeTopAnchoredTransform(s);
}

/**
 * Eases the camera to computeDefaultViewTransform: like customFitView,
 * but a tall diagram stays readable instead of shrinking to fit whole.
 */
function defaultFitView()
{
  if (streamGraph == null) return;
  recentVertexQueue = [];
  lastBatchSize = 0;
  dblclickZoomedIn = false;
  var t = computeDefaultViewTransform();

  if (t != null)
  {
    animateCameraTo(t.s, t.tx, t.ty, 380);
  }

  updateZoomFitButtonUi();
}

/**
 * True when the live camera already shows the fit-whole view (same
 * ~1 px / 0.3% tolerance as animateCameraTo's no-op check), in the part
 * of the container the user sees, as the Fit button places it. A null
 * fit target (no graph, hidden container) counts as fitted. Lets the fit
 * button track the CAMERA rather than just the zoom toggle — a mouse
 * pan, an interrupted ease or a scroll of the chat must flip it back to
 * "Fit to view". area: the part of the container the user sees, when the
 * caller has it (withVisibleContainerArea); the last report otherwise.
 */
function cameraAtFitWhole(area)
{
  var t = computeFitWholeTransform((area !== undefined) ? area : visibleContainerArea());
  if (t == null) return true;
  var s = Math.max(viewTransform.scale, t.s);
  return Math.abs(viewTransform.scale - t.s) < 0.003 &&
         Math.abs(viewTransform.tx - t.tx) * s < 1.5 &&
         Math.abs(viewTransform.ty - t.ty) * s < 1.5;
}

/**
 * Compute the scale that fit-whole would settle at, given the current
 * container size and model bbox. Used by the dblclick toggle to decide
 * whether 100 % or 200 % is the meaningful "zoomed-in" target.
 */
function fitWholeScale()
{
  if (streamGraph == null) return 1;
  var bbox = computeWholeBBox(streamGraph.getModel());
  if (bbox == null) return 1;
  var cw = containerEl.clientWidth;
  var ch = containerEl.clientHeight;
  if (cw <= 0 || ch <= 0) return 1;
  var uw = Math.max(bbox.maxX - bbox.minX, 1);
  var uh = Math.max(bbox.maxY - bbox.minY, 1);
  var availW = Math.max(cw - STREAM_VIEWPORT_PADDING * 2, 1);
  var availH = Math.max(ch - STREAM_VIEWPORT_PADDING * 2, 1);
  return Math.min(availW / uw, availH / uh, 1);
}

/**
 * Width-only fit scale — what scale would make the diagram exactly
 * fit the container width (capped at 1). Used by the zoom-in toggle
 * to prefer a comfortable full-width view over a cropped 100% for
 * tall/narrow diagrams.
 */
function fitToWidthScale()
{
  if (streamGraph == null) return 1;
  var bbox = computeWholeBBox(streamGraph.getModel());
  if (bbox == null) return 1;
  var cw = containerEl.clientWidth;
  if (cw <= 0) return 1;
  var uw = Math.max(bbox.maxX - bbox.minX, 1);
  var availW = Math.max(cw - STREAM_VIEWPORT_PADDING * 2, 1);
  return Math.min(availW / uw, 1);
}

/**
 * Target scale for the "zoom in from fit" toggle (toolbar button and
 * dblclick when not zoomed in). Always 120% so the toggle is a
 * meaningful close-up read; if fit-whole is already at or past 120%
 * (tiny diagrams), bump to 200% so the toggle isn't a visual no-op.
 */
function zoomInTargetScale()
{
  var fitW = fitWholeScale();
  if (fitW >= 1.2) return 2.0;
  return 1.2;
}

/**
 * Compute (s, tx, ty) that places the diagram at targetScale,
 * horizontally centered, with the top of the bbox anchored to the
 * top of the container (with STREAM_VIEWPORT_PADDING), or of the part
 * of it given as area ({ x, y, w, h }, from visibleContainerArea).
 * Used by the toolbar zoom-in button so tall diagrams reveal their top
 * first instead of jumping to the middle.
 */
function computeTopAnchoredTransform(targetScale, area)
{
  if (streamGraph == null) return null;
  var bbox = computeWholeBBox(streamGraph.getModel());
  if (bbox == null) return null;
  var cw = containerEl.clientWidth;
  if (cw <= 0) return null;
  if (area == null) area = { x: 0, y: 0, w: cw };
  var s = Math.max(STREAM_MIN_SCALE, Math.min(4, targetScale));
  var midX = (bbox.minX + bbox.maxX) / 2;
  var tx = (area.x + area.w / 2) / s - midX;
  var ty = (area.y + STREAM_VIEWPORT_PADDING) / s - bbox.minY;
  return { s: s, tx: tx, ty: ty };
}

/**
 * Toolbar Fit button: ease the camera to fit-whole. Clearing
 * recentVertexQueue makes the focus bbox fall back to the whole
 * diagram so the same code path produces a fit-whole target.
 */
// --- Layout button: toggles between as-authored and one alternative ---
//
// The toolbar layout button has two states for any given diagram:
// "none" (as-authored — cells stay at the streamed XML or mermaid
// layout positions) and one of "horizontal" / "vertical" (ELK +
// mxMorphing, with a parallel camera animation to fit the new bbox).
// Which alternative is offered is decided per-diagram in
// finalizeStreamingView — horizontal when the diagram was originally
// requested horizontal (postLayout=horizontalFlow or a mermaid
// flowchart with LR/RL orientation), vertical otherwise.
//
// Original geometries are captured ONCE at finalize so we can restore
// them when the user toggles back to "none". Without this we'd lose
// the original layout permanently after the first ELK pass.
var originalCellGeometries = null;
// Edge styles are mutated by the layered ELK pass (the ElkLayout facade
// rewrites curved=1 → rounded=1 and upgrades to orthogonalEdgeStyle).
// Restoring geometries
// alone leaves edges drawn as right-angles when toggling back to "as
// authored", so we capture styles too.
var originalCellStyles = null;
var currentLayoutState = 'none'; // 'none' | 'horizontal' | 'vertical'
var layoutAlternativeState = 'vertical'; // 'horizontal' | 'vertical' for the current diagram

var LAYOUT_LABELS = {
  'none': 'as authored',
  'horizontal': 'horizontal flow',
  'vertical': 'vertical flow'
};

function captureOriginalCellGeometries(graph)
{
  if (originalCellGeometries != null) return;
  originalCellGeometries = {};
  originalCellStyles = {};
  var model = graph.getModel();
  for (var id in model.cells)
  {
    if (id === '0' || id === '1') continue;
    var cell = model.cells[id];
    if (cell == null) continue;
    if (cell.geometry != null)
    {
      originalCellGeometries[id] = cell.geometry.clone();
    }
    // Store style as-is (string). null is a valid value too.
    originalCellStyles[id] = cell.style;
  }
}

function restoreOriginalGeometriesToModel(model)
{
  if (originalCellGeometries == null) return false;
  var any = false;
  for (var id in originalCellGeometries)
  {
    var cell = model.getCell(id);
    if (cell == null) continue;
    model.setGeometry(cell, originalCellGeometries[id].clone());
    // Restore style if it differs (the layered ELK pass may have
    // mutated edge styles).
    if (originalCellStyles != null)
    {
      var origStyle = originalCellStyles[id];
      if (cell.style !== origStyle)
      {
        model.setStyle(cell, origStyle);
      }
    }
    any = true;
  }
  return any;
}

function updateLayoutButtonUi()
{
  var iconNone = document.getElementById('layout-icon-none');
  var iconH = document.getElementById('layout-icon-horizontal');
  var iconV = document.getElementById('layout-icon-vertical');
  if (iconNone) iconNone.style.display = (currentLayoutState === 'none') ? '' : 'none';
  if (iconH)    iconH.style.display    = (currentLayoutState === 'horizontal') ? '' : 'none';
  if (iconV)    iconV.style.display    = (currentLayoutState === 'vertical') ? '' : 'none';
  var next = (currentLayoutState === 'none') ? layoutAlternativeState : 'none';
  layoutBtn.setAttribute('title',
    'Layout: ' + LAYOUT_LABELS[currentLayoutState] +
    ' (click for ' + LAYOUT_LABELS[next] + ')');
  layoutBtn.setAttribute('aria-label',
    'Layout: ' + LAYOUT_LABELS[currentLayoutState]);
}

function applyLayoutChange(targetState)
{
  if (streamGraph == null) return;
  if (targetState === currentLayoutState) return;

  // The chip follows what is shown: hidden until the new layout is checked
  hideFixLayoutChip();

  if (targetState === 'none')
  {
    if (originalCellGeometries == null) return;
    var model = streamGraph.getModel();
    model.beginUpdate();
    var committed = false;
    try
    {
      committed = restoreOriginalGeometriesToModel(model);
    }
    catch (e) { committed = false; }

    if (!committed)
    {
      model.endUpdate();
      return;
    }

    currentLayoutState = 'none';
    updateLayoutButtonUi();

    try
    {
      var morph = new mxMorphing(streamGraph, 12, 1.5, 30);
      morph.addListener(mxEvent.DONE, function()
      {
        model.endUpdate();
        try { streamGraph.sizeDidChange(); } catch (_) {}
        // Re-hide and fade edges back in. The streaming-style
        // topological pen-draw feels too slow here, so we just fade
        // every edge in together once the vertex morph is done.
        hideAllEdgesForMorph(streamGraph);
        requestAnimationFrame(function()
        {
          fadeInAllEdgesAfterMorph(streamGraph);
        });
        notifySize('layout-change');
        try { containerEl.classList.remove('morph-active'); } catch (_) {}
        try
        {
          var newXml = serializeGraphXml(streamGraph);
          if (newXml != null)
          {
            commitDiagramXml(newXml);
          }
        }
        catch (_) {}
      });

      // Parallel camera anim — same pattern as the postLayout finalize.
      recentVertexQueue = [];
      lastBatchSize = 0;
      dblclickZoomedIn = false;
      updateZoomFitButtonUi();
      resizeContainerToFit();
      var t = computeDefaultViewTransform();
      if (t != null)
      {
        animateCameraTo(t.s, t.tx, t.ty, 360, easeInOutCubic);
      }

      // Hide edges before morph so vertices animate cleanly.
      hideAllEdgesForMorph(streamGraph);
      // Relax overflow on the SVG + mxgraph wrappers so cells passing
      // through positions outside the OLD bbox aren't clipped before
      // sizeDidChange/camera fit catches up.
      try { containerEl.classList.add('morph-active'); } catch (_) {}
      morph.startAnimation();
    }
    catch (e)
    {
      model.endUpdate();
      try { streamGraph.sizeDidChange(); } catch (_) {}
      try { containerEl.classList.remove('morph-active'); } catch (_) {}
    }
    return;
  }

  // 'horizontal' or 'vertical' — run ELK with mxMorphing.
  var algorithm = (targetState === 'vertical') ? 'verticalFlow' : 'horizontalFlow';
  var prevState = currentLayoutState;
  currentLayoutState = targetState;
  updateLayoutButtonUi();

  try
  {
    applyPostLayout(streamGraph, algorithm,
      function(applied)
      {
        if (!applied)
        {
          // Revert UI state when ELK fails.
          currentLayoutState = prevState;
          updateLayoutButtonUi();
          // Nothing changed: the chip shows the check of the old layout again
          updateFixLayoutChip(safeLayoutCheck(streamGraph));
          return;
        }
        try
        {
          var newXml = serializeGraphXml(streamGraph);
          if (newXml != null)
          {
            commitDiagramXml(newXml);
          }
        }
        catch (_) {}
      },
      function()
      {
        // onMorphStart: parallel camera anim.
        recentVertexQueue = [];
        lastBatchSize = 0;
        dblclickZoomedIn = false;
        updateZoomFitButtonUi();
        resizeContainerToFit();
        var t = computeDefaultViewTransform();
        if (t != null)
        {
          animateCameraTo(t.s, t.tx, t.ty, 360, easeInOutCubic);
        }
      },
      undefined /* awaitBeforeMorph */,
      true /* fadeEdges — button-driven re-layout uses fast fade */);
  }
  catch (e)
  {
    currentLayoutState = prevState;
    updateLayoutButtonUi();
  }
}

// Sync the zoom/fit toolbar button's icon + title with the view state:
// "Fit to view" whenever the user zoomed in (dblclickZoomedIn) OR the
// camera sits anywhere off the fit-whole view (pan, interrupted ease);
// "Zoom in from the top" (1:1) only when the diagram is actually fitted:
// not "Zoom in", which is the + button's and does something else.
function updateZoomFitButtonUi()
{
  var iconZoomIn = document.getElementById('zoom-fit-icon-zoomin');
  var iconFit = document.getElementById('zoom-fit-icon-fit');
  var btn = document.getElementById('zoom-fit-btn');
  if (btn == null) return;
  if (dblclickZoomedIn || !cameraAtFitWhole())
  {
    if (iconZoomIn) iconZoomIn.style.display = 'none';
    if (iconFit) iconFit.style.display = '';
    btn.setAttribute('title', 'Fit to view');
    btn.setAttribute('aria-label', 'Fit to view');
  }
  else
  {
    if (iconZoomIn) iconZoomIn.style.display = '';
    if (iconFit) iconFit.style.display = 'none';
    btn.setAttribute('title', 'Zoom in from the top');
    btn.setAttribute('aria-label', 'Zoom in from the top');
  }

  updateMoreBelowCue();
}

// Fades the bottom edge of the inline card while the diagram continues
// below the visible area, as it does in the readable top view of a tall
// diagram (computeDefaultViewTransform). Runs with updateZoomFitButtonUi,
// i.e. when a camera ease lands and after every drag, pinch or zoom.
function updateMoreBelowCue()
{
  if (containerEl == null) return;
  var more = false;

  if (streamGraph != null && currentDisplayMode !== 'fullscreen')
  {
    var bbox = computeWholeBBox(streamGraph.getModel());
    var ch = containerEl.clientHeight;

    if (bbox != null && ch > 0)
    {
      // Screen y of a model y: scale * (y + ty), see applyViewTransform.
      var bottom = viewTransform.scale * (bbox.maxY + viewTransform.ty);
      more = bottom > ch - STREAM_BOTTOM_GUTTER / 2;
    }
  }

  containerEl.classList.toggle('more-below', more);
}

// area: the part of the container the user sees, from
// withVisibleContainerArea; without it, asked for here
function customFitView(area)
{
  if (streamGraph == null) return;
  recentVertexQueue = [];
  lastBatchSize = 0;
  // Any fit-to-whole resets the dblclick toggle so the next double
  // click zooms IN regardless of who just fitted (Fit button, dblclick
  // zoom-out, or display-mode change).
  dblclickZoomedIn = false;
  updateZoomFitButtonUi();

  if (area === undefined)
  {
    withVisibleContainerArea(fitViewInto);
  }
  else
  {
    fitViewInto(area);
  }
}

function fitViewInto(area)
{
  if (streamGraph == null) return;
  // Animate to fit-whole via the affine-fixed-point rAF helper so the
  // path is a clean zoom (no CSS-decomposition curve). Bypasses
  // streamFollowNewCells, which uses a CSS transition. Fits into the
  // part of the card the user sees, which is all of it unless the
  // host's chat has scrolled some of it away.
  var t = computeFitWholeTransform(area);
  if (t != null)
  {
    animateCameraTo(t.s, t.tx, t.ty, 380);
    return;
  }
  // skipResize=true: scale the diagram into the existing container,
  // don't grow/shrink the iframe. Fit means "make everything visible
  // in the space we already have."
  streamFollowNewCells(streamGraph, false, true);
}

// --- Streaming: incremental rendering as the LLM generates XML ---

/**
 * Show the raw mermaid text in the <pre> preview element. Used as the
 * fallback when the parser can't yet make sense of the partial input.
 */
function showMermaidTextPreview(partialMermaid)
{
  loadingEl.style.display = 'none';
  mermaidPreviewEl.style.display = 'block';
  mermaidPreviewEl.textContent = partialMermaid;
  containerEl.style.display = 'none';
  toolbarEl.style.display = 'none';
  closeToolbarMenu();
  toolbarEl.classList.remove('shown');
  mermaidPreviewEl.scrollTop = mermaidPreviewEl.scrollHeight;

  if (app.sendSizeChanged)
  {
    var el = document.documentElement;
    app.sendSizeChanged({ width: Math.ceil(el.scrollWidth), height: Math.ceil(el.scrollHeight) });
  }
}

/**
 * Handle a mermaid partial: heal the text to a parseable prefix, run
 * parseText, stabilize IDs, and merge into the streaming Graph. On
 * any failure (viewer not loaded, parse error, unsupported type), fall
 * back to the raw-text preview as long as we haven't already started
 * rendering a graph for this stream.
 */
function handleMermaidPartial(partialMermaid)
{
  // No layout → no visible animation, and DOM measurement reads 0x0
  // (zero-sized nodes). Skip streaming previews entirely while hidden;
  // the finalize paths gate on whenDocumentLaidOut() and parse the
  // authoritative text with healthy measurement once the host shows
  // the iframe. If the iframe becomes visible mid-stream, the next
  // partial resumes the preview naturally.
  if (!isDocumentLaidOut()) return;

  // Need the viewer + parser before we can render anything
  if (typeof Graph === 'undefined' || typeof mxUtils === 'undefined' ||
      typeof mxMermaidToDrawio === 'undefined' ||
      typeof mxMermaidToDrawio.parseText !== 'function')
  {
    if (!streamingInitialized) showMermaidTextPreview(partialMermaid);
    return;
  }

  streamMode = 'mermaid';
  var healed = healMermaidText(partialMermaid);

  if (healed == null)
  {
    if (!streamingInitialized) showMermaidTextPreview(partialMermaid);
    return;
  }

  // De-dupe: if this healed text is byte-identical to what we last merged,
  // parseText would produce the same XML and the merge would be a no-op.
  if (healed === lastMergedMermaidText) return;

  // Starts loading the diagram's fonts; until they are there, the preview is
  // measured in a fallback font and not reused for the final conversion
  var fontsReady = mermaidFontsReady(healed);
  var xml;

  try
  {
    // Same config and defaults version as convertMermaidToXml
    xml = mxMermaidToDrawio.parseText(healed, null,
      { version: MERMAID_DEFAULTS_VERSION });
  }
  catch (e)
  {
    if (!streamingInitialized) showMermaidTextPreview(partialMermaid);
    return;
  }

  if (xml == null)
  {
    if (!streamingInitialized) showMermaidTextPreview(partialMermaid);
    return;
  }

  xml = stabilizeMermaidIds(xml);

  // Pre-populate the convertMermaidToXml cache so finalize doesn't
  // re-parse this text. The finalize call passes the raw partial text
  // (args.mermaid), which usually equals the last streamed partial. The XML
  // is the conversion of healed, without the text after the last newline, so
  // it stands for partialMermaid only when that rest is blank. A conversion
  // without cells is not kept, so the final one says there is nothing to draw.
  if (/^\\s*$/.test(partialMermaid.substring(healed.length)) &&
      mermaidXmlHasCells(xml))
  {
    rememberMermaidConversion(partialMermaid, xml, fontsReady);
  }

  // Hand off to the same merge pipeline used by XML streaming.
  try
  {
    var xmlDoc = mxUtils.parseXml(xml);
    var xmlNode = xmlDoc.documentElement;

    if (!streamingInitialized)
    {
      // First parseable chunk — switch from text preview to live graph
      streamingInitialized = true;
      lastFinalizedKey = null;
      mermaidEarlyFinalizeFired = false;
      mermaidClassDefFitFired = false;
      mermaidPreviewEl.style.display = 'none';
      containerEl.innerHTML = "";
      containerEl.classList.add("streaming");

      var graphDiv = document.createElement("div");
      graphDiv.style.width = "100%";
      graphDiv.style.height = "100%";
      graphDiv.style.overflow = "hidden";
      containerEl.appendChild(graphDiv);

      loadingEl.style.display = "none";
      containerEl.style.display = "block";

      streamGraph = new Graph(graphDiv);
      streamGraph.setEnabled(false);
      // No-op mxGraph's internal pan: our camera lives in the SVG's
      // CSS transform via applyViewTransform; if any mxGraph handler
      // (panningHandler, autoScroll, etc.) calls panGraph, it would
      // stack a second translate on top of ours and pull the diagram
      // off-screen.
      streamGraph.panGraph = function() {};
      streamGraph.setTooltips(false);
      streamGraph.foldingEnabled = false;
      streamPendingEdges = [];

      var prevIds = getModelCellIds(streamGraph.getModel());
      streamPendingEdges = streamMergeXmlDelta(streamGraph, streamPendingEdges, xmlNode);
      var newIds = findNewCellIds(streamGraph.getModel(), prevIds);

      var topNewIds = filterTopLevelCellIds(streamGraph, newIds);
      // Track only vertices for soft-follow — long edges would defeat
      // the focus by spanning the diagram.
      trackRecentCells(filterVertexCellIds(streamGraph, topNewIds));

      // Only pop-animate top-level cells (parent === '1'). Nested cells
      // (row containers, column cells) appear with their parent so the
      // pop is one unified motion instead of many overlapping scale-ups.
      if (topNewIds.length > 0) queueCellAnimation(streamGraph, topNewIds);

      // streamFollowNewCells sizes the container + soft-follows the
      // leading edge of recent vertices.
      streamFollowNewCells(streamGraph);
    }
    else if (streamGraph != null)
    {
      var prevIds2 = getModelCellIds(streamGraph.getModel());
      streamPendingEdges = streamMergeXmlDelta(streamGraph, streamPendingEdges, xmlNode);
      var newIds2 = findNewCellIds(streamGraph.getModel(), prevIds2);

      // Mermaid re-parses produce stable content-hashed IDs, so a value
      // that changes mid-stream (e.g. a Sankey total accumulating) emits
      // a new cell ID and orphans the old one. Drop those orphans so we
      // don't see a pile-up of stale labels — see issue spotted on a
      // Sankey diagram where "Stromproduktion 71.3", "78.3", "80.8"
      // and "81" were all visible at once during streaming.
      var keepIds = collectCellIdsFromXml(xmlNode);
      removeOrphanCells(streamGraph, keepIds);

      var topNewIds2 = filterTopLevelCellIds(streamGraph, newIds2);
      trackRecentCells(filterVertexCellIds(streamGraph, topNewIds2));
      if (topNewIds2.length > 0) queueCellAnimation(streamGraph, topNewIds2);

      if (pendingAnimCellIds.length > 0 && animDebounceTimer == null)
      {
        queueCellAnimation(streamGraph, []);
      }

      streamFollowNewCells(streamGraph);
    }

    // classDef typically appears near the end of a Mermaid source and
    // restyles existing cells (no new geometry) — so the recent-vertex
    // follow keeps the camera focused on the last node added before the
    // classDef block, hiding the bulk of what's now being styled. Trigger
    // a one-time eased fit-whole the first time classDef shows up so the
    // user sees the full diagram as styling is applied. If more nodes
    // arrive after classDef, recentVertexQueue refills naturally and the
    // regular soft-follow takes over again.
    // shared.js is rendered through a template literal in buildHtml,
    // so any backslash inside this file is consumed once before the
    // browser sees it (\b → U+0008, \s → s). Avoid regex escapes here
    // by using indexOf — Mermaid requires "classDef <name>" so a
    // space after the keyword is reliable.
    if (!mermaidClassDefFitFired && healed.indexOf('classDef ') >= 0)
    {
      mermaidClassDefFitFired = true;
      recentVertexQueue = [];
      lastBatchSize = 0;
      resizeContainerToFit();
      var classDefFit = computeDefaultViewTransform();
      if (classDefFit != null)
      {
        animateCameraTo(classDefFit.s, classDefFit.tx, classDefFit.ty, 600, easeInOutCubic);
      }
    }

    lastMergedMermaidText = healed;
  }
  catch (e)
  {
    // Keep the last good graph on screen; next tick may succeed.
  }
}

// Where the draw.io XML starts in a tool argument, -1 when there is none. Text
// a model writes before the diagram (a code fence, a sentence) is skipped from
// here; the server's repair drops it from the result.
function diagramXmlStart(text)
{
  var file = text.indexOf('<mxfile');
  var model = text.indexOf('<mxGraphModel');

  if (file === -1)
  {
    return model;
  }

  return (model === -1) ? file : Math.min(file, model);
}

// draw.io XML passed as mermaid: the server draws it as XML, so the Mermaid
// paths leave it to the result.
function isXmlInMermaid(text)
{
  return text.trim().charAt(0) === '<' || diagramXmlStart(text) !== -1;
}

// --- Descriptions for create_semantic_diagram ---
//
// The arguments are a description (type, nodes, edges), not XML or Mermaid.
// With the engine in the HTML (DrawioSemantic, options.semanticJs of
// buildHtml), the partial description is laid out as it streams in and
// merged like streaming XML: the ids follow the description, so tables that
// move morph to their new place and new ones pop in. The engine lays out the
// whole diagram each time, as a Mermaid re-parse does, so runs are spaced by
// at least twice the last run's time. The result renders the final diagram.

// Whether the diagram shown came from a description: the model is then told
// to change the description, not the XML (modelContextText), and how to keep
// its layout (the result's layout, shownLayoutKey).
var shownFromDescription = false;
var shownLayoutKey = null;
var semanticPending = null;
var semanticTimer = null;
var lastSemanticKey = null;
var semanticRunMs = 0;
// set by the result, which renders the diagram: no preview after it
var semanticResultSeen = false;
// How the preview has shown the page so far (rows and columns swapped or
// not), kept by the next layout unless the other way round is clearly
// better (KEEP_MARGIN in shared/grid-layout.js): the engine decides for each
// partial on its own, and the lanes of a growing diagram turned up to five
// times. Undefined until the first layout on one grid for the page.
var semanticShownTurned = undefined;

function isSemanticArgs(args)
{
  return args != null && args.xml == null && args.mermaid == null && args.nodes != null;
}

function handleSemanticPartial(args, now)
{
  if (typeof DrawioSemantic === 'undefined')
  {
    return;
  }

  semanticPending = args;

  if (now)
  {
    if (semanticTimer != null)
    {
      clearTimeout(semanticTimer);
      semanticTimer = null;
    }

    runSemanticPreview();
  }
  else if (semanticTimer == null)
  {
    semanticTimer = setTimeout(function()
    {
      semanticTimer = null;
      runSemanticPreview();
    }, Math.max(150, 2 * semanticRunMs));
  }
}

// A node is written key by key and its cell (row, col) comes last. Until
// then the description has a node without a cell, which the engine can't
// put on one grid for the page: it falls back to a grid per group, and a
// swimlane diagram flipped between lanes as columns and lanes as rows with
// every node that streamed in. So the nodes at the end of the list that
// have no cell yet wait for it, once an earlier node has one. Only in the
// preview: the result is laid out as written.
function semanticPreviewArgs(args)
{
  var nodes = args.nodes;

  if (!Array.isArray(nodes))
  {
    return args;
  }

  var end = nodes.length;

  while (end > 0 && !(nodes[end - 1] != null && typeof nodes[end - 1] === 'object' &&
    nodes[end - 1].row != null && nodes[end - 1].col != null))
  {
    end--;
  }

  if (end === 0 || end === nodes.length)
  {
    return args;
  }

  var result = {};

  for (var key in args)
  {
    result[key] = (key === 'nodes') ? nodes.slice(0, end) : args[key];
  }

  return result;
}

function runSemanticPreview()
{
  var args = semanticPending;
  semanticPending = null;

  if (args == null || semanticResultSeen || !isDocumentLaidOut() || typeof Graph === 'undefined' ||
      typeof mxUtils === 'undefined')
  {
    return;
  }

  args = semanticPreviewArgs(args);

  var key = null;

  try
  {
    key = JSON.stringify(args);
  }
  catch (e)
  {
    return;
  }

  if (key === lastSemanticKey)
  {
    return;
  }

  lastSemanticKey = key;
  var t0 = Date.now();

  // as the server lays it out: row and col are cells of one grid for the
  // page, and a description above the size rule, which the server will
  // refuse, isn't drawn on (the model is sent to create_diagram). Partial:
  // the schema lists the groups after the nodes, so a node that names a lane
  // not there yet counts as in a lane, and a large swimlane diagram whose
  // lanes come last is drawn on.
  DrawioSemantic.semanticToXml(args, { hints: ${JSON.stringify(SEMANTIC_HINTS)}, sizeRule: true, partial: true,
    keepTurned: semanticShownTurned }).then(function(r)
  {
    semanticRunMs = Date.now() - t0;

    if (r.xml != null && !semanticResultSeen)
    {
      if (r.stats != null && r.stats.grid === 'page')
      {
        semanticShownTurned = r.stats.turned === true;
      }

      // icons by name come as paths of the draw.io site, as in the result
      mergeSemanticXml(expandDiagramShorthand(absolutizeImageUrls(r.xml)).xml);
    }
  }).catch(function(_e)
  {
    // A description cut off mid-way can't always be laid out: the next
    // partial or the result will be.
  });
}

function mergeSemanticXml(xml)
{
  try
  {
    var xmlNode = mxUtils.parseXml(xml).documentElement;
    // laid out whole each time, like a Mermaid re-parse: the camera follows
    // the batch, not the last cell
    streamMode = 'mermaid';

    if (!streamingInitialized)
    {
      streamingInitialized = true;
      lastFinalizedKey = null;
      containerEl.innerHTML = "";
      containerEl.classList.add("streaming");

      var graphDiv = document.createElement("div");
      graphDiv.style.width = "100%";
      graphDiv.style.height = "100%";
      graphDiv.style.overflow = "hidden";
      containerEl.appendChild(graphDiv);

      loadingEl.style.display = "none";
      containerEl.style.display = "block";

      streamGraph = new Graph(graphDiv);
      streamGraph.setEnabled(false);
      // No-op mxGraph's internal pan, as for streaming XML: the camera is
      // the SVG's CSS transform.
      streamGraph.panGraph = function() {};
      streamGraph.setTooltips(false);
      streamGraph.foldingEnabled = false;
      streamPendingEdges = [];
    }

    if (streamGraph == null)
    {
      return;
    }

    var prevIds = getModelCellIds(streamGraph.getModel());
    // every layout is the whole diagram: cells move to the parent it gives them
    streamPendingEdges = streamMergeXmlDelta(streamGraph, streamPendingEdges, xmlNode, true);
    var newIds = findNewCellIds(streamGraph.getModel(), prevIds);

    // a table whose id was cut off in the previous partial ("boo" before
    // "books") is gone in this one
    removeOrphanCells(streamGraph, collectCellIdsFromXml(xmlNode));

    var topNewIds = filterTopLevelCellIds(streamGraph, newIds);
    trackRecentCells(filterVertexCellIds(streamGraph, topNewIds));

    if (topNewIds.length > 0)
    {
      queueCellAnimation(streamGraph, topNewIds);
    }

    if (pendingAnimCellIds.length > 0 && animDebounceTimer == null)
    {
      queueCellAnimation(streamGraph, []);
    }

    streamFollowNewCells(streamGraph);
  }
  catch (e)
  {
    // Keep the last good graph on screen; the next run may succeed.
  }
}

// --- Preview of a diagram the server converts (shared/convert) ---
//
// Mermaid flowcharts, ER and sequence diagrams (and the PlantUML and CSV
// diagrams the server reads) are converted into draw.io cells on the server.
// The viewer runs the same conversion (DrawioSemantic.convertSource, from the
// engine script) on what has streamed in, so the preview is the diagram the
// result will be, and merges it like the preview of a description. The other
// types keep draw.io's own converters in the viewer.

var CONVERT_FORMAT_NAMES = { mermaid: 'Mermaid', plantuml: 'PlantUML', csv: 'CSV' };
var convertPending = null;
var convertTimer = null;
var convertRunMs = 0;
var lastConvertKey = null;

/**
 * Whether the server converts this diagram, so the viewer previews it with
 * the server's conversion (decided by the header).
 */
function convertsOnServer(format, text)
{
  if (typeof text !== 'string' || CONVERT_FORMATS.indexOf(format) < 0 ||
      typeof DrawioSemantic === 'undefined' || typeof DrawioSemantic.serverConverts !== 'function')
  {
    return false;
  }

  try
  {
    return DrawioSemantic.serverConverts(format, text);
  }
  catch (e)
  {
    return false;
  }
}

/**
 * The text of a diagram still streaming in, without its last line, which
 * may be cut off; the whole text once the input is complete.
 */
function convertPreviewText(text, complete)
{
  if (complete)
  {
    return text;
  }

  var end = text.lastIndexOf('\\n');

  return (end > 0) ? text.substring(0, end) : null;
}

function handleConvertPartial(format, text, complete)
{
  convertPending = { format: format, text: text, complete: complete };

  if (complete)
  {
    if (convertTimer != null)
    {
      clearTimeout(convertTimer);
      convertTimer = null;
    }

    runConvertPreview();
  }
  else if (convertTimer == null)
  {
    convertTimer = setTimeout(function()
    {
      convertTimer = null;
      runConvertPreview();
    }, Math.max(150, 2 * convertRunMs));
  }
}

function runConvertPreview()
{
  var p = convertPending;
  convertPending = null;

  if (p == null || semanticResultSeen || !isDocumentLaidOut() || typeof Graph === 'undefined' ||
      typeof mxUtils === 'undefined')
  {
    return;
  }

  var text = convertPreviewText(p.format === 'csv' ? trimCsv(p.text) : p.text, p.complete);

  if (text == null)
  {
    return;
  }

  var key = p.format + '|' + (p.complete ? 'c' : 'p') + '|' + text;

  if (key === lastConvertKey)
  {
    return;
  }

  lastConvertKey = key;
  var t0 = Date.now();

  // partial: what is still open at the end of the text (a subgraph, a
  // block) is closed there
  DrawioSemantic.convertSource(p.format, text, { partial: !p.complete }).then(function(r)
  {
    convertRunMs = Date.now() - t0;

    if (r.xml != null && !semanticResultSeen)
    {
      showConvertedSource(p.format);
      mermaidPreviewEl.style.display = 'none';
      mergeSemanticXml(expandDiagramShorthand(absolutizeImageUrls(r.xml)).xml);
    }
  }).catch(function(_e)
  {
    // A text cut off mid-way can't always be converted: the next partial
    // or the result will be. The result reports a syntax error.
  });
}

// The diagram shown is the server's conversion of a source: the model is
// told so (modelContextText), and "Open in draw.io" opens the cells, which
// are the diagram (no source is wrapped in).
function showConvertedSource(format)
{
  currentMermaidText = null;
  currentPlantUmlText = null;
  currentSourceFormat = CONVERT_FORMAT_NAMES[format] || null;
}

app.ontoolinputpartial = function(params)
{
  if (params && isSemanticArgs(params.arguments))
  {
    shownFromDescription = true;
    handleSemanticPartial(params.arguments, false);

    return;
  }

  // PlantUML and CSV the server converts are previewed with its conversion;
  // the others are drawn once they are complete (renderSourceDiagram). An
  // empty one beside XML or Mermaid is a parameter the call doesn't use.
  var partialSource = params ? sourceArgument(params.arguments) : null;

  if (partialSource != null)
  {
    if (convertsOnServer(partialSource.format, partialSource.text))
    {
      handleConvertPartial(partialSource.format, partialSource.text, false);
    }

    return;
  }

  // Mermaid streaming
  var partialMermaid = params.arguments && params.arguments.mermaid;

  if (partialMermaid != null && typeof partialMermaid === 'string' &&
      !isXmlInMermaid(partialMermaid) && !isPlantUmlText(partialMermaid))
  {
    // a flowchart, ER or sequence diagram: the server's conversion
    if (convertsOnServer('mermaid', partialMermaid))
    {
      handleConvertPartial('mermaid', partialMermaid, false);

      return;
    }

    handleMermaidPartial(partialMermaid);

    // Once a key after mermaid (e.g. postLayout) appears in
    // params.arguments, the JSON parser must have closed the mermaid
    // string: the host parses the streamed JSON in the order it was
    // written, so a key after it can't surface before its closing quote.
    // A key written before it (explore or postLayout first) says nothing,
    // the text is still coming. That means
    // partialMermaid is now the final mermaid value, even though we're
    // still streaming trailing JSON. Kick off finalize + fit early
    // instead of waiting for ontoolinput / ontoolresult, which only
    // fire on the closing "}". The eventual ontoolinput call dedupes
    // via lastFinalizedKey in finalizeStreamingView.
    if (!mermaidEarlyFinalizeFired && streamingInitialized)
    {
      var args = params.arguments;
      var argKeys = Object.keys(args);
      var hasSibling = argKeys.indexOf('mermaid') < argKeys.length - 1;

      if (hasSibling)
      {
        mermaidEarlyFinalizeFired = true;
        // Mermaid path: direction comes from the flowchart code, not args.direction.
        var earlyPostLayout = resolvePostLayout(normalizeOptionValue('postLayout', args.postLayout),
          normalizeOptionValue('direction', args.direction), partialMermaid);
        var earlyOpts = {
          skipIntroAnim: true,
          fadeIn: true,
          postLayout: earlyPostLayout,
          replaceMode: true,
          isFlowchart: isMermaidFlowchart(partialMermaid),
          isHorizontal: isMermaidHorizontalFlowchart(partialMermaid)
        };

        waitForGraphViewer()
          .then(whenDocumentLaidOut)
          .then(function() { return convertMermaidToXml(partialMermaid); })
          .then(function(xml) { finalizeStreamingView(xml, earlyOpts); })
          .catch(function(_e)
          {
            // Swallow — ontoolinput/ontoolresult will retry with the
            // authoritative final value and surface any error there.
          });
      }
    }

    return;
  }

  // XML streaming path
  var partialXml = params.arguments && params.arguments.xml;

  if (partialXml == null || typeof partialXml !== 'string')
  {
    return;
  }

  var partialStart = diagramXmlStart(partialXml);

  if (partialStart > 0)
  {
    partialXml = partialXml.substring(partialStart);
  }

  var healedXml = healPartialXml(partialXml);

  if (healedXml == null)
  {
    return;
  }

  healedXml = absolutizeImageUrls(expandIcons(expandDiagramShorthand(healedXml, { partial: true }).xml));

  // Update loading text during streaming
  if (loadingEl.style.display !== 'none')
  {
    loadingEl.querySelector('.spinner') && (loadingEl.innerHTML =
      '<div class="spinner"></div>Streaming diagram...');
  }

  if (typeof Graph === 'undefined' || typeof mxUtils === 'undefined')
  {
    // Viewer not loaded yet, skip this partial update
    return;
  }

  try
  {
    var xmlDoc = mxUtils.parseXml(healedXml);
    var xmlNode = xmlDoc.documentElement;

    if (!streamingInitialized)
    {
      // First usable partial: create raw Graph in fixed-size container
      streamingInitialized = true;
      lastFinalizedKey = null;
      containerEl.innerHTML = "";
      containerEl.classList.add("streaming");

      var graphDiv = document.createElement("div");
      graphDiv.style.width = "100%";
      graphDiv.style.height = "100%";
      graphDiv.style.overflow = "hidden";
      containerEl.appendChild(graphDiv);

      loadingEl.style.display = "none";
      containerEl.style.display = "block";

      // Create raw Graph instance (not GraphViewer)
      streamGraph = new Graph(graphDiv);
      streamGraph.setEnabled(false);
      // No-op mxGraph's internal pan: our camera lives in the SVG's
      // CSS transform via applyViewTransform; if any mxGraph handler
      // (panningHandler, autoScroll, etc.) calls panGraph, it would
      // stack a second translate on top of ours and pull the diagram
      // off-screen.
      streamGraph.panGraph = function() {};
      streamGraph.setTooltips(false);
      streamGraph.foldingEnabled = false;
      streamPendingEdges = [];

      // Initial merge
      var prevIds = getModelCellIds(streamGraph.getModel());
      streamPendingEdges = streamMergeXmlDelta(streamGraph, streamPendingEdges, xmlNode);
      var newIds = findNewCellIds(streamGraph.getModel(), prevIds);

      // Focus tracker uses ALL new IDs, not just top-level. Cells nested
      // inside a swimlane / group container would be excluded by
      // filterTopLevelCellIds (their parent is the container, not '1'),
      // so the camera couldn't follow content being added inside the
      // container. The container itself is filtered out by isContainerVertex
      // inside trackPartialFocus.
      trackPartialFocus(streamGraph, newIds);

      if (newIds.length > 0)
      {
        queueCellAnimation(streamGraph, newIds);
      }

      // streamFollowNewCells sizes the container + soft-follows the
      // leading edge of recent vertices.
      streamFollowNewCells(streamGraph);
    }
    else if (streamGraph != null)
    {
      // Subsequent partials: merge delta, animate new cells, follow
      var prevIds = getModelCellIds(streamGraph.getModel());
      streamPendingEdges = streamMergeXmlDelta(streamGraph, streamPendingEdges, xmlNode);
      var newIds = findNewCellIds(streamGraph.getModel(), prevIds);

      trackPartialFocus(streamGraph, newIds);

      if (newIds.length > 0)
      {
        queueCellAnimation(streamGraph, newIds);
      }

      // Also flush any deferred cells whose geometry arrived during merge
      if (pendingAnimCellIds.length > 0 && animDebounceTimer == null)
      {
        queueCellAnimation(streamGraph, []);
      }

      // Soft-follow the new leading edge.
      streamFollowNewCells(streamGraph);
    }
  }
  catch (e)
  {
    // Ignore parse errors from partial XML — next partial may fix it.
  }
};

app.ontoolinput = function(params)
{
  var args = (params && params.arguments) || {};
  var mermaidText = args.mermaid;

  exploreOffered = exploreRequested(args.explore);

  // A whole description: the preview shows all of it until the result,
  // which went through the server's passes, renders the diagram.
  shownFromDescription = isSemanticArgs(args);
  shownLayoutKey = null;

  if (shownFromDescription)
  {
    handleSemanticPartial(args, true);

    return;
  }

  // PlantUML and CSV: converted as the server converts them, or here with
  // draw.io's converters, as the result will be (the server only removes
  // blank lines before a CSV's configuration lines)
  var source = sourceArgument(args);

  if (source != null)
  {
    if (convertsOnServer(source.format, source.text))
    {
      handleConvertPartial(source.format, source.text, true);
    }
    else
    {
      renderSourceDiagram(source.format, source.text, { skipIntroAnim: true, fadeIn: true });
    }

    return;
  }

  // For Mermaid, direction is derived from the flowchart code; for XML, from
  // the optional direction field. resolvePostLayout maps elk to vertical or
  // horizontalFlow accordingly and passes other algorithms through.
  var postLayout = resolvePostLayout(normalizeOptionValue('postLayout', args.postLayout),
    normalizeOptionValue('direction', args.direction),
    (typeof mermaidText === 'string') ? mermaidText : null);

  var layoutOpts = { skipIntroAnim: true, fadeIn: true, postLayout: postLayout };

  if (mermaidText != null && typeof mermaidText === 'string')
  {
    // draw.io XML or PlantUML passed as mermaid is drawn as what it is by
    // the server: the result renders it.
    if (isXmlInMermaid(mermaidText) || isPlantUmlText(mermaidText))
    {
      return;
    }

    // converted as the server converts it: the result renders it
    if (convertsOnServer('mermaid', mermaidText))
    {
      handleConvertPartial('mermaid', mermaidText, true);

      return;
    }

    mermaidPreviewEl.style.display = 'none';
    var mermaidOpts = Object.assign({}, layoutOpts, {
      replaceMode: true,
      isFlowchart: isMermaidFlowchart(mermaidText),
      isHorizontal: isMermaidHorizontalFlowchart(mermaidText)
    });

    waitForGraphViewer()
      .then(whenDocumentLaidOut)
      .then(function() { return convertMermaidToXml(mermaidText); })
      .then(function(xml) { finalizeStreamingView(xml, mermaidOpts); })
      .catch(function(e)
      {
        showError("Failed to convert Mermaid diagram: " + e.message);
      });

    return;
  }

  var xml = args.xml;

  if (xml == null || typeof xml !== 'string')
  {
    return;
  }

  // No draw.io XML in it (Mermaid passed as xml, which the server draws as
  // Mermaid, or nothing usable, which it reports): the result decides.
  var xmlStart = diagramXmlStart(xml);

  if (xmlStart === -1)
  {
    return;
  }

  xml = xml.substring(xmlStart);

  if (typeof GraphViewer === 'undefined')
  {
    return;
  }

  // Plain-XML diagram: ensure no stale Mermaid source wraps the export.
  currentMermaidText = null;
  currentSourceFormat = null;
  currentPlantUmlText = null;

  try
  {
    // Table rows and roles first, then icons by name, in the server's order
    // (finalizeStreamingView expands the shorthand again, which changes nothing).
    finalizeStreamingView(expandIcons(expandDiagramShorthand(xml).xml), layoutOpts);
  }
  catch (e)
  {
    showError("Failed to render diagram: " + e.message);
  }
};

app.ontoolresult = function(result)
{
  // No description or conversion preview after this: the result is the diagram.
  semanticResultSeen = true;
  semanticPending = null;
  convertPending = null;

  if (semanticTimer != null)
  {
    clearTimeout(semanticTimer);
    semanticTimer = null;
  }

  if (convertTimer != null)
  {
    clearTimeout(convertTimer);
    convertTimer = null;
  }

  // Cancel pending ontoolinput render — tool result is authoritative
  if (pendingToolInputTimer != null)
  {
    clearTimeout(pendingToolInputTimer);
    pendingToolInputTimer = null;
  }

  var textBlock = result.content && result.content.find(function(c) { return c.type === "text"; });

  if (result.isError)
  {
    endStreaming();
    var errorMsg = (textBlock && textBlock.text) ? textBlock.text : "Unknown error";

    // create_semantic_diagram's size rule: the model draws the diagram with
    // create_diagram next, so the user sees a note here, not an error
    if (errorMsg.indexOf(${JSON.stringify(SEMANTIC_TOO_LARGE_NEXT)}) >= 0)
    {
      showNotice("This diagram is too large to lay out from a description, so it is drawn shape by shape instead.");
    }
    else
    {
      showError("Tool error: " + errorMsg);
    }

    return;
  }

  if (textBlock && textBlock.type === "text")
  {
    // Unified payload: {xml|mermaid, postLayout, direction + routing (XML only), _buildId} as JSON.
    // Fall back to treating the raw text as XML if JSON parsing fails.
    var mermaidText = null;
    var xmlText = null;
    var postLayout = null;
    var direction = null;
    var routing = null;
    var chooseRouting = false;
    var keepRoutes = false;
    // PlantUML or CSV, converted here ('plantuml' or 'csv')
    var sourceFormat = null;
    var sourceText = null;
    // Mermaid, PlantUML or CSV the server converted into the cells of xml
    var convertedFrom = null;

    try
    {
      var parsed = JSON.parse(textBlock.text);

      // The result says it as the server read it, for a host that hands
      // over the result without the input before it
      if (parsed != null && typeof parsed === 'object')
      {
        exploreOffered = exploreRequested(parsed.explore);
      }

      if (parsed && typeof parsed.plantuml === 'string')
      {
        sourceFormat = 'plantuml';
        sourceText = parsed.plantuml;
      }
      else if (parsed && typeof parsed.csv === 'string')
      {
        sourceFormat = 'csv';
        sourceText = parsed.csv;
      }
      else if (parsed && typeof parsed.mermaid === 'string')
      {
        mermaidText = parsed.mermaid;
        postLayout = parsed.postLayout || null;
      }
      else if (parsed && typeof parsed.xml === 'string')
      {
        xmlText = parsed.xml;
        postLayout = parsed.postLayout || null;
        direction = parsed.direction || null;
        routing = parsed.routing || null;
        chooseRouting = choseRoutingUnmarked(parsed._buildId);
        keepRoutes = parsed.keepRoutes === true;

        if (typeof parsed.converted === 'string' && CONVERT_FORMAT_NAMES[parsed.converted] != null)
        {
          convertedFrom = parsed.converted;
        }

        // create_semantic_diagram says so in its result, for a host that
        // hands over the result without the input before it
        if (parsed.described === true)
        {
          shownFromDescription = true;
          shownLayoutKey = (typeof parsed.layout === 'string') ? parsed.layout : null;
        }
      }
    }
    catch (e)
    {
      // Not JSON — treat the raw text as XML
    }

    // Mermaid: direction from the flowchart code; XML: from the direction field.
    postLayout = resolvePostLayout(postLayout, direction, mermaidText);
    // routing is "libavoid" (obstacle-avoiding edge routing) or null — XML only.
    routing = (routing === 'libavoid') ? 'libavoid' : null;

    // described: the result follows the preview of a description, whose cells
    // it moves into the parents of the final layout
    // converted: the result follows the preview of the same conversion,
    // whose cells it moves into place like a description's
    var layoutOpts = { skipIntroAnim: true, fadeIn: true, postLayout: postLayout, routing: routing,
      autoRoute: mermaidText == null, chooseRouting: chooseRouting, keepRoutes: keepRoutes,
      described: (shownFromDescription || convertedFrom != null) && mermaidText == null };

    // The result is drawn from here: a conversion of the tool input still
    // running is dropped (renderSourceDiagram's own shares its conversion)
    sourceRender = null;

    if (sourceText != null)
    {
      renderSourceDiagram(sourceFormat, sourceText, layoutOpts);
    }
    else if (mermaidText != null)
    {
      mermaidPreviewEl.style.display = 'none';
      var mermaidOpts = Object.assign({}, layoutOpts, {
        replaceMode: true,
        isFlowchart: isMermaidFlowchart(mermaidText),
        isHorizontal: isMermaidHorizontalFlowchart(mermaidText)
      });

      waitForGraphViewer()
        .then(whenDocumentLaidOut)
        .then(function() { return convertMermaidToXml(mermaidText); })
        .then(function(xml) { finalizeStreamingView(xml, mermaidOpts); })
        .catch(function(e)
        {
          showError("Failed to convert Mermaid diagram: " + e.message);
        });
    }
    else
    {
      var rawXml = xmlText != null ? xmlText : textBlock.text;
      var normalizedXml = normalizeDiagramXml(rawXml);

      // Plain-XML diagram: ensure no stale Mermaid source wraps the export.
      // A converted one is told apart for the model (modelContextText).
      currentMermaidText = null;
      currentSourceFormat = null;
      currentPlantUmlText = null;

      if (convertedFrom != null)
      {
        mermaidPreviewEl.style.display = 'none';
        showConvertedSource(convertedFrom);
      }

      if (normalizedXml)
      {
        normalizedXml = normalizedXml.substring(diagramXmlStart(normalizedXml));

        // waitForGraphViewer ensures Graph/mxUtils/mxCodec are loaded
        // before the cold-start init path runs.
        waitForGraphViewer()
          .then(function() { finalizeStreamingView(normalizedXml, layoutOpts); })
          .catch(function(e)
          {
            showError("Failed to render diagram: " + e.message);
          });
      }
      else
      {
        endStreaming();
        var inputPreview = rawXml.substring(0, 200);
        showError(invalidDiagramXmlMessage + "\\n\\nReceived (first 200 chars): " + inputPreview);
      }
    }
  }
  else
  {
    // Some hosts (observed on Claude iOS) deliver tool results whose
    // content array has no type:"text" block. If streaming already
    // produced a valid render, the diagram on screen is correct —
    // suppress the error rather than clobbering it with an overlay. The
    // same for a PlantUML or CSV conversion of the tool input still running.
    if ((streamingInitialized && currentXml != null) || sourceRender != null)
    {
      return;
    }

    endStreaming();
    var blockTypes = result.content
      ? result.content.map(function(c) { return c.type; }).join(", ")
      : "none";
    showError(invalidDiagramXmlMessage + "\\n\\nContent block types: " + blockTypes);
  }
};

openDrawioBtn.addEventListener("click", function()
{
  if (drawioEditUrl)
  {
    openLinkWithFallback(drawioEditUrl, 'drawio');
  }
});

// --- When a link isn't opened ---

// The host refused "Open in draw.io" or the help link (openUrl): a small
// panel above the button with a message, the link to copy and, for the
// diagram, Copy XML, which draw.io takes too (pasted into a diagram). The
// link field follows the shown diagram (commitDiagramXml). The panel stays
// until it is closed, Escape, a click elsewhere or a retry.
var openFallbackKind = null;

// Counts the links asked for, "Open in draw.io" and help together: only a
// refusal of the last one shows the panel. An earlier request can be
// refused after a later one (a host that answers late, the SDK's timeout),
// and its panel would then say that a link that opened couldn't be, or
// replace the panel of a newer refusal.
var openLinkRequests = 0;

// A retry starts without the fallback of the last refusal
function openLinkWithFallback(url, kind)
{
  var request = ++openLinkRequests;
  hideOpenFallback();

  openUrl(url, function()
  {
    if (request === openLinkRequests)
    {
      showOpenFallback(kind);
    }
    else
    {
      console.log('[open-link] a newer link was asked for since, no fallback for this one');
    }
  });
}

var OPEN_FALLBACK_MESSAGES = {
  drawio: "Couldn't open draw.io. Copy the link and paste it into your browser.",
  help: "Couldn't open the help page. Copy the link and paste it into your browser."
};

function openFallbackUrl(kind)
{
  return (kind === 'help') ? VIEWER_HELP_URL : drawioEditUrl;
}

function showOpenFallback(kind)
{
  var url = openFallbackUrl(kind);

  if (url == null)
  {
    return;
  }

  closeToolbarMenu();
  openFallbackKind = kind;
  document.getElementById('open-fallback-msg').textContent = OPEN_FALLBACK_MESSAGES[kind];
  document.getElementById('open-fallback-url').value = url;
  document.getElementById('open-fallback-copy-xml').style.display = (kind === 'drawio') ? '' : 'none';
  resetOpenFallbackLabels();
  openFallbackEl.classList.add('shown');
  placeOpenFallback();
}

function hideOpenFallback()
{
  openFallbackKind = null;
  openFallbackEl.classList.remove('shown');
}

// Above the button it belongs to, as the toolbar's menus: the frame ends
// below the toolbar. Kept inside the frame.
function placeOpenFallback()
{
  if (openFallbackKind == null)
  {
    return;
  }

  var anchor = (openFallbackKind === 'help') ? helpBtn : openDrawioBtn;

  // The help button may be hidden in a narrow toolbar's second row: the
  // toolbar stands in for it
  if (anchor.offsetWidth == 0)
  {
    anchor = toolbarEl;
  }

  var rect = anchor.getBoundingClientRect();
  var width = openFallbackEl.offsetWidth;
  var left = Math.min(rect.left, window.innerWidth - width - 4);
  openFallbackEl.style.left = Math.max(4, left) + 'px';
  openFallbackEl.style.top = Math.max(4, rect.top - openFallbackEl.offsetHeight - 6) + 'px';
}

// The commit of a new state of the diagram gives it a new link
function updateOpenFallbackUrl()
{
  if (openFallbackKind === 'drawio' && drawioEditUrl != null)
  {
    document.getElementById('open-fallback-url').value = drawioEditUrl;
  }
}

function resetOpenFallbackLabels()
{
  document.getElementById('open-fallback-copy-link').textContent = 'Copy link';
  document.getElementById('open-fallback-copy-xml').textContent = 'Copy XML';
}

// Copies as Share > Copy as XML does (a textarea and the copy command), within
// the click; the label says whether it worked. Where it didn't, the field
// keeps the link selected, to copy by hand.
function copyFromOpenFallback(btn, text, label)
{
  var ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  document.body.appendChild(ta);
  ta.select();
  var copied = false;

  try
  {
    copied = document.execCommand("copy");
  }
  catch (e)
  {
    console.log('[open-link] copy failed', e && e.message);
  }

  document.body.removeChild(ta);
  btn.textContent = copied ? 'Copied!' : 'Copy failed';
  setTimeout(function() { btn.textContent = label; }, 2000);

  if (!copied)
  {
    var input = document.getElementById('open-fallback-url');
    input.focus();
    input.select();
  }
}

var openFallbackEl = document.getElementById('open-fallback');

document.getElementById('open-fallback-copy-link').addEventListener('click', function(e)
{
  var url = openFallbackUrl(openFallbackKind);

  if (url != null)
  {
    copyFromOpenFallback(e.currentTarget, url, 'Copy link');
  }
});

// The whole diagram, the one the link opens, also while cells are marked
document.getElementById('open-fallback-copy-xml').addEventListener('click', function(e)
{
  if (currentXml)
  {
    copyFromOpenFallback(e.currentTarget, currentXml, 'Copy XML');
  }
});

document.getElementById('open-fallback-close').addEventListener('click', hideOpenFallback);

// The whole link at a click into the field, to copy by hand
document.getElementById('open-fallback-url').addEventListener('focus', function(e)
{
  e.currentTarget.select();
});

// A click elsewhere closes it before the click's own handlers run (capture),
// so a refusal of the link that click asked for, which can come within the
// same click, shows the panel again
document.addEventListener('click', function(e)
{
  if (openFallbackKind != null && !openFallbackEl.contains(e.target))
  {
    hideOpenFallback();
  }
}, true);

document.addEventListener('keydown', function(e)
{
  if (e.key === 'Escape' && openFallbackKind != null)
  {
    hideOpenFallback();
  }
});

window.addEventListener('resize', placeOpenFallback);

// --- Copy and Export of the marked cells ---

// The cells Copy and Export take while cells are marked (ids), in the
// order they are drawn, or null while nothing is marked: each marked cell
// with its contents (a container or lane brings what is inside it), and
// nothing else, so a line comes only when it is marked, even when both its
// ends are. A marked line to a shape that isn't taken keeps that end where
// it is drawn. A shape marked inside a container that isn't comes without
// it, where it is drawn.
function selectionExportCells(graph, ids)
{
  var model = graph.getModel();
  var inside = Object.create(null);
  var cells = [];

  function take(cell)
  {
    inside[cell.getId()] = true;

    for (var i = 0; i < model.getChildCount(cell); i++)
    {
      take(model.getChildAt(cell, i));
    }
  }

  for (var i = 0; i < ids.length; i++)
  {
    var cell = model.getCell(ids[i]);

    if (cell != null && !inside[cell.getId()])
    {
      cells.push(cell);
    }

    if (cell != null)
    {
      take(cell);
    }
  }

  if (cells.length == 0)
  {
    return null;
  }

  return mxUtils.sortCells(model.getTopmostCells(cells), true);
}

// The taken cells (cells, from selectionExportCells) as a diagram of their
// own, with the page settings of the shown one (pageXml): copies of the cells
// as draw.io copies them (Graph.encodeCells), at the place they are drawn, on
// one layer, but with the ids they have in the diagram, so the model and
// the user can tell them apart. A line whose end isn't taken keeps that end
// where it is drawn.
function selectionDiagramXml(graph, cells, pageXml)
{
  var model = graph.getModel();
  var view = graph.view;
  var mapping = {};
  var clones = graph.cloneCells(cells, true, mapping, false);
  var top = new mxDictionary();

  for (var i = 0; i < cells.length; i++)
  {
    top.put(cells[i], true);
  }

  // cloneCells sets the loose ends of the lines it was given; this does so
  // for the lines inside a taken container (in its coordinates)
  function looseEnds(cell, clone)
  {
    var state = view.getState(cell);
    var pstate = view.getState(model.getParent(cell));
    var geo = clone.getGeometry();
    var pts = (state != null) ? state.absolutePoints : null;

    if (geo == null || pstate == null || pts == null || pts.length == 0)
    {
      return;
    }

    [true, false].forEach(function(source)
    {
      var pt = pts[source ? 0 : pts.length - 1];

      if (model.getTerminal(cell, source) != null && clone.getTerminal(source) == null && pt != null)
      {
        geo.setTerminalPoint(new mxPoint(
          Math.round(pt.x / view.scale - view.translate.x - pstate.origin.x),
          Math.round(pt.y / view.scale - view.translate.y - pstate.origin.y)), source);
      }
    });
  }

  function keepIds(cell)
  {
    var clone = mapping[mxObjectIdentity.get(cell)];

    if (clone == null)
    {
      return;
    }

    clone.setId(cell.getId());

    if (model.isEdge(cell) && !top.get(cell))
    {
      looseEnds(cell, clone);
    }

    for (var i = 0; i < model.getChildCount(cell); i++)
    {
      keepIds(model.getChildAt(cell, i));
    }
  }

  var target = new mxGraphModel();
  var layer = target.getChildAt(target.getRoot(), 0);

  for (var i = 0; i < cells.length; i++)
  {
    if (clones[i] == null)
    {
      continue;
    }

    keepIds(cells[i]);

    // A label or shape placed relative to a line or shape that isn't taken
    // goes where it is drawn
    var state = view.getState(cells[i]);
    var geo = clones[i].getGeometry();

    if (state != null && geo != null && geo.relative && !model.isEdge(cells[i]))
    {
      geo.offset = null;
      geo.relative = false;
      geo.x = state.x / view.scale - view.translate.x;
      geo.y = state.y / view.scale - view.translate.y;

      if (typeof graph.updateInheritedLabelValues === 'function')
      {
        clones[i].setStyle(graph.updateInheritedLabelValues(cells[i], clones[i].getStyle()));
      }
    }

    target.add(layer, clones[i]);
  }

  var node = new mxCodec().encode(target);

  copyModelAttributes(pageXml, node);

  return mxUtils.getXml(node);
}

// What Copy and Export take: while cells are marked, those cells
// (selectionExportCells) as a diagram of their own named selection; else
// the whole diagram as the viewer shows it (currentXml, so a Mermaid diagram
// keeps its source), named diagram. Null when there is nothing to take, or
// when the marked cells can't be taken or none of them is left in the
// diagram: then nothing is copied or saved, rather than the whole diagram
// while the button says the selection.
function exportSubject()
{
  if (!currentXml)
  {
    return null;
  }

  if (streamGraph == null || selectedCellIds.length == 0)
  {
    return { cells: null, xml: currentXml, name: 'diagram' };
  }

  try
  {
    var cells = selectionExportCells(streamGraph, selectedCellIds);

    if (cells == null)
    {
      console.log('[export] none of the marked cells is in the diagram');

      return null;
    }

    return { cells: cells, xml: selectionDiagramXml(streamGraph, cells, currentXml), name: 'selection' };
  }
  catch (e)
  {
    console.log('[export] the selection could not be taken', e && e.message);

    return null;
  }
}

// The tooltip, accessible name and color of Share follow the selection
// (exportButtonTitles): they say whether the whole diagram goes or only the
// marked cells. Run whenever the selection changes.
function updateExportButtons()
{
  var count = selectedCellIds.length;
  var titles = exportButtonTitles(count);

  for (var id in titles)
  {
    var btn = document.getElementById(id);

    if (btn != null)
    {
      btn.setAttribute('title', titles[id].title);
      btn.setAttribute('aria-label', titles[id].label);
    }
  }

  shareBtn.classList.toggle('for-selection', count > 0);

  // An open menu lists the entries of when it was opened
  if (openMenuBtn != null)
  {
    closeToolbarMenu();
  }
}

// Copies text as the user's copy does (a textarea and execCommand), which
// needs no clipboard permission from the host. execCommand answers false (or
// throws) where the browser copied nothing, and Share then says Copy failed,
// as the Copy buttons of the open fallback do.
function copyText(text)
{
  var ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  document.body.appendChild(ta);
  ta.select();
  var copied = false;

  try
  {
    copied = document.execCommand("copy");
  }
  catch (e)
  {
    console.log('[share] copy failed', e && e.message);
  }

  document.body.removeChild(ta);
  showCopied(!copied);
}

// Share > Copy as XML: the diagram's XML, or the marked cells'
// (exportSubject)
function copyXml()
{
  var subject = exportSubject();

  if (subject == null) return;

  copyText(subject.xml);
}

// The link of Share > Copy link (shareLink) for the diagram, or for the
// marked cells (exportSubject); null when there is nothing to take
function currentShareLink()
{
  var subject = exportSubject();

  return (subject != null) ? shareLink(subject.xml, window.__DRAWIO_VIEWER_URL) : null;
}

// Share > Copy link: draw.io's viewer with the diagram in the link. The menu
// disables it when the link is too long (SHARE_LINK_MAX_LENGTH).
function copyLink()
{
  var link = currentShareLink();

  if (link == null || link.length > SHARE_LINK_MAX_LENGTH) return;

  copyText(link);
}

// Share says Copied! for 2 seconds after a copy, or Copy failed (failed)
var copiedTimer = null;

function showCopied(failed)
{
  var label = document.getElementById('share-label');

  if (label != null)
  {
    label.textContent = failed ? 'Copy failed' : 'Copied!';
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(function() { label.textContent = 'Share'; }, 2000);
  }
}

// The sandbox can't download by itself (no allow-downloads), so the host
// saves the file, usually after asking the user. Shown only by hosts that
// declare downloadFile (see app.connect below).
function saveFile(request)
{
  app.downloadFile(request).then(function(result)
  {
    console.log('[export] result', JSON.stringify(result));
  }, function(e)
  {
    console.log('[export] failed', e && e.message);
  });
}

// Share > Export as .drawio: the diagram, or the marked cells
// (exportSubject)
function exportDrawio()
{
  var subject = exportSubject();

  if (subject == null) return;

  saveFile(drawioFileRequest(subject.xml, subject.name));
}

// --- Image export (Share menu) ---

// The exports run draw.io's own code from the viewer bundle (Graph.getSvg,
// Editor.exportToCanvas). The Editor lends only its export methods: its
// constructor would change the shown graph (chromeless, math rendering).
var EXPORT_BORDER = 10;
var PNG_EXPORT_SCALE = 2;
var EXPORT_FETCH_ORIGIN = 'https://viewer.diagrams.net/';

function exportEditor(graph)
{
  var editor = Object.create(Editor.prototype);
  editor.graph = graph;

  // draw.io fetches what it doesn't count as CORS-enabled through its proxy,
  // which the sandbox can't use; viewer.diagrams.net allows any origin
  editor.isCorsEnabledForUrl = function(url)
  {
    return url.substring(0, EXPORT_FETCH_ORIGIN.length) == EXPORT_FETCH_ORIGIN ||
      Editor.prototype.isCorsEnabledForUrl.apply(this, arguments);
  };

  return editor;
}

// The entries of a lookup that draw.io has its own copy of (mapping), and
// the others.
function splitExportLookup(lookup, mapping)
{
  var own = Object.create(null);
  var linked = Object.create(null);

  for (var key in lookup)
  {
    if (mapping[lookup[key].url] != null)
    {
      own[key] = lookup[key];
    }
    else
    {
      linked[key] = lookup[key];
    }
  }

  return { own: own, linked: linked };
}

// Images are embedded from where the viewer loads them. draw.io's own
// converter would send every image not on the page's origin (the sandbox's)
// through its proxy, which the sandbox can't reach, and leave the proxy URL
// in the SVG.
function exportImageConverter()
{
  var converter = new mxUrlConverter();
  converter.baseUrl = window.DRAWIO_BASE_URL + '/';
  converter.baseDomain = window.DRAWIO_BASE_URL;

  return converter;
}

function browserExportFeatures()
{
  var policy = document.permissionsPolicy || document.featurePolicy;

  return {
    canvasExport: typeof Editor !== 'undefined' && Editor.useCanvasForExport === true &&
      typeof Editor.prototype.exportToCanvas === 'function',
    clipboardItems: navigator.clipboard != null && typeof navigator.clipboard.write === 'function' &&
      typeof ClipboardItem !== 'undefined' &&
      (policy == null || typeof policy.allowsFeature !== 'function' || policy.allowsFeature('clipboard-write'))
  };
}

// A PNG looks like the diagram in the viewer: dark when the viewer is dark.
function viewerTheme()
{
  return (window.matchMedia != null && window.matchMedia('(prefers-color-scheme: dark)').matches) ?
    'dark' : 'light';
}

// A diagram whose colors don't adapt (adaptiveColors="none", such as a dark
// or blueprint theme on its own page color) is exported in its light colors,
// as draw.io does; else in the given theme.
function exportTheme(page, theme)
{
  return (page.adaptiveColors == 'none') ? 'light' : theme;
}

// Whether a PNG is transparent: as draw.io's Copy as Image (EditorUi.
// copyImage) where the diagram has no page color, so the picture takes the
// page it is pasted on; a page color stays. Copy and Export alike. The menu
// has no JPEG, which would keep its background.
function pngTransparent(page)
{
  return page.background == null;
}

// Whether Share offers a light PNG beside the PNG (shareMenuEntries): where
// the PNG comes in dark colors, in the dark theme (viewerTheme) for a
// diagram whose colors adapt (exportTheme). A PNG can't follow light and
// dark mode as the SVG does (light-dark()), so the light one is for light
// documents.
function offersLightImages(page, theme)
{
  return theme == 'dark' && exportTheme(page, theme) == 'dark';
}

// The page of the SVG: the diagram's page color, else white for a diagram
// whose colors don't adapt, so its dark text stays readable on a dark page,
// else none, so the SVG takes the page it is shown on.
function svgExportBackground(page)
{
  return (page.background == null && page.adaptiveColors == 'none') ? '#ffffff' : page.background;
}

// With cells (selectionExportCells), the images show only those cells, with
// their contents, cropped to them: draw.io's export (Graph.getSvg) crops to
// the bounds of the graph's selection when it is given cells, so it draws a
// stand-in of the graph whose selection is those cells, and the viewer's
// own selection model is left alone. Without cells, the graph itself and
// the whole diagram.
function exportGraphFor(graph, cells)
{
  if (cells == null)
  {
    return graph;
  }

  var stand = Object.create(graph);

  stand.getSelectionCells = function()
  {
    return cells.slice();
  };

  return stand;
}

// The page settings (page, see diagramPage) are passed in: the viewer's
// graph has none of them. Transparent without a page color (pngTransparent).
// In the colors of theme, light or dark, else as the viewer shows them
// (viewerTheme). With cells, only those (exportGraphFor).
function exportPngCanvas(graph, page, callback, error, cells, theme)
{
  whenFontsReady(function()
  {
    var source = exportGraphFor(graph, cells);

    exportEditor(source).exportToCanvas(callback, null, null, page.background, error, null, true,
      PNG_EXPORT_SCALE, pngTransparent(page), page.shadow, exportImageConverter(), source, EXPORT_BORDER,
      null, false, exportTheme(page, theme || viewerTheme()), (cells != null) ? null : 'diagram', cells);
  }, 2000);
}

// The PNG carries the .drawio file in a tEXt chunk, as draw.io writes it.
function exportPng(graph, page, xml, callback, error, cells, theme)
{
  exportPngCanvas(graph, page, function(canvas)
  {
    try
    {
      callback(Editor.writeGraphModelToPng(canvas.toDataURL('image/png'), 'tEXt', 'mxfile',
        encodeURIComponent(drawioFileText(xml))));
    }
    catch (e)
    {
      error(e);
    }
  }, error, cells, theme);
}

// The SVG carries the .drawio file in its content attribute and, unless its
// colors don't adapt, follows the light or dark mode of wherever it is
// shown, as draw.io's SVG export does. What draw.io has its own copy of is
// embedded, the rest is linked as the viewer links it. With cells, only
// those (exportGraphFor).
function exportSvg(graph, page, xml, callback, error, cells)
{
  try
  {
    graph = exportGraphFor(graph, cells);

    var editor = exportEditor(graph);
    var svgRoot = graph.getSvg(svgExportBackground(page), 1, EXPORT_BORDER, null, null, true,
      null, null, null, page.shadow, null, exportTheme(page, 'auto'), (cells != null) ? null : 'diagram', cells);

    if (page.shadow)
    {
      graph.addSvgShadow(svgRoot, null, null, false);
    }

    svgRoot.setAttribute('content', drawioFileText(xml));

    var refs = splitExportLookup(Graph.customFontElements, Graph.fontMapping);
    var links = graph.getExtFontCss(refs.linked);

    editor.embedExtFonts(function(css)
    {
      try
      {
        if (css != null)
        {
          editor.addFontCss(svgRoot, css);
        }

        if (links.length > 0)
        {
          editor.addFontCss(svgRoot, links);
        }

        editor.convertImages(svgRoot, function(svgRoot)
        {
          callback(Graph.xmlDeclaration + '\\n' + Graph.svgDoctype + '\\n' + mxUtils.getXml(svgRoot));
        }, null, exportImageConverter());
      }
      catch (e)
      {
        error(e);
      }
    }, refs.own);
  }
  catch (e)
  {
    error(e);
  }
}

// Share > Export as PNG and SVG: of the diagram, or of the marked cells
// (exportSubject). The PNG in the colors of theme, else as shown
// (exportPngCanvas).
function exportImageFile(format, theme)
{
  var subject = (streamGraph != null) ? exportSubject() : null;

  if (subject == null) return;

  var save = function(data)
  {
    saveFile(imageFileRequest(format, data, subject.name));
  };

  var fail = function(e)
  {
    console.log('[export] ' + format + ' failed', e && e.message);
  };

  if (format === 'png')
  {
    exportPng(streamGraph, currentPage, subject.xml, save, fail, subject.cells, theme);
  }
  else
  {
    exportSvg(streamGraph, currentPage, subject.xml, save, fail, subject.cells);
  }
}

// Runs in the click on the menu entry: the clipboard needs that user
// gesture, so the PNG is handed over as a promise while it renders. Of the
// diagram, or of the marked cells (exportSubject). In the colors of theme,
// else as shown (exportPngCanvas).
function copyPng(theme)
{
  var subject = (streamGraph != null) ? exportSubject() : null;

  if (subject == null) return;

  var graph = streamGraph;
  var page = currentPage;
  var png = new Promise(function(resolve, reject)
  {
    exportPngCanvas(graph, page, function(canvas)
    {
      canvas.toBlob(function(blob)
      {
        if (blob != null)
        {
          resolve(blob);
        }
        else
        {
          reject(new Error('Empty PNG'));
        }
      }, 'image/png');
    }, reject, subject.cells, theme);
  });

  navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]).then(function()
  {
    showCopied();
  }, function(e)
  {
    console.log('[copy-png] failed', e && e.message);
  });
}

// Runs in the click on the menu entry, as copyPng. The SVG is the one
// Export as SVG saves: it carries the .drawio file and follows light or dark
// mode wherever it is pasted. Of the diagram, or of the marked cells
// (exportSubject).
function copySvg()
{
  var subject = (streamGraph != null) ? exportSubject() : null;

  if (subject == null) return;

  var svgType = typeof ClipboardItem.supports === 'function' && ClipboardItem.supports('image/svg+xml');
  var svg = new Promise(function(resolve, reject)
  {
    exportSvg(streamGraph, currentPage, subject.xml, function(markup)
    {
      resolve(svgClipboardTexts(markup, Editor.createSvgDataUri(markup), svgType));
    }, reject, subject.cells);
  });
  var data = {};

  ['text/html', 'text/plain'].concat(svgType ? ['image/svg+xml'] : []).forEach(function(type)
  {
    data[type] = svg.then(function(texts)
    {
      return new Blob([texts[type]], { type: type });
    });
  });

  navigator.clipboard.write([new ClipboardItem(data)]).then(function()
  {
    showCopied();
  }, function(e)
  {
    console.log('[copy-svg] failed', e && e.message);
  });
}

var openMenuBtn = null;

// The shape Explore starts at, as draw.io's (EditorUi.getExploreCell): the
// first marked shape that has a connection (of a marked line, its source),
// else the shape with the most connections; null where no shape has one or
// the viewer has no explorer.
function exploreCell(graph, ids)
{
  if (graph == null || typeof ForceExplorer !== 'function' || ForceExplorer.getConnectionCount == null)
  {
    return null;
  }

  var model = graph.getModel();

  for (var i = 0; i < ids.length; i++)
  {
    var cell = model.getCell(ids[i]);

    if (cell != null && model.isEdge(cell))
    {
      cell = model.getTerminal(cell, true);
    }

    if (cell != null && ForceExplorer.getConnectionCount(graph, cell) > 0)
    {
      return cell;
    }
  }

  var cells = model.getDescendants(model.getRoot());
  var best = null;
  var max = 0;

  for (var j = 0; j < cells.length; j++)
  {
    var count = ForceExplorer.getConnectionCount(graph, cells[j]);

    if (count > max)
    {
      best = cells[j];
      max = count;
    }
  }

  return best;
}

// The words of the explorer, where the viewer's bundle lacks them (draw.io's
// resources, dia.txt)
var EXPLORE_RESOURCES = {
  back: 'Back',
  close: 'Close',
  explore: 'Explore',
  reset: 'Reset',
  selectCellsInDiagram: 'Select cells in diagram',
  zoomIn: 'Zoom In',
  zoomOut: 'Zoom Out'
};

// Share has Explore only where the tool call asked for it (explore: true,
// read with exploreRequested from its input and its result): most diagrams
// have no connections worth following one by one.
var exploreOffered = false;

// Share > Explore: draw.io's explorer (ForceExplorer, in the viewer's
// bundle) over the diagram, from exploreCell. It takes the keyboard while it
// is open, closes with Escape or its close button and then gives the focus
// back to Share.
function exploreDiagram()
{
  var cell = exploreCell(streamGraph, selectedCellIds);

  if (cell == null) return;

  try
  {
    for (var key in EXPLORE_RESOURCES)
    {
      if (mxResources.resources[key] == null)
      {
        mxResources.resources[key] = EXPLORE_RESOURCES[key];
      }
    }

    shareBtn.focus();
    new ForceExplorer(streamGraph, cell, {});
  }
  catch (e)
  {
    console.log('[explore] failed', e && e.message);
  }
}

// What each Share entry (shareMenuEntries) runs, by its action group.name
var MENU_ACTIONS = {
  copy: {
    link: copyLink,
    xml: copyXml,
    png: function() { copyPng(); },
    lightpng: function() { copyPng('light'); },
    svg: copySvg
  },
  export: {
    drawio: exportDrawio,
    png: function() { exportImageFile('png'); },
    lightpng: function() { exportImageFile('png', 'light'); },
    svg: function() { exportImageFile('svg'); }
  },
  present: {
    explore: exploreDiagram
  }
};

// The same by the actions of the entries
var SHARE_ACTIONS = (function()
{
  var actions = {};

  for (var group in MENU_ACTIONS)
  {
    for (var name in MENU_ACTIONS[group])
    {
      actions[group + '.' + name] = MENU_ACTIONS[group][name];
    }
  }

  return actions;
})();

// The entries of Share as of now: what the host and the browser allow, the
// length of the link, whether the tool call asked for Explore and a shape
// can be explored, and whether the PNG is dark, with a light one beside it
function shareEntries()
{
  var link = currentShareLink();
  var explore = (exploreOffered && typeof ForceExplorer === 'function') ?
    exploreCell(streamGraph, selectedCellIds) != null : null;

  return shareMenuEntries(toolbarMenuFormats(app.getHostCapabilities(), browserExportFeatures()),
    selectedCellIds.length > 0, { linkLength: (link != null) ? link.length : 0, explore: explore,
      lightImages: offersLightImages(currentPage, viewerTheme()) });
}

// The glyphs of the Share menu, those of draw.io's Share menu in Fusion
// (Menus.shareMenuGlyphs, TemplateBrowser link): outlines on a 24 grid
var MENU_GLYPHS = {
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/>' +
    '<path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  copy: '<rect x="8.5" y="8.5" width="12" height="12" rx="1.5"/>' +
    '<path d="M15.5 8.5V5A1.5 1.5 0 0 0 14 3.5H5A1.5 1.5 0 0 0 3.5 5v9A1.5 1.5 0 0 0 5 15.5h3.5"/>',
  export: '<path d="M12 4v11M7 10l5 5 5-5M5 19.5h14"/>',
  explore: '<circle cx="12" cy="12" r="8.5"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>'
};

function closeToolbarMenu()
{
  if (openMenuBtn != null)
  {
    openMenuBtn.setAttribute('aria-expanded', 'false');
    openMenuBtn = null;
  }

  toolbarMenuEl.classList.remove('shown');
  toolbarMenuEl.classList.remove('suggestions');
  toolbarMenuEl.classList.remove('share');
  toolbarMenuEl.classList.remove('no-hints');
  toolbarMenuEl.removeAttribute('aria-label');
  toolbarMenuEl.style.maxHeight = '';
  toolbarMenuEl.innerHTML = '';
}

// A menu entry: its label, and where the entry has them, its glyph
// (MENU_GLYPHS) before it and its hint under it. The hint describes the
// entry for screen readers, whose name stays the label.
function toolbarMenuItem(entry, index)
{
  var item = document.createElement('button');
  item.setAttribute('role', 'menuitem');

  if (entry.glyph == null && entry.hint == null)
  {
    item.textContent = entry.label;

    return item;
  }

  item.className = 'with-glyph';

  var glyph = document.createElement('span');
  glyph.className = 'menu-glyph';
  glyph.setAttribute('aria-hidden', 'true');

  if (MENU_GLYPHS[entry.glyph] != null)
  {
    glyph.innerHTML = '<svg viewBox="0 0 24 24">' + MENU_GLYPHS[entry.glyph] + '</svg>';
  }

  var label = document.createElement('span');
  label.className = 'menu-label';
  label.textContent = entry.label;
  item.appendChild(glyph);
  item.appendChild(label);

  if (entry.hint != null)
  {
    var hint = document.createElement('span');
    hint.className = 'menu-hint';
    hint.id = 'toolbar-menu-hint-' + index;
    hint.setAttribute('aria-hidden', 'true');
    hint.textContent = entry.hint;
    item.appendChild(hint);
    item.setAttribute('aria-describedby', hint.id);
  }

  return item;
}

// The menu opens above its button: the iframe ends below the toolbar. The
// default entry, what a click on the button does, comes first in bold, set
// off from the others by a line. A caption ({caption}) starts a group of
// the entries after it, under that caption (the Share menu); a disabled
// entry stays in the menu and keeps the focus, but does nothing. options
// (optional): below, to open under btn, starting at its left edge (the
// questions under the selection badge); className, for its look; label, its
// name for screen readers.
function openToolbarMenu(btn, entries, actions, options)
{
  closeToolbarMenu();
  options = options || {};

  if (options.className != null)
  {
    toolbarMenuEl.classList.add(options.className);
  }

  if (options.label != null)
  {
    toolbarMenuEl.setAttribute('aria-label', options.label);
  }

  var parent = toolbarMenuEl;

  for (var i = 0; i < entries.length; i++)
  {
    (function(entry, index)
    {
      // A group of entries under its caption, named by it for screen readers
      if (entry.caption != null)
      {
        parent = document.createElement('div');
        parent.className = 'menu-group';
        parent.setAttribute('role', 'group');

        var caption = document.createElement('div');
        caption.className = 'menu-caption';
        caption.id = 'toolbar-menu-caption-' + index;
        caption.setAttribute('aria-hidden', 'true');
        caption.textContent = entry.caption;
        parent.setAttribute('aria-labelledby', caption.id);
        parent.appendChild(caption);
        toolbarMenuEl.appendChild(parent);

        return;
      }

      // A line of text, such as the help button's (viewerDiagLines)
      if (entry.info != null)
      {
        var info = document.createElement('div');
        info.className = 'menu-info';
        info.textContent = entry.info;
        parent.appendChild(info);

        return;
      }

      var item = toolbarMenuItem(entry, index);

      if (entry.disabled)
      {
        item.setAttribute('aria-disabled', 'true');
      }

      item.addEventListener('click', function(e)
      {
        if (entry.disabled)
        {
          e.stopPropagation();

          return;
        }

        closeToolbarMenu();
        actions[entry.action]();
      });
      parent.appendChild(item);

      if (entry.isDefault)
      {
        item.classList.add('default');
        var line = document.createElement('div');
        line.className = 'separator';
        line.setAttribute('role', 'separator');
        parent.appendChild(line);
      }
    })(entries[i], i);
  }

  toolbarMenuEl.classList.add('shown');
  openMenuBtn = btn;
  btn.setAttribute('aria-expanded', 'true');

  var rect = btn.getBoundingClientRect();
  var width = toolbarMenuEl.offsetWidth;
  var height = toolbarMenuEl.offsetHeight;

  if (options.below)
  {
    toolbarMenuEl.style.left = Math.max(4, Math.min(rect.left, window.innerWidth - width - 4)) + 'px';
    toolbarMenuEl.style.top = Math.max(4, Math.min(rect.bottom + 4, window.innerHeight - height - 4)) + 'px';
  }
  else
  {
    // Less room above the button than the menu needs (Share with files and
    // the clipboard in a frame of one row): the hints go first, then a menu
    // still too high scrolls in that room
    var room = Math.max(rect.top - 8, Math.min(height, 120));

    if (height > room && toolbarMenuEl.querySelector('.menu-hint') != null)
    {
      toolbarMenuEl.classList.add('no-hints');
      width = toolbarMenuEl.offsetWidth;
      height = toolbarMenuEl.offsetHeight;
    }

    if (height > room)
    {
      toolbarMenuEl.style.maxHeight = room + 'px';
      height = toolbarMenuEl.offsetHeight;
    }

    var left = Math.min(rect.right - width, window.innerWidth - width - 4);
    toolbarMenuEl.style.left = Math.max(4, left) + 'px';
    toolbarMenuEl.style.top = Math.max(4, rect.top - height - 4) + 'px';
  }

  var first = toolbarMenuEl.querySelector('button');

  if (first != null)
  {
    first.focus();
  }
}

// The arrows, Home and End move between the entries of an open menu
toolbarMenuEl.addEventListener('keydown', function(e)
{
  var keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];

  // The repeat of a key held since the menu opened (Enter on its button)
  // doesn't choose the entry that got the focus
  if ((e.key === 'Enter' || e.key === ' ') && e.repeat)
  {
    e.preventDefault();

    return;
  }

  if (keys.indexOf(e.key) < 0)
  {
    return;
  }

  var items = Array.prototype.slice.call(toolbarMenuEl.querySelectorAll('button'));

  if (items.length == 0)
  {
    return;
  }

  var index = items.indexOf(document.activeElement);
  var next = 0;

  if (e.key === 'ArrowDown')
  {
    next = (index + 1) % items.length;
  }
  else if (e.key === 'ArrowUp')
  {
    next = (index <= 0) ? items.length - 1 : index - 1;
  }
  else if (e.key === 'End')
  {
    next = items.length - 1;
  }

  e.preventDefault();
  items[next].focus();
});

function toggleToolbarMenu(btn, entries, actions)
{
  if (openMenuBtn === btn)
  {
    closeToolbarMenu();
  }
  else if (entries.length > 0)
  {
    openToolbarMenu(btn, entries, actions);
  }
}

// Share → its menu (shareEntries): Copy link, Copy and Export, and Explore.
// The entries are those of when it opens, as the selection, the formats
// and the length of the link change.
shareBtn.addEventListener('click', function(e)
{
  e.stopPropagation();

  if (openMenuBtn === shareBtn)
  {
    closeToolbarMenu();
  }
  else
  {
    openToolbarMenu(shareBtn, shareEntries(), SHARE_ACTIONS, { className: 'share' });
  }
});

document.addEventListener('click', function(e)
{
  if (openMenuBtn != null && !toolbarMenuEl.contains(e.target))
  {
    closeToolbarMenu();
  }
});

document.addEventListener('keydown', function(e)
{
  if (e.key === 'Escape' && openMenuBtn != null)
  {
    var btn = openMenuBtn;
    closeToolbarMenu();
    btn.focus();
  }
});

window.addEventListener('resize', closeToolbarMenu);

fullscreenBtn.addEventListener("click", function()
{
  // Toggle: if we're already fullscreen, ask the host to put us back
  // inline. The label is kept in sync via applyDisplayModeLayout when
  // hostContext changes.
  var nextMode = (currentDisplayMode === 'fullscreen') ? 'inline' : 'fullscreen';
  app.requestDisplayMode({ mode: nextMode });
});

// Expand toggle: bump the inline max-height cap so tall diagrams that
// fit-zoom out due to height (not width) can use more vertical real
// estate. Two states — default (inlineHeightCap, up to 720 px) and
// expanded (1000 px). Collapsing shrinks the iframe again: hosts honor
// sendSizeChanged both ways.
document.getElementById('expand-btn').addEventListener('click', function()
{
  var btn = document.getElementById('expand-btn');
  var iconExpand = document.getElementById('expand-icon-expand');
  var iconCollapse = document.getElementById('expand-icon-collapse');
  var isExpanded = document.body.classList.toggle('expanded');
  STREAM_VIEWPORT_MAX_HEIGHT_INLINE = isExpanded
    ? STREAM_VIEWPORT_MAX_HEIGHT_EXPANDED
    : STREAM_VIEWPORT_MAX_HEIGHT_INLINE_DEFAULT;
  iconExpand.style.display = isExpanded ? 'none' : '';
  iconCollapse.style.display = isExpanded ? '' : 'none';
  var label = isExpanded ? 'Collapse to default size' : 'Expand vertically';
  btn.setAttribute('title', label);
  btn.setAttribute('aria-label', label);
  // Resize container to its new natural-fit height (notifies host of
  // the new desired iframe height), then move the camera to the default
  // view so the new vertical real estate gets used: fit-whole, or the
  // readable top of a diagram that is still too tall for that.
  resizeContainerToFit();
  requestAnimationFrame(function()
  {
    defaultFitView();
  });
});

// Zoom controls (custom viewer only; buttons stay hidden otherwise).
// Step = ×1.5 / ×0.667 — small enough to feel under control, big
// enough that two clicks are a meaningful zoom change.
document.getElementById('zoom-in-btn').addEventListener('click', function()
{
  customZoomBy(1.5);
});

document.getElementById('zoom-out-btn').addEventListener('click', function()
{
  customZoomBy(1 / 1.5);
});

// 2-state toggle: when fitted, zoom in to the zoomInTargetScale()
// (fit-to-width for tall/narrow, 100% otherwise) with the top of the
// diagram anchored to the top of the container — for tall diagrams
// this reveals the start of the content rather than the middle. When
// already zoomed in, fall back to fit-whole.
document.getElementById('zoom-fit-btn').addEventListener('click', function()
{
  if (streamGraph == null) return;
  // In the part of the card the user sees now, also when the chat has
  // scrolled it since the last report
  withVisibleContainerArea(function(area)
  {
    if (streamGraph == null) return;
    // Fit whenever the camera is off the fitted view — regardless of how
    // it got there (zoom toggle, mouse pan, interrupted ease). Only when
    // the diagram is already fitted does the button zoom in.
    if (dblclickZoomedIn || !cameraAtFitWhole(area))
    {
      customFitView(area);
      return;
    }
    var t = computeTopAnchoredTransform(zoomInTargetScale(), area);
    if (t != null)
    {
      animateCameraTo(t.s, t.tx, t.ty, 320);
    }
    dblclickZoomedIn = true;
    updateZoomFitButtonUi();
  });
});

// Layout toggle: as-authored ↔ alternative (horizontal or vertical,
// chosen per-diagram in finalizeStreamingView).
layoutBtn.addEventListener('click', function()
{
  var next = (currentLayoutState === 'none') ? layoutAlternativeState : 'none';
  applyLayoutChange(next);
});

var helpBtn = document.getElementById('help-btn');

var VIEWER_HELP_URL = "https://www.drawio.com/docs/manual/generate/ai-assistants/diagram-viewer/";

function openViewerHelp()
{
  openLinkWithFallback(VIEWER_HELP_URL, 'help');
}

// Help → a menu with the help, which opens the diagram viewer page of the
// drawio.com docs through the host (openUrl, because the iframe sandbox lacks
// allow-popups, so window.open / target=_blank don't work), and the lines of
// the tooltip. A click opens it with every pointer, the mouse too (prototype):
// a tooltip shows in no screenshot, and a finger or a pen shows none at all.
helpBtn.addEventListener('click', function(e)
{
  e.stopPropagation();
  toggleToolbarMenu(helpBtn, [{ label: 'Viewer help', action: 'help', isDefault: true }].concat(
    viewerDiagLines(true).map(function(line)
    {
      return { info: line };
    })), { help: openViewerHelp });
});

// Which host draws the frame, and in which browser: Claude Desktop, the
// claude.ai page in a browser and the apps handle a frame each in their own way
function viewerHostLine()
{
  var host = null;
  var ctx = null;

  try
  {
    host = (app.getHostVersion != null) ? app.getHostVersion() : null;
    ctx = (app.getHostContext != null) ? app.getHostContext() : null;
  }
  catch (e)
  {
    // Not connected yet
  }

  // The first that the user agent names: Electron is Claude Desktop's, and
  // Version/… Safari a Safari's (no backslashes: this is in a template)
  var ua = navigator.userAgent || '';
  var engines = ['Electron/[0-9.]+', 'Edg/[0-9.]+', 'Chrome/[0-9.]+', 'Firefox/[0-9.]+',
    'Version/[0-9.]+.*Safari', 'AppleWebKit/[0-9.]+'];
  var engine = null;

  for (var i = 0; i < engines.length && engine == null; i++)
  {
    engine = new RegExp(engines[i]).exec(ua);
  }

  var parts = [(host != null) ? host.name + ' ' + host.version : 'not known yet'];

  if (ctx != null && ctx.platform != null)
  {
    parts.push(ctx.platform);
  }

  if (ctx != null && ctx.displayMode != null)
  {
    parts.push(ctx.displayMode);
  }

  parts.push((engine != null) ? engine[0].replace(/ .*Safari$/, ' Safari') : 'browser not known');

  return parts.join(' · ');
}

function viewerDiagAgo(t)
{
  var s = Math.max(0, Math.round((Date.now() - t) / 1000));

  return (s < 120) ? s + ' s ago' : Math.round(s / 60) + ' min ago';
}

// What the viewer saw last (viewerDiag): the tool and whether the diagram
// takes presses, the last press and where it landed, what the cursor tool
// made of it, what the chat was told, the last error in the frame, and how
// long ago the frame was loaded (a host that loads it again resets the tool),
// and the build where no line above names it (withBuild)
function viewerDiagLines(withBuild)
{
  var lines = [];
  var shown = toolGroupEl.style.display !== 'none' && toolbarEl.style.display !== 'none';

  if (shown)
  {
    var rect = toolGroupEl.getBoundingClientRect();

    if (rect.width == 0 || rect.bottom > window.innerHeight || rect.right > window.innerWidth)
    {
      shown = 'outside the frame';
    }
  }

  lines.push('Tool: ' + ((viewerTool === 'select') ? 'cursor' : 'hand') +
    ' · diagram ' + ((customViewerInteractive && streamGraph != null) ? 'ready' : 'not ready') +
    ' · tools ' + ((shown === true) ? 'shown' : (shown || 'hidden')) +
    ' · ' + selectedCellIds.length + ' marked');

  var p = viewerDiag.pointer;

  lines.push('Last pointer: ' + ((p == null) ? 'none yet' : p.type + ', ' + p.pointerType +
    ((p.pointerType === 'mouse' && p.button > 0) ? ' button ' + p.button : '') +
    ', on ' + p.place + ', ' + viewerDiagAgo(p.at) + ' (' + viewerDiag.presses + ' presses, ' +
    viewerDiag.moves + ' moves in the last)'));

  var o = viewerDiag.outcome;

  lines.push('Last result: ' + ((o == null) ? 'none yet' : o.text + ', ' + viewerDiagAgo(o.at)));

  var c = viewerDiag.chat;

  lines.push('Chat told: ' + ((c == null) ? 'nothing yet' : c.text + ', ' + viewerDiagAgo(c.at)));

  var err = window.__DRAWIO_LAST_ERROR;

  lines.push('Last error: ' + ((err == null) ? 'none' : err.message + ', ' + viewerDiagAgo(err.at)));
  lines.push('Host: ' + viewerHostLine());
  lines.push('Frame ' + window.innerWidth + '×' + window.innerHeight + ', loaded ' +
    viewerDiagAgo(viewerDiag.started) + ((viewerDiag.resets > 0) ? ', diagram reset ' +
    viewerDiag.resets + '×' : '') + ((withBuild) ? ', viewer ' + window.__DRAWIO_BUILD : ''));

  return lines;
}

// Its tooltip names the viewer's build: a host can keep an app's HTML from an
// earlier deploy, which the tool result's _buildId doesn't show
function refreshViewerDiag()
{
  // Not yet set while the script runs
  if (helpBtn == null)
  {
    return;
  }

  helpBtn.title = 'Viewer help (viewer ' + window.__DRAWIO_BUILD + ')\\n' + viewerDiagLines().join('\\n');
}

function noteViewerOutcome(text)
{
  viewerDiag.outcome = { text: text, at: Date.now() };
  console.log('[diag]', text);
  refreshViewerDiag();
}

function noteViewerChat(text)
{
  viewerDiag.chat = { text: text, at: Date.now() };
  refreshViewerDiag();
}

function viewerDiagPlace(target)
{
  var el = (target != null && target.nodeType !== 1) ? target.parentNode : target;

  if (el == null || typeof el.closest !== 'function')
  {
    return 'the frame';
  }

  var toolBtn = el.closest('#tool-group button');

  if (toolBtn != null)
  {
    return (toolBtn.id === 'select-tool-btn') ? 'the cursor tool' : 'the hand tool';
  }

  if (el.closest('#help-btn') != null)
  {
    return 'help';
  }

  if (el.closest('#toolbar-menu') != null)
  {
    return 'menu';
  }

  if (el.closest('.selection-badge') != null)
  {
    return 'the selection badge';
  }

  if (el.closest('#toolbar') != null)
  {
    return 'the toolbar';
  }

  return (containerEl.contains(el)) ? 'the diagram' : el.tagName.toLowerCase();
}

// Every press, seen first (on the window, capturing), before a handler
// can stop it; those on the help button and its menu are left out, so
// that they show the press before
['pointerdown', 'pointerup', 'pointercancel'].forEach(function(name)
{
  window.addEventListener(name, function(e)
  {
    var place = viewerDiagPlace(e.target);

    if (place === 'help' || place === 'menu')
    {
      return;
    }

    if (name === 'pointerdown')
    {
      viewerDiag.presses++;
      viewerDiag.moves = 0;
    }

    viewerDiag.pointer = { type: name, pointerType: e.pointerType || 'unknown', button: e.button,
      place: place, at: Date.now() };
    refreshViewerDiag();
  }, true);
});

window.addEventListener('pointermove', function(e)
{
  if (e.buttons !== 0)
  {
    viewerDiag.moves++;
  }
}, true);

helpBtn.addEventListener('pointerenter', refreshViewerDiag);
helpBtn.addEventListener('focus', refreshViewerDiag);
refreshViewerDiag();

// The tooltips of the toolbar's buttons and of the selection badge, drawn in
// the page. The browser's own tooltip (the title) shows only once a real mouse
// has rested on the button for a while, and in no screenshot, so whoever moves
// the mouse through the DevTools protocol (Claude in Chrome, a test) never
// sees it. While the mouse is on such an element its title moves into the
// tip, so the browser's tooltip doesn't show as well, and comes back when the
// mouse leaves: the code that sets the titles stays as it is, and a title set
// meanwhile (the help button's lines) goes into the tip.
var viewerTipEl = document.getElementById('viewer-tip');
// The element under the mouse whose title the tip holds
var viewerTipHost = null;
var viewerTipTimer = null;
// When the last tip went away: along the toolbar the next shows at once
var viewerTipHiddenAt = 0;
var VIEWER_TIP_DELAY = 500;

var viewerTipObserver = new MutationObserver(function()
{
  if (viewerTipHost != null && viewerTipHost.hasAttribute('title'))
  {
    holdViewerTip(viewerTipHost);

    if (viewerTipEl.classList.contains('shown'))
    {
      showViewerTip();
    }
  }
});

function viewerTipHostOf(el)
{
  var host = (el != null && el.closest != null) ? el.closest('[title], [data-viewer-tip]') : null;

  return (host != null && (host.closest('#toolbar') != null ||
    host.classList.contains('selection-badge'))) ? host : null;
}

function holdViewerTip(host)
{
  var text = host.getAttribute('title');

  if (text != null)
  {
    host.setAttribute('data-viewer-tip', text);
    host.removeAttribute('title');
  }
}

function hideViewerTip()
{
  clearTimeout(viewerTipTimer);

  if (viewerTipEl.classList.contains('shown'))
  {
    viewerTipEl.classList.remove('shown');
    viewerTipHiddenAt = Date.now();
  }
}

// The mouse left: the title goes back where it was
function releaseViewerTip()
{
  hideViewerTip();
  viewerTipObserver.disconnect();

  if (viewerTipHost != null)
  {
    var text = viewerTipHost.getAttribute('data-viewer-tip');

    viewerTipHost.removeAttribute('data-viewer-tip');
    viewerTipHost.removeAttribute('aria-describedby');

    if (text != null && !viewerTipHost.hasAttribute('title'))
    {
      viewerTipHost.setAttribute('title', text);
    }

    viewerTipHost = null;
  }
}

function showViewerTip()
{
  var host = viewerTipHost;
  var text = (host != null) ? host.getAttribute('data-viewer-tip') : null;
  var r = (host != null && host.isConnected) ? host.getBoundingClientRect() : null;

  // Hidden meanwhile, as the badge when the selection is cleared
  if (text == null || text === '' || r == null || r.width === 0)
  {
    hideViewerTip();

    return;
  }

  // Measured at the left edge, where nothing narrows it
  viewerTipEl.style.left = '0px';
  viewerTipEl.style.top = '0px';
  viewerTipEl.textContent = text;

  var gap = 6;
  var w = viewerTipEl.offsetWidth;
  var h = viewerTipEl.offsetHeight;
  var vw = document.documentElement.clientWidth;
  var vh = document.documentElement.clientHeight;
  var x = Math.max(gap, Math.min(r.left + r.width / 2 - w / 2, vw - w - gap));
  var y = r.top - h - gap;

  if (y < gap)
  {
    y = Math.max(gap, Math.min(r.bottom + gap, vh - h - gap));
  }

  viewerTipEl.style.left = Math.round(x) + 'px';
  viewerTipEl.style.top = Math.round(y) + 'px';
  host.setAttribute('aria-describedby', 'viewer-tip');
  viewerTipEl.classList.add('shown');
}

// A mouse or a pen that hovers; a finger shows no tooltip
document.addEventListener('pointerover', function(e)
{
  if (e.pointerType !== 'mouse' && e.pointerType !== 'pen')
  {
    return;
  }

  var host = viewerTipHostOf(e.target);

  if (host === viewerTipHost)
  {
    return;
  }

  releaseViewerTip();

  if (host != null && host.getAttribute('title'))
  {
    viewerTipHost = host;
    holdViewerTip(host);
    viewerTipObserver.observe(host, { attributes: true, attributeFilter: ['title'] });
    viewerTipTimer = setTimeout(showViewerTip,
      (Date.now() - viewerTipHiddenAt < 600) ? 0 : VIEWER_TIP_DELAY);
  }
}, true);

document.addEventListener('pointerout', function(e)
{
  if (viewerTipHost != null && (e.relatedTarget == null ||
    !viewerTipHost.contains(e.relatedTarget)))
  {
    releaseViewerTip();
  }
}, true);

// A press, the wheel or a key hides it until the mouse comes back, as the
// browser's own does; the title stays in the tip meanwhile, so the browser
// doesn't show its own instead
['pointerdown', 'wheel', 'keydown'].forEach(function(name)
{
  window.addEventListener(name, function()
  {
    clearTimeout(viewerTipTimer);

    if (viewerTipEl.classList.contains('shown'))
    {
      viewerTipEl.classList.remove('shown');
      // Not along the toolbar: the next waits again
      viewerTipHiddenAt = 0;
    }
  }, true);
});

window.addEventListener('blur', releaseViewerTip);

// When the tab becomes visible, re-notify our size so the host can
// re-measure the iframe. Don't call customFitView here — that would
// reset any zoom/pan the user has applied. Stale-layout cases get
// caught by the resize handler below.
document.addEventListener('visibilitychange', function()
{
  if (!document.hidden && currentXml && streamGraph != null)
  {
    notifySize('visibilitychange');
  }
});

// Re-fit the camera when the iframe is resized. Fullscreen layout uses
// flex 1 1 auto on the container, so its clientHeight changes with the
// window without triggering a host-context-changed. Snap-fit so the
// camera tracks the resize instantly.
//
// EXCEPT when the user has explicitly zoomed in (dblclickZoomedIn).
// Claude.ai resizes the iframe in response to scroll / sendSizeChanged
// feedback after layout; without this gate, every such resize wipes
// the user's zoom state without flipping the Fit button icon (the
// resize path doesn't touch dblclickZoomedIn). The user can hit Fit
// to refit on demand.
window.addEventListener('resize', function()
{
  if (streamGraph == null) return;
  if (dblclickZoomedIn) return;
  // During an active stream a snap-fit kills any in-flight eased
  // transition the moment Claude.ai's sendSizeChanged feedback fires
  // (which it does whenever the diagram visually grows). Use the
  // smooth path so the camera keeps gliding instead of jumping.
  streamFollowNewCells(streamGraph, false);
});

// Drops the button labels ("Open in draw.io", "Share", the layout-issues chip)
// when the toolbar is too narrow to show them whole: a squeezed label ends in
// an ellipsis (CSS), and this hides the labels instead; narrower still, the
// icons wrap to a second row. Measured with the labels shown each time:
// when the toolbar's width changes, when a button is shown or hidden, and
// when a label changes ("Copied!").
function toolbarLabelsTight()
{
  if (toolbarEl.scrollWidth > toolbarEl.clientWidth)
  {
    return true;
  }

  var labels = toolbarEl.querySelectorAll('button span');

  // A label squeezed to nothing counts too (offsetWidth 0 in a shown button);
  // a hidden one has no scroll width
  for (var i = 0; i < labels.length; i++)
  {
    if (labels[i].parentNode.offsetWidth > 0 && labels[i].scrollWidth > labels[i].clientWidth)
    {
      return true;
    }
  }

  return false;
}

// The toolbar's groups, each a pill: one with no button shown is left out,
// so no empty frame is drawn. A class, not a style: the MutationObserver
// below watches the styles.
var toolbarGroups = Array.prototype.slice.call(toolbarEl.querySelectorAll('.group'));

function toolbarGroupShown(group)
{
  for (var i = 0; i < group.children.length; i++)
  {
    if (group.children[i].style.display !== 'none')
    {
      return true;
    }
  }

  return false;
}

function updateToolbarGroups()
{
  toolbarGroups.forEach(function(group)
  {
    group.classList.toggle('empty', group.style.display === 'none' || !toolbarGroupShown(group));
  });
}

function fitToolbarLabels()
{
  var heightBefore = toolbarEl.offsetHeight;
  updateToolbarGroups();
  toolbarEl.classList.remove('compact', 'chip-compact');
  var tight = toolbarLabelsTight();

  // The layout-issues chip gives up its label first
  if (tight && fixLayoutBtn != null && fixLayoutBtn.style.display != 'none')
  {
    toolbarEl.classList.add('chip-compact');
    tight = toolbarLabelsTight();
  }

  if (tight)
  {
    toolbarEl.classList.add('compact');
  }

  // A wrapped (or unwrapped) toolbar changes the room left for the diagram
  if (heightBefore > 0 && toolbarEl.offsetHeight != heightBefore)
  {
    resizeContainerToFit();
  }
}

if (typeof ResizeObserver !== 'undefined')
{
  new ResizeObserver(fitToolbarLabels).observe(toolbarEl);
}

new MutationObserver(fitToolbarLabels).observe(toolbarEl,
  { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style'] });

app.connect().then(function()
{
  // Pick up the initial displayMode + safeAreaInsets after handshake.
  applyDisplayModeLayout();

  var caps = app.getHostCapabilities();

  // Share lists what the host declares (toolbarMenuFormats) when it opens
  console.log('[export] host capabilities', JSON.stringify(caps));
});
    </script>
    ${semanticJs
      ? '<!-- The semantic engine (shared/semantic, bundled by src/semantic-bundle.js): defines\n' +
        '         DrawioSemantic, which lays out a create_semantic_diagram description while it streams\n' +
        '         and converts Mermaid, PlantUML and CSV as the server does (shared/convert).\n' +
        '         After the script above, whose icon table, icon resolver and shorthand expansion it reads. -->\n' +
        '    <script>' + semanticJs + '<\/script>'
      : ''
    }
  </body>
</html>`;
}

/**
 * Strip the trailing ESM `export{...}` statement and emit `var <name> = <local>`
 * aliases so the bundle works when inlined as a classic <script>. ESM modules
 * can't be loaded that way (export is a syntax error) and Blob-URL `import()`
 * fails inside our sandboxed iframe (no allow-same-origin).
 *
 * @param {string} raw - Bundle source ending in `export{a as X, b as Y, ...}`.
 * @param {object} aliasMap - { globalVarName: exportedName }. Each entry adds
 *   one `var <globalVarName> = <localName>;` line after the (stripped) bundle.
 * @returns {string} Processed bundle.
 */
function stripEsmExportsAndAlias(raw, aliasMap, bundleLabel)
{
  // Find the LAST export{...} statement. Bundles may have a trailing
  // license banner comment after the export, so we don't anchor to end.
  const exportRegex = /export\s*\{([^}]+)\}\s*;?/g;
  let exportMatch = null;
  let m;

  while ((m = exportRegex.exec(raw)) !== null)
  {
    exportMatch = m;
  }

  if (exportMatch == null)
  {
    throw new Error("Could not find export statement in " + bundleLabel);
  }

  const entries = {};

  exportMatch[1].split(",").forEach(function(e)
  {
    const parts = e.trim().split(/\s+as\s+/);
    const local = parts[0];
    const exported = parts[1] || parts[0];
    entries[exported] = local;
  });

  // Publish via globalThis (not `var X = ...`) because we wrap the bundle
  // in an IIFE below — `var` inside the IIFE wouldn't reach the global.
  const aliasLines = Object.keys(aliasMap).map(function(globalName)
  {
    const exportedName = aliasMap[globalName];
    const local = entries[exportedName];

    if (local == null)
    {
      throw new Error("Could not find '" + exportedName + "' export in " + bundleLabel);
    }

    return "globalThis." + globalName + " = " + local + ";";
  });

  // Splice the export statement out and wrap the result in an IIFE.
  //
  // Two bundles inlined as classic scripts in the same page would otherwise
  // share the global lexical environment. Top-level `let`/`const` use the
  // same minifier names across bundles (e.g. `let Nr = ...`) — when the
  // second bundle hits its own `let Nr`, the parser throws
  // "Identifier 'Nr' has already been declared" and aborts the whole
  // bundle script. The IIFE gives each bundle its own scope.
  const before = raw.slice(0, exportMatch.index);
  const after = raw.slice(exportMatch.index + exportMatch[0].length);

  return "(function(){\n" +
         before + "\n" +
         aliasLines.join("\n") + "\n" +
         after + "\n" +
         "})();\n";
}

/**
 * Read the app-with-deps.js bundle, strip ESM exports, and create a local App alias.
 *
 * @param {string} raw - The raw content of app-with-deps.js.
 * @returns {string} The processed bundle with exports stripped and App alias added.
 */
export function processAppBundle(raw)
{
  return stripEsmExportsAndAlias(raw, { App: "App" }, "app-with-deps.js");
}

/**
 * Process the drawio-mermaid bundle. The bundle has shipped in two
 * formats: an ESM build with `export{...}` at the end, and a self-
 * contained IIFE that already assigns `globalThis.mxMermaidToDrawio`
 * itself. Detect which one we're looking at and only run the ESM
 * strip-and-alias path when there's actually an export statement —
 * otherwise return the bundle as-is (the IIFE publishes the global it-
 * self, and stripping wouldn't find anything to strip).
 */
export function processMermaidBundle(raw)
{
  if (!/export\s*\{[^}]*\}/.test(raw))
  {
    return raw;
  }

  return stripEsmExportsAndAlias(raw, { mxMermaidToDrawio: "mxMermaidToDrawio" }, "drawio-mermaid.min.js");
}

/**
 * Process the drawio-elk bundle. Two bundle formats have shipped:
 *
 *   - ESM: ends with `export { default, ElkLayout, ElkAdapter, ElkApplier }`.
 *     Stripped + IIFE-wrapped + aliased to globalThis here.
 *   - IIFE: self-contained, ends with `var ELK=(()=>{...})(); var ElkLayout=ELK.ElkLayout,...; ELK=ELK.default;`.
 *     Already publishes the four globals; pass through as-is.
 *
 * Detect which format by looking for an `export {...}` statement.
 */
export function processElkBundle(raw)
{
  if (!/export\s*\{[^}]*\}/.test(raw))
  {
    return raw;
  }

  return stripEsmExportsAndAlias(raw,
    {
      ELK: "default",
      ElkLayout: "ElkLayout",
      ElkAdapter: "ElkAdapter",
      ElkApplier: "ElkApplier"
    },
    "drawio-elk.min.js");
}

// ── Diagram validation ───────────────────────────────────────────────────────

var iconResolver = null;

/** The resolver for `icon=` names, built on first use (~10 ms). */
export function getIconResolver()
{
  if (iconResolver == null)
  {
    iconResolver = createIconResolver(ICON_TABLE, ICON_DATA);
  }

  return iconResolver;
}

/**
 * Warnings for `icon=` names that matched no icon: the cell keeps its style
 * and renders as a plain rectangle, so the model should rename it or search.
 */
export function unresolvedIconWarnings(unresolved)
{
  return unresolved.map(function(u)
  {
    return "icon=" + u.name + (u.id != null ? " (cell " + u.id + ")" : "") + " matched no icon" +
      (u.container ? " for a container: only AWS groups (icon=aws vpc, aws private subnet, aws account, " +
        "aws region, aws auto scaling group, …) can hold other shapes; style other containers yourself" :
        ": name the provider and the service as the provider calls it (icon=aws lambda, " +
        "icon=azure functions, icon=gcp pub sub, icon=kubernetes pod), or call search_shapes and use its style") +
      ". It renders as a plain rectangle.";
  });
}

// The start tags of cells and their <object>/<UserObject> wrappers, read
// attribute by attribute in either quotes, so a `>` or an `id="…"` inside a
// value is part of that value: [{name, attrs, selfClosing, end}], the values
// decoded, `end` just past the tag.
function diagramCellTags(xml)
{
  var tags = [];
  var tagRegex = /<(mxCell|object|UserObject)\b((?:\s+[^\s=\/>"']+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  var tagMatch;

  while ((tagMatch = tagRegex.exec(xml)) !== null)
  {
    var attrs = {};
    var attrRegex = /\s+([^\s=\/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    var m;

    while ((m = attrRegex.exec(tagMatch[2])) !== null)
    {
      attrs[m[1]] = decodeXmlValue((m[2] != null) ? m[2] : m[3]);
    }

    tags.push({ name: tagMatch[1], attrs: attrs, selfClosing: tagMatch[3] === "/",
      end: tagMatch.index + tagMatch[0].length });
  }

  return tags;
}

// An attribute value as a parser reads it: a line break or tab written as such
// is a space, entities and character references are decoded.
function decodeXmlValue(value)
{
  var entities = { lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&" };

  return value.replace(/\r\n|[\r\n\t]/g, " ").replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, function(ref, name)
  {
    if (name.charAt(0) !== "#")
    {
      return (entities[name] != null) ? entities[name] : ref;
    }

    var code = (name.charAt(1) === "x") ? parseInt(name.substring(2), 16) : parseInt(name.substring(1), 10);

    return (code > 0 && code <= 0x10FFFF) ? String.fromCodePoint(code) : ref;
  });
}

/**
 * Validate draw.io XML and return errors/warnings: first whether it is
 * well-formed XML at all (the viewer draws nothing otherwise), then the
 * structure draw.io needs. No XML parser needed.
 *
 * @param {string} xml - Raw draw.io XML string.
 * @returns {{errors: string[], warnings: string[]}}
 */
function validateDiagramXml(xml)
{
  var errors = [];
  var warnings = [];

  // 0. Well-formed XML (shared/xml-check.js, the tool server's check)
  var notWellFormed = wellFormedError(xml);

  if (notWellFormed != null)
  {
    errors.push("The XML is " + notWellFormed + " — the viewer can't draw it until that is fixed");
  }

  // 1. XML comments
  if (xml.indexOf("<!--") >= 0)
  {
    errors.push("XML comments (<!-- -->) are forbidden — remove all comments");
  }

  // 2. Collect the ids of all cells and their <object>/<UserObject> wrappers.
  // An id is unique on its page: every page of an <mxfile> has its own 0 and 1.
  var tags = diagramCellTags(xml);
  var allIds = new Set();
  var pageIds = new Set();
  var duplicateIds = [];
  var pageStarts = [];
  var pageRegex = /<diagram\b/g;
  var pageMatch;
  var page = 0;

  while ((pageMatch = pageRegex.exec(xml)) !== null)
  {
    pageStarts.push(pageMatch.index);
  }

  for (var t = 0; t < tags.length; t++)
  {
    var id = tags[t].attrs.id;

    if (id == null)
    {
      continue;
    }

    if (page < pageStarts.length && tags[t].end > pageStarts[page])
    {
      while (page < pageStarts.length && tags[t].end > pageStarts[page])
      {
        page++;
      }

      pageIds = new Set();
    }

    if (pageIds.has(id))
    {
      duplicateIds.push(id);
    }
    else
    {
      pageIds.add(id);
    }

    allIds.add(id);
  }

  if (duplicateIds.length > 0)
  {
    errors.push("Duplicate IDs: " + duplicateIds.join(", "));
  }

  // 3. Check structural cells
  if (!allIds.has("0"))
  {
    errors.push("Missing root cell with id=\"0\" — every diagram needs <mxCell id=\"0\"/>");
  }

  if (!allIds.has("1"))
  {
    errors.push("Missing default layer cell with id=\"1\" parent=\"0\" — every diagram needs <mxCell id=\"1\" parent=\"0\"/>");
  }

  // 4. The mxCell elements, for detailed checks
  for (var i = 0; i < tags.length; i++)
  {
    var tag = tags[i];

    if (tag.name !== "mxCell")
    {
      continue;
    }

    var attrs = tag.attrs;
    var isSelfClosing = tag.selfClosing;

    var isEdge = attrs.edge === "1";
    var isVertex = attrs.vertex === "1";

    // 5. Self-closing edge cells (missing mxGeometry)
    if (isEdge && isSelfClosing)
    {
      errors.push("Edge id=\"" + (attrs.id || "?") + "\" is self-closing — every edge must contain <mxGeometry relative=\"1\" as=\"geometry\"/> as a child element");
    }

    // 6. Edge without mxGeometry child (non-self-closing but still missing it)
    if (isEdge && !isSelfClosing)
    {
      // Check if the block between > and </mxCell> contains mxGeometry
      var closing = /<\/mxCell\s*>/g;
      closing.lastIndex = tag.end;
      var closed = closing.exec(xml);
      var closingIdx = (closed != null) ? closed.index : -1;

      if (closingIdx >= tag.end)
      {
        var body = xml.substring(tag.end, closingIdx);

        if (body.indexOf("mxGeometry") < 0)
        {
          errors.push("Edge id=\"" + (attrs.id || "?") + "\" has no <mxGeometry> child — edges must contain <mxGeometry relative=\"1\" as=\"geometry\"/>");
        }
      }
    }

    // 7. Dangling source/target references
    if (attrs.source && !allIds.has(attrs.source))
    {
      warnings.push("Edge id=\"" + (attrs.id || "?") + "\" references source=\"" + attrs.source + "\" which does not exist");
    }

    if (attrs.target && !allIds.has(attrs.target))
    {
      warnings.push("Edge id=\"" + (attrs.id || "?") + "\" references target=\"" + attrs.target + "\" which does not exist");
    }

    // 8. Dangling parent references (skip "0" and "1" which are structural)
    if (attrs.parent && attrs.parent !== "0" && !allIds.has(attrs.parent))
    {
      warnings.push("Cell id=\"" + (attrs.id || "?") + "\" references parent=\"" + attrs.parent + "\" which does not exist");
    }

    // 9. Cell with source/target but missing edge="1"
    if ((attrs.source || attrs.target) && !isEdge)
    {
      warnings.push("Cell id=\"" + (attrs.id || "?") + "\" has source/target attributes but is missing edge=\"1\"");
    }
  }

  return { errors: errors, warnings: warnings };
}

// ── Shape search ── imported from ../../shared/shape-search.js (buildTagMap, searchShapes)

// The tag map over the ~10,000-shape index, built once per index rather than
// once per server, and only when the first search needs it: building it costs
// ~100 ms of CPU and several MB. The Node server builds a server per session
// and the Worker one per request, and building the map for each of them
// overloaded the Worker's session Durable Objects at ~20 new sessions per
// second (2026-09-30). The map is read-only after the build, so every server
// shares it.
var tagMapCache = new WeakMap();

function getTagMap(shapeIndex)
{
  var tagMap = tagMapCache.get(shapeIndex);

  if (tagMap == null)
  {
    tagMap = buildTagMap(shapeIndex);
    tagMapCache.set(shapeIndex, tagMap);
  }

  return tagMap;
}

// ── Fallback for clients without an MCP Apps UI ──────────────────────────────

/**
 * A draw.io editor URL carrying the whole diagram in its fragment, in the
 * formats the mcp-tool-server hands back: XML as a raw #R link (no "pop"
 * effect, unlike the app's "Open in draw.io" button, see
 * generateDrawioEditUrl), Mermaid as #create={type:"mermaid"}, which draw.io
 * converts, since without the app nothing has converted it to XML. The
 * fragment never leaves the browser, so the diagram isn't sent anywhere by
 * opening it.
 *
 * @param {string} data - draw.io XML, or Mermaid source for type "mermaid"
 *   (the editor converts and lays that out itself).
 * @param {"xml"|"mermaid"} type
 * @param {string} linkBase - the editor link up to its hash (editorLinkBase)
 * @returns {string}
 */
function drawioEditorUrl(data, type, linkBase)
{
  // encodeURIComponent throws on half of a surrogate pair ("URI malformed"),
  // which failed the whole call: such a half becomes U+FFFD, as UTF-8
  // encoders write it, and the check of the diagram names it to the model.
  const text = data.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, function(c)
  {
    return (c.length === 2) ? c : "\uFFFD";
  });
  const compressed = pako.deflateRaw(encodeURIComponent(text));
  const base64 = btoa(Array.from(compressed, function(b)
  {
    return String.fromCharCode(b);
  }).join(""));

  if (type === "xml")
  {
    return linkBase + "#R" + encodeURIComponent(base64);
  }

  const createObj = { type: type, compressed: true, data: base64, effect: "pop" };

  if (type === "mermaid")
  {
    createObj.version = MERMAID_DEFAULTS_VERSION;
  }

  return linkBase + "#create=" + encodeURIComponent(JSON.stringify(createObj));
}

/**
 * Whether client capabilities declare that the client renders MCP Apps UI
 * resources — the `io.modelcontextprotocol/ui` capability carrying the app
 * mime type. A plain MCP client (Codex CLI, a terminal agent, a script)
 * declares nothing, gets the tool's JSON payload, and never renders the
 * diagram at all; that's who the fallback URL is for.
 *
 * The declaration is the primary signal; createServer also records when the
 * client actually fetches the app resource, which covers a host that renders
 * through its own negotiation without declaring this capability.
 *
 * @param {object|null|undefined} capabilities - as sent in `initialize`
 * @returns {boolean}
 */
export function capabilitiesDeclareUi(capabilities)
{
  try
  {
    const ui = getUiCapability(capabilities);

    return ui != null && Array.isArray(ui.mimeTypes) &&
      ui.mimeTypes.includes(RESOURCE_MIME_TYPE);
  }
  catch (e)
  {
    return false;
  }
}

/**
 * Clients that declare the UI capability but never render the app, by the
 * `clientInfo` they send in `initialize`. ChatGPT Work runs a plugin's own
 * MCP server (the plugin page's starter prompts insert a plugin:// mention)
 * through OpenAI's hosted Codex harness. The harness declares the capability,
 * but the page shows its calls as a "Made N tool calls" line and never the
 * app, so users got neither the diagram nor the link (2026-10-31). The same
 * server reached as the app (an app:// mention, client "openai-mcp") renders.
 * The harness is a Codex build without a release version; the Codex app and
 * CLI send their real version and keep their declaration.
 */
var UI_DECLARED_NOT_RENDERED = [{ name: "codex-mcp-client", version: "0.0.0" }];

/**
 * What `initialize` says about the client and the app: "renders" when it
 * declares the UI capability (capabilitiesDeclareUi), "hidden" when it
 * declares it but is one of the clients known not to render
 * (UI_DECLARED_NOT_RENDERED), "none" when it doesn't declare it. A client
 * that declares nothing can still render (Claude.ai often doesn't declare it
 * up front), which is why only "hidden" is treated as certain.
 *
 * @param {object|null|undefined} capabilities - as sent in `initialize`
 * @param {object|null|undefined} clientInfo - as sent in `initialize`
 * @returns {"renders"|"hidden"|"none"}
 */
export function clientUiState(capabilities, clientInfo)
{
  if (!capabilitiesDeclareUi(capabilities))
  {
    return "none";
  }

  var hidden = UI_DECLARED_NOT_RENDERED.some(function(client)
  {
    return clientInfo != null && clientInfo.name === client.name &&
      clientInfo.version === client.version;
  });

  return hidden ? "hidden" : "renders";
}

/** Whether `initialize` says the client renders the app (clientUiState). */
export function clientRendersUi(capabilities, clientInfo)
{
  return clientUiState(capabilities, clientInfo) === "renders";
}

/**
 * Whether a message is an MCP 2026-07-28 client asking what the server speaks
 * (`server/discover`) without declaring that it renders the app. The HTTP
 * entries answer it as 2025-era, with the 400 that every such client got
 * before they spoke the new protocol, and it goes on with `initialize`. A host
 * can render without declaring it (Claude.ai often did before 2026-07-28,
 * where it does declare it), and only a session ties its fetch of the app to
 * a later tool call (uiSession); on the new protocol it would get the "open
 * in draw.io" link with every diagram it shows.
 *
 * A malformed envelope is left to the new protocol, which says what is wrong.
 *
 * @param {*} message - the parsed body of the request
 */
export function discoversWithoutUi(message)
{
  const params = message != null && message.method === "server/discover" ? message.params : null;
  const envelope = params != null ? params._meta : null;
  const capabilities = envelope != null ? envelope[CLIENT_CAPABILITIES_META_KEY] : null;

  return capabilities != null && typeof capabilities === "object" && !Array.isArray(capabilities) &&
    clientUiState(capabilities, envelope[CLIENT_INFO_META_KEY]) === "none";
}

/**
 * clientUiState for the client a request came from. Under MCP 2026-07-28 every
 * request carries the client's capabilities and name (`ctx.mcpReq.envelope`);
 * before it, they are the ones the client sent this server in `initialize`.
 */
function clientUiStateOf(server, ctx)
{
  const envelope = ctx != null && ctx.mcpReq != null ? ctx.mcpReq.envelope : null;

  if (envelope != null && envelope[CLIENT_CAPABILITIES_META_KEY] != null)
  {
    return clientUiState(envelope[CLIENT_CAPABILITIES_META_KEY], envelope[CLIENT_INFO_META_KEY]);
  }

  return clientUiState(server.server.getClientCapabilities(),
    server.server.getClientVersion());
}

/**
 * Adds an "open in draw.io" text block for clients that don't render the
 * app, and nothing at all for the ones that do — without it those clients
 * get a JSON payload and no diagram anywhere.
 *
 * For most of them the server only knows that the client didn't declare the
 * UI capability, and some of those do show the diagram (Claude.ai), so the
 * note stays a condition. Worded as a fact ("assume the user can't see this
 * one", 1.4.5), Claude showed the diagram and told the user it didn't.
 *
 * For a "hidden" client (clientUiState) the server knows the user sees
 * nothing, and the condition was ignored: the model in ChatGPT Work assumed
 * the diagram showed and left the link out. That note says so and first
 * points the model at the draw.io app's create_diagram: ChatGPT Work offers
 * the same server as the plugin's MCP server, which never renders, and as
 * the app, which does. A model can't copy a link of several KB reliably (in
 * Work, its copy broke off after 447 characters), and a shorter link would
 * have to store the diagram, which the service doesn't do.
 *
 * Everything the app does to a diagram (Mermaid conversion, the ELK
 * postLayout, libavoid routing) happens inside it, so an XML URL carries the
 * model's own coordinates — worth saying out loud when a layout was
 * requested. Mermaid is handed to the editor as Mermaid and laid out there,
 * including the ELK layout when it was requested: that one is selected in
 * the source itself, so it survives the trip.
 *
 * @param {Array} content - the tool result's content blocks, appended to
 * @param {boolean} rendersInline - whether the client renders the app
 * @param {boolean} hidden - whether the client is known not to show it
 * @param {string} data - XML, or the Mermaid source for type "mermaid"
 * @param {"xml"|"mermaid"} type
 * @param {string|null} postLayout - the requested postLayout, if any
 * @param {string} linkBase - the editor link up to its hash (editorLinkBase)
 * @param {string} [tool] - the tool that was called, when it isn't
 *   create_diagram: the one whose arguments the app's tool takes too
 */
function appendOpenUrl(content, rendersInline, hidden, data, type, postLayout, linkBase, tool)
{
  if (rendersInline) return;

  // Mermaid carries its layout in the source, so a requested ELK layout does
  // survive into the editor — select it before the URL is built (draw.io runs
  // the layout when it converts the Mermaid behind the link).
  if (type === "mermaid" && postLayout === "elk" && isFlowchartSource(data))
  {
    data = withElkLayout(data);
  }

  // The mark of newly drawn edges is for the app's viewer (edgeVersions)
  if (type === "xml")
  {
    data = edgeVersions.take(data).xml;
  }

  // draw.io converts Mermaid and CSV behind a #create= link, but not
  // PlantUML, which only the viewer converts here: no link, a redraw.
  if (type === "plantuml")
  {
    content.push({ type: "text", text: (hidden ?
      "This client doesn't show draw.io diagrams, so the user can't see this " +
      "one. If another draw.io " + (tool || "create_diagram") + " tool is available to you that " +
      "shows diagrams in the conversation (the draw.io app in ChatGPT), call " +
      "that one with the same arguments. Otherwise" :
      "If this client doesn't show the diagram inline:") +
      " a draw.io link can't carry PlantUML, so to give the user a link to " +
      "the diagram in the draw.io editor, draw it again with create_diagram " +
      "as `mermaid` or `xml`." });

    return;
  }

  var note = hidden ?
    "This client doesn't show draw.io diagrams, so the user can't see this " +
    "one. If another draw.io " + (tool || "create_diagram") + " tool is available to you that " +
    "shows diagrams in the conversation (the draw.io app in ChatGPT), call " +
    "that one with the same arguments. Otherwise give the user this link, " +
    "which opens the diagram in the draw.io editor:\n" :
    "If this client doesn't show the diagram inline, open it in the " +
    "draw.io editor (give the user this link):\n";

  note += drawioEditorUrl(data, type, linkBase);

  if (type === "xml" && postLayout)
  {
    note += "\n\nNOTE: the layout pass runs in the inline viewer, so that " +
      "link opens the diagram with the coordinates you supplied.";
  }

  content.push({ type: "text", text: note });
}

/**
 * The note that ends every create_diagram result: the user sees the diagram
 * itself, so the reply after it can be short.
 *
 * Without it the model summarized the diagram the user was looking at:
 * with a client that renders the app, the median answer after the diagram
 * shrank from 408 to 115 output tokens with Sonnet and from 605 to 97 with
 * Opus, and ended 1.3 and 4.3 s sooner (`claude -p`, November 2026, see
 * AGENTS.md). It stays the last block, after the link and any warnings,
 * and leaves room for what the user asked for, for redrawing, and for the
 * reference's offer of a next step. Only where the client is known to
 * render the app does it say that the user sees the diagram in the chat;
 * elsewhere the link may be how they see it (appendOpenUrl), and the reply
 * is short besides that link.
 *
 * A "hidden" client never shows the diagram, and appendOpenUrl has just
 * told the model so. There the note claims nothing about what the user
 * sees and doesn't make the link optional: in ChatGPT Work the model
 * already took a conditional note as leave to drop the link.
 *
 * Result text only: the tool definitions stay as they are, since a changed
 * definition means a new review of the ChatGPT app.
 *
 * @param {Array} content - the tool result's content blocks, appended to
 * @param {boolean} rendersInline - whether the client renders the app
 * @param {boolean} hidden - whether the client is known not to show it
 */
function appendAnswerNote(content, rendersInline, hidden)
{
  var note;

  if (rendersInline)
  {
    note = "The user already sees this diagram in the chat, so don't " +
      "describe or list what it shows. Once you're done drawing, reply in " +
      "at most two sentences unless the user asked for an explanation: for " +
      "example what you assumed or changed, or an offer of a next step.";
  }
  else if (hidden)
  {
    note = "Don't describe or list what the diagram shows: the user will " +
      "look at it themselves. Once you're done drawing, reply in at most " +
      "two sentences besides the link unless the user asked for an " +
      "explanation: for example what you assumed or changed, or an offer " +
      "of a next step.";
  }
  else
  {
    note = "The user sees the diagram itself, inline or through the link, " +
      "so don't describe or list what it shows. Once you're done drawing, " +
      "reply in at most two sentences besides the link, if you give it, " +
      "unless the user asked for an explanation: for example what you " +
      "assumed or changed, or an offer of a next step.";
  }

  content.push({ type: "text", text: note });
}

// ── Server ───────────────────────────────────────────────────────────────────

// The CSP of the app resource. icons.diagrams.net: remote icon images
// referenced by search_shapes icon-service results (shape=image styles).
// fonts.googleapis.com / fonts.gstatic.com: Google fonts of fontSource styles
// (the viewer links the font CSS, which loads the font files), e.g. Recursive
// in Mermaid 12 diagrams. The redirect domains are where the viewer's links
// go: Open in draw.io and Help. app.diagrams.net is a connect domain only for
// ChatGPT's fullscreen "Open in draw.io" button: it takes the target the
// viewer passes to setOpenInAppUrl only from the connect domains or the
// widget domain, and otherwise opens ui.domain (Not Found). The viewer
// fetches nothing from there. A self-hosted editor (DRAWIO_BASE_URL) is added
// to both lists for the same two links (withEditorOrigin); the viewer still
// loads its images from app.diagrams.net.
var RESOURCE_DOMAINS = ["https://viewer.diagrams.net", "https://app.diagrams.net", "https://icons.diagrams.net",
  "https://fonts.googleapis.com", "https://fonts.gstatic.com"];
var CONNECT_DOMAINS = ["https://viewer.diagrams.net", "https://app.diagrams.net",
  "https://fonts.googleapis.com", "https://fonts.gstatic.com"];
var REDIRECT_DOMAINS = ["https://app.diagrams.net", "https://www.drawio.com"];

/** A list of CSP domains with the origin of the editor link added. */
function withEditorOrigin(domains, linkBase)
{
  var origin = new URL(linkBase).origin;

  return domains.indexOf(origin) === -1 ? domains.concat([origin]) : domains;
}

// The description of explore (exploreArgument): every model reads it with
// each call, so it stays at a few words.
var EXPLORE_DESCRIPTION = "Mind maps, flowcharts, trees only. Usually omit.";

// The values create_diagram accepts for its pass options (its inputSchema uses
// them) — also the only arguments recovered when a model writes them into the
// XML string (leakedArguments).
var XML_OPTION_VALUES =
{
  postLayout: ["elk"],
  direction: ["vertical", "horizontal"],
  routing: ["libavoid"],
};

// An argument read through normalizeOptionValue before it is validated, so
// null, "none", another case or LR/TB pass instead of failing the call.
// z.preprocess advertises the schema it wraps, so tools/list doesn't change.
// An optional schema goes inside: outside, .optional() lets only undefined
// through and null would fail before it is mapped. A value the schema still
// rejects goes on as the model wrote it, so the error quotes it.
function lenient(name, schema)
{
  return z.preprocess(function(value)
  {
    var normalized = normalizeOptionValue(name, value);

    return schema.safeParse(normalized).success ? normalized : value;
  }, schema);
}

// z.enum with the message zod 3 gave, which quotes the value the model wrote
// ("Invalid enum value. Expected 'libavoid', received 'Orthogonal'"): zod 4's
// own names only the values allowed. A missing value keeps zod's message.
function optionEnum(values)
{
  return z.enum(values,
  {
    error: function(issue)
    {
      if (issue.input === undefined)
      {
        return undefined;
      }

      var received = (typeof issue.input === "string") ? "'" + issue.input + "'" : typeof issue.input;

      return "Invalid enum value. Expected " + values.map(function(value)
      {
        return "'" + value + "'";
      }).join(" | ") + ", received " + received;
    }
  });
}

// An input schema listed in tools/list as zod 3 listed it, the listing the
// directories (OpenAI, Claude) reviewed: zod 4's toJSONSchema leaves
// additionalProperties out where other keys are dropped (false before) and
// writes {} where they are passed on (true before). It writes the metadata
// over the schema's own; what a call may send doesn't change.
function listedObject(object, otherKeys)
{
  return object.meta({ additionalProperties: otherKeys });
}

// explore of create_diagram and create_semantic_diagram: Explore in the
// viewer's Share menu. Listed as an optional boolean with a few words, as
// every model sees it with each call; read with exploreRequested, so a value
// other than true or "true" leaves Explore out instead of failing the call.
function exploreArgument()
{
  return z.preprocess(function(value)
  {
    return (value === undefined) ? undefined : exploreRequested(value);
  }, z.boolean().optional()).describe(EXPLORE_DESCRIPTION);
}

// The first words of the Mermaid diagram types draw.io converts, as
// mermaidDiagramType returns them (lowercased). A Mermaid diagram passed as
// create_diagram's xml is recognized by them; the list in the tool
// description names the types of the reference.
var MERMAID_DIAGRAM_TYPES =
[
  "flowchart", "graph", "sequencediagram", "classdiagram", "classdiagram-v2",
  "statediagram", "statediagram-v2", "erdiagram", "gantt", "pie", "journey",
  "gitgraph", "mindmap", "timeline", "quadrantchart", "xychart", "xychart-beta",
  "sankey", "sankey-beta", "requirementdiagram", "c4context", "c4container",
  "c4component", "c4dynamic", "c4deployment", "block", "block-beta",
  "architecture", "architecture-beta", "packet", "packet-beta", "kanban",
  "radar", "radar-beta", "treemap", "treemap-beta", "treeview-beta",
  "venn-beta", "ishikawa-beta", "zenuml", "wardley-beta", "eventmodeling",
  // Converted too, though the reference doesn't teach them
  "eventmodeling-beta", "flowchart-elk", "swimlane-beta", "usecase-beta",
  "agentflow-beta", "cynefin-beta", "railroad-beta", "railroad-ebnf-beta",
  "railroad-abnf-beta", "railroad-peg-beta",
];

function isMermaidSource(text)
{
  return MERMAID_DIAGRAM_TYPES.indexOf(mermaidDiagramType(text)) !== -1;
}

// PlantUML and draw.io CSV are converted in the viewer, with draw.io's own
// converters, as in draw.io's Arrange > Insert > Advanced: PlantUML with
// drawio-plantuml (mxPlantUmlToDrawio, loaded from the CDN when a diagram
// needs it), CSV with the CSV import in the viewer bundle. The server only
// checks what would fail there, so the model can correct it.

var FORMAT_NAMES = { mermaid: "Mermaid", plantuml: "PlantUML", csv: "CSV" };

/**
 * What the model is told about a converted diagram: for one converted here,
 * what it got and how to change it; for a type left to the viewer, that
 * draw.io's converter there draws it and the server checked less.
 *
 * @param {string} format - "mermaid", "plantuml" or "csv"
 * @param {object} conversion - convertSource's result
 * @param {string} [postLayout] - a postLayout the server didn't apply
 * @param {boolean} [elk] - the viewer lays the cells out again with ELK
 * @returns {string}
 */
export function convertedNote(format, conversion, postLayout, elk)
{
  var name = FORMAT_NAMES[format] || format;

  if (conversion.xml == null)
  {
    var type = typeName(format, conversion.type);
    var what = conversion.reason != null ? name + " with " + conversion.reason + " is" :
      name + (type != null ? " " + type : "") + " diagrams are";

    return "Note: " + what + " converted by draw.io's own " + (format === "csv" ? "import" : "converter") +
      " in the viewer, not on the server, so this result has no draw.io XML and the server checked " +
      (format === "mermaid" ? "only the header" : "only the outline") + ".";
  }

  var st = conversion.stats || {};
  var parts = [];

  if (st.nodes != null)
  {
    parts.push(st.nodes + (conversion.type === "sequence" ? " participants" : (conversion.type === "er" ? " tables" : " shapes")));
  }

  if (st.edges != null)
  {
    parts.push(st.edges + (conversion.type === "sequence" ? " messages" : (conversion.type === "er" ? " relationships" : " connectors")));
  }

  if (st.groups)
  {
    parts.push(st.groups + " groups");
  }

  return "Converted from " + name + " (" + conversion.type + ") on the server into editable draw.io cells" +
    (parts.length > 0 ? " (" + parts.join(", ") + ")" : "") + ", laid out and styled; the XML above is the diagram. " +
    "To change it, send the changed " + name + " again; for what " + name + " can't say (moving or restyling single " +
    "shapes), pass this XML as `xml` instead." +
    (elk ? " The viewer lays it out again with ELK (postLayout); to change it as XML, start from the diagram as shown, " +
      "which the viewer sends you, not from this XML." : "") +
    (postLayout ? " postLayout was not applied: the server laid out the diagram." : "");
}

// The line PlantUML starts with (@startuml, @startmindmap, @startgantt, …)
// and the one it ends with.
// spaces of the line itself only: \s would read on over empty lines, from
// each of them again
var PLANTUML_START = /^[^\S\r\n\u2028\u2029]*@start[a-z]+\b/im;
var PLANTUML_END = /^[^\S\r\n\u2028\u2029]*@end[a-z]+\b/im;

/**
 * Whether the text is PlantUML: it has an @start… line. Mermaid and draw.io
 * XML never do, so a PlantUML diagram passed as xml or mermaid is recognized.
 *
 * @param {string} text
 * @returns {boolean}
 */
function isPlantUmlSource(text)
{
  return typeof text === "string" && PLANTUML_START.test(text);
}

/**
 * What is wrong with a PlantUML diagram before it is converted, or null.
 *
 * @param {string} text
 * @returns {string|null}
 */
function plantUmlProblem(text)
{
  if (!PLANTUML_START.test(text) || !PLANTUML_END.test(text))
  {
    return "PlantUML needs its @start and @end lines: wrap the diagram in @startuml and @enduml " +
      "(or the @start… and @end… lines of its type, such as @startmindmap and @endmindmap).";
  }

  return null;
}

/**
 * The CSV as draw.io's CSV import reads it: its configuration lines start
 * with # in the first column, so blank lines before them are removed.
 *
 * @param {string} text
 * @returns {string}
 */
function trimCsv(text)
{
  return text.replace(/^(?:[ \t]*\r?\n)+/, "");
}

/**
 * The PlantUML or CSV source in create_diagram's arguments, or null. Like
 * the server, it counts a format only when its text is more than white space,
 * since some hosts send the parameters a call doesn't use as "". The viewer
 * reads the tool input with it, so it draws what the result will carry and
 * leaves an XML or Mermaid diagram beside an empty plantuml or csv alone.
 *
 * @param {object} args - the tool input, possibly partial
 * @returns {{format: string, text: string}|null} the CSV trimmed by trimCsv
 */
function sourceArgument(args)
{
  if (args == null)
  {
    return null;
  }

  if (typeof args.plantuml === "string" && args.plantuml.trim().length > 0)
  {
    return { format: "plantuml", text: args.plantuml };
  }

  if (typeof args.csv === "string" && args.csv.trim().length > 0)
  {
    return { format: "csv", text: trimCsv(args.csv) };
  }

  return null;
}

/**
 * What is wrong with a draw.io CSV before it is imported, or null: it needs a
 * header line and a data line after the # configuration lines, and the
 * orgchart layout needs a draw.io bundle the chat view doesn't load (the
 * server's conversion draws it in layers).
 *
 * @param {string} text - trimmed by trimCsv
 * @param {boolean} [converted] - the server converts this CSV
 * @returns {string|null}
 */
function csvProblem(text, converted)
{
  var lines = text.split("\n");
  var index = 0;
  var orgChart = text.indexOf("mxOrgChartLayout") >= 0;

  while (index < lines.length && lines[index].charAt(0) === "#")
  {
    var line = lines[index].replace(/\r$/, "");
    var colon = line.indexOf(":");

    if (line.charAt(1) !== "#" && colon > 0 && line.substring(1, colon).trim() === "layout" &&
      line.substring(colon + 1).trim() === "orgchart")
    {
      orgChart = true;
    }

    index++;
  }

  var data = lines.slice(index).filter(function(l)
  {
    return l.trim().length > 0;
  });

  if (data.length < 2)
  {
    return "The CSV needs a header line and at least one data line after its # configuration lines.";
  }

  if (orgChart && !converted)
  {
    return "The orgchart layout isn't available here. Use `# layout: verticaltree` (or horizontaltree, " +
      "verticalflow, horizontalflow, organic, circle or auto) instead.";
  }

  return null;
}

// Which routing rules an edge was drawn for (shared/edge-version.js)
var edgeVersions = createEdgeVersions();

/**
 * Whether a diagram has lines that libavoid drew before, with the key read as
 * XML reads it: a character of it can be written as a reference.
 *
 * @param {string} xml - draw.io XML
 * @returns {boolean}
 */
function hasRoutedLines(xml)
{
  return /libavoidRouting\s*=/.test(xml.replace(/&#(?:x0*([0-9a-f]{1,2})|0*([0-9]{1,3}));/gi, function(all, hex, dec)
  {
    return String.fromCharCode((hex != null) ? parseInt(hex, 16) : parseInt(dec, 10));
  }));
}

/**
 * The passes every XML diagram goes through before the payload goes anywhere
 * (create_diagram after the repair and the shorthand expansion, and
 * create_semantic_diagram).
 *
 * @param {string} xml - draw.io XML
 * @param {boolean} [placed] - true for XML the model placed itself, which
 *   gets room for its edge labels (makeRoomForEdgeLabels)
 * @returns {string}
 */
function finishDiagramXml(xml, placed)
{
  // Repair the model: edges to the nearest common ancestor of their
  // terminals (LLM XML parks them on the layer, which renders fine but lays
  // out wrong — ELK reads an edge in the frame of the node containing it, so
  // a connector between two cells inside one container escapes it,
  // jgraph/drawio-mcp#64), a geometry for edges written without one (they
  // don't render at all), and containers grown around children they would
  // clip. Same repairs as the desktop CLI's --normalize; doing them here
  // keeps the layout pass free of hierarchy side effects, and the
  // open-in-draw.io URL carries the corrected diagram too.
  xml = normalizeDiagram(xml).xml;
  // Diagrams the model placed itself: where the label of a straight edge
  // has no room between its shapes (a grid's columns 180 px apart leave 20
  // to 40 px), the gap opens by what is missing and everything beyond it
  // moves, so the first diagram shown has room for its labels. Layouts of
  // their own (the semantic engine, the converters) reserve that room.
  if (placed)
  {
    xml = makeRoomForEdgeLabels(xml).xml;
  }
  // A waypoint less than 3 px off a fixed connection point's line is moved
  // onto it: off by a pixel, the router adds a jog of that size at the
  // shape, and an arrowhead on it points along the side.
  xml = snapWaypoints(xml).xml;
  // Where a line turns back at its shape (a loop beside a flowchart's
  // column), the lane moves out until the arrowhead and the corner behind it
  // have room. The engine's own layouts keep that distance themselves.
  if (placed)
  {
    xml = makeRoomForArrows(xml).xml;
  }
  // Edges end at labels outside the shape (labelPerimeter=1, as on icons
  // from draw.io's sidebar): a connection from below ends under the icon's
  // name instead of crossing it. New cells only - draw.io keeps existing
  // diagrams as they are.
  xml = addLabelPerimeters(xml).xml;
  // Edge labels: the label gap (the line stops at the text, no white box),
  // and on straight horizontal edges the label sits just above the line
  // where it fits.
  xml = fitEdgeLabels(xml).xml;

  return xml;
}

/**
 * The semantic diagram types create_semantic_diagram offers by default, on
 * request: its description has the model take it only when the user asks
 * for a quick or economical diagram (describeTool's onRequest), and use
 * create_diagram otherwise. The types that passed the blind judgement on the
 * held-out prompts (SEMANTIC_TYPES_READY); offered for every request, they
 * failed the live judgement for Sonnet on flowcharts without lanes
 * (shared/semantic/MEASUREMENTS.md, ninth measurement), so they are
 * offered only on request (shared/semantic/FAST-MODE.md).
 */
export const SEMANTIC_TYPES_ON = ["flowchart", "swimlane"];

/**
 * The types that passed that judgement on the held-out prompts, for both
 * models and on three runs: what DRAWIO_SEMANTIC_TYPES=on offers. Adding a
 * type to SEMANTIC_TYPES_ON changes tools/list (a new review of the ChatGPT
 * app).
 */
export const SEMANTIC_TYPES_READY = ["flowchart", "swimlane"];

/**
 * How the tool reads placement: every node names its cell (row, col) in one
 * grid for the whole diagram. The variant the judgement was made with
 * (`semantic-rows` in bench/), so the description, the schema, the server's
 * layout and the viewer's preview all use it.
 */
const SEMANTIC_HINTS = "ask";

/**
 * What the tool tells the model after the size rule refused a description
 * (shared/semantic/index.js says it is too large). As XML: sent on as
 * "larger", models took create_diagram's Mermaid with ELK for a large
 * flowchart, which lost every judgement. No number, so a model doesn't cut
 * the description down to it. The viewer finds this sentence in the error
 * and shows the user a note instead of an error.
 */
export const SEMANTIC_TOO_LARGE_NEXT = "Draw it with create_diagram instead, as XML you place yourself, with all of " +
  "its content. Don't shorten the description to fit.";

/**
 * The semantic types to offer from a comma-separated list
 * (DRAWIO_SEMANTIC_TYPES): the supported ones, in the order given. Unset,
 * the default; "on" (or "true", "1"), the types that passed the judgement,
 * also in a list ("on,er"); empty or "off", none. A type that is described
 * as another one (swimlane as a flowchart, network as an architecture)
 * brings that one along, so the description names a type of the enum.
 *
 * @param {string|undefined} value
 * @returns {string[]}
 */
/**
 * The formats create_diagram converts on the server (shared/convert), from
 * DRAWIO_CONVERT: unset, `on`, `true` or `1` all of them (mermaid, plantuml,
 * csv), `off` (or `false`, `0`) none, so every diagram source is converted in
 * the viewer by draw.io's own converters, as before; a comma list the
 * formats it names.
 *
 * @param {string|undefined} value
 * @returns {string[]}
 */
export function resolveConvertFormats(value)
{
  if (value == null || /^\s*(on|true|1)?\s*$/i.test(String(value)))
  {
    return CONVERT_FORMATS.slice();
  }

  if (/^\s*(off|false|0)\s*$/i.test(String(value)))
  {
    return [];
  }

  return String(value).split(",").map(function(t) { return t.trim().toLowerCase(); })
    .filter(function(t, i, all) { return CONVERT_FORMATS.indexOf(t) >= 0 && all.indexOf(t) === i; });
}

export function resolveSemanticTypes(value)
{
  if (value == null)
  {
    return SEMANTIC_TYPES_ON.slice();
  }

  var out = [];
  var add = function(t)
  {
    // the description of a swimlane is the flowchart's, and a network's the
    // architecture's (SEMANTIC_DESCRIBED_BY): the type it names is offered too
    var by = SEMANTIC_DESCRIBED_BY[t];

    if (by != null && out.indexOf(by) < 0 && SEMANTIC_SUPPORTED_TYPES.indexOf(by) >= 0)
    {
      out.push(by);
    }

    if (SEMANTIC_SUPPORTED_TYPES.indexOf(t) >= 0 && out.indexOf(t) < 0)
    {
      out.push(t);
    }
  };

  String(value).split(",").forEach(function(t)
  {
    t = t.trim().toLowerCase();

    if (t === "on" || t === "true" || t === "1")
    {
      SEMANTIC_TYPES_READY.forEach(add);
    }
    else
    {
      add(t);
    }
  });

  return out;
}

// A list in a description read as the engine reads it (readList in
// shared/semantic/spec.js), so the call doesn't fail on what the viewer's
// preview already draws: its JSON text, one item alone, items as one string
// with `|` between them, and null for none. JSON text that doesn't parse
// goes on as written, and fails.
function jsonList(value)
{
  if (value == null)
  {
    return undefined;
  }

  if (typeof value === "string" && /^\s*[\[{]/.test(value))
  {
    try
    {
      JSON.parse(value);
    }
    catch (e)
    {
      return value;
    }
  }

  var list = readSemanticList(value);

  // an entry that is null (a trailing comma's) is no entry
  return Array.isArray(list) ? list.filter(function(item) { return item != null; }) : list;
}

// A text in a description as the engine reads it (str in
// shared/semantic/spec.js): a number for its text, null for none.
function looseText(value)
{
  if (value === null)
  {
    return undefined;
  }

  return (typeof value === "number" || typeof value === "boolean") ? String(value) : value;
}

// A row or a column: a whole number, or its text ("2", "2.0").
function looseInteger(value)
{
  if (value === null || value === "")
  {
    return undefined;
  }

  return (typeof value === "string" && /^\s*\d+(\.0*)?\s*$/.test(value)) ? Number(value) : value;
}

// The rows of a table: a list, or one string with `|` between them; a row
// may be an object ({name, type, key}).
function fieldList(value)
{
  var rows = jsonList(value);

  return Array.isArray(rows) ? rows.map(semanticFieldText) : rows;
}

// A whole number, listed as `"type": "integer"` alone, as in the schema the
// benchmark ran with: zod 4's .int() also lists the safe-integer range as
// minimum and maximum. So the check is a refinement, with zod 3's message,
// and the type comes from the metadata, which toJSONSchema writes over the
// schema's own.
function semanticInteger()
{
  return z.number().refine(Number.isInteger, { error: "Expected integer, received float" })
    .meta({ type: "integer" });
}

// One key of a node, an edge or a group from its JSON Schema
// (describeSchema): the same type and description, read leniently. An empty
// description isn't listed (zod 4 would list it as "").
function semanticProperty(prop, required)
{
  var schema = (prop.type === "integer") ? semanticInteger() :
    (prop.type === "array") ? z.array(z.string()) : z.string();
  var read = (prop.type === "integer") ? looseInteger : (prop.type === "array") ? fieldList : looseText;
  var loose = z.preprocess(read, required ? schema : schema.optional());

  return prop.description ? loose.describe(prop.description) : loose;
}

// The entries of nodes, edges or groups: the keys of the schema, any other
// key passed on to the engine. `alias` fills the required keys from what the
// engine also reads (a node that is its id alone, `source` for `from`).
function semanticItems(list, alias)
{
  var shape = {};
  var required = list.items.required || [];

  Object.keys(list.items.properties).forEach(function(key)
  {
    shape[key] = semanticProperty(list.items.properties[key], required.indexOf(key) >= 0);
  });

  return z.array(z.preprocess(alias, listedObject(z.object(shape).passthrough(), true)));
}

// A node or a group may be its id alone, and its label stands for a missing id.
function namedItem(item)
{
  if (typeof item === "string" || typeof item === "number")
  {
    return { id: String(item) };
  }

  return (item != null && typeof item === "object" && item.id == null && item.label != null) ?
    Object.assign({}, item, { id: item.label }) : item;
}

// `source` and `target` are read as `from` and `to`.
function edgeItem(item)
{
  if (item != null && typeof item === "object" && ((item.from == null && item.source != null) ||
      (item.to == null && item.target != null)))
  {
    return Object.assign({}, item, { from: item.from != null ? item.from : item.source,
      to: item.to != null ? item.to : item.target });
  }

  return item;
}

/**
 * How a change of a diagram drawn from a description keeps its layout: the
 * model passes the layout of this result back with the changed description
 * (shared/semantic/keep.js). Without it every shape could move.
 *
 * @param {string} layout - the layout of the result
 * @returns {string}
 */
function semanticChangeNote(layout)
{
  return "To change this diagram, call create_semantic_diagram again with layout \"" + layout + "\" and the whole changed " +
    "description: the same ids, and the same row and col for what stays where it is. Pass this layout also when you add, " +
    "move or renumber cells: then only what the change needs room for moves, and without it every shape can move.";
}

/**
 * The input schema of create_semantic_diagram for the types offered. The
 * keys, their types and what the model reads about them come from
 * describeSchema (shared/semantic/description.js), the schema the benchmark
 * ran with; the values are read as the engine reads them, so a call doesn't
 * fail on what the viewer's preview already drew. Keys the schema doesn't
 * name (`lanes`, `direction`) go on to the engine.
 *
 * @param {string[]} offered - the types offered
 * @returns {object} a zod object
 */
function semanticInputSchema(offered)
{
  var schema = describeSemanticSchema(offered, { hints: SEMANTIC_HINTS });
  var props = schema.properties;
  // a list is described where the measured schema describes it, and not otherwise
  var describe = function(zodSchema, prop)
  {
    return prop.description ? zodSchema.describe(prop.description) : zodSchema;
  };
  var shape =
  {
    // any case and the engine's aliases (erd, schema); a type that isn't
    // offered goes on as written, so the error quotes it
    type: z.preprocess(function(value)
    {
      var name = semanticTypeName(value);

      return (offered.indexOf(name) >= 0) ? name : value;
    // The size rules (MAX_NODES, MAX_NODES_WITHOUT_LANES) aren't named here:
    // with the limit in this text Sonnet left steps out to stay under it, so
    // the model describes the whole diagram and the server sends one that is
    // too large to create_diagram (SEMANTIC_TOO_LARGE_NEXT).
    }, optionEnum(offered)).describe("The diagram type."),
    title: z.preprocess(looseText, z.string().optional()).describe("A title shown above the diagram."),
  };

  // The layout of the last result, for a change (shared/semantic/keep.js).
  // Any text: one that isn't a layout is drawn anew with a warning.
  if (props.layout != null)
  {
    shape.layout = semanticProperty(props.layout, false);
  }

  shape.nodes = describe(z.preprocess(jsonList, semanticItems(props.nodes, namedItem)), props.nodes);
  shape.edges = describe(z.preprocess(jsonList, semanticItems(props.edges, edgeItem).optional()), props.edges);

  if (props.groups != null)
  {
    shape.groups = describe(z.preprocess(jsonList, semanticItems(props.groups, namedItem).optional()), props.groups);
  }

  shape.explore = exploreArgument();

  return listedObject(z.object(shape).passthrough(), true);
}

/**
 * How long a 2026-07-28 client may keep what it fetched (`ttlMs`, required by
 * the spec on these results; earlier clients never see it). The lists only
 * change with a release, so an hour. The app's HTML also has to follow a fix
 * to the viewer and the CDN versions baked into it, so five minutes.
 */
var LIST_TTL_MS = 60 * 60 * 1000;
var APP_TTL_MS = 5 * 60 * 1000;

function cacheHintsFor(cacheScope)
{
  var list = { ttlMs: LIST_TTL_MS, cacheScope: cacheScope };

  return {
    "server/discover": list,
    "tools/list": list,
    "resources/list": list,
    "resources/templates/list": list,
    "resources/read": { ttlMs: APP_TTL_MS, cacheScope: cacheScope },
  };
}

/**
 * Create a new MCP server instance with the create_diagram tool + UI resource.
 *
 * @param {string} html - The pre-built, self-contained HTML string.
 * @param {object} [options] - Options.
 * @param {string} [options.domain] - Widget domain for ChatGPT sandbox rendering (e.g. "https://mcp.draw.io").
 * @param {string} [options.xmlReference] - XML generation reference, returned by get_drawio_reference for format "xml".
 * @param {string} [options.mermaidReference] - Mermaid syntax reference, returned by get_drawio_reference for format "mermaid".
 * @param {Array} [options.shapeIndex] - Shape search index array from search-index.json.
 * @param {string|null} [options.iconServiceUrl] - Base URL of the draw.io icon service used to supplement sparse search_shapes results (default: icons.diagrams.net). Pass null to disable icon supplementation.
 * @param {string} [options.buildId] - Build identifier (git SHA + timestamp). Echoed back in every tool response as `_buildId` so you can confirm which deploy you're hitting.
 * @param {string} [options.drawioBaseUrl] - The draw.io editor the link for clients without an MCP Apps UI opens (DRAWIO_BASE_URL, see editorLinkBase), added to the CSP's connect and redirect domains. The same value as buildHtml's, which sets "Open in draw.io".
 * @param {string[]} [options.semanticTypes] - The semantic diagram types create_semantic_diagram offers (default SEMANTIC_TYPES_ON); without any, the tool isn't registered. The engine runs without ELK here, so ER schemas of more than 16 tables go on the grid too, whose search stops at a work limit.
 * @param {object} [options.uiSession] - The two "does this client render the app" signals, for a server that lives for one request rather than a whole session (both HTTP entries, the Cloudflare Worker and the Node server, build one per request, so it never sees the client's initialize): `declared` is whether the client declared the UI capability at initialize (clientUiState "renders"), `hidden` whether it declared it but is known not to render (clientUiState "hidden"), and the async `markResourceRead()` / `resourceRead()` record and look up that it fetched the app resource. Omitted, both signals come from the request itself (MCP 2026-07-28, where each one carries the client's capabilities) or from this server instance, which then has to live as long as the session (the stdio server). Over HTTP, a 2026-07-28 client that declares nothing when it connects is sent to a session instead (discoversWithoutUi).
 * @param {"legacy"|"modern"} [options.era] - The protocol the server is built for, as the SDK passes it to a server factory: "modern" is MCP 2026-07-28, "legacy" (default) the revisions with `initialize` and sessions.
 * @param {"public"|"private"} [options.cacheScope] - Whether a cache shared between callers may keep the lists and the app (MCP 2026-07-28 `cacheScope`). They are the same for everyone, so "public" by default; "private" for a server behind a token.
 * @returns {McpServer}
 */
export function createServer(html, options = {})
{
  const { domain, xmlReference = "", mermaidReference = "", shapeIndex = null,
    iconServiceUrl = DEFAULT_ICON_SERVICE_URL, buildId = "unknown", drawioBaseUrl, uiSession = null,
    semanticTypes = SEMANTIC_TYPES_ON, convertFormats = CONVERT_FORMATS, era = "legacy", cacheScope = "public" } = options;
  const linkBase = editorLinkBase(drawioBaseUrl);
  // The version clients see in serverInfo is the package version, so it moves
  // with each release instead of drifting from package.json/server.json.
  const server = new McpServer({ name: "drawio-mcp-app", version: pkg.version },
  {
    cacheHints: cacheHintsFor(cacheScope),
    // The server never announces a changed list. The SDK advertises that it
    // does, and a 2026-07-28 client would then hold a subscriptions/listen
    // stream open for nothing. Earlier clients can't (GET is a 405), so what
    // they are told stays as it was.
    ...(era === "modern" ? { capabilities: { tools: { listChanged: false }, resources: { listChanged: false } } } : {}),
  });

  const resourceUri = "ui://drawio/mcp-app.html";

  // Set once this session's client fetches the app resource — see
  // clientUiState / appendOpenUrl.
  let uiResourceRead = false;

  /**
   * Whether this session's client renders the app (see appendOpenUrl): it
   * declared the UI capability, or it has fetched the app resource.
   *
   * @param {object} ctx - the SDK's context of the tool call
   */
  async function rendersInline(ctx)
  {
    if (uiSession == null)
    {
      return clientUiStateOf(server, ctx) === "renders" || uiResourceRead;
    }

    return uiSession.declared || uiResourceRead || await uiSession.resourceRead();
  }

  /** Whether this session's client is known not to show the app. */
  function hiddenUi(ctx)
  {
    return uiSession == null ? clientUiStateOf(server, ctx) === "hidden" :
      uiSession.hidden === true;
  }

  /**
   * The result of a diagram converted here (shared/convert): the XML after
   * the passes every XML diagram gets, what was converted, what was left
   * out, the link for clients without the app and the note on the answer.
   */
  async function convertedResult(conversion, format, postLayout, swapNote, explore, ctx)
  {
    // Drawn just now, so its edges get today's routing in the viewer
    var xml = absolutizeImageUrls(finishDiagramXml(edgeVersions.mark(conversion.xml)));
    var payload = { xml: xml, converted: format, _buildId: buildId };

    if (explore === true)
    {
      payload.explore = true;
    }
    // A Mermaid flowchart keeps its ELK layout (postLayout, a flowchart-elk
    // header, or `layout: elk` or `defaultRenderer: "elk"` in its config):
    // the viewer lays the converted cells out again
    // in the flowchart's direction, as it does XML with postLayout. The
    // other conversions have their own layout.
    var elk = format === "mermaid" && conversion.type === "flowchart" && (postLayout === "elk" || conversion.elk === true);

    if (elk)
    {
      payload.postLayout = "elk";
      payload.direction = conversion.direction || "vertical";
    }
    var content = [{ type: "text", text: JSON.stringify(payload) }];

    if (swapNote != null)
    {
      content.push({ type: "text", text: swapNote });
    }

    content.push({ type: "text", text: convertedNote(format, conversion, elk ? null : postLayout, elk) });

    if (conversion.warnings.length > 0)
    {
      content.push({ type: "text", text: "WARNINGS (what the diagram doesn't show as written):\n- " +
        conversion.warnings.join("\n- ") });
    }

    var inline = await rendersInline(ctx);
    var hidden = hiddenUi(ctx);

    appendOpenUrl(content, inline, hidden, xml, "xml", elk ? "elk" : null, linkBase);
    appendAnswerNote(content, inline, hidden);

    return { content: content };
  }

  registerAppTool(
    server,
    "create_diagram",
    {
      title: "Create Diagram",
      // Short on purpose: the references are served by get_drawio_reference.
      // Appended here they made this description ~55k characters, too long
      // for clients that index descriptions — VS Code Copilot embeds them in
      // batches for its tool search, and one oversized description fails the
      // whole batch, other servers' tools included (jgraph/drawio-mcp#76).
      // test/tools.test.js caps every description at 2048 characters.
      description:
        "Send Mermaid, PlantUML or CSV and get back an editable, styled draw.io diagram with an edit link (syntax errors by line), " +
        "or send draw.io XML you placed. Exactly one.\n\n" +
        "**Choose the format first.** Use `xml` for diagrams of boxes and lines up to about 30 shapes: flowcharts, pipelines, decision trees, " +
        "org charts, ER schemas, UML class, state and use case diagrams, mind maps, timelines, architecture, cloud and network diagrams, " +
        "swimlanes, UI mockups, floor plans and anything with stencils. You place every shape yourself, laid out for the chat view " +
        "(see the XML reference). Use `mermaid` for sequenceDiagram, gantt, gitGraph, pie, journey, quadrantChart, " +
        "xychart-beta, sankey-beta, requirementDiagram, C4Context/C4Container/C4Component, block-beta, packet-beta, kanban, " +
        "radar-beta, treemap-beta, treeView-beta, venn-beta, ishikawa-beta, zenuml, wardley-beta, eventmodeling, and for " +
        "flowcharts, class and state diagrams of more than about 30 shapes (flowcharts with postLayout elk). " +
        "Whenever the user asks for draw.io XML or no Mermaid, use XML for the rest of the conversation.\n\n" +
        "**Call `get_drawio_reference` before your first diagram in a conversation**, once per format, with the format you chose: " +
        "\"mermaid\" has the syntax for every type, \"xml\" the styles, layout grid, edges, " +
        "containers, layers and dark mode. For AWS, Azure, GCP and Kubernetes icons write `icon=aws lambda` in the style; " +
        "call `search_shapes` first for other industry icons (Cisco, P&ID, electrical) or logos.\n\n" +
        "XML essentials: <mxGraphModel adaptiveColors=\"auto\"><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/>…</root></mxGraphModel>. " +
        "Every cell has a unique id. Vertices: vertex=\"1\" with <mxGeometry x y width height as=\"geometry\"/>. " +
        "Edges: edge=\"1\" with source and target and a child <mxGeometry relative=\"1\" as=\"geometry\"/>. " +
        "Put html=1 in every style and XML-escape HTML in values (&lt; &gt; &amp; &quot;). No XML comments. " +
        "Don't add waypoints. Place the shapes yourself (no postLayout) and set `routing: \"libavoid\"` only when an edge would otherwise cross a shape.",
      inputSchema: listedObject(z.object(
      {
        xml: z
          .string()
          .optional()
          .describe(
            "draw.io XML content in mxGraphModel format. Must be well-formed XML: no XML comments (<!-- -->), no unescaped special characters in attribute values. Mutually exclusive with 'mermaid'."
          ),
        mermaid: z
          .string()
          .optional()
          .describe(
            "Mermaid.js diagram definition (e.g. 'graph TD\\n  A-->B'). Supports 28 diagram types — see the tool description for the full list. " +
            (convertFormats.indexOf("mermaid") >= 0 ?
              "Flowcharts, ER and sequence diagrams are converted on the server into editable draw.io cells, laid out and styled (draw.io's calm theme, with the colors of classDef and style lines), and a syntax error comes back with its line and how to fix it; the other types are converted in the viewer by draw.io's native Mermaid converter (no upstream mermaid runtime)." :
              "The diagram is parsed and laid out natively (no upstream mermaid runtime) and converted to draw.io format.") +
            " Mutually exclusive with 'xml'."
          ),
        plantuml: z
          .string()
          .optional()
          .describe(
            "PlantUML source from @startuml to @enduml (or the @start…/@end… lines of its type, such as @startmindmap, @startwbs, @startgantt, @startjson, @startyaml, @startsalt or @startnwdiag): sequence, class, activity, state, use case, component, deployment and the other PlantUML diagrams. " +
            (convertFormats.indexOf("plantuml") >= 0 ?
              "Sequence and activity diagrams (the new syntax) are converted on the server into editable draw.io cells, laid out and styled, and a syntax error comes back with its line and how to fix it; the other diagrams are converted to draw.io shapes in the viewer, as draw.io's Arrange > Insert > Advanced > PlantUML does (no PlantUML server)." :
              "Converted to draw.io shapes natively, as draw.io's Arrange > Insert > Advanced > PlantUML does (no PlantUML server).") +
            " Use it when the user gives you PlantUML or asks for it. Mutually exclusive with the other formats; postLayout, direction and routing don't apply."
          ),
        csv: z
          .string()
          .optional()
          .describe(
            "draw.io CSV, as draw.io's Arrange > Insert > Advanced > CSV imports it: configuration lines starting with # (label, style, identity, parent, connect, width, height, layout, …), then a header line and one line per shape. %column% placeholders take the values of each row, in labels and in styles (e.g. `# style: fillColor=%fill%;`). For org charts and other diagrams made from tabular data the user gives you. " +
            (convertFormats.indexOf("csv") >= 0 ?
              "Converted on the server into editable draw.io cells that keep each row's columns as data, laid out and styled, and an error comes back with its line and how to fix it. Layouts: auto, verticaltree, horizontaltree, orgchart, verticalflow, horizontalflow, organic (drawn in layers), none (each row at its left and top columns); circle, `# list` and `# container` go to draw.io's own import in the viewer." :
              "Layouts: auto, verticaltree, horizontaltree, verticalflow, horizontalflow, organic, circle, none (not orgchart).") +
            " Mutually exclusive with the other formats; postLayout, direction and routing don't apply."
          ),
        postLayout: lenient("postLayout", optionEnum(XML_OPTION_VALUES.postLayout).optional())
          .describe(
            "Optional client-side ELK (Eclipse Layout Kernel) layered-flow pass applied after the diagram renders. The only value is `\"elk\"`. Vertices animate (morph) from the positions you supplied to the layered layout — they are **replaced**, so only your edge topology survives. Set it for large Mermaid flowcharts (see below) and for directional XML flows of more than about 30 shapes that you don't lay out yourself; XML you place on the grid (see the XML reference) omits it. Flow direction (top-down vs left-to-right): for **Mermaid** it is taken from the flowchart code (`flowchart TD/TB` → top-down, `LR/RL` → left-to-right) — do not try to set it here; for **XML** set the optional `direction` field (defaults to top-down).\n" +
            "**Omit** for diagrams whose layout carries meaning you hand-crafted: swimlanes/pools, containers, architecture / deployment / network topology with grouped regions, P&ID or circuit schematics, floor plans, UML diagrams with deliberate placement.\n\n" +
            "**For Mermaid flowcharts**, the native parser does its own layout, but it produces cramped or unbalanced output once the diagram has any structural complexity. Request `postLayout: \"elk\"` whenever ANY of the following holds: ≥ ~20 nodes, OR ≥ 3 decision diamonds (`{...}` shapes), OR any feedback/back-edges (an edge that points to an earlier node, e.g. an error path looping back to a retry), OR ≥ 3 distinct endpoints — the flow direction follows the flowchart code, so you never pass `direction` for Mermaid. Skip for simple flowcharts (linear chains, < 20 nodes, no branching/back-edges) and for non-flowchart Mermaid types (sequence, class, ER, sankey, etc. — postLayout doesn't apply)."
          ),
        direction: lenient("direction", optionEnum(XML_OPTION_VALUES.direction).optional())
          .describe(
            "**XML only** — the flow direction for `postLayout: \"elk\"` on XML diagrams: `vertical` (top-down) or `horizontal` (left-to-right). Defaults to `vertical`. **Ignored for Mermaid**, where direction is read from the flowchart code (`flowchart TD/TB` vs `LR/RL`). Only meaningful together with `postLayout: \"elk\"`."
          ),
        routing: lenient("routing", optionEnum(XML_OPTION_VALUES.routing).optional())
          .describe(
            "**XML only** — optional obstacle-avoiding orthogonal **edge-routing** pass (libavoid). The only value is `\"libavoid\"`. Unlike `postLayout`, this does **not** move any vertices — it keeps your hand-placed coordinates and only recomputes the path of each right-angle edge (`edgeStyle=orthogonalEdgeStyle` or `entityRelationEdgeStyle`) so wires run in clean right-angle segments that route *around* the boxes instead of cutting through them; straight and curved lines stay as drawn. Set it for XML diagrams where you have placed nodes deliberately (architecture, deployment, swimlanes, UML class, floor plans) and want tidy connectors without overlaps — exactly the diagrams where you'd OMIT `postLayout`.\n" +
            "draw.io's default router is basic (straight or simple right-angle lines with **no obstacle avoidance** — wires cut straight through any box between the endpoints), so reach for `\"libavoid\"` whenever edges would otherwise cross shapes or you want uniformly clean orthogonal wiring on a layout you placed yourself. Think of `routing` and `postLayout` as **alternatives**: use `routing: \"libavoid\"` to keep your positions and only fix the wires, or `postLayout: \"elk\"` to re-lay-out the vertices — and note ELK already routes its edges decently, so when you use `postLayout` you normally should **not** also set `routing` (the combination is redundant in almost all cases). Do not add `<Array as=\"points\">` waypoints yourself when routing is set; libavoid computes them. **Ignored for Mermaid** (its native/ELK layout already routes)."
          ),
        explore: exploreArgument(),
      }), false),
      annotations:
      {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta:
      {
        ui: { resourceUri },
        "openai/toolInvocation/invoking": "Creating diagram...",
        "openai/toolInvocation/invoked": "Diagram ready.",
      },
    },
    async function({ xml, mermaid, plantuml, csv, postLayout, direction, routing, explore }, ctx)
    {
      var hasXml = (xml != null && typeof xml === "string" && xml.trim().length > 0);
      var hasMermaid = (mermaid != null && typeof mermaid === "string" && mermaid.trim().length > 0);
      var hasPlantUml = (plantuml != null && typeof plantuml === "string" && plantuml.trim().length > 0);
      var hasCsv = (csv != null && typeof csv === "string" && csv.trim().length > 0);
      var given = [hasXml, hasMermaid, hasPlantUml, hasCsv].filter(Boolean).length;

      if (given !== 1)
      {
        return {
          content: [{ type: "text", text: "Provide exactly one of 'xml', 'mermaid', 'plantuml' or 'csv'. " +
            (given > 1 ? "More than one was provided." : "None was provided.") }],
          isError: true,
        };
      }

      // A diagram passed under the other parameter is drawn as what it is:
      // Mermaid in xml (no draw.io XML in it, and a known Mermaid header),
      // or draw.io XML in mermaid, PlantUML in either (an @start… line). The
      // model is told, so it passes the right one next time; the viewer
      // skips its early render of these and waits for this result.
      var swapNote = null;

      if ((hasXml || hasMermaid) && isPlantUmlSource(hasXml ? xml : mermaid) &&
        normalizeDiagramXml(hasXml ? xml : mermaid) == null)
      {
        swapNote = "Note: the `" + (hasXml ? "xml" : "mermaid") + "` argument held PlantUML, so it was drawn as PlantUML. " +
          "Pass PlantUML as `plantuml`.";
        plantuml = hasXml ? xml : mermaid;
        hasPlantUml = true;
        hasXml = false;
        hasMermaid = false;
      }
      else if (hasXml && normalizeDiagramXml(xml) == null && isMermaidSource(xml))
      {
        mermaid = xml;
        hasMermaid = true;
        hasXml = false;
        swapNote = "Note: the `xml` argument held Mermaid, so it was drawn as Mermaid. Pass Mermaid as `mermaid`.";
      }
      else if (hasMermaid && !isMermaidSource(mermaid) && normalizeDiagramXml(mermaid) != null)
      {
        xml = mermaid;
        hasXml = true;
        hasMermaid = false;
        swapNote = "Note: the `mermaid` argument held draw.io XML, so it was drawn as XML. Pass draw.io XML as `xml`.";
      }

      // Mermaid, PlantUML and CSV: the types shared/convert reads are
      // converted here into draw.io cells, laid out and styled, and come back
      // as XML; a syntax error comes back with its line and fix. The other
      // types are converted in the viewer by draw.io's own converters, as
      // before (convertedNote says which).
      var sourceFormat = hasMermaid ? "mermaid" : (hasPlantUml ? "plantuml" : (hasCsv ? "csv" : null));
      var fallbackNote = null;

      if (sourceFormat != null)
      {
        var sourceText = hasMermaid ? mermaid : (hasPlantUml ? plantuml : trimCsv(csv));
        var sourceProblem = hasPlantUml ? plantUmlProblem(sourceText) : (hasCsv ? csvProblem(sourceText,
          convertFormats.indexOf("csv") >= 0 && serverConverts("csv", sourceText)) : null);

        if (sourceProblem != null)
        {
          return { content: [{ type: "text", text: sourceProblem }], isError: true };
        }

        if (convertFormats.indexOf(sourceFormat) >= 0)
        {
          var conversion = await convertSource(sourceFormat, sourceText);

          if (conversion.error != null)
          {
            return { content: [{ type: "text", text: conversion.error }], isError: true };
          }

          if (conversion.xml != null)
          {
            return convertedResult(conversion, sourceFormat, postLayout, swapNote, explore, ctx);
          }

          fallbackNote = convertedNote(sourceFormat, conversion);
        }
      }

      // PlantUML and CSV: the viewer converts them, as it does Mermaid. The
      // pass options are for XML and Mermaid and don't apply.
      if (hasPlantUml || hasCsv)
      {
        var source = hasPlantUml ? plantuml : trimCsv(csv);

        var sourcePayload = hasPlantUml ? { plantuml: source } : { csv: source };
        if (explore === true) sourcePayload.explore = true;
        sourcePayload._buildId = buildId;

        var sourceContent = [{ type: "text", text: JSON.stringify(sourcePayload) }];

        if (swapNote != null)
        {
          sourceContent.push({ type: "text", text: swapNote });
        }

        if (fallbackNote != null)
        {
          sourceContent.push({ type: "text", text: fallbackNote });
        }

        var sourceInline = await rendersInline(ctx);
        var sourceHidden = hiddenUi(ctx);

        appendOpenUrl(sourceContent, sourceInline, sourceHidden, source,
          hasPlantUml ? "plantuml" : "csv", null, linkBase);
        appendAnswerNote(sourceContent, sourceInline, sourceHidden);

        return { content: sourceContent };
      }

      // Mermaid path: return JSON for client-side conversion
      if (hasMermaid)
      {
        var mermaidPayload = { mermaid: mermaid };
        if (postLayout) mermaidPayload.postLayout = postLayout;
        if (explore === true) mermaidPayload.explore = true;
        mermaidPayload._buildId = buildId;

        var mermaidContent = [{ type: "text", text: JSON.stringify(mermaidPayload) }];

        if (swapNote != null)
        {
          mermaidContent.push({ type: "text", text: swapNote });
        }

        if (fallbackNote != null)
        {
          mermaidContent.push({ type: "text", text: fallbackNote });
        }

        var mermaidInline = await rendersInline(ctx);
        var mermaidHidden = hiddenUi(ctx);

        appendOpenUrl(mermaidContent, mermaidInline, mermaidHidden, mermaid,
          "mermaid", postLayout, linkBase);
        appendAnswerNote(mermaidContent, mermaidInline, mermaidHidden);

        return { content: mermaidContent };
      }

      // XML path: normalize, validate
      var normalizedXml = normalizeDiagramXml(xml);

      if (!normalizedXml)
      {
        var preview = xml.length > 200 ? xml.substring(0, 200) + "..." : xml;
        return {
          content: [{ type: "text", text: "Could not extract draw.io XML from input. Expected <mxGraphModel> or <mxfile> root element. Received (first 200 chars): " + preview }],
          isError: true,
        };
      }

      // Fix the mechanical slips first, so that the normalizer, the viewer and
      // the passes get XML they can parse: text around the diagram (a leaked
      // tool-call tag after it), `<` or a stray `&` in attribute values, a
      // layer that is its own parent. Pass options the model wrote into the
      // XML string instead of passing them are recovered, if valid.
      // Byte-identical on a well-formed diagram (shared/repair-xml.js).
      var repaired = repairDiagramXml(normalizedXml);
      var leaked = leakedArguments(repaired.trailing, XML_OPTION_VALUES);

      // Table rows (rows="PK id|FK book_id|…") and role styles (role=step,
      // decision, …) into the cells and calm-theme styles draw.io draws,
      // before the passes below see the diagram (shared/diagram-shorthand.js).
      normalizedXml = expandDiagramShorthand(repaired.xml).xml;
      postLayout = postLayout || leaked.postLayout;
      direction = direction || leaked.direction;
      routing = routing || leaked.routing;

      // Icons by name: `icon=aws lambda` in a vertex style becomes the style
      // of the official icon (shared/icon-resolver.js), before the passes
      // below, which treat it like any icon (its label below it gets
      // labelPerimeter, a VPC group grows around its children).
      var icons = getIconResolver().applyToXml(normalizedXml);

      normalizedXml = icons.xml;

      // Room for edge labels only where the model placed the shapes: ELK in
      // the viewer places them itself, with the sizes they were given.
      normalizedXml = finishDiagramXml(normalizedXml, postLayout !== "elk");

      var xmlPayload = { xml: absolutizeImageUrls(normalizedXml) };
      if (postLayout) xmlPayload.postLayout = postLayout;
      // direction + routing are XML-only; Mermaid derives direction from the
      // flowchart code and its layout already routes, so routing is omitted there.
      if (direction) xmlPayload.direction = direction;
      if (routing) xmlPayload.routing = routing;
      if (explore === true) xmlPayload.explore = true;
      // Lines routed before stay (shared/kept-routes.js). Said in the result,
      // as the chats from before this key route them anew each time they open.
      if (hasRoutedLines(normalizedXml)) xmlPayload.keepRoutes = true;
      xmlPayload._buildId = buildId;

      var content = [
        { type: "text", text: JSON.stringify(xmlPayload) }
      ];

      if (swapNote != null)
      {
        content.push({ type: "text", text: swapNote });
      }

      // Validate and append warnings/errors so the LLM can self-correct
      var validation = validateDiagramXml(normalizedXml);

      validation.warnings = validation.warnings.concat(unresolvedIconWarnings(icons.unresolved));

      if (validation.errors.length > 0 || validation.warnings.length > 0)
      {
        var messages = [];

        if (validation.errors.length > 0)
        {
          messages.push("ERRORS (will cause rendering issues):\n- " + validation.errors.join("\n- "));
        }

        if (validation.warnings.length > 0)
        {
          messages.push("WARNINGS (may cause issues):\n- " + validation.warnings.join("\n- "));
        }

        content.push({ type: "text", text: messages.join("\n\n") });
      }

      // The absolutized XML, so image URLs resolve in the editor too.
      var inline = await rendersInline(ctx);
      var hidden = hiddenUi(ctx);

      appendOpenUrl(content, inline, hidden, xmlPayload.xml,
        "xml", postLayout, linkBase);
      appendAnswerNote(content, inline, hidden);

      return { content: content };
    }
  );

  // ── create_semantic_diagram (with a semantic type offered, on request) ────

  var semanticOffered = semanticTypes.filter(function(t)
  {
    return SEMANTIC_SUPPORTED_TYPES.indexOf(t) >= 0;
  });

  if (semanticOffered.length > 0)
  {
    registerAppTool(
      server,
      "create_semantic_diagram",
      {
        title: "Create Diagram from a Description",
        // Built from the types offered (shared/semantic/description.js), as
        // the schema is: the keys of nodes, edges and groups are there. Taken
        // only when the user asks for a quick diagram (onRequest).
        description: describeSemanticTool(semanticOffered, { hints: SEMANTIC_HINTS, onRequest: true }),
        inputSchema: semanticInputSchema(semanticOffered),
        annotations:
        {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta:
        {
          ui: { resourceUri },
          "openai/toolInvocation/invoking": "Creating diagram...",
          "openai/toolInvocation/invoked": "Diagram ready.",
        },
      },
      async function(args, ctx)
      {
        // Laid out headless and deterministic (shared/semantic), then the
        // same passes as create_diagram's XML. The result is the XML, as
        // create_diagram's, so the viewer draws it and checks its layout as
        // it does any XML diagram. The size rule applies here because the
        // model has create_diagram for what is too large.
        // explore is the viewer's, not the engine's, which would warn of it
        var described = Object.assign({}, args);

        delete described.explore;

        var r = await semanticToXml(described, { hints: SEMANTIC_HINTS, sizeRule: true });

        if (r.error != null)
        {
          var failed = [{ type: "text", text: r.error + ((r.tooLarge != null) ? " " + SEMANTIC_TOO_LARGE_NEXT : "") }];

          if (r.warnings.length > 0)
          {
            failed.push({ type: "text", text: "WARNINGS:\n- " + r.warnings.join("\n- ") });
          }

          return { content: failed, isError: true };
        }

        // described: the viewer tells the model that the diagram was laid
        // out from its description, and how to change it (modelContextText).
        // layout: what a change passes back to keep the shapes where they
        // are (shared/semantic/keep.js); the server stores nothing.
        // Its edges are drawn just now and get today's routing in the viewer.
        var payload = { xml: absolutizeImageUrls(finishDiagramXml(edgeVersions.mark(r.xml))), described: true, _buildId: buildId };

        if (args.explore === true)
        {
          payload.explore = true;
        }

        if (r.layout != null)
        {
          payload.layout = r.layout;
        }

        var content = [{ type: "text", text: JSON.stringify(payload) }];
        var inline = await rendersInline(ctx);
        var hidden = hiddenUi(ctx);

        if (r.layout != null)
        {
          content.push({ type: "text", text: semanticChangeNote(r.layout) });
        }

        if (r.warnings.length > 0)
        {
          content.push({ type: "text", text: "WARNINGS (what the diagram doesn't show as described):\n- " + r.warnings.join("\n- ") });
        }

        appendOpenUrl(content, inline, hidden, payload.xml, "xml", null, linkBase, "create_semantic_diagram");
        appendAnswerNote(content, inline, hidden);

        return { content: content };
      }
    );
  }

  // ── search_shapes tool (only registered when shapeIndex is provided) ───────

  if (shapeIndex && shapeIndex.length > 0)
  {
    registerAppTool(
      server,
      "search_shapes",
      {
        title: "Search Shapes",
        description:
          "Search the draw.io shape library by keywords. Returns matching shapes with " +
          "their exact style strings, dimensions, and titles. Covers ~10,000 built-in " +
          "stencils (cloud architecture, network topology, P&ID, electrical, Cisco, " +
          "Kubernetes, BPMN) and, when those are sparse, supplements results with the " +
          "draw.io icon service (brand/product logos and general-purpose concept icons, " +
          "e.g. 'react', 'slack', 'shopping cart', 'solar panel'). Use ONLY for diagrams " +
          "that need industry-specific, branded, or pictorial icons. Do NOT use for " +
          "standard diagram types like flowcharts, UML, ERD, org charts, or mind maps — " +
          "these use basic geometric shapes (rectangles, diamonds, circles, cylinders) " +
          "that are already covered in the XML reference. Also skip if the user asks to " +
          "use basic/simple shapes or says not to search. The style string from the " +
          "results can be used directly in mxCell style attributes.",
        inputSchema: listedObject(z.object(
        {
          query: z
            .string()
            .describe(
              "Space-separated search keywords (e.g. 'pid globe valve', 'aws lambda', 'cisco router', 'kubernetes pod')"
            ),
          limit: z
            .number()
            .optional()
            .describe(
              "Maximum number of results to return (default: 10, max: 50)"
            ),
        }), false),
        // Declaring this obliges the handler to return structuredContent that
        // validates against it — the SDK checks every result. The text block
        // carrying the same JSON stays for clients that ignore it.
        outputSchema: z.object(
        {
          shapes: z
            .array(
              z.object(
              {
                style: z
                  .string()
                  .describe("mxCell style string, usable verbatim in a style attribute"),
                w: z.number().describe("Default width in pixels"),
                h: z.number().describe("Default height in pixels"),
                title: z.string().describe("Shape name"),
              })
            )
            .describe(
              "Matching shapes, best match first — empty when nothing matched the query."
            ),
        }),
        annotations:
        {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          // The local index is supplemented live from the draw.io icon
          // service, so the tool does reach the public internet.
          openWorldHint: true,
        },
        _meta:
        {
          "openai/toolInvocation/invoking": "Searching shapes...",
          "openai/toolInvocation/invoked": "Shape search complete.",
        },
      },
      async function({ query, limit })
      {
        var maxLimit = Math.min(limit || 10, 50);
        var results = await searchShapesAndIcons(shapeIndex, getTagMap(shapeIndex),
          query, maxLimit, { serviceUrl: iconServiceUrl });

        if (results.length === 0)
        {
          return {
            content: [{ type: "text", text: "No shapes found for query: " + query }],
            structuredContent: { shapes: [] },
          };
        }

        return {
          content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
          structuredContent: { shapes: results },
        };
      }
    );
  }

  // ── get_drawio_reference tool ────────────────────────────────────────────────

  // The references the create_diagram description used to carry (see there).
  const references =
  {
    xml: xmlReference,
    mermaid: mermaidReference,
  };

  registerAppTool(
    server,
    "get_drawio_reference",
    {
      title: "Get draw.io Reference",
      description:
        "Returns the draw.io diagram generation reference as Markdown. Format \"xml\": styles, the layout grid, " +
        "edges, containers, swimlanes, layers, tags, metadata, dark mode, the layout and routing passes, and the " +
        "well-formedness rules for create_diagram's xml. Format \"mermaid\": the header keyword and syntax hints for " +
        "every Mermaid type draw.io supports, flowchart styling and the ELK layout. Call it once per format and " +
        "conversation, before the first diagram in that format; the reference stays valid for the rest of the " +
        "conversation.",
      inputSchema: listedObject(z.object(
      {
        format: lenient("format", optionEnum(["xml", "mermaid"]))
          .describe(
            "Which reference to return: \"xml\" or \"mermaid\", matching the create_diagram parameter you will use."
          ),
      }), false),
      // No outputSchema: structuredContent would repeat the whole reference
      // beside the text block.
      annotations:
      {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta:
      {
        "openai/toolInvocation/invoking": "Reading the draw.io reference...",
        "openai/toolInvocation/invoked": "Reference loaded.",
      },
    },
    async function({ format })
    {
      if (!references[format])
      {
        return {
          content: [{ type: "text", text: "The " + format + " reference is not available on this server." }],
          isError: true,
        };
      }

      return {
        content: [{ type: "text", text: references[format] }],
      };
    }
  );

  registerAppResource(
    server,
    "Draw.io Diagram Viewer",
    resourceUri,
    { mimeType: RESOURCE_MIME_TYPE },
    async function()
    {
      // Only a client that renders the app fetches its HTML — a second
      // signal next to the declared capability (see clientUiState).
      uiResourceRead = true;

      // A per-request server forgets that with the response, so it's kept
      // for the session — only needed when the declaration doesn't already
      // say the client renders.
      if (uiSession != null && !uiSession.declared)
      {
        await uiSession.markResourceRead();
      }

      return {
        contents:
        [
          {
            uri: resourceUri,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta:
            {
              ui:
              {
                ...(domain ? { domain } : {}),
                csp:
                {
                  resourceDomains: RESOURCE_DOMAINS,
                  connectDomains: withEditorOrigin(CONNECT_DOMAINS, linkBase),
                },
                // Copy as Image and Copy as SVG: shown only when the host grants it
                // (hostCapabilities.sandbox.permissions)
                permissions: { clipboardWrite: {} },
              },
              // ChatGPT reads redirect_domains, the targets its
              // window.openai.openExternal trusts (the viewer's Open in
              // draw.io and Help links), only from its own key. The other
              // lists repeat ui.csp, so both keys give the same CSP.
              "openai/widgetCSP":
              {
                resource_domains: RESOURCE_DOMAINS,
                connect_domains: withEditorOrigin(CONNECT_DOMAINS, linkBase),
                redirect_domains: withEditorOrigin(REDIRECT_DOMAINS, linkBase),
              },
            },
          },
        ],
      };
    }
  );

  return server;
}
