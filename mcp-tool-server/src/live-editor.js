// Live editor bridge for get_editor_selection (opt-in, DRAWIO_LIVE_EDITOR=on).
//
// Serves a small page on 127.0.0.1 that embeds the draw.io editor in embed
// mode (proto=json). Every open page is an editor session: it holds a
// Server-Sent Events connection to this server, and when the tool asks for
// the selection, the server sends the page a request over that connection,
// the page asks the editor for a JSON export of the selection and of the
// current page (embed protocol action "export", format "json"), and posts
// both back. The editor runs in the browser; the diagram never goes to a
// server other than this local one, and nothing reads a saved file.
//
// The page and its script are static; the API needs the token the page URL
// carries in its fragment (#token=…), so another local user or a website
// that guesses the port can neither register a session nor post answers.
// Every request must come with a Host of 127.0.0.1 or localhost on our port
// (DNS rebinding), and the API takes no cross-origin request (Origin and
// Sec-Fetch-Site). The page can't be framed (frame-ancestors 'none').

import { createServer } from "http";
import { randomBytes, timingSafeEqual } from "crypto";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_EMBED_URL = "https://embed.diagrams.net/";

// The editor's URL parameters: embed mode with the JSON protocol, no Save and
// Exit buttons (the page has its own Download), and the unsaved-changes status.
const EMBED_PARAMS = "embed=1&proto=json&spin=1&modified=unsavedChanges&saveAndExit=0&noSaveBtn=1&noExitBtn=1";

const SESSION_ID = /^[0-9a-f]{8}$/;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const KEEPALIVE_MS = 25000;

// The last use of this many closed sessions is kept for a tab that reconnects.
const MAX_CLOSED_SESSIONS = 100;

export const UNAVAILABLE = "editor session unavailable";

// At most this many cells in a result: Select All on a large diagram would
// otherwise fill the model's context. The rest is counted in omittedCells.
export const MAX_SELECTION_CELLS = 200;

// Returns true for the values that switch the live editor on.
export function isLiveEditorEnabled(value)
{
  return /^(on|true|yes|1)$/i.test(String(value || "").trim());
}

// Port from DRAWIO_LIVE_EDITOR_PORT, 0 (any free port) when unset or invalid.
export function parseLiveEditorPort(value)
{
  const port = Number(String(value || "").trim());

  return (Number.isInteger(port) && port > 0 && port < 65536) ? port : 0;
}

// The embed URL of a draw.io deployment: DRAWIO_BASE_URL's instance when it is
// self-hosted, otherwise embed.diagrams.net. Any draw.io build serves embed
// mode at its base URL with embed=1. Throws for a value that isn't an
// absolute http(s) URL ("localhost:8080" parses, with "localhost:" as scheme).
export function embedUrlFor(baseUrl)
{
  const value = baseUrl || DEFAULT_EMBED_URL;
  let base = null;

  try
  {
    base = new URL(value);
  }
  catch (error)
  {
    base = null;
  }

  if (base == null || (base.protocol !== "https:" && base.protocol !== "http:"))
  {
    throw new Error("DRAWIO_BASE_URL is not an absolute http(s) URL (" + value + "): " +
      "the live editor needs it with https:// or http:// in front");
  }

  base.search = "";
  base.hash = "";

  return base.toString() + "?" + EMBED_PARAMS;
}

function readAsset(name)
{
  return readFileSync(join(__dirname, "live-editor", name), "utf-8");
}

function sameToken(given, expected)
{
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(expected);

  return a.length === b.length && timingSafeEqual(a, b);
}

