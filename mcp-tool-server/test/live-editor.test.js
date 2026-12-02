import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import
{
  createLiveEditor,
  composeSelection,
  embedUrlFor,
  isLiveEditorEnabled,
  parseLiveEditorPort,
  UNAVAILABLE,
} from "../src/live-editor.js";

// get_editor_selection (#130): the live editor bridge, driven by a fake
// editor page that speaks the page's protocol (event stream in, JSON posts
// out) with the JSON the draw.io editor's embed-mode export returns
// (EditorUi.createJsonForExport: {version, pages: [{id, name, cells}]}).

// Three connected boxes on one page, as the editor exports the whole page.
function pageExport(labels)
{
  return {
    version: "32.7.10",
    pages:
    [
      {
        id: "page-1",
        name: "Checkout",
        cells:
        [
          { id: "0", type: "group" },
          { id: "1", type: "layer", label: "Background" },
          { id: "a", type: "node", parent: "1", label: labels.a },
          { id: "b", type: "node", parent: "1", label: labels.b, metadata: { owner: "Ops" } },
          { id: "c", type: "node", parent: "1", label: labels.c },
          { id: "e1", type: "edge", parent: "1", source: "a", target: "b" },
          { id: "e2", type: "edge", parent: "1", source: "b", target: "c", label: "ok" },
        ],
      },
    ],
  };
}

// The selection export holds only the selected cells (and their children).
function selectionExport(labels, ids)
{
  const page = pageExport(labels).pages[0];

  return {
    version: "32.7.10",
    pages:
    [
      {
        id: page.id,
        name: page.name,
        cells: page.cells.filter(function(cell) { return ids.indexOf(cell.id) >= 0; }),
      },
    ],
  };
}

function httpRequest(editor, options, body)
{
  return new Promise(function(resolve, reject)
  {
    const headers = Object.assign({ Host: "127.0.0.1:" + editor.port }, options.headers || {});
    const req = request(
    {
      host: "127.0.0.1",
      port: editor.port,
      method: options.method || "GET",
      path: options.path,
      headers,
    }, function(res)
    {
      const chunks = [];
      res.on("data", function(chunk) { chunks.push(chunk); });
      res.on("end", function()
      {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf-8") });
      });
    });

    req.on("error", reject);
    req.end(body);
  });
}

function post(editor, path, value, headers)
{
  return httpRequest(editor,
  {
    method: "POST",
    path: path + "?token=" + editor.token,
    headers: Object.assign({ "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin",
      Origin: "http://127.0.0.1:" + editor.port }, headers || {}),
  }, JSON.stringify(value));
}

// A fake editor tab: opens the event stream and hands out its events.
function openTab(editor, options = {})
{
  return new Promise(function(resolve, reject)
  {
    const queue = [];
    const waiting = [];
    let buffer = "";

    const req = request(
    {
      host: "127.0.0.1",
      port: editor.port,
      path: "/events?token=" + (options.token || editor.token) +
        (options.session ? "&session=" + options.session : ""),
      headers: Object.assign({ Host: "127.0.0.1:" + editor.port, "Sec-Fetch-Site": "same-origin" },
        options.headers || {}),
    }, function(res)
    {
      if (res.statusCode !== 200)
      {
        res.resume();
        resolve({ status: res.statusCode });

        return;
      }

      res.setEncoding("utf-8");
      res.on("data", function(chunk)
      {
        buffer += chunk;
        let end;

        while ((end = buffer.indexOf("\n\n")) >= 0)
        {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const name = (block.match(/^event: (.*)$/m) || [])[1];
          const data = (block.match(/^data: (.*)$/m) || [])[1];

          if (name != null)
          {
            const event = { name, data: JSON.parse(data) };

            if (waiting.length > 0)
            {
              waiting.shift()(event);
            }
            else
            {
              queue.push(event);
            }
          }
        }
      });

      const tab =
      {
        status: 200,
        next: function()
        {
          return (queue.length > 0) ? Promise.resolve(queue.shift()) :
            new Promise(function(done) { waiting.push(done); });
        },
        close: function() { req.destroy(); },
      };

      tab.next().then(function(hello)
      {
        assert.equal(hello.name, "hello");
        tab.session = hello.data.session;
        resolve(tab);
      });
    });

    req.on("error", reject);
    req.end();
  });
}

