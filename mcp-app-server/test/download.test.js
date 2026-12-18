import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pako from "pako";

// The viewer's Share menu copies the diagram as a link, as XML, an image or
// SVG, and asks the host (ui/download-file) to save it as a .drawio file, PNG
// or SVG; under Present it has Explore. Their code runs in the app's HTML, so
// it is taken from the source of the template.

const source = readFileSync(new URL("../src/shared.js", import.meta.url), "utf-8");

function templateFunction(name)
{
  const fn = source.match(new RegExp("\\nfunction " + name + "\\([^)]*\\)\\n\\{\\n[\\s\\S]*?\\n\\}\\n"));

  assert.ok(fn, name + " not found in src/shared.js");

  // As the built HTML has it: the template literal resolves its escapes
  return new Function("return `" + fn[0] + "`;")();
}

// The length above which Share has no link, as the app's HTML sets it
const maxLength = source.match(/\nvar SHARE_LINK_MAX_LENGTH = \d+;\n/);

assert.ok(maxLength, "SHARE_LINK_MAX_LENGTH not found in src/shared.js");

const { drawioFileRequest, imageFileRequest, toolbarMenuFormats, shareMenuEntries, shareLink, svgClipboardTexts,
  diagramPage, exportTheme, svgExportBackground, pngTransparent, offersLightImages, exportButtonTitles,
  SHARE_LINK_MAX_LENGTH } = new Function("pako",
  maxLength[0] + templateFunction("drawioFileText") + templateFunction("drawioFileRequest") +
  templateFunction("imageFileRequest") + templateFunction("toolbarMenuFormats") +
  templateFunction("shareMenuEntries") + templateFunction("shareLink") + templateFunction("svgClipboardTexts") +
  templateFunction("diagramPage") + templateFunction("exportTheme") + templateFunction("svgExportBackground") +
  templateFunction("pngTransparent") + templateFunction("offersLightImages") +
  templateFunction("exportButtonTitles") +
  "\nreturn { drawioFileRequest, imageFileRequest, toolbarMenuFormats, shareMenuEntries, shareLink, " +
  "svgClipboardTexts, diagramPage, exportTheme, svgExportBackground, pngTransparent, offersLightImages, " +
  "exportButtonTitles, SHARE_LINK_MAX_LENGTH };")(pako);

const model = '<mxGraphModel adaptiveColors="auto"><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  '<mxCell id="a" value="R&amp;D" style="rounded=1;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="40" width="140" height="60" as="geometry"/></mxCell></root></mxGraphModel>';

function fileOf(request)
{
  assert.equal(request.contents.length, 1);

  const item = request.contents[0];

  assert.equal(item.type, "resource");
  assert.equal(item.resource.uri, "file:///diagram.drawio");
  assert.equal(item.resource.mimeType, "application/vnd.jgraph.mxfile");

  return item.resource.text;
}

test("a diagram downloads as a .drawio file with one page", function()
{
  assert.equal(fileOf(drawioFileRequest(model)),
    '<mxfile><diagram name="Page-1" id="page-1">' + model + "</diagram></mxfile>");
});

test("an mxfile downloads as it is", function()
{
  const mxfile = '\n<mxfile host="app.diagrams.net"><diagram name="A" id="a">' + model +
    '</diagram><diagram name="B" id="b">' + model + "</diagram></mxfile>";

  assert.equal(fileOf(drawioFileRequest(mxfile)), mxfile);
});

test("an SVG downloads as text, a PNG as the base64 of its data URI, both named .drawio", function()
{
  assert.deepEqual(imageFileRequest("svg", "<svg/>"), { contents: [{ type: "resource", resource:
    { uri: "file:///diagram.drawio.svg", mimeType: "image/svg+xml", text: "<svg/>" } }] });
  assert.deepEqual(imageFileRequest("png", "data:image/png;base64,iVBORw0KGgo="), { contents: [{ type: "resource", resource:
    { uri: "file:///diagram.drawio.png", mimeType: "image/png", blob: "iVBORw0KGgo=" } }] });
});

// Each host as it declares itself; the menus follow what is declared, never
// the host's name.
const browser = { canvasExport: true, clipboardItems: true };
const fileHost = { downloadFile: {} };
const clipboard = { sandbox: { permissions: { clipboardWrite: {} } } };