function escapeForScriptBlock(json)
{
  return json.replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

// Turns the editor's two JSON exports (the selection and the whole current
// page, EditorUi.createJsonForExport) into the tool's selection: every
// exported cell with its current label, "selected" false for cells that are
// only included because a container around them is selected, the container
// a cell sits in (not the layer), and the ends of connectors with their
// labels. Styles and geometry are not in the export. Returns at most limit
// cells, the selected ones first, and counts the rest in omittedCells.
export function composeSelection(selectionExport, pageExport, limit = MAX_SELECTION_CELLS)
{
  const selectionPage = (selectionExport && Array.isArray(selectionExport.pages) &&
    selectionExport.pages[0]) || {};
  const pageCells = (pageExport && Array.isArray(pageExport.pages) && pageExport.pages[0] &&
    Array.isArray(pageExport.pages[0].cells)) ? pageExport.pages[0].cells : [];
  const cells = Array.isArray(selectionPage.cells) ? selectionPage.cells : [];

  const byId = new Map();

  for (const cell of pageCells)
  {
    if (cell != null && cell.id != null)
    {
      byId.set(String(cell.id), cell);
    }
  }

  for (const cell of cells)
  {
    if (cell != null && cell.id != null && !byId.has(String(cell.id)))
    {
      byId.set(String(cell.id), cell);
    }
  }

  const exported = new Set(cells.map(function(cell) { return String(cell && cell.id); }));

  function ref(id)
  {
    const cell = byId.get(String(id));
    const result = { id: String(id) };

    if (cell != null && cell.label != null && cell.label !== "")
    {
      result.label = cell.label;
    }

    return result;
  }

  const selection = [];

  for (const cell of cells)
  {
    if (cell == null || cell.id == null)
    {
      continue;
    }

    // The export says "group" for a cell that is neither a shape nor a
    // connector; the tool, like the app server's viewer, only knows the two
    const entry = { id: String(cell.id), type: (cell.type === "edge") ? "edge" : "node" };

    entry.label = (cell.label != null) ? cell.label : "";
    entry.selected = cell.parent == null || !exported.has(String(cell.parent));

    if (cell.parent != null)
    {
      const parent = byId.get(String(cell.parent));

      if (parent == null || parent.type !== "layer")
      {
        entry.parent = ref(cell.parent);
      }
    }

    if (cell.type === "edge")
    {
      entry.source = (cell.source != null) ? ref(cell.source) : null;
      entry.target = (cell.target != null) ? ref(cell.target) : null;
    }

    if (cell.metadata != null && typeof cell.metadata === "object" &&
      Object.keys(cell.metadata).length > 0)
    {
      entry.metadata = cell.metadata;
    }

    selection.push(entry);
  }

  const page = {};
  let omittedCells = 0;

  if (selection.length > limit)
  {
    const ordered = selection.filter(function(entry) { return entry.selected; }).concat(
      selection.filter(function(entry) { return !entry.selected; }));
    omittedCells = selection.length - limit;
    selection.length = 0;
    Array.prototype.push.apply(selection, ordered.slice(0, limit));
  }

  if (selectionPage.id != null)
  {
    page.id = String(selectionPage.id);
  }

  if (selectionPage.name != null)
  {
    page.name = String(selectionPage.name);
  }

  const result = { page, selection };

  if (omittedCells > 0)
  {
    result.omittedCells = omittedCells;
  }

  return result;
}

// The editor's JSON export ({version, pages: [{id, name, cells}]}), as
// opposed to nothing or the XML an editor without it may answer.
function isJsonExport(value)
{
  return value != null && typeof value === "object" && Array.isArray(value.pages);
}

export function createLiveEditor(options = {})
{
  const host = "127.0.0.1";
  const requestedPort = options.port || 0;
  const embedUrl = options.embedUrl || embedUrlFor(DEFAULT_EMBED_URL);
  // A setting the live editor can't start with (an embed URL it can't use):
  // nothing listens, and get_editor_selection says why
  const configError = options.configError || null;
  const embedOrigin = new URL(embedUrl).origin;
  const timeoutMs = options.timeoutMs || 8000;
  const token = options.token || randomBytes(24).toString("hex");
  const log = options.log || function() {};

  const pageHtml = readAsset("page.html").replace("__CONFIG__",
    escapeForScriptBlock(JSON.stringify({ embedUrl, embedOrigin })));
  const pageScript = readAsset("page.js");

  const sessions = new Map();
  // The last use of sessions whose stream closed, for a tab that reconnects:
  // reconnecting is no use, so it doesn't make the tab the one read.
  const closedSessions = new Map();
  let server = null;
  let port = 0;
  let startError = null;
  let starting = null;
  let requestCounter = 0;

  function baseUrl()
  {
    return "http://" + host + ":" + port + "/";
  }

  function openUrl()
  {
    return port ? baseUrl() + "#token=" + token : null;
  }

  function allowedHosts()
  {
    return ["127.0.0.1:" + port, "localhost:" + port];
  }

  function allowedOrigins()
  {
    return allowedHosts().map(function(value) { return "http://" + value; });
  }

  function send(res, status, type, body, extraHeaders)
  {
    res.writeHead(status, Object.assign(
    {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    }, extraHeaders || {}));
    res.end(body);
  }

  function sendJson(res, status, value)
  {
    send(res, status, "application/json; charset=utf-8", JSON.stringify(value));
  }

  // Host on every request; Origin and Sec-Fetch-Site on the API, which only
  // the page itself calls.
  function checkRequest(req, api)
  {
    if (allowedHosts().indexOf(String(req.headers.host || "").toLowerCase()) < 0)
    {
      return false;
    }

    if (api)
    {
      const origin = req.headers.origin;
      const site = req.headers["sec-fetch-site"];

      if (origin != null && allowedOrigins().indexOf(String(origin).toLowerCase()) < 0)
      {
        return false;
      }

      if (site != null && site !== "same-origin")
      {
        return false;
      }
    }

    return true;
  }

  function readJsonBody(req)
  {
    return new Promise(function(resolve, reject)
    {
      const chunks = [];
      let size = 0;

      req.on("data", function(chunk)
      {
        size += chunk.length;

        if (size > MAX_BODY_BYTES)
        {
          reject(new Error("body too large"));
          req.destroy();
        }
        else
        {
          chunks.push(chunk);
        }
      });

      req.on("end", function()
      {
        try
        {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
        }
        catch (error)
        {
          reject(error);
        }
      });

      req.on("error", reject);
    });
  }

  function sessionInfo(session)
  {
    return {
      id: session.id,
      title: session.title,
      unsavedChanges: session.unsaved,
      lastActive: new Date(session.lastActive).toISOString(),
    };
  }

  function updateSession(session, body)
  {
    if (typeof body.title === "string" && body.title.length > 0)
    {
      session.title = body.title.slice(0, 200);
    }

    if (typeof body.unsaved === "boolean")
    {
      session.unsaved = body.unsaved;
    }
  }

  function openEvents(req, res, url)
  {
    let id = url.searchParams.get("session");
    // Opening a tab counts as use; a tab that reconnects keeps its last use
    let lastActive = Date.now();

    if (id == null || !SESSION_ID.test(id) || sessions.has(id))
    {
      do
      {
        id = randomBytes(4).toString("hex");
      }
      while (sessions.has(id) || closedSessions.has(id));
    }
    else if (closedSessions.has(id))
    {
      lastActive = closedSessions.get(id);
      closedSessions.delete(id);
    }

    const session =
    {
      id,
      res,
      title: "Untitled",
      unsaved: false,
      connectedAt: Date.now(),
      lastActive,
      pending: new Map(),
    };

    res.writeHead(200,
    {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "Connection": "keep-alive",
      "X-Content-Type-Options": "nosniff",
    });
    res.write("retry: 2000\n");
    res.write("event: hello\ndata: " + JSON.stringify({ session: id }) + "\n\n");

    session.keepalive = setInterval(function()
    {
      res.write(": keepalive\n\n");
    }, KEEPALIVE_MS);
    session.keepalive.unref();

    sessions.set(id, session);
    log("live editor session " + id + " connected");

    req.on("close", function()
    {
      clearInterval(session.keepalive);

      if (sessions.get(id) === session)
      {
        sessions.delete(id);
        closedSessions.set(id, session.lastActive);

        if (closedSessions.size > MAX_CLOSED_SESSIONS)
        {
          closedSessions.delete(closedSessions.keys().next().value);
        }
      }

      for (const pending of session.pending.values())
      {
        pending.resolve({ error: "the editor tab was closed" });
      }

      session.pending.clear();
      log("live editor session " + id + " closed");
    });
  }

  async function handleRequest(req, res)
  {
    const url = new URL(req.url, "http://" + host + ":" + port);
    const path = url.pathname;
    const api = path === "/events" || path === "/reply" || path === "/activity" || path === "/state" ||
      path === "/ping";

    if (!checkRequest(req, api))
    {
      send(res, 403, "text/plain; charset=utf-8", "Forbidden");

      return;
    }

    if (req.method === "GET" && path === "/")
    {
      send(res, 200, "text/html; charset=utf-8", pageHtml,
      {
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; " +
          "style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; " +
          "frame-src " + embedOrigin + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        "X-Frame-Options": "DENY",
      });

      return;
    }

    if (req.method === "GET" && path === "/page.js")
    {
      send(res, 200, "text/javascript; charset=utf-8", pageScript);

      return;
    }

    if (!api)
    {
      send(res, 404, "text/plain; charset=utf-8", "Not found");

      return;
    }

    if (!sameToken(url.searchParams.get("token"), token))
    {
      send(res, 403, "text/plain; charset=utf-8", "This link is no longer valid: " +
        "ask the assistant for the current live editor link.");

      return;
    }

    if (req.method === "GET" && path === "/events")
    {
      openEvents(req, res, url);

      return;
    }

    if (req.method === "GET" && path === "/ping")
    {
      send(res, 204, "text/plain; charset=utf-8", "");

      return;
    }

    if (req.method !== "POST" ||
      !/^application\/json\b/i.test(String(req.headers["content-type"] || "")))
    {
      send(res, 405, "text/plain; charset=utf-8", "Method not allowed");

      return;
    }

    let body;

    try
    {
      body = await readJsonBody(req);
    }
    catch (error)
    {
      sendJson(res, 400, { error: "invalid JSON" });

      return;
    }

    const session = sessions.get(String(body && body.session));

    if (session == null)
    {
      sendJson(res, 404, { error: "unknown session" });

      return;
    }

    updateSession(session, body);

    // Use of the tab (focus, an edit, a file opened); /state only reports the
    // title and changes, as the page does on connecting
    if (path === "/activity" || path === "/state")
    {
      if (path === "/activity")
      {
        session.lastActive = Date.now();
      }

      sendJson(res, 200, { ok: true });

      return;
    }

    const pending = session.pending.get(String(body.id));

    if (pending == null)
    {
      sendJson(res, 404, { error: "unknown request" });

      return;
    }

    session.pending.delete(String(body.id));
    pending.resolve(body);
    sendJson(res, 200, { ok: true });
  }

  function start()
  {
    if (starting == null && configError != null)
    {
      log("live editor off: " + configError);
      starting = Promise.resolve(null);
    }

    if (starting == null)
    {
      starting = new Promise(function(resolve)
      {
        server = createServer(function(req, res)
        {
          handleRequest(req, res).catch(function(error)
          {
            log("live editor request failed: " + (error && error.message));

            if (!res.headersSent)
            {
              send(res, 500, "text/plain; charset=utf-8", "Internal error");
            }
            else
            {
              res.end();
            }
          });
        });

        server.on("error", function(error)
        {
          startError = error;
          log("live editor could not start: " + error.message);
          resolve(null);
        });

        server.listen(requestedPort, host, function()
        {
          port = server.address().port;
          log("draw.io live editor: " + openUrl());
          resolve(openUrl());
        });
      });
    }

    return starting;
  }

  function stop()
  {
    for (const session of sessions.values())
    {
      clearInterval(session.keepalive);
      session.res.end();
    }

    sessions.clear();

    return new Promise(function(resolve)
    {
      if (server == null || !server.listening)
      {
        resolve();
      }
      else
      {
        server.close(function() { resolve(); });
        server.closeAllConnections?.();
      }
    });
  }

  function unavailable(reason)
  {
    const result = { status: UNAVAILABLE, reason };

    if (openUrl() != null)
    {
      result.openUrl = openUrl();
    }

    return result;
  }

  function ask(session)
  {
    const id = String(++requestCounter) + "-" + randomBytes(6).toString("hex");

    return new Promise(function(resolve)
    {
      const timer = setTimeout(function()
      {
        session.pending.delete(id);
        resolve({ error: "the editor tab did not answer within " + Math.round(timeoutMs / 1000) +
          " s (a hidden or frozen tab can't answer: bring it to the front and ask again)" });
      }, timeoutMs);

      session.pending.set(id, {
        resolve: function(value)
        {
          clearTimeout(timer);
          resolve(value);
        },
      });

      session.res.write("event: request\ndata: " + JSON.stringify({ id, want: "selection" }) + "\n\n");
    });
  }

  // The selection in one live editor session: the one named, or the one the
  // user used last. Never reads a file.
  async function getSelection(args = {})
  {
    await start();

    if (configError != null)
    {
      return unavailable(configError);
    }

    if (startError != null)
    {
      return unavailable("the live editor could not start on " + host +
        (requestedPort ? ":" + requestedPort : "") + " (" + startError.message + ")");
    }

    const live = Array.from(sessions.values());

    if (live.length === 0)
    {
      return unavailable("no live draw.io editor is connected");
    }

    let session;

    if (args.session != null && args.session !== "")
    {
      session = sessions.get(String(args.session));

      if (session == null)
      {
        const result = unavailable("editor session " + args.session + " is not connected");
        result.sessions = live.map(sessionInfo);

        return result;
      }
    }
    else
    {
      session = live.reduce(function(best, candidate)
      {
        return (candidate.lastActive > best.lastActive) ? candidate : best;
      });
    }

    const reply = await ask(session);

    if (reply.error != null)
    {
      const result = unavailable(String(reply.error));
      result.session = session.id;

      return result;
    }

    // An editor without embed mode's JSON export (an older draw.io through
    // DRAWIO_BASE_URL) answers something else: that is no empty selection
    if (!isJsonExport(reply.selection) || !isJsonExport(reply.page))
    {
      const result = unavailable("the editor answered without a JSON export of the selection " +
        "(a draw.io too old for get_editor_selection? DRAWIO_BASE_URL must name a current one)");
      result.session = session.id;

      return result;
    }

    const composed = composeSelection(reply.selection, reply.page);
    const result =
    {
      status: "ok",
      session: sessionInfo(session),
      page: composed.page,
      selection: composed.selection,
    };

    if (composed.omittedCells != null)
    {
      result.omittedCells = composed.omittedCells;
    }

    if (typeof reply.pageIndex === "number")
    {
      result.page.index = reply.pageIndex;
    }

    if (reply.selection && reply.selection.version != null)
    {
      result.editorVersion = String(reply.selection.version);
    }

    if (live.length > 1)
    {
      result.otherSessions = live.filter(function(other)
      {
        return other !== session;
      }).map(sessionInfo);
    }

    return result;
  }

  return {
    start,
    stop,
    getSelection,
    get url() { return openUrl(); },
    get port() { return port; },
    address: function() { return (server != null && server.listening) ? server.address() : null; },
    get token() { return token; },
    get sessionCount() { return sessions.size; },
  };
}
