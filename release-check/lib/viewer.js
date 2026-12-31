import http from "node:http";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { firstPage } from "./compare.js";
import { slowClock } from "./server.js";

// The app server's viewer in a headless Chrome, Edge or Chromium: the HTML of
// the last release and of the new one draw the same chats. A chat keeps the
// result its server gave it, not what it looked like, so the viewer of today
// draws and routes it anew each time it is opened.

// What the viewer needs of the MCP Apps SDK, without a host
const APP_STUB = "var App = function() { this.tools = {}; };" +
  "App.prototype.connect = function() { return Promise.resolve(); };" +
  "App.prototype.getHostContext = function() { return { displayMode: 'inline', containerDimensions: { maxHeight: 6000 } }; };" +
  "App.prototype.getHostCapabilities = function() { return { updateModelContext: { text: {} } }; };" +
  "App.prototype.getHostVersion = function() { return null; };" +
  "App.prototype.sendSizeChanged = function() { return Promise.resolve(); };" +
  "App.prototype.requestDisplayMode = function(p) { return Promise.resolve({ mode: p.mode }); };" +
  "App.prototype.registerTool = function(name, config, cb) { this.tools[name] = { config: config, cb: cb }; };" +
  "App.prototype.updateModelContext = function() { return Promise.resolve(); };";

// Runs in the page, before all else, so that a drawing doesn't depend on the
// load of the machine or on what was drawn before. Chrome holds back the frames
// of a page that isn't in front, and many are open at once. The app fades its
// cells in with a frame and tidies up after it with a timer, so which of the
// two came first, and with it the markup, would be up to the machine.
export function steadyFrames()
{
  window.requestAnimationFrame = function(callback)
  {
    return setTimeout(function() { callback(performance.now()); }, 16);
  };
  window.cancelAnimationFrame = clearTimeout.bind(window);

  // Strokes drawn as by hand are random. Each diagram starts the same row of
  // numbers anew, whatever the page has drawn before it.
  window.releaseCheckSeed = function()
  {
    let seed = 1;

    Math.random = function()
    {
      seed = Math.imul(seed, 48271) >>> 0;

      return seed / 4294967296;
    };
  };
  window.releaseCheckSeed();
}