test("a host with downloadFile gets PNG and SVG in the Export menu", function()
{
  assert.deepEqual(toolbarMenuFormats(fileHost, browser), { export: ["png", "svg"], copy: [] });
});

test("a host without downloadFile gets no Export menu", function()
{
  assert.deepEqual(toolbarMenuFormats({ openLinks: {} }, browser), { export: [], copy: [] });
  assert.deepEqual(toolbarMenuFormats(undefined, browser), { export: [], copy: [] });
});

test("Copy as Image and Copy as SVG need the host's clipboardWrite grant and a browser that writes ClipboardItems", function()
{
  assert.deepEqual(toolbarMenuFormats(Object.assign({}, fileHost, clipboard), browser),
    { export: ["png", "svg"], copy: ["png", "svg"] });
  assert.deepEqual(toolbarMenuFormats(clipboard, browser), { export: [], copy: ["png", "svg"] });
  assert.deepEqual(toolbarMenuFormats({ sandbox: { permissions: { camera: {} } } }, browser),
    { export: [], copy: [] });
  assert.deepEqual(toolbarMenuFormats(clipboard, { canvasExport: true, clipboardItems: false }),
    { export: [], copy: [] });
});

test("without a usable canvas there is no PNG, only SVG", function()
{
  assert.deepEqual(toolbarMenuFormats(Object.assign({}, fileHost, clipboard),
    { canvasExport: false, clipboardItems: true }), { export: ["svg"], copy: ["svg"] });
});

// What the Share menu lists, grouped as draw.io's Share menu (# a caption,
// - a disabled entry): the labels in draw.io's words, each with a hint and a
// glyph.
function labelsOf(entries)
{
  return entries.map(function(entry)
  {
    return (entry.caption != null) ? "# " + entry.caption : (entry.disabled ? "- " : "") + entry.label;
  });
}

function itemsOf(entries)
{
  return entries.filter(function(entry)
  {
    return entry.caption == null;
  });
}

const short = { linkLength: 2000, explore: true };
const everything = Object.assign({}, fileHost, clipboard);

test("the Share menu has Copy link, every Copy and Export entry, and Explore under Present", function()
{
  const entries = shareMenuEntries(toolbarMenuFormats(everything, browser), false, short);

  assert.deepEqual(labelsOf(entries), ["# Share", "Copy link", "Copy as XML", "Copy as Image", "Copy as SVG",
    "Export as .drawio", "Export as PNG", "Export as SVG", "# Present", "Explore"]);
  assert.deepEqual(itemsOf(entries).map(function(entry) { return entry.action; }), ["copy.link", "copy.xml",
    "copy.png", "copy.svg", "export.drawio", "export.png", "export.svg", "present.explore"]);
  assert.deepEqual(itemsOf(entries).map(function(entry) { return entry.glyph; }),
    ["link", "copy", "copy", "copy", "export", "export", "export", "explore"]);
  assert.deepEqual(itemsOf(entries).map(function(entry) { return entry.hint; }), [
    "Opens a copy, edits aren't saved back", "To paste into draw.io", "A picture to paste anywhere",
    "A vector image to paste anywhere", "A file to edit in draw.io", "A picture that opens in draw.io",
    "A vector image that opens in draw.io", "Follow the connections"]);
});

