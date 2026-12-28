import http from "node:http";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

// Runs in the page: whether the viewer, the router and the app are there. It
// also adds what the functions below share.
function ready()
{
  // Where each cell is drawn: its box, the points of its line, its label
  window.releaseCheckDrawn = function(graph)
  {
    const round = function(n) { return Math.round(n * 100) / 100; };
    const box = function(b) { return (b == null) ? "" : [b.x, b.y, b.width, b.height].map(round).join(","); };
    const drawn = [];

    graph.view.states.visit(function(key, state)
    {
      drawn.push([state.cell.id, box(state), (state.absolutePoints || []).map(function(p)
      {
        return (p == null) ? "-" : round(p.x) + "," + round(p.y);
      }).join(" "), (state.text != null) ? box(state.text.boundingBox) : ""]);
    });

    return drawn.sort(function(a, b) { return (a[0] < b[0]) ? -1 : 1; });
  };

  return document.readyState === "complete" && typeof Graph !== "undefined" && typeof ElkLayout !== "undefined" && window.__libavoidReady != null &&
    typeof routeWithLibavoid === "function" && window.app != null && typeof app.ontoolresult === "function";
}

// Runs in the page: a diagram in a graph of its own, routed as the app does
// where libavoid is asked for or a line runs through a shape. keep: the
// result said keepRoutes.
function route(job)
{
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
      const model = /<mxGraphModel[\s\S]*?<\/mxGraphModel>/.exec(taken.xml);
      const node = mxUtils.parseXml((model != null) ? model[0] : taken.xml).documentElement;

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

    function busy()
    {
      return running > 0 || window.sourceRender != null || window.pendingAnimCellIds?.length > 0 || window.animDebounceTimer != null;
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

// The app's page of one side, as src/build-html.js builds it for the hosted
// server: with the engine that shows a Mermaid, PlantUML or CSV text while it
// comes in, in a release that has one.
async function pageOf(app)
{
  const shared = await import(pathToFileURL(join(app, "src/shared.js")).href);
  const bundle = join(app, "src/semantic-bundle.js");
  const options = {};

  if (existsSync(bundle))
  {
    const { VIEWER_GLOBALS, bundleSemanticEngine } = await import(pathToFileURL(bundle).href);

    options.semanticJs = bundleSemanticEngine({ externals: VIEWER_GLOBALS });
    options.convertFormats = shared.resolveConvertFormats?.();
  }

  return shared.buildHtml(APP_STUB, "", null, options);
}

/**
 * @param {string} root - the checkout with the browser helpers (the new one)
 * @param {{before: string, after: string}} apps - the mcp-app-server folder of each side
 */
export async function startViewers(root, apps)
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
      html["/" + side + ".html"] = await mirror.localize(await pageOf(apps[side]));
    }

    server = http.createServer(function(req, res)
    {
      const page = html[req.url];

      res.writeHead((page != null) ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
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
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "(" + slowClock.toString() + ")();" }, session);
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
      return { open: function() { return openPage(side); }, run: async function(page, job) { return painted(await page.run(route, job), job.xml); } };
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
