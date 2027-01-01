// Server-side libavoid edge-routing pass for open_drawio_xml.
//
// The app server runs libavoid in the browser against the live mxGraph model.
// The tool server has no renderer — it just compresses XML into a #R URL
// — so here we run the SAME shared routing core (AvoidRouting.computeRoutes)
// against the headless model shared/mx-xml.js parses out of the XML, and let
// it write the resulting waypoints back before the XML is compressed.
//
// Every page (`<mxGraphModel>`) is routed on its own: cell ids and obstacles
// belong to one page, and a page never sees another page's shapes — the
// same guarantee the ELK layout pass and the normalization get from
// transformPages. Only the routed edges are rewritten; every other byte of
// the document stays as authored. Anything unexpected leaves that page
// unrouted, so a parse hiccup never produces a broken diagram, only an
// un-routed one.

import { createScene } from "./route-scene.js";
import { AvoidLib } from "../vendor/libavoid/libavoid-node.mjs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WASM_PATH = join(__dirname, "..", "vendor", "libavoid", "libavoid.wasm");

// The routing core is libavoid-routing.js (canonical source: drawio-dev
// js/libavoid-js/ — the same artifact the draw.io editor bundles and the app
// server loads from the CDN). It is a plain browser script that assigns
// globalThis.AvoidRouting. Loaded through the ETag-revalidated per-user disk
// cache (cdn-cache.js: primed by npm postinstall, refreshed from the
// viewer.diagrams.net CDN only when the file actually changed — a 304
// otherwise), so routing fixes ship with draw.io releases without
// re-vendoring here; the vendored copy is the last fallback (CDN unreachable
// with a cold cache, path not yet in a release, or the source failing the
// sanity check below). The WASM glue + binary stay vendored either way: the
// CDN only serves the browser build of the glue, and the core is
// deliberately compatible with the bindings both builds expose. One
// revalidation per process (memoized like the wasm load).
import { loadCachedSource, ROUTING_CORE } from "./cdn-cache.js";

let routingPromise = null;

// The core in the package, once it is the one in use
let packagedRouting = null;

// Indirect eval runs in global scope, where the script's IIFE assigns
// globalThis.AvoidRouting — the same effect as a side-effect import. Throws
// on unusable source, so loadCoreSource never caches or returns one. The
// global is cleared first: loadCoreSource validates the cached copy before
// a download, and its leftover global must not vouch for a fresh body that
// fails to define AvoidRouting itself.
function evalRoutingCore(src)
{
  delete globalThis.AvoidRouting;

  (0, eval)(src);

  if (globalThis.AvoidRouting == null ||
    typeof globalThis.AvoidRouting.computeRoutes !== "function")
  {
    throw new Error("AvoidRouting missing after eval");
  }
}

function getRouting()
{
  if (routingPromise == null)
  {
    routingPromise = loadCachedSource(ROUTING_CORE, evalRoutingCore).then(function(src)
    {
      // Evaluate the returned choice: a NEWER download that failed
      // validation is evaluated (clearing the global) AFTER the cached
      // copy loadCachedSource falls back to, so the last eval doesn't
      // necessarily match the returned source. Eval is idempotent and the
      // file is tiny.
      evalRoutingCore(src);

      return globalThis.AvoidRouting;
    }).catch(function(e)
    {
      // stderr — stdout carries the MCP protocol
      console.error("[libavoid] routing core CDN/cache unavailable (" +
        (e && e.message) + "); using the vendored copy");

      // A script without import/export is valid ESM; import it for its
      // side effect and read the global.
      return import("../vendor/libavoid/libavoid-routing.js")
        .then(function()
        {
          packagedRouting = globalThis.AvoidRouting;

          return packagedRouting;
        });
    });
  }

  return routingPromise;
}

// Lazy, memoized — the wasm only loads when routing is actually requested.
let avoidPromise = null;

function getAvoid()
{
  if (avoidPromise == null)
  {
    avoidPromise = AvoidLib.load(WASM_PATH).then(function()
    {
      return AvoidLib.getInstance();
    });
  }

  return avoidPromise;
}

// shared/mx-model.js + shared/mx-xml.js, copied into src/ by copy-shared —
// same local-copy-then-repo import as elk-pass.js, so an in-repo run works
// without the copy. Memoized.
let sharedPromise = null;