// A PNG can't follow light and dark mode as the SVG does (no media queries
// in a raster image): in dark mode Copy as Image and Export as PNG take the
// dark look, as shown, and the menu has a light one beside each
test("in dark mode the menu has a light PNG beside the dark one, to copy and to export", function()
{
  const entries = shareMenuEntries(toolbarMenuFormats(everything, browser), false,
    Object.assign({ lightImages: true }, short));

  assert.deepEqual(labelsOf(entries), ["# Share", "Copy link", "Copy as XML", "Copy as Image", "Copy as Light Image",
    "Copy as SVG", "Export as .drawio", "Export as PNG", "Export as Light PNG", "Export as SVG", "# Present",
    "Explore"]);
  assert.deepEqual(itemsOf(entries).map(function(entry) { return entry.action; }), ["copy.link", "copy.xml",
    "copy.png", "copy.lightpng", "copy.svg", "export.drawio", "export.png", "export.lightpng", "export.svg",
    "present.explore"]);
  assert.deepEqual(itemsOf(entries).map(function(entry) { return entry.glyph; }),
    ["link", "copy", "copy", "copy", "copy", "export", "export", "export", "export", "explore"]);
  assert.deepEqual(itemsOf(entries).map(function(entry) { return entry.hint; }), [
    "Opens a copy, edits aren't saved back", "To paste into draw.io", "In dark colors, as shown",
    "In light colors, for light pages", "A vector image to paste anywhere", "A file to edit in draw.io",
    "In dark colors, opens in draw.io", "In light colors, opens in draw.io", "A vector image that opens in draw.io",
    "Follow the connections"]);

  // With cells marked, of the selection
  assert.deepEqual(labelsOf(shareMenuEntries(toolbarMenuFormats(everything, browser), true,
    Object.assign({ lightImages: true }, short))).filter(function(label) { return /Light/.test(label); }),
  ["Copy selection as Light Image", "Export selection as Light PNG"]);

  // Only the PNG entries the host has
  assert.deepEqual(labelsOf(shareMenuEntries(toolbarMenuFormats(fileHost, browser), false,
    Object.assign({ lightImages: true }, short))).filter(function(label) { return /Light/.test(label); }),
  ["Export as Light PNG"]);
  assert.deepEqual(labelsOf(shareMenuEntries(toolbarMenuFormats(everything, { canvasExport: false,
    clipboardItems: true }), false, Object.assign({ lightImages: true }, short))).filter(function(label)
  {
    return /Light/.test(label);
  }), []);
});

// The light PNG is offered where the PNG is dark: in dark mode, for a
// diagram whose colors adapt (one that doesn't is exported light anyway)
test("the light PNG is offered only in dark mode and where the diagram's colors adapt", function()
{
  const adaptive = diagramPage(modelNode({ adaptiveColors: "auto" }));

  assert.equal(offersLightImages(adaptive, "dark"), true);
  assert.equal(offersLightImages(diagramPage(null), "dark"), true);
  assert.equal(offersLightImages(adaptive, "light"), false);
  assert.equal(offersLightImages(diagramPage(modelNode({ adaptiveColors: "none" })), "dark"), false);
  assert.equal(offersLightImages(diagramPage(modelNode({ background: "#1E3A5F", adaptiveColors: "none" })), "dark"),
    false);
});

// As draw.io's Copy as Image (EditorUi.copyImage): transparent where the
// diagram has no page color, so the picture takes the page it is pasted
// on; a page color stays
test("a PNG is transparent where the diagram has no page color, and keeps a page color", function()
{
  assert.equal(pngTransparent(diagramPage(null)), true);
  assert.equal(pngTransparent(diagramPage(modelNode({ adaptiveColors: "auto" }))), true);
  assert.equal(pngTransparent(diagramPage(modelNode({ adaptiveColors: "none" }))), true);
  assert.equal(pngTransparent(diagramPage(modelNode({ background: "#FFF2CC" }))), false);
  assert.equal(pngTransparent(diagramPage(modelNode({ background: "#1E3A5F", adaptiveColors: "none" }))), false);
});

test("without image formats or files the menu still has Copy link, Copy as XML and Explore", function()
{
  assert.deepEqual(labelsOf(shareMenuEntries(toolbarMenuFormats({ openLinks: {} }, browser), false, short)),
    ["# Share", "Copy link", "Copy as XML", "# Present", "Explore"]);
  assert.deepEqual(labelsOf(shareMenuEntries(toolbarMenuFormats(null, browser), false, short)),
    ["# Share", "Copy link", "Copy as XML", "# Present", "Explore"]);
  assert.deepEqual(labelsOf(shareMenuEntries(toolbarMenuFormats(fileHost, browser), false, short)),
    ["# Share", "Copy link", "Copy as XML", "Export as .drawio", "Export as PNG", "Export as SVG",
      "# Present", "Explore"]);
  assert.deepEqual(labelsOf(shareMenuEntries(toolbarMenuFormats(clipboard, browser), false, short)),
    ["# Share", "Copy link", "Copy as XML", "Copy as Image", "Copy as SVG", "# Present", "Explore"]);
});

test("without a usable canvas the menu keeps the SVG entries", function()
{
  assert.deepEqual(labelsOf(shareMenuEntries(toolbarMenuFormats(everything,
    { canvasExport: false, clipboardItems: true }), false, short)), ["# Share", "Copy link", "Copy as XML",
    "Copy as SVG", "Export as .drawio", "Export as SVG", "# Present", "Explore"]);
});