// Answers the next selection request of a tab with these exports.
async function answer(editor, tab, labels, ids)
{
  const request = await tab.next();
  assert.equal(request.name, "request");
  assert.equal(request.data.want, "selection");

  const response = await post(editor, "/reply",
  {
    session: tab.session,
    id: request.data.id,
    title: "checkout.drawio",
    unsaved: true,
    selection: selectionExport(labels, ids),
    page: pageExport(labels),
    pageIndex: 0,
  });

  assert.equal(response.status, 200);
}

const LABELS = { a: "Cart", b: "Payment", c: "Receipt" };

// Waits until the tabs closed by earlier tests are gone from the server.
async function sessionsSettled(editor, count)
{
  for (let i = 0; i < 100 && editor.sessionCount !== count; i++)
  {
    await new Promise(function(done) { setTimeout(done, 10); });
  }

  assert.equal(editor.sessionCount, count);
}

describe("the live editor bridge", function()
{
  let editor;

  before(async function()
  {
    editor = createLiveEditor({ timeoutMs: 300 });
    await editor.start();
  });

  after(async function()
  {
    await editor.stop();
  });

  test("listens on 127.0.0.1 only and gives a link with a token", function()
  {
    assert.equal(editor.address().address, "127.0.0.1");
    assert.match(editor.url, new RegExp("^http://127\\.0\\.0\\.1:" + editor.port + "/#token=[0-9a-f]{48}$"));
  });

  test("without a live editor: editor session unavailable, never a saved file", async function()
  {
    await sessionsSettled(editor, 0);
    const result = await editor.getSelection({});

    assert.equal(result.status, UNAVAILABLE);
    assert.equal(result.reason, "no live draw.io editor is connected");
    assert.equal(result.openUrl, editor.url);
    assert.equal(result.selection, undefined);
  });

  test("returns the selected box with its current label, then the edited one", async function()
  {
    const tab = await openTab(editor);

    try
    {
      const first = editor.getSelection({});
      await answer(editor, tab, LABELS, ["b"]);
      const result = await first;

      assert.equal(result.status, "ok");
      assert.equal(result.session.id, tab.session);
      assert.equal(result.session.title, "checkout.drawio");
      assert.equal(result.session.unsavedChanges, true);
      assert.deepEqual(result.page, { id: "page-1", name: "Checkout", index: 0 });
      assert.equal(result.editorVersion, "32.7.10");
      assert.deepEqual(result.selection,
        [{ id: "b", type: "node", label: "Payment", selected: true, metadata: { owner: "Ops" } }]);

      // The label edited in the editor and not saved: the same session reads it
      const second = editor.getSelection({});
      await answer(editor, tab, { a: "Cart", b: "Card payment", c: "Receipt" }, ["b"]);
      const edited = await second;

      assert.equal(edited.session.id, tab.session);
      assert.equal(edited.selection[0].label, "Card payment");
    }
    finally
    {
      tab.close();
    }
  });

  test("several shapes and connectors, with the connectors' ends", async function()
  {
    const tab = await openTab(editor);

    try
    {
      const pending = editor.getSelection({});
      await answer(editor, tab, LABELS, ["a", "e1", "e2"]);
      const result = await pending;

      assert.deepEqual(result.selection,
      [
        { id: "a", type: "node", label: "Cart", selected: true },
        { id: "e1", type: "edge", label: "", selected: true, source: { id: "a", label: "Cart" },
          target: { id: "b", label: "Payment" } },
        { id: "e2", type: "edge", label: "ok", selected: true, source: { id: "b", label: "Payment" },
          target: { id: "c", label: "Receipt" } },
      ]);
    }
    finally
    {
      tab.close();
    }
  });

  test("nothing selected is an explicit empty selection", async function()
  {
    const tab = await openTab(editor);

    try
    {
      const pending = editor.getSelection({});
      await answer(editor, tab, LABELS, []);
      const result = await pending;

      assert.equal(result.status, "ok");
      assert.deepEqual(result.selection, []);
      assert.equal(result.page.id, "page-1");
    }
    finally
    {
      tab.close();
    }
  });

  test("reads the tab used last unless a session is named, and lists the others", async function()
  {
    await sessionsSettled(editor, 0);
    const first = await openTab(editor);
    const second = await openTab(editor);

    try
    {
      // The first tab was focused last
      await new Promise(function(done) { setTimeout(done, 5); });
      assert.equal((await post(editor, "/activity", { session: first.session })).status, 200);

      const pending = editor.getSelection({});
      await answer(editor, first, LABELS, ["c"]);
      const result = await pending;

      assert.equal(result.session.id, first.session);
      assert.deepEqual(result.otherSessions.map(function(info) { return info.id; }), [second.session]);

      const named = editor.getSelection({ session: second.session });
      await answer(editor, second, LABELS, ["a"]);
      assert.equal((await named).session.id, second.session);

      const missing = await editor.getSelection({ session: "00000000" });
      assert.equal(missing.status, UNAVAILABLE);
      assert.equal(missing.sessions.length, 2);
    }
    finally
    {
      first.close();
      second.close();
    }
  });

  test("a tab that doesn't answer, or closes, makes the session unavailable", async function()
  {
    const silent = await openTab(editor);

    try
    {
      const result = await editor.getSelection({});
      assert.equal(result.status, UNAVAILABLE);
      assert.match(result.reason, /did not answer/);
    }
    finally
    {
      silent.close();
    }

    const closing = await openTab(editor);
    const pending = editor.getSelection({});
    await closing.next();
    closing.close();
    const result = await pending;

    assert.equal(result.status, UNAVAILABLE);
    assert.match(result.reason, /closed/);
  });

  test("the editor still loading is unavailable, not an empty selection", async function()
  {
    const tab = await openTab(editor);

    try
    {
      const pending = editor.getSelection({});
      const request = await tab.next();
      await post(editor, "/reply", { session: tab.session, id: request.data.id, error: "the editor is still loading" });
      const result = await pending;

      assert.equal(result.status, UNAVAILABLE);
      assert.equal(result.reason, "the editor is still loading");
    }
    finally
    {
      tab.close();
    }
  });

  test("refuses a missing token, another host and other origins", async function()
  {
    await sessionsSettled(editor, 0);
    assert.equal((await openTab(editor, { token: "0".repeat(48) })).status, 403);
    assert.equal((await openTab(editor, { headers: { Host: "attacker.example:" + editor.port } })).status, 403);
    assert.equal((await openTab(editor, { headers: { Origin: "https://attacker.example" } })).status, 403);
    assert.equal((await openTab(editor, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal(editor.sessionCount, 0);

    // DNS rebinding: the page itself is not served to another host either
    assert.equal((await httpRequest(editor, { path: "/", headers: { Host: "attacker.example" } })).status, 403);

    // A form post can't send JSON
    const tab = await openTab(editor);

    try
    {
      const formPost = await post(editor, "/activity", { session: tab.session },
        { "Content-Type": "text/plain" });
      assert.equal(formPost.status, 405);

      const crossSite = await post(editor, "/activity", { session: tab.session },
        { Origin: "https://attacker.example" });
      assert.equal(crossSite.status, 403);
    }
    finally
    {
      tab.close();
    }
  });

  test("ignores an answer to a request it didn't send", async function()
  {
    const tab = await openTab(editor);

    try
    {
      const pending = editor.getSelection({});
      const request = await tab.next();

      const forged = await post(editor, "/reply",
        { session: tab.session, id: "1-forged", selection: selectionExport(LABELS, ["a"]) });
      assert.equal(forged.status, 404);

      await post(editor, "/reply",
      {
        session: tab.session,
        id: request.data.id,
        selection: selectionExport(LABELS, ["c"]),
        page: pageExport(LABELS),
      });

      assert.equal((await pending).selection[0].id, "c");
    }
    finally
    {
      tab.close();
    }
  });

  test("serves the page with the editor's origin and no framing", async function()
  {
    const page = await httpRequest(editor, { path: "/" });

    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.match(page.headers["content-security-policy"], /frame-src https:\/\/embed\.diagrams\.net[;\s]/);
    assert.equal(page.headers["x-frame-options"], "DENY");
    assert.ok(page.body.includes("\"embedOrigin\":\"https://embed.diagrams.net\""));
    assert.ok(!page.body.includes(editor.token));

    const script = await httpRequest(editor, { path: "/page.js" });
    assert.equal(script.status, 200);
    assert.ok(!script.body.includes(editor.token));
  });
});

describe("composeSelection", function()
{
  test("a selected container brings its children, marked as not selected themselves", function()
  {
    const page =
    {
      pages:
      [
        {
          id: "p",
          name: "Page-1",
          cells:
          [
            { id: "1", type: "layer" },
            { id: "lane", type: "node", parent: "1", label: "Support" },
            { id: "t", type: "node", parent: "lane", label: "Triage" },
            { id: "x", type: "node", parent: "1", label: "Outside" },
            { id: "loose", type: "edge", parent: "1", target: "x" },
          ],
        },
      ],
    };
    const selection = { pages: [{ id: "p", name: "Page-1", cells: [page.pages[0].cells[1], page.pages[0].cells[2],
      page.pages[0].cells[4]] }] };

    assert.deepEqual(composeSelection(selection, page).selection,
    [
      { id: "lane", type: "node", label: "Support", selected: true },
      { id: "t", type: "node", label: "Triage", selected: false, parent: { id: "lane", label: "Support" } },
      { id: "loose", type: "edge", label: "", selected: true, source: null, target: { id: "x", label: "Outside" } },
    ]);
  });

  test("lists at most the limit, the selected cells first, and counts the rest", function()
  {
    const cells = [{ id: "1", type: "layer" }, { id: "box", type: "node", parent: "1", label: "Box" }];

    for (let i = 0; i < 5; i++)
    {
      cells.push({ id: "in" + i, type: "node", parent: "box", label: "Inside " + i });
    }

    cells.push({ id: "other", type: "node", parent: "1", label: "Other" });

    const page = { pages: [{ id: "p", cells }] };
    const selection = { pages: [{ id: "p", cells: cells.slice(1) }] };
    const result = composeSelection(selection, page, 3);

    assert.deepEqual(result.selection.map(function(cell) { return cell.id; }), ["box", "other", "in0"]);
    assert.equal(result.omittedCells, 4);
    assert.equal(composeSelection(selection, page).omittedCells, undefined);
  });

  test("tolerates a missing export", function()
  {
    assert.deepEqual(composeSelection(null, null), { page: {}, selection: [] });
  });
});

describe("settings", function()
{
  test("off unless switched on", function()
  {
    assert.equal(isLiveEditorEnabled(undefined), false);
    assert.equal(isLiveEditorEnabled(""), false);
    assert.equal(isLiveEditorEnabled("off"), false);
    assert.equal(isLiveEditorEnabled("on"), true);
    assert.equal(isLiveEditorEnabled("TRUE"), true);
    assert.equal(parseLiveEditorPort(""), 0);
    assert.equal(parseLiveEditorPort("6273"), 6273);
    assert.equal(parseLiveEditorPort("http"), 0);
  });

  test("embeds draw.io from embed.diagrams.net or the self-hosted instance", function()
  {
    assert.match(embedUrlFor(), /^https:\/\/embed\.diagrams\.net\/\?embed=1&proto=json&/);
    assert.match(embedUrlFor("https://drawio.example.com/draw/?lang=de#x"),
      /^https:\/\/drawio\.example\.com\/draw\/\?embed=1&proto=json&/);
  });
});

// The page itself (src/live-editor/page.js) in a stub of the browser: the
// editor frame is a window that records what the page posts to it, and the
// file picker hands over a file whose text the stub FileReader returns.
function loadEditorPage(options = {})
{
  const source = readFileSync(fileURLToPath(new URL("../src/live-editor/page.js", import.meta.url)), "utf8");
  const listeners = {};
  const posted = [];
  const confirms = [];
  const editorWindow =
  {
    postMessage: function(data)
    {
      posted.push(JSON.parse(data));
    },
  };

  function element(extra)
  {
    const handlers = {};

    return Object.assign(
    {
      textContent: "",
      className: "",
      disabled: true,
      value: "",
      addEventListener: function(type, handler)
      {
        handlers[type] = handler;
      },
      fire: function(type)
      {
        handlers[type]();
      },
      click: function() {},
    }, extra);
  }

  const elements =
  {
    config: element({ textContent: JSON.stringify({ embedUrl: "https://embed.diagrams.net/?embed=1", embedOrigin: "https://embed.diagrams.net" }) }),
    editor: element({ contentWindow: editorWindow, src: "" }),
    status: element(),
    open: element(),
    download: element(),
    file: element({ files: [] }),
  };
  const storage = {};
  const page =
  {
    console,
    JSON,
    Promise,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    location: { hash: "#token=" + "ab".repeat(24), pathname: "/" },
    history: { replaceState: function() {} },
    sessionStorage:
    {
      getItem: function(key) { return storage[key] ?? null; },
      setItem: function(key, value) { storage[key] = String(value); },
      removeItem: function(key) { delete storage[key]; },
    },
    document:
    {
      activeElement: null,
      getElementById: function(id) { return elements[id]; },
    },
    addEventListener: function(type, handler)
    {
      listeners[type] = handler;
    },
    confirm: function(text)
    {
      confirms.push(text);

      return options.confirm === true;
    },
    fetch: function()
    {
      return Promise.resolve({ status: 200 });
    },
    EventSource: function()
    {
      this.addEventListener = function() {};
      this.close = function() {};
    },
    FileReader: function()
    {
      const reader = this;

      reader.readAsText = function(file)
      {
        reader.result = file.text;
        reader.onload();
      };
    },
  };
  page.window = page;
  vm.runInNewContext(source, page);

  return {
    posted,
    confirms,
    fromEditor: function(message)
    {
      listeners.message({ source: editorWindow, origin: "https://embed.diagrams.net", data: JSON.stringify(message) });
    },
    chooseFile: function(name, text)
    {
      elements.file.files = [{ name, type: "", text }];
      elements.file.fire("change");
    },
  };
}

describe("the live editor page", function()
{
  const other = '<mxfile><diagram id="p" name="Other"><mxGraphModel><root><mxCell id="0"/></root></mxGraphModel></diagram></mxfile>';

  function loadedPage(options)
  {
    const page = loadEditorPage(options);
    page.fromEditor({ event: "init" });
    page.fromEditor({ event: "load" });

    return page;
  }

  test("opens a file without asking while nothing is changed", function()
  {
    const page = loadedPage();
    page.chooseFile("other.drawio", other);

    assert.equal(page.confirms.length, 0);
    assert.deepEqual(page.posted.at(-1), { xml: other, action: "load", autosave: 1, title: "other.drawio" });
  });

  test("asks before another file replaces unsaved changes, and Cancel keeps them", function()
  {
    const page = loadedPage({ confirm: false });
    page.fromEditor({ event: "autosave", xml: "<mxfile/>" });
    const before = page.posted.length;
    page.chooseFile("other.drawio", other);

    assert.equal(page.confirms.length, 1);
    assert.match(page.confirms[0], /other\.drawio/);
    assert.equal(page.posted.length, before, "nothing is loaded into the editor");
  });

  test("replaces unsaved changes once the user confirms", function()
  {
    const page = loadedPage({ confirm: true });
    page.fromEditor({ event: "autosave", xml: "<mxfile/>" });
    page.chooseFile("other.drawio", other);

    assert.equal(page.confirms.length, 1);
    assert.deepEqual(page.posted.at(-1), { xml: other, action: "load", autosave: 1, title: "other.drawio" });
  });
});

describe("get_editor_selection over stdio", function()
{
  const server = fileURLToPath(new URL("../src/index.js", import.meta.url));

  async function connect(env)
  {
    const client = new Client({ name: "live-editor-test", version: "0.0.0" });
    await client.connect(new StdioClientTransport(
    {
      command: process.execPath,
      args: [server],
      env: Object.assign(getDefaultEnvironment(), env),
      stderr: "ignore",
    }));

    return client;
  }

  test("is not listed unless DRAWIO_LIVE_EDITOR is on", async function()
  {
    const client = await connect({});

    try
    {
      const { tools } = await client.listTools();
      assert.ok(!tools.some(function(tool) { return tool.name === "get_editor_selection"; }));
    }
    finally
    {
      await client.close();
    }
  });

  test("with it on: listed read-only, and unavailable until a tab connects", async function()
  {
    const client = await connect({ DRAWIO_LIVE_EDITOR: "on" });

    try
    {
      const { tools } = await client.listTools();
      const tool = tools.find(function(candidate) { return candidate.name === "get_editor_selection"; });

      assert.ok(tool != null);
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.ok(tool.description.length <= 2048);

      const result = await client.callTool({ name: "get_editor_selection", arguments: {} });
      const text = result.content[0].text;

      assert.ok(!result.isError);
      assert.match(text, /^Editor session unavailable: no live draw\.io editor is connected\. Nothing was read from a saved file\./);
      assert.match(text, /"openUrl":"http:\/\/127\.0\.0\.1:\d+\/#token=[0-9a-f]{48}"/);
    }
    finally
    {
      await client.close();
    }
  });

  test("exits when the client closes stdin, although the editor page server listens", async function()
  {
    const child = spawn(process.execPath, [server],
    {
      env: Object.assign(getDefaultEnvironment(), { DRAWIO_LIVE_EDITOR: "on" }),
      stdio: ["pipe", "ignore", "pipe"],
    });

    // Waits until the page server listens, then closes stdin
    await new Promise(function(done)
    {
      child.stderr.on("data", function(chunk)
      {
        if (String(chunk).includes("draw.io live editor: "))
        {
          done();
        }
      });
    });

    child.stdin.end();

    const exited = await new Promise(function(done)
    {
      const timer = setTimeout(function() { done(false); }, 3000);
      child.on("exit", function() { clearTimeout(timer); done(true); });
    });

    if (!exited)
    {
      child.kill();
    }

    assert.ok(exited, "the server kept running after its client went away");
  });
});