function loadShared()
{
  if (!sharedPromise)
  {
    sharedPromise = Promise.all([
      import("./mx-model.js").catch(function()
      {
        return import("../../shared/mx-model.js");
      }),
      import("./mx-xml.js").catch(function()
      {
        return import("../../shared/mx-xml.js");
      }),
      import("./route-choice.js").catch(function()
      {
        return import("../../shared/route-choice.js");
      }),
      import("./text-width.js").catch(function()
      {
        return import("../../shared/semantic/text-width.js");
      }),
      import("./edge-end-room.js").catch(function()
      {
        return import("../../shared/edge-end-room.js");
      }),
      import("./edge-version.js").catch(function()
      {
        return import("../../shared/edge-version.js");
      }),
      import("./kept-routes.js").catch(function()
      {
        return import("../../shared/kept-routes.js");
      }),
    ]).then(function(mods)
    {
      return { model: mods[0], xml: mods[1], choice: mods[2].createRouteChoice(), blockWidth: mods[3].blockWidth,
        endRoom: mods[4].createEndRoom(), versions: mods[5].createEdgeVersions(),
        kept: mods[6].createKeptRoutes() };
    });
  }

  return sharedPromise;
}

// Absolute offset of a cell's frame: the summed geometries of its vertex
// ancestors (a container's children are positioned relative to it).
function parentOffset(model, cell)
{
  var x = 0, y = 0;
  var p = model.getParent(cell);

  while (p != null && model.isVertex(p))
  {
    var geo = model.getGeometry(p);

    if (geo != null)
    {
      x += geo.x;
      y += geo.y;
    }

    p = model.getParent(p);
  }

  return { x: x, y: y };
}

// The waypoints of an edge in absolute coordinates.
function lineOf(model, edge)
{
  var geo = model.getGeometry(edge);
  var off = parentOffset(model, edge);

  return ((geo != null && geo.points) || []).map(function(p)
  {
    return { x: p.x + off.x, y: p.y + off.y };
  });
}

// Parse an mxGraph style string ("key=value;key2=value2;…") into a map.
// Valueless tokens (shape names) are skipped — every key read here is k=v.
function parseStyleMap(style)
{
  var map = {};
  var parts = (style || "").split(";");

  for (var i = 0; i < parts.length; i++)
  {
    var eq = parts[i].indexOf("=");
    if (eq > 0) map[parts[i].substring(0, eq).trim()] = parts[i].substring(eq + 1);
  }

  return map;
}

// A fixed connection point on one end of an edge (exitX/exitY for the source,
// entryX/entryY for the target) as {x, y, dir} via
// AvoidRouting.constraintForPoint (clamps to the pin's [0,1] domain, derives
// the ConnDirFlags from the original values). null for a floating endpoint.
// Mirrors LibavoidRouting.fixedConstraint in the draw.io editor. The Routing
// param is the loaded AvoidRouting namespace (getRouting()).
function fixedConstraint(Routing, styleMap, source)
{
  // exitPerimeter/entryPerimeter=0 lets a flip move the point on a
  // transformed terminal (see shapeFrame); older cores ignore the argument.
  return Routing.constraintForPoint(
    parseFloat(styleMap[source ? "exitX" : "entryX"]),
    parseFloat(styleMap[source ? "exitY" : "entryY"]),
    styleMap[source ? "exitPerimeter" : "entryPerimeter"] != "0");
}

// The transform a vertex's style applies to its connection points —
// rotation, direction, flips (AvoidRouting.shapeFrame) — so the core routes
// around the box the shape is drawn in and pins each end where the shape
// draws its connection point. Legacy stencilFlipH/V need to know whether the
// shape is a stencil, which only a renderer does; they are ignored here. A
// core from before rotation support has no shapeFrame: the shape then
// routes unrotated, as it always did. A rotation that is not finite is none,
// as in the renderer and the newer cores.
function shapeFrame(Routing, style)
{
  if (style != null && Math.abs(parseFloat(style.rotation)) === Infinity)
  {
    style = Object.assign({}, style, { rotation: 0 });
  }

  return (typeof Routing.shapeFrame === "function") ?
    Routing.shapeFrame(style, false) : null;
}

// Largest absolute value in px of the coordinates and sizes of a shape that is
// routed, as in the newer cores (AvoidRouting.maxCoordinate). Beyond it lie no
// real diagrams, and coordinates are no longer exact.
const MAX_COORDINATE = 1e9;

// Whether the box {x, y, w, h} is in that range. Written so that NaN fails.
function inRange(box)
{
  return [box.x, box.y, box.w, box.h].every(function(value)
  {
    return Math.abs(value) <= MAX_COORDINATE;
  });
}