// draw.io keeps a link to 32768 characters (EmbedDialog.maxLinkLength): longer
// ones are cut off by the address bar of Chrome, by mail and by chat apps
test("a link longer than draw.io's 32768 characters is disabled and points to Export or Copy as XML", function()
{
  const files = toolbarMenuFormats(fileHost, browser);

  assert.equal(SHARE_LINK_MAX_LENGTH, 32768);

  const fits = shareMenuEntries(files, false, { linkLength: 32768, explore: true })[1];

  assert.equal(fits.action, "copy.link");
  assert.ok(!fits.disabled);

  const long = shareMenuEntries(files, false, { linkLength: 32769, explore: true })[1];

  assert.equal(long.action, "copy.link");
  assert.equal(long.disabled, true);
  assert.equal(long.hint, "Too large for a link: use Export as .drawio");
  assert.equal(shareMenuEntries(toolbarMenuFormats({}, browser), false, { linkLength: 40000 })[1].hint,
    "Too large for a link: use Copy as XML");
  assert.equal(shareMenuEntries(files, true, { linkLength: 40000 })[1].hint,
    "Too large for a link: use Export selection as .drawio");
  assert.equal(shareMenuEntries(toolbarMenuFormats({}, browser), true, { linkLength: 40000 })[1].hint,
    "Too large for a link: use Copy selection as XML");
  assert.deepEqual(labelsOf(shareMenuEntries(files, false, { linkLength: 40000, explore: true })).slice(1, 3),
    ["- Copy link", "Copy as XML"]);
});

// The explorer of draw.io (ForceExplorer) is in the viewer's bundle; it
// starts at a shape with connections
test("Explore is disabled where no shape has a connection, and missing without the explorer", function()
{
  const formats = toolbarMenuFormats({}, browser);
  const none = shareMenuEntries(formats, false, { linkLength: 2000, explore: false });

  assert.deepEqual(labelsOf(none), ["# Share", "Copy link", "Copy as XML", "# Present", "- Explore"]);
  assert.equal(none[none.length - 1].hint, "No shape has a connection");
  assert.deepEqual(labelsOf(shareMenuEntries(formats, false, { linkLength: 2000, explore: null })),
    ["# Share", "Copy link", "Copy as XML"]);
});

// While cells are marked, Copy and Export take only them, and every
// label, tooltip and file name says so; with nothing marked all stays as it was.
test("while cells are marked every Share entry says it takes the selection", function()
{
  const formats = toolbarMenuFormats(everything, browser);
  const entries = shareMenuEntries(formats, true, short);

  assert.deepEqual(labelsOf(entries), ["# Share", "Copy selection as link", "Copy selection as XML",
    "Copy selection as Image", "Copy selection as SVG", "Export selection as .drawio", "Export selection as PNG",
    "Export selection as SVG", "# Present", "Explore"]);
  assert.equal(entries[1].hint, "Opens a copy, edits aren't saved back");
  assert.deepEqual(itemsOf(entries).map(function(entry) { return entry.action; }), ["copy.link", "copy.xml",
    "copy.png", "copy.svg", "export.drawio", "export.png", "export.svg", "present.explore"]);
  assert.deepEqual(shareMenuEntries(formats, false, short), shareMenuEntries(formats, undefined, short));
});

// The link of draw.io's File > Publish > Link (EditorUi.createLink): the
// viewer in lightbox mode, with the diagram compressed after the #, so the
// diagram reaches no server
test("Copy link opens draw.io's viewer with the diagram after the #, as draw.io's #R", function()
{
  const base = "https://viewer.diagrams.net/?lightbox=1&viewer-ui=modern&edit=_blank&layers=1&nav=1&dark=auto";

  for (const xml of [model, model.replace("R&amp;D", "Grüße, 日本 😀 &lt;b&gt;")])
  {
    const link = shareLink(xml, base);
    const url = new URL(link);

    assert.equal(link.substring(0, link.indexOf("#")), base);
    assert.ok(url.hash.startsWith("#R"), url.hash.substring(0, 20));
    assert.equal(decodeURIComponent(pako.inflateRaw(Buffer.from(decodeURIComponent(url.hash.substring(2)),
      "base64"), { to: "string" })), xml);
  }
});