// Runs in the page: whether the viewer, the router and the app are there. It
// also adds what the functions below share.
export function ready()
{
  // What paints a shape or a label, its SVG or HTML with the styles it gets, as a number: that of a
  // whole diagram is too long to hand over. The address of the page, another
  // one for each side, is in references to gradients and clips, and their ids
  // are numbered by what the page has drawn before: what counts is the gradient
  // or the clip itself.
  // Markup alone doesn't say how it is painted: the page's own styles count as
  // well, on the elements themselves and, for what hides, moves or recolors all
  // that is in it, on those around them. Of these the size doesn't count, only
  // that one cuts off everything: the page may change beside the diagram.
  const around = ["display", "visibility", "content-visibility", "opacity", "filter", "clip-path", "mask-image", "mix-blend-mode", "transform", "translate",
    "rotate", "scale", "zoom", "perspective"];
  const own = around.concat(["color", "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-dasharray", "stroke-dashoffset",
    "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "paint-order", "vector-effect", "marker-start", "marker-mid", "marker-end", "stop-color", "stop-opacity",
    "flood-color", "flood-opacity", "clip-rule", "transform-origin", "x", "y", "width", "height", "cx", "cy", "r", "rx", "ry", "d", "font-family", "font-size", "font-style", "font-weight",
    "font-stretch", "font-variant", "letter-spacing", "word-spacing", "line-height", "text-align", "text-anchor", "dominant-baseline", "text-decoration", "text-transform",
    "text-indent", "text-shadow", "text-overflow", "vertical-align", "direction", "writing-mode", "white-space", "word-break", "overflow-wrap", "overflow-x", "overflow-y",
    "position", "top", "left", "margin", "padding", "border", "border-radius", "outline", "box-shadow", "box-sizing", "background-color", "background-image",
    "background-size", "background-position", "background-repeat", "object-fit", "image-rendering", "list-style", "z-index"]);

  function styles(element, names)
  {
    const style = getComputedStyle(element);

    return names.map(function(name) { return style.getPropertyValue(name); }).join(";");
  }

  function painting(node)
  {
    return node.outerHTML + [node, ...node.querySelectorAll("*")].map(function(element) { return styles(element, own); }).join("\n");
  }

  // seen: what was found of an element for the cells before, which share them
  function surroundings(element, seen)
  {
    if (element == null)
    {
      return "";
    }

    if (!seen.has(element))
    {
      const { overflowX, overflowY } = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      const cut = (overflowX !== "visible" && box.width === 0) || (overflowY !== "visible" && box.height === 0);

      seen.set(element, styles(element, around) + (cut ? ";cut off" : "") + "\n" + surroundings(element.parentElement, seen));
    }

    return seen.get(element);
  }

  function look(shape, seen)
  {
    const defs = [];
    const node = shape?.node;
    const all = (node?.outerHTML == null) ? "" : painting(node) + surroundings(node.parentElement, seen);
    const text = all.split(location.href.replace(/#.*/, "")).join("").replace(/url\((?:&quot;|["'])?#([^)"'&]+)(?:&quot;|["'])?\)/g, function(all, id)
    {
      const def = document.getElementById(id);

      defs.push((def == null) ? "missing" : painting(def).split(id).join(""));

      return "url(#)";
    }) + defs.join("");
    let [a, b] = [0xdeadbeef, 0x41c6ce57];

    for (let i = 0; i < text.length; i++)
    {
      a = Math.imul(a ^ text.charCodeAt(i), 2654435761);
      b = Math.imul(b ^ text.charCodeAt(i), 1597334677);
    }

    return (text === "") ? "" : (a >>> 0).toString(16) + (b >>> 0).toString(16);
  }

  // Computed styles are those of the moment. The app ends a fade by clearing its
  // transition, which the browser still runs to the end, and the clock of a page
  // that isn't in front may stand still: so all are read as they are at rest, and
  // an animation without an end at its start.
  function rest()
  {
    for (const animation of document.getAnimations?.() ?? [])
    {
      if (animation.effect?.getComputedTiming().endTime === Infinity)
      {
        animation.pause();
        animation.currentTime = 0;
      }
      else
      {
        animation.finish();
      }
    }
  }

  // How each cell is drawn: its box, the points of its line, its label, and
  // what paints the shape and the label. To the last digit, nothing is rounded.
  window.releaseCheckDrawn = function(graph)
  {
    const box = function(b) { return (b == null) ? "" : [b.x, b.y, b.width, b.height].join(","); };
    const drawn = [];
    const seen = new Map();

    rest();
    graph.view.states.visit(function(key, state)
    {
      drawn.push([state.cell.id, box(state), (state.absolutePoints || []).map(function(p)
      {
        return (p == null) ? "-" : p.x + "," + p.y;
      }).join(" "), (state.text != null) ? box(state.text.boundingBox) : "", "painted " + look(state.shape, seen) + " " + look(state.text, seen)]);
    });

    return drawn.sort(function(a, b) { return (a[0] < b[0]) ? -1 : 1; });
  };

  return document.readyState === "complete" && typeof Graph !== "undefined" && typeof ElkLayout !== "undefined" && window.__libavoidReady != null &&
    typeof routeWithLibavoid === "function" && window.app != null && typeof app.ontoolresult === "function";
}

// Runs in the page: a diagram in a graph of its own, routed as the app does
// where libavoid is asked for or a line runs through a shape. keep: the
// result said keepRoutes.
export function route(job)
{
  window.releaseCheckSeed();

  return window.__libavoidReady.then(function(Avoid)
  {
    if (Avoid == null)
    {
      throw new Error("libavoid did not load");
    }

    const div = document.createElement("div");
    div.style.cssText = "position:absolute;left:-9999px;width:800px;height:600px;";
    document.body.appendChild(div);

    const graph = new Graph(div);

    try
    {
      // Before 27 December 2026 there was no edgeVersion to take out
      const taken = (typeof createEdgeVersions === "function") ? createEdgeVersions().take(job.xml) : { xml: job.xml, versions: {} };
      const node = mxUtils.parseXml(taken.xml).documentElement;

      new mxCodec(node.ownerDocument).decode(node, graph.getModel());
      graph.view.validate();

      const crosses = edgesCrossShapes(graph) === true;
      const routed = routeWithLibavoid(graph, Avoid, { versions: taken.versions, keep: job.keep === true }) === true;

      graph.view.validate();

      return { note: "crosses shapes: " + crosses + ", routed: " + routed, xml: mxUtils.getXml(new mxCodec().encode(graph.getModel())),
        drawn: window.releaseCheckDrawn(graph) };
    }
    finally
    {
      graph.destroy();
      div.remove();
    }
  });
}

// Runs in the page: a result as the host hands it over when its chat is
// opened, until its conversion, its animations and its layout are done and
// nothing has changed for `quiet` ms. Silence alone isn't enough: ELK can take
// longer than that on a busy machine, and both sides would then be compared
// before the layout.
export function show(job)
{
  return new Promise(function(resolve, reject)
  {
    const start = performance.now();
    const layOut = window.applyPostLayout;
    let last = null;
    let since = start;
    let running = 0;
    let laidOut = false;

    if (typeof layOut === "function")
    {
      window.applyPostLayout = function(graph, algorithm, onDone, ...more)
      {
        running++;

        return layOut(graph, algorithm, function(applied)
        {
          running--;
          laidOut = applied === true;
          onDone?.(applied);
        }, ...more);
      };
    }

    // A cell that fades in or an edge that is being drawn has a transition
    // until the app tidies up after it, which can take longer than `quiet`. It
    // sets them on the SVG of the cells: one that a label's own HTML declares
    // stays there for good.
    function moving()
    {
      return [...streamGraph?.container?.querySelectorAll("svg [style*='transition:']") ?? []].some(function(element)
      {
        return element.closest("foreignObject") == null && element.style.transitionProperty !== "none";
      });
    }

    function busy()
    {
      return running > 0 || window.sourceRender != null || window.pendingAnimCellIds?.length > 0 || window.animDebounceTimer != null || moving();
    }

    app.ontoolinput({ arguments: job.args });
    app.ontoolresult({ content: [{ type: "text", text: JSON.stringify(job.payload) }] });

    (function poll()
    {
      const xml = (streamGraph != null && !busy()) ? serializeGraphXml(streamGraph) : null;
      const now = (xml == null) ? null : JSON.stringify([routingApplied, xml, window.releaseCheckDrawn(streamGraph), laidOut]);

      if (now !== last)
      {
        last = now;
        since = performance.now();
      }

      if (now != null && performance.now() - since >= job.quiet)
      {
        const seen = JSON.parse(now);

        resolve({ note: "routed: " + seen[0] + ", laid out: " + seen[3], xml: seen[1], drawn: seen[2] });
      }
      else if (performance.now() - start > 45000)
      {
        reject(new Error((now == null && !busy()) ? "the viewer drew nothing" : "the drawing didn't come to rest"));
      }
      else
      {
        setTimeout(poll, 100);
      }
    })();
  });
}

/**
 * An empty page on both sides would be alike. So a diagram with cells of which
 * the viewer painted none is an error, not a result.
 *
 * @param {{drawn: Array<string[]>}} value - what route or show made of it
 * @param {?string} xml - the diagram; null where any page has to have cells
 * @returns {object} the value
 */
export function painted(value, xml)
{
  const some = value.drawn.some(function(cell)
  {
    const [, , width, height] = cell[1].split(",").map(Number);

    return width > 0 || height > 0 || cell[2] !== "";
  });

  if (!some && (xml == null || /\s(vertex|edge)\s*=\s*["']1["']/.test(xml)))
  {
    throw new Error("the viewer painted none of its cells");
  }

  return value;
}

/** The first page of a diagram, as an opened chat has it too (asPage), routed in an opened page of the viewer. */
export async function routeIn(page, job)
{
  return painted(await page.run(route, { ...job, xml: firstPage(job.xml)?.xml ?? job.xml }), job.xml);
}

/**
 * A browser that opens a page. Chrome for Testing and Chromium can't start
 * their sandbox on some Linux systems (AppArmor, containers): the page shows
 * nothing but the diagrams of this check, so then without it.
 *
 * @param {function(string[])} launch - starts one with more arguments
 * @param {function(object)} tryPage - opens a page in it
 */
export async function startBrowser(launch, tryPage)
{
  let browser = launch([]);

  try
  {
    await tryPage(browser);
  }
  catch (e)
  {
    await browser.close();

    if (e.code !== "NO_SANDBOX")
    {
      throw e;
    }

    browser = launch(["--no-sandbox"]);
    await tryPage(browser);
  }

  return browser;
}

/**
 * The page a server serves, with the stub in place of the MCP Apps SDK, which
 * would wait for a host. Everything else is what users get.
 *
 * @param {string} page - the server's ui:// resource
 * @param {string} app - its mcp-app-server folder
 */
export async function withoutHost(page, app)
{
  const { processAppBundle } = await import(pathToFileURL(join(app, "src/shared.js")).href);
  const sdk = createRequire(join(app, "package.json")).resolve("@modelcontextprotocol/ext-apps/app-with-deps");
  const parts = page.split(processAppBundle(readFileSync(sdk, "utf-8")));

  if (parts.length !== 2)
  {
    throw new Error("the page of the app server doesn't have the MCP Apps SDK in it once, but " + (parts.length - 1) + " times");
  }

  return parts.join(APP_STUB);
}

/** The page with its routing core from another address. */
export function withCore(html, address)
{
  const parts = html.split(/(?<=<script src=")[^"]*\/libavoid-js\/libavoid-routing\.js(?:\?[^"]*)?(?=")/);

  if (parts.length !== 2)
  {
    throw new Error("the page loads libavoid-routing.js " + (parts.length - 1) + " times, so another one can't take its place");
  }

  return parts.join(address);
}

/**
 * @param {string} root - the checkout with the browser helpers (the new one)
 * @param {{before: string, after: string}} apps - the mcp-app-server folder of each side
 * @param {{before: string, after: string}} pages - the page that each one's server serves
 * @param {?{before: string, after: string}} cores - a routing core for each side, instead of draw.io's current one
 */
export async function startViewers(root, apps, pages, cores = null)
{
  const { startMirror } = await import(pathToFileURL(join(root, "mcp-app-server/test-support/viewer-mirror.js")).href);
  const tools = createRequire(import.meta.url)(join(root, "plugins/claude-code/skills/drawio/scripts/mermaid-to-drawio.js"));
  const browser = tools.findBrowser();

  if (browser == null)
  {
    throw new Error("no Chrome, Edge or Chromium found (set CHROME_PATH): the viewer can't be checked");
  }

  const mirror = await startMirror();
  const html = {};
  let server = null;
  let cdp = null;

  async function close()
  {
    await cdp?.close();
    server?.close();
    await mirror.close();
  }

  try
  {
    for (const side of Object.keys(apps))
    {
      html["/" + side + ".html"] = await mirror.localize(await withoutHost(pages[side], apps[side]));

      if (cores != null)
      {
        html["/" + side + ".html"] = withCore(html["/" + side + ".html"], "/" + side + ".js");
        html["/" + side + ".js"] = readFileSync(cores[side], "utf-8");
      }
    }

    server = http.createServer(function(req, res)
    {
      const page = html[req.url];

      res.writeHead((page != null) ? 200 : 404, { "content-type": (/\.js$/.test(req.url) ? "text/javascript" : "text/html") + "; charset=utf-8" });
      res.end(page ?? "");
    });
    await new Promise(function(resolve) { server.listen(0, "127.0.0.1", resolve); });
    // Only the mirror is reachable: a web font of a diagram that arrives in time
    // on one side and too late on the other would be a difference of its own
    cdp = await startBrowser(function(more)
    {
      return tools.launch(browser, ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1", ...more]);
    }, async function(started)
    {
      cdp = started;
      await (await openPage("after")).close();
    });
  }
  catch (e)
  {
    await close();
    throw e;
  }

  async function openPage(side)
  {
    const targetId = (await cdp.send("Target.createTarget", { url: "about:blank" })).targetId;
    const session = (await cdp.send("Target.attachToTarget", { targetId: targetId, flatten: true })).sessionId;

    async function run(fn, arg)
    {
      const res = await cdp.send("Runtime.evaluate", { expression: "(" + fn.toString() + ")(" + JSON.stringify(arg ?? null) + ")",
        awaitPromise: true, returnByValue: true }, session);

      if (res.exceptionDetails != null)
      {
        throw new Error((res.exceptionDetails.exception?.description ?? res.exceptionDetails.text).slice(0, 300));
      }

      return res.result.value;
    }

    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 900, height: 900, deviceScaleFactor: 1, mobile: false }, session);
    await cdp.send("Page.enable", {}, session);
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "(" + slowClock.toString() + ")();(" + steadyFrames.toString() + ")();" }, session);
    await cdp.send("Page.navigate", { url: "http://127.0.0.1:" + server.address().port + "/" + side + ".html" }, session);

    for (let i = 0; ; i++)
    {
      try
      {
        if (await run(ready))
        {
          break;
        }
      }
      catch (e)
      {
        // The page navigated while it was asked
      }

      if (i === 600)
      {
        throw new Error("the viewer didn't start");
      }

      await new Promise(function(resolve) { setTimeout(resolve, 100); });
    }

    return { run: run, close: function() { return cdp.send("Target.closeTarget", { targetId: targetId }); } };
  }

  return {
    close: close,
    // For runAll: all routes in one page each worker, each chat in its own
    routes: function(side)
    {
      return { open: function() { return openPage(side); }, run: routeIn };
    },
    chats: function(side)
    {
      return {
        open: async function() { return { close: async function() {} }; },
        run: async function(worker, job)
        {
          const page = await openPage(side);

          try
          {
            return painted(await page.run(show, job), null);
          }
          finally
          {
            await page.close();
          }
        }
      };
    }
  };
}