// Resolved jetty size (minimum first/last segment length, px) for one end,
// mirroring mxEdgeStyle.getJettySize: sourceJettySize/targetJettySize over
// jettySize, with 'auto' derived from the end's arrow size. Two server-side
// adaptations: a missing jettySize resolves as 'auto' (what setEdgeStyle
// writes back, so the route matches a later in-editor re-route) and missing
// arrows mean the editor's stylesheet defaults (endArrow=classic, no
// startArrow) — the tool server has no stylesheet to merge.
function jettyFor(styleMap, source)
{
  var value = styleMap[source ? "sourceJettySize" : "targetJettySize"];
  if (value == null) value = styleMap.jettySize;
  if (value == null) value = "auto";

  if (value === "auto")
  {
    var type = styleMap[source ? "startArrow" : "endArrow"];
    if (type == null) type = source ? "none" : "classic";

    if (type !== "none")
    {
      var size = parseFloat(styleMap[source ? "startSize" : "endSize"]);
      if (isNaN(size)) size = 6; // mxConstants.DEFAULT_MARKERSIZE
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

// Apply the canonical libavoid edge style on an mxGraph style string, preserving
// every other key (stroke, arrows, colors, …). libavoidRouting=1 keeps the edge
// auto-routing via libavoid if the diagram is later opened and edited in the
// draw.io editor; rounded/orthogonalLoop/jettySize match what the editor's
// libavoid checkbox pairs with the flag. An explicit jettySize is preserved
// (the route was computed with it — see jettyFor); only a missing one gets the
// editor default 'auto'.
function setEdgeStyle(style)
{
  var kept = [];
  var parts = (style || "").split(";");
  var managed = {
    edgeStyle: 1, rounded: 1, curved: 1,
    libavoidRouting: 1, orthogonalLoop: 1, html: 1
  };
  // Same tokenization as jettyFor (parseStyleMap), so the written-back style
  // always matches the route just computed — a malformed token (bare
  // 'jettySize' with no value) must not suppress the default.
  var hasJetty = parseStyleMap(style).jettySize != null;

  for (var i = 0; i < parts.length; i++)
  {
    var p = parts[i].trim();
    if (p === "") continue;
    var key = p.split("=")[0];
    if (managed[key]) continue;
    kept.push(p);
  }

  kept.push("edgeStyle=orthogonalEdgeStyle");
  kept.push("rounded=0");
  kept.push("libavoidRouting=1");
  kept.push("orthogonalLoop=1");
  if (!hasJetty) kept.push("jettySize=auto");
  kept.push("html=1");
  return kept.join(";") + ";";
}

/**
 * Route the edges of a draw.io XML document with libavoid, one page at a
 * time. Returns the XML with orthogonal obstacle-avoiding waypoints written
 * onto each edge, or the original XML unchanged if there's nothing to route
 * or anything goes wrong.
 *
 * @param {string} xml - mxGraphModel or mxfile XML
 * @param {function(string)} [onLimited] - called with the XML as routed without
 *   the step of keptBeside that can take minutes, before that step runs, and
 *   only where one is needed: the result for a caller that can't wait for it.
 *   On a page that needs the step, every line that it might let stay is as it was
 * @returns {Promise<string>}
 */
export async function routeXml(xml, onLimited)
{
  try
  {
    if (typeof xml !== "string" || xml.indexOf("<mxCell") === -1) return xml;

    // All three are memoized per process. The routing core is tiny; the
    // wasm is the expensive one, but routing was explicitly asked for.
    var Routing = await getRouting();
    var Avoid = await getAvoid();
    var shared = await loadShared();

    function route(unlimited)
    {
      var skipped = false;
      var routed = shared.xml.transformPages(xml, function(graph)
      {
        skipped = routeGraph(graph, Routing, Avoid, shared, unlimited) || skipped;
      }).xml;

      return { xml: routed, skipped: skipped };
    }

    if (typeof onLimited === "function")
    {
      var limited = route(false);

      if (!limited.skipped) return limited.xml;

      onLimited(limited.xml);
    }

    return route(true).xml;
  }
  catch (e)
  {
    // Never break the diagram — fall back to the un-routed XML.
    return xml;
  }
}

// Routes one page's model: every vertex is an obstacle, every edge between
// two vertices gets a route, in absolute model coordinates. Mirrors
// routeWithLibavoid in the app server. The write-back picks up the edges'
// new geometries and styles; a page that throws stays as authored
// (transformPages' own error handling). `shared` is what loadShared returns.
// Without `unlimited`, the long step of keptBeside is left out, and where it was
// needed all lines stay that it might let stay; returns whether it was.
function routeGraph(graph, Routing, Avoid, shared, unlimited)
{
  var skipped = false;
  var mx = shared.model;
  var model = graph.getModel();
  var vertices = [];
  var edges = [];
  var id;

  // mxGraphModel.cells: every cell by id, added in tree order. The editor
  // and the app server collect with for-in over that map, and libavoid's
  // nudging depends on the order shapes and connectors are registered in,
  // so the same map gives the same routes.
  var cells = Object.create(null);

  (function add(cell)
  {
    cells[cell.id] = cell;

    for (var i = 0; i < model.getChildCount(cell); i++)
    {
      add(model.getChildAt(cell, i));
    }
  })(model.getRoot());

  for (id in cells)
  {
    var cell = cells[id];

    if (model.isVertex(cell))
    {
      var geo = model.getGeometry(cell);

      if (geo != null && geo.width > 0 && geo.height > 0)
      {
        // Unrotated bounds plus the style's transform (named styles
        // resolved by getCellStyle): the core turns them into the drawn box.
        var off = parentOffset(model, cell);
        var box = { id: id, x: geo.x + off.x, y: geo.y + off.y, w: geo.width, h: geo.height };

        // One out of range is no obstacle, and its edges stay as written
        if (inRange(box))
        {
          box.frame = shapeFrame(Routing, graph.getCellStyle(cell));
          vertices.push(box);
        }
      }
    }
    else if (model.isEdge(cell))
    {
      var s = model.getTerminal(cell, true);
      var t = model.getTerminal(cell, false);

      if (model.isVertex(s) && model.isVertex(t))
      {
        // Fixed connection points (exitX/entryX…) route via directed pins and
        // the per-end jettySize gives their minimum stub — like the editor.
        var sm = parseStyleMap(model.getStyle(cell));
        var fixed = shared.versions.versionOf(model.getStyle(cell)) < 1;
        edges.push({ id: id, source: s.id, target: t.id,
          sourceConstraint: fixedConstraint(Routing, sm, true),
          targetConstraint: fixedConstraint(Routing, sm, false),
          sourceJetty: jettyFor(sm, true),
          targetJetty: jettyFor(sm, false),
          room: { source: shared.endRoom.roomFor(sm, true, false), target: shared.endRoom.roomFor(sm, false, false) },
          fixed: fixed,
          line: (fixed && shared.kept.wasRouted(model.getStyle(cell))) ? lineOf(model, cell) : null });
      }
    }
  }

  // An edge of a diagram that was routed before keeps its line where that still
  // fits the shapes (shared/kept-routes.js)
  var asDrawn = (typeof Routing.toWorldFrame === "function") ? Routing.toWorldFrame(vertices, edges) :
    { vertices: vertices, edges: edges };
  var kept = shared.kept.keep(asDrawn.vertices, asDrawn.edges);

  if (edges.every(function(e) { return kept[e.id]; })) return false;

  // The lines that stay beside these new routes. One that runs through a shape
  // stays by comparison with its new route, and the core in the package had no
  // limit of lines for its last step up to 1.15.5 (maxUnifyingEdges), so on a
  // page above it that route was another one: there a line stays by either. The
  // step can take long, so it runs only where a line of the router (at right
  // angles) would move, and never for draw.io's current core, which had the
  // limit before.
  function keptBeside(solve, routes)
  {
    var stays = shared.kept.keep(asDrawn.vertices, asDrawn.edges, routes);
    var limit = Routing.maxUnifyingEdges;

    if (Routing === packagedRouting && edges.length > limit &&
      edges.some(function(e) { return e.line != null && !stays[e.id] && shared.kept.isRouted(e.line); }))
    {
      if (!unlimited)
      {
        skipped = true;

        // This may be the result, and which of them stay isn't known then
        return Object.assign(stays, shared.kept.mayStay(asDrawn.vertices, asDrawn.edges));
      }

      Routing.maxUnifyingEdges = Infinity;

      try
      {
        Object.assign(stays, shared.kept.keep(asDrawn.vertices, asDrawn.edges,
          Routing.computeRoutes(Avoid, vertices, solve)));
      }
      finally
      {
        Routing.maxUnifyingEdges = limit;
      }
    }

    return stays;
  }

  // A page with an edge that was there before the rules below were made
  // (shared/edge-version.js) is routed once, as it always was.
  // With version 2 that goes for one that isn't routed (straight, loose) too.
  var found = Object.keys(cells).filter(function(id)
  {
    return model.isEdge(cells[id]);
  }).map(function(id)
  {
    return shared.versions.versionOf(model.getStyle(cells[id]));
  });
  var second = shared.versions.pageHas(2, found);
  var existing = edges.some(function(e) { return e.fixed; }) || (second && found.indexOf(0) >= 0);

  // Routed twice, as before and with a connection point of its own for every
  // floating end, and the better one is kept (shared/route-choice.js). A
  // turned or flipped shape has its sides elsewhere: its ends stay floating.
  var shapes = Object.create(null);

  vertices.forEach(function(v)
  {
    shapes[v.id] = v;
  });

  var today = null;
  var drawn = null;
  var drawScene = null;
  var world = null;

  // What the page shows with these routes. Null where that takes too long or
  // can't be told: today's routes then stay.
  function sceneOf(routes)
  {
    if (existing || edges.length > shared.choice.maxEdges) return null;

    try
    {
      drawScene = drawScene || createScene(graph, vertices.map(function(v)
      {
        return (v.frame != null && typeof Routing.obstacleBounds === "function") ?
          Object.assign({}, v, Routing.obstacleBounds(v)) : v;
      }), cells, shared.blockWidth, shared.choice.fits, second);

      // The connection points of a turned or flipped shape where it is drawn
      world = world || ((typeof Routing.toWorldFrame === "function") ? Routing.toWorldFrame(vertices, edges).edges : edges);

      return drawScene(world, routes);
    }
    catch (e)
    {
      return null;
    }
  }

  function draw(pins)
  {
    var solve = (pins == null) ? edges : edges.map(function(e)
    {
      var own = pins[e.id];

      return (own == null) ? e : Object.assign({}, e, {
        sourceConstraint: own.source || e.sourceConstraint, targetConstraint: own.target || e.targetConstraint });
    });
    var routes = Routing.computeRoutes(Avoid, vertices, solve);

    if (pins == null)
    {
      today = routes;
    }
    else if (Object.keys(today).some(function(id) { return !Object.prototype.hasOwnProperty.call(routes, id); }))
    {
      return null; // an edge would lose its route
    }

    // The router keeps a constant distance to the shape where a line turns
    // back beside it: out until the arrowhead has room (not for existing edges)
    var drawnAs = (typeof Routing.toWorldFrame === "function") ? Routing.toWorldFrame(vertices, solve) :
      { vertices: vertices, edges: solve };

    // Before that the kept lines take the place of their routes, and the
    // others move off them
    kept = keptBeside(solve, routes);
    routes = shared.kept.apart(drawnAs.vertices, drawnAs.edges, routes, kept);
    routes = shared.endRoom.widenRoutes(drawnAs.vertices, drawnAs.edges, routes, second, shared.versions.pageHas(3, found));

    // A straight line gets two waypoints, so that its floating ends meet the
    // shapes at the points they were given
    solve.forEach(function(e)
    {
      var own = (pins != null) ? pins[e.id] : null;

      if (own != null && Object.prototype.hasOwnProperty.call(routes, e.id) && routes[e.id].length === 0 &&
        e.sourceConstraint != null && e.targetConstraint != null &&
        shapes[e.source].frame == null && shapes[e.target].frame == null)
      {
        routes[e.id] = shared.choice.straight(shapes[e.source], e.sourceConstraint, shapes[e.target], e.targetConstraint,
          { source: own.source == null, target: own.target == null });
      }
    });

    drawn = { pins: pins, routes: routes };

    return sceneOf(routes);
  }

  var choice = shared.choice.choose(edges.map(function(e)
  {
    return { id: e.id, source: e.source, target: e.target,
      openSource: e.sourceConstraint == null && shapes[e.source] != null && shapes[e.source].frame == null,
      openTarget: e.targetConstraint == null && shapes[e.target] != null && shapes[e.target].frame == null };
  }), draw);

  if (drawn.pins !== choice.pins)
  {
    draw(choice.pins);
  }

  edges.forEach(function(e)
  {
    if (kept[e.id] || !Object.prototype.hasOwnProperty.call(drawn.routes, e.id)) return;

    var edge = cells[e.id];
    var route = drawn.routes[e.id];
    var eOff = parentOffset(model, edge);
    var eGeo = model.getGeometry(edge);

    // The routes are absolute; waypoints live in the edge's parent frame.
    eGeo = (eGeo != null) ? eGeo.clone() : new mx.MxGeometry();
    eGeo.relative = true;
    eGeo.points = route.map(function(p)
    {
      return new mx.MxPoint(p.x - eOff.x, p.y - eOff.y);
    });

    model.setGeometry(edge, eGeo);
    model.setStyle(edge, setEdgeStyle(model.getStyle(edge)));
  });

  return skipped;
}
