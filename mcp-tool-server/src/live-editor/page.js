// The live editor page (see ../live-editor.js): embeds the draw.io editor and
// answers the MCP server's selection requests with the editor's JSON export.
// Runs in the browser; served by the MCP server on 127.0.0.1.
(function()
{
  "use strict";

  var config = JSON.parse(document.getElementById("config").textContent);
  var token = new URLSearchParams(location.hash.slice(1)).get("token") ||
    sessionStorage.getItem("drawio-live-editor-token") || "";
  var iframe = document.getElementById("editor");
  var statusEl = document.getElementById("status");
  var openButton = document.getElementById("open");
  var downloadButton = document.getElementById("download");
  var fileInput = document.getElementById("file");

  var sessionId = null;
  var title = "Untitled";
  var unsaved = false;
  var ready = false;
  var lost = false;
  var requestCounter = 0;
  var pending = {};
  var activityTimer = null;
  var failedPings = 0;

  // A ping that reaches no server: on a free port, a restarted server listens
  // on another one, so the old port never answers 403. After this many in a
  // row (about 4 s) the server is taken as gone.
  var MAX_FAILED_PINGS = 3;

  // Keeps the token out of the address bar, history and bookmarks, and in
  // this tab's session storage, so a reload still connects.
  if (token !== "")
  {
    sessionStorage.setItem("drawio-live-editor-token", token);
  }

  if (location.hash.length > 0 && history.replaceState)
  {
    history.replaceState(null, "", location.pathname);
  }

  function setStatus(text, isLost)
  {
    statusEl.textContent = text;
    statusEl.className = isLost ? "lost" : "";
  }

  function connectedStatus()
  {
    if (!lost && sessionId != null)
    {
      setStatus("Session " + sessionId + " · " + title + (unsaved ? " (changed)" : "") +
        (ready ? "" : " · loading the editor…"), false);
    }
  }

  function api(path)
  {
    return path + "?token=" + encodeURIComponent(token);
  }

  function post(path, body)
  {
    body.session = sessionId;
    body.title = title;
    body.unsaved = unsaved;

    return fetch(api(path),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "omit",
    }).catch(function()
    {
      // The server is gone; the event stream reports it.
    });
  }

  function activity()
  {
    if (sessionId != null && activityTimer == null)
    {
      activityTimer = setTimeout(function()
      {
        activityTimer = null;
        post("/activity", {});
      }, 300);
    }
  }

  function toEditor(message)
  {
    iframe.contentWindow.postMessage(JSON.stringify(message), config.embedOrigin);
  }

  // Sends an export request to the editor and resolves with its answer.
  function exportFromEditor(request)
  {
    return new Promise(function(resolve, reject)
    {
      var id = "r" + (++requestCounter);
      var timer = setTimeout(function()
      {
        delete pending[id];
        reject(new Error("the editor did not answer"));
      }, 6000);

      pending[id] = function(message)
      {
        clearTimeout(timer);
        resolve(message);
      };

      request.action = "export";
      request.requestId = id;
      toEditor(request);
    });
  }

  function answerSelection(requestId)
  {
    if (!ready)
    {
      post("/reply", { id: requestId, error: "the editor is still loading" });

      return;
    }

    Promise.all([
      exportFromEditor({ format: "json", selection: true, allPages: false }),
      exportFromEditor({ format: "json", selection: false, allPages: false }),
    ]).then(function(answers)
    {
      post("/reply",
      {
        id: requestId,
        selection: answers[0].data,
        page: answers[1].data,
        pageIndex: answers[0].currentPage,
      });
    }).catch(function(error)
    {
      post("/reply", { id: requestId, error: String(error && error.message || error) });
    });
  }

  function download()
  {
    exportFromEditor({ format: "xml" }).then(function(message)
    {
      var name = title.replace(/\.(drawio|xml|svg|png)$/i, "") + ".drawio";
      var url = URL.createObjectURL(new Blob([message.xml], { type: "application/vnd.jgraph.mxfile" }));
      var link = document.createElement("a");
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
      unsaved = false;
      toEditor({ action: "status", message: "", modified: false });
      connectedStatus();
      activity();
    }).catch(function(error)
    {
      setStatus("Download failed: " + error.message, true);
    });
  }

  function loadIntoEditor(message)
  {
    ready = false;
    message.action = "load";
    message.autosave = 1;
    message.title = title;
    toEditor(message);
    connectedStatus();
  }

  window.addEventListener("message", function(evt)
  {
    if (evt.source !== iframe.contentWindow || evt.origin !== config.embedOrigin ||
      typeof evt.data !== "string")
    {
      return;
    }

    var message;

    try
    {
      message = JSON.parse(evt.data);
    }
    catch (e)
    {
      return;
    }

    if (message.event === "init")
    {
      loadIntoEditor({ xml: "" });
    }
    else if (message.event === "load")
    {
      ready = true;
      openButton.disabled = false;
      downloadButton.disabled = false;
      connectedStatus();
    }
    else if (message.event === "autosave")
    {
      unsaved = true;
      connectedStatus();
      activity();
    }
    else if (message.event === "save")
    {
      download();
    }
    else if (message.event === "export" && message.message != null &&
      pending[message.message.requestId] != null)
    {
      var resolve = pending[message.message.requestId];
      delete pending[message.message.requestId];
      resolve(message);
    }
  });

  openButton.addEventListener("click", function()
  {
    fileInput.value = "";
    fileInput.click();
  });

  fileInput.addEventListener("change", function()
  {
    var file = fileInput.files && fileInput.files[0];

    if (file == null)
    {
      return;
    }

    // Changes exist only in this tab, and beforeunload doesn't guard a load
    // into the editor: replacing them asks first, and Cancel keeps them.
    if (unsaved && !window.confirm("The diagram in the editor has changes that weren't downloaded. " +
      "Replace it with " + file.name + " anyway?\n\nCancel keeps it; Download .drawio saves it."))
    {
      return;
    }

    var reader = new FileReader();
    var isPng = /\.png$/i.test(file.name) || file.type === "image/png";

    reader.onload = function()
    {
      title = file.name;
      unsaved = false;
      loadIntoEditor(isPng ? { xmlpng: reader.result } : { xml: reader.result });
      activity();
    };

    reader.onerror = function()
    {
      setStatus("Could not read " + file.name, true);
    };

    if (isPng)
    {
      reader.readAsDataURL(file);
    }
    else
    {
      reader.readAsText(file);
    }
  });

  downloadButton.addEventListener("click", download);

  // The session the user used last is the one get_editor_selection reads, so
  // focusing the page or the editor in it counts as use.
  window.addEventListener("focus", activity);
  window.addEventListener("blur", function()
  {
    if (document.activeElement === iframe)
    {
      activity();
    }
  });

  window.addEventListener("beforeunload", function(evt)
  {
    if (unsaved)
    {
      evt.preventDefault();
      evt.returnValue = "";
    }
  });

  if (token === "")
  {
    lost = true;
    setStatus("This page needs the link with its token: ask the assistant for the live editor link.", true);

    return;
  }

  iframe.src = config.embedUrl;

  function connect()
  {
    var source = new EventSource(api("/events") +
      (sessionId != null ? "&session=" + encodeURIComponent(sessionId) : ""));

    // Connecting, or reconnecting after a drop, is no use of the tab: the
    // page only reports its title and changes (the server counts a new
    // session as used, a reconnected one keeps its last use).
    source.addEventListener("hello", function(evt)
    {
      sessionId = JSON.parse(evt.data).session;
      lost = false;
      failedPings = 0;
      connectedStatus();
      post("/state", {});
    });

    source.addEventListener("request", function(evt)
    {
      var request = JSON.parse(evt.data);

      if (request.want === "selection")
      {
        answerSelection(request.id);
      }
    });

    // A lost connection is retried with the same session id. A link of an
    // earlier server (restarted, new token) can't connect again: a server on
    // the same port says so with 403, and a port where nothing answers any
    // more means the server stopped or moved to another port.
    source.onerror = function()
    {
      source.close();

      fetch(api("/ping"), { credentials: "omit" }).then(function(response)
      {
        failedPings = 0;

        if (response.status === 403)
        {
          lost = true;
          sessionStorage.removeItem("drawio-live-editor-token");
          setStatus("Disconnected: the MCP server restarted. Download your diagram, then open the new " +
            "live editor link from the assistant and open the file there.", true);
        }
        else
        {
          setTimeout(connect, 500);
        }
      }, function()
      {
        failedPings++;

        if (failedPings >= MAX_FAILED_PINGS)
        {
          // Still tried now and then: a server that comes back takes the tab again
          lost = true;
          setStatus("Disconnected: the MCP server stopped or restarted. Download your diagram, then open " +
            "the new live editor link from the assistant and open the file there.", true);
          setTimeout(connect, 5000);
        }
        else
        {
          setStatus("Reconnecting to the MCP server…", true);
          setTimeout(connect, 2000);
        }
      });
    };
  }

  connect();
})();