// While cells are marked the menu says "Copy selection as link": marked cells
// the diagram no longer has take nothing, rather than the whole diagram
test("marked cells that are no longer in the diagram are copied as nothing, not as the whole diagram", function()
{
  const share = new Function("pako", "window", "currentXml", "streamGraph", "selectedCellIds",
    templateFunction("selectionExportCells") + templateFunction("exportSubject") + templateFunction("shareLink") +
    templateFunction("currentShareLink") +
    "\nfunction selectionDiagramXml() { throw new Error('there are no cells'); }" +
    "\nreturn { subject: exportSubject(), link: currentShareLink() };");
  const empty = { getModel: function() { return { getCell: function() { return null; } }; } };
  const viewer = { __DRAWIO_VIEWER_URL: "https://viewer.diagrams.net/?lightbox=1" };

  assert.deepEqual(share(pako, viewer, model, empty, ["gone", "also-gone"]), { subject: null, link: null });

  // With nothing marked it is the whole diagram, as before
  const whole = share(pako, viewer, model, empty, []);

  assert.equal(whole.subject.xml, model);
  assert.equal(whole.subject.name, "diagram");
  assert.equal(whole.link, shareLink(model, viewer.__DRAWIO_VIEWER_URL));
});

// Copy link and Copy as XML copy through execCommand, which answers false
// where the browser copied nothing: Share then says so instead of Copied!
test("Share says Copied! only when the browser copied, and Copy failed otherwise", function()
{
  function copy(outcome)
  {
    const label = { textContent: "Share" };
    const timers = [];
    const document = {
      createElement: function() { return { style: {}, select: function() {} }; },
      body: { appendChild: function() {}, removeChild: function() {} },
      execCommand: function()
      {
        if (outcome === "throws")
        {
          throw new Error("not allowed");
        }

        return outcome;
      },
      getElementById: function(id) { return (id === "share-label") ? label : null; }
    };

    const copyText = new Function("document", "setTimeout", "clearTimeout", "console",
      "var copiedTimer = null;\n" + templateFunction("showCopied") + templateFunction("copyText") +
      "\nreturn copyText;")(document, function(fn) { timers.push(fn); }, function() {}, { log: function() {} });

    copyText("https://viewer.diagrams.net/?lightbox=1#R...");

    const shown = label.textContent;

    timers.forEach(function(fn) { fn(); });

    return [shown, label.textContent];
  }

  assert.deepEqual(copy(true), ["Copied!", "Share"]);
  assert.deepEqual(copy(false), ["Copy failed", "Share"]);
  assert.deepEqual(copy("throws"), ["Copy failed", "Share"]);
});

test("the tooltip of Share says when only the marked cells go, and how many", function()
{
  const none = exportButtonTitles(0);

  assert.deepEqual(Object.keys(none), ["share-btn"]);

  // As the toolbar's HTML has them
  for (const id of Object.keys(none))
  {
    const button = source.match(new RegExp('<button id="' + id + '"[^>]*>'));

    assert.ok(button, id + " not found in the toolbar");
    assert.match(button[0], new RegExp(' title="' + none[id].title + '"'));
    assert.match(button[0], new RegExp(' aria-label="' + none[id].label + '"'));
    assert.match(button[0], / aria-haspopup="menu"/);
  }

  assert.equal(none["share-btn"].title, "Share, copy or export the diagram");
  assert.equal(exportButtonTitles(1)["share-btn"].title, "Share, copy or export the selection (1 shape)");
  assert.equal(exportButtonTitles(3)["share-btn"].title, "Share, copy or export the selection (3 shapes)");
  assert.equal(exportButtonTitles(3)["share-btn"].label, "Share selection");
  assert.ok(!/id="(copy-xml-btn|copy-menu-btn|export-btn|export-menu-btn)"/.test(source),
    "the Copy and Export split buttons are gone");
});

test("the marked cells download as selection.drawio, .drawio.png and .drawio.svg", function()
{
  assert.equal(drawioFileRequest(model, "selection").contents[0].resource.uri, "file:///selection.drawio");
  assert.equal(drawioFileRequest(model, "selection").contents[0].resource.text,
    '<mxfile><diagram name="Page-1" id="page-1">' + model + "</diagram></mxfile>");
  assert.equal(imageFileRequest("png", "data:image/png;base64,iVBORw0KGgo=", "selection").contents[0].resource.uri,
    "file:///selection.drawio.png");
  assert.equal(imageFileRequest("svg", "<svg/>", "selection").contents[0].resource.uri, "file:///selection.drawio.svg");
  assert.equal(drawioFileRequest(model).contents[0].resource.uri, "file:///diagram.drawio");
});

// Copy as SVG writes what draw.io's Copy as SVG writes, plus the markup as text
const svg = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" ' +
  '"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg xmlns="http://www.w3.org/2000/svg" ' +
  'style="background: transparent;" width="161px" height="81.5px" viewBox="-0.5 -0.5 161 81.5" ' +
  'content="&lt;mxfile&gt;&lt;mxGeometry width=&quot;140&quot;/&gt;&lt;/mxfile&gt;"><g/></svg>';

test("Copy as SVG writes an image where the browser takes image/svg+xml", function()
{
  assert.deepEqual(svgClipboardTexts(svg, "data:image/svg+xml;base64,PHN2Zy8+", true), {
    "text/html": '<img src="data:image/svg+xml;base64,PHN2Zy8+" width="161" height="82">',
    "text/plain": svg,
    "image/svg+xml": svg
  });
});

test("elsewhere Copy as SVG writes only types every ClipboardItem takes", function()
{
  const texts = svgClipboardTexts(svg, "data:image/svg+xml;base64,PHN2Zy8+", false);

  assert.deepEqual(Object.keys(texts).sort(), ["text/html", "text/plain"]);
  assert.equal(texts["text/plain"], svg);
});

test("an SVG without a size is pasted at its own size", function()
{
  assert.equal(svgClipboardTexts("<svg><g/></svg>", "data:x", false)["text/html"], '<img src="data:x">');
});

// Each entry has something to run in the viewer: its action is group.name
// in MENU_ACTIONS
test("every Share entry has an action in the viewer", function()
{
  const actions = source.match(/\nvar MENU_ACTIONS = \{[\s\S]*?\n\};\n/);

  assert.ok(actions, "MENU_ACTIONS not found in src/shared.js");

  const entries = itemsOf(shareMenuEntries(toolbarMenuFormats(Object.assign({}, fileHost, clipboard), browser),
    false, Object.assign({ lightImages: true }, short)));

  assert.equal(entries.length, 10);

  for (const entry of entries)
  {
    const [menu, name] = entry.action.split(".");
    const block = actions[0].match(new RegExp("\\n  " + menu + ": \\{([\\s\\S]*?)\\n  \\}"));

    assert.ok(block, menu + " actions not found");
    assert.match(block[1], new RegExp("\\n    " + name + ": "), menu + " has no " + name);
  }
});

// The mxGraphModel node of a diagram, as the DOM gives it to diagramPage
function modelNode(attrs)
{
  return { getAttribute: function(name)
  {
    return (name in attrs) ? attrs[name] : null;
  } };
}

test("the exports take the page color, shadow and adaptiveColors of the diagram", function()
{
  assert.deepEqual(diagramPage(modelNode({ background: "#0F172A", shadow: "1", adaptiveColors: "none" })),
    { background: "#0F172A", shadow: true, adaptiveColors: "none" });
  assert.deepEqual(diagramPage(modelNode({ adaptiveColors: "auto" })),
    { background: null, shadow: false, adaptiveColors: "auto" });
  assert.deepEqual(diagramPage(null), { background: null, shadow: false, adaptiveColors: null });

  for (const none of ["", "none", "default"])
  {
    assert.equal(diagramPage(modelNode({ background: none })).background, null);
  }

  assert.equal(diagramPage(modelNode({ shadow: "0" })).shadow, false);
});

test("a dark page keeps its color and its light text in both images", function()
{
  const dark = diagramPage(modelNode({ background: "#1E3A5F", adaptiveColors: "none" }));

  assert.equal(exportTheme(dark, "dark"), "light");
  assert.equal(exportTheme(dark, "auto"), "light");
  assert.equal(svgExportBackground(dark), "#1E3A5F");
});

test("adaptive colors follow the theme, and only a diagram without them gets a white page", function()
{
  const adaptive = diagramPage(modelNode({ adaptiveColors: "auto" }));

  assert.equal(exportTheme(adaptive, "dark"), "dark");
  assert.equal(exportTheme(diagramPage(null), "auto"), "auto");
  assert.equal(svgExportBackground(adaptive), null);
  assert.equal(svgExportBackground(diagramPage(modelNode({ adaptiveColors: "none" }))), "#ffffff");
});
