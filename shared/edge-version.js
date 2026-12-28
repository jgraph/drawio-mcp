// The routing rules an edge was drawn for: `edgeVersion=1` in its style.
//
// Changes to the routing must never change a diagram that exists: neither a
// file somebody sends through a tool again, nor the diagram of an old chat,
// which the app server's viewer draws anew each time the chat is opened. So a
// new rule asks for a mark that only edges drawn from then on have. The model
// writes it on the edges of a diagram it draws (the references tell it to), the
// converters and the semantic engine set it on theirs (`mark`). An edge without
// it keeps the routing of 12 December 2026, and what a version does stays as it
// is once released, as stored chats have edges with it: the next change to the
// routing is version 2, for edges marked 2.
//
// What version 1 has:
// - room for the arrowhead where a line turns back at its shape
//   (edge-end-room.js), edge by edge,
// - the wider gap where an edge label doesn't fit between two shapes
//   (makeRoomForEdgeLabels in label-perimeter.js) and the better of two
//   libavoid routings (route-choice.js), on a page whose edges all have it,
//   since both move more than one edge.
//
// The key says that an edge is new, never how large something is: what a style of
// draw.io's own can do, such as the larger jettySize of a loop between fixed
// connection points, is written with that style and with nothing beside it.
//
// draw.io doesn't know the key. The servers and the viewer take it out of what
// leaves them (`take`: files, links, copies), so a diagram is an existing one
// from then on. Where libavoid has drawn its lines, they stay when it is routed
// again (kept-routes.js).
//
// The app server's viewer gets the factory as text
// (createEdgeVersions.toString()), so it refers to nothing outside itself.

export function createEdgeVersions()
{
  var KEY = "edgeVersion";
  // The newest version there is; a higher number counts as this one
  var NEWEST = 1;

  var ENTITIES = { lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&" };

  // A start or end tag of a cell or of the wrapper that has its id. Quoted
  // values are taken whole, since XML allows a `>` in them, and so are comments
  // and CDATA sections, where a cell is only text (one not closed: to the end).
  var TAG = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<(\/?)(mxCell|object|UserObject)(?=[\s\/>])((?:"[^"]*"|'[^']*'|[^<>"'])*)>/g;
  // An attribute, or a name alone: taken whole too, so that a very long one is
  // not tried again from each of its characters
  var ATTR = /([^\s=\/"'<>]+)(?:(\s*=\s*)("[^"]*"|'[^']*'))?/g;

  function decode(value)
  {
    return value.replace(/&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|(lt|gt|quot|apos|amp));/gi, function(all, hex, dec, name)
    {
      if (name != null)
      {
        return ENTITIES[name] || all;
      }

      var code = (hex != null) ? parseInt(hex, 16) : parseInt(dec, 10);

      return (code <= 0x10FFFF) ? String.fromCodePoint(code) : all;
    });
  }

  function isKey(entry)
  {
    return /^\s*edgeVersion\s*(=|$)/.test(entry);
  }

  // The entries of a style as written in an attribute, each with its semicolon:
  // the one that ends a character reference is none, one written as a reference is
  function entriesOf(written)
  {
    var entries = [""];

    (written.match(/&#?\w{1,8};|;|[^&;]+|&/g) || []).forEach(function(part)
    {
      entries[entries.length - 1] += part;

      if (part === ";" || (part !== "&" && decode(part) === ";"))
      {
        entries.push("");
      }
    });

    return entries;
  }

  function isWrittenKey(entry)
  {
    return isKey(decode(entry).replace(/;$/, ""));
  }

  /**
   * The version in a style: 0 without the key or with a value that is no whole
   * number, never more than the newest one. The last key counts, as in draw.io.
   *
   * @param {string} style
   * @returns {number}
   */
  function versionOf(style)
  {
    var version = 0;

    if (typeof style === "string" && style.indexOf(KEY) >= 0)
    {
      style.split(";").forEach(function(entry)
      {
        if (isKey(entry))
        {
          var value = entry.slice(entry.indexOf("=") + 1).trim();

          version = /^[0-9]+$/.test(value) ? Math.min(parseInt(value, 10), NEWEST) : 0;
        }
      });
    }

    return version;
  }

  // Calls change(tag) for each cell's start tag, with its attributes as
  // written: { id, style, edge }. A returned text is its new style.
  function eachCell(xml, change)
  {
    var wrapper = null;

    return xml.replace(TAG, function(tag, end, name, attrs)
    {
      if (name == null)
      {
        return tag;
      }

      if (end !== "")
      {
        wrapper = (name === "mxCell") ? wrapper : null;

        return tag;
      }

      var found = Object.create(null);

      attrs.replace(ATTR, function(all, key, eq, value)
      {
        if (value != null)
        {
          found[key] = value.slice(1, -1);
        }

        return all;
      });

      if (name !== "mxCell")
      {
        wrapper = /\/\s*$/.test(attrs) ? null : found.id;

        return tag;
      }

      var id = (found.id != null) ? found.id : wrapper;
      var style = change({ id: (id != null) ? decode(id) : null, style: found.style || "", edge: decode(found.edge || "") === "1" });

      if (style == null || style === (found.style || ""))
      {
        return tag;
      }

      if (found.style == null)
      {
        return "<mxCell style=\"" + style + "\"" + attrs + ">";
      }

      return "<mxCell" + attrs.replace(ATTR, function(all, key, eq, value)
      {
        return (key === "style" && value != null) ? key + eq + value[0] + style + value[0] : all;
      }) + ">";
    });
  }

  /**
   * Takes the key out of a diagram.
   *
   * @param {string} xml - mxGraphModel or mxfile XML, also one still streaming in
   * @returns {{xml: string, versions: Object}} the XML, byte-identical where no
   *   cell has the key, and the version by the id of each edge; the lower one
   *   where two pages have an edge of that id
   */
  function take(xml)
  {
    var versions = Object.create(null);

    if (typeof xml !== "string" || (xml.indexOf(KEY) < 0 && xml.indexOf("&#") < 0))
    {
      return { xml: xml, versions: versions };
    }

    var taken = eachCell(xml, function(cell)
    {
      if (cell.edge && cell.id != null)
      {
        var version = versionOf(decode(cell.style));

        versions[cell.id] = (cell.id in versions) ? Math.min(versions[cell.id], version) : version;
      }

      return (cell.style.indexOf(KEY) < 0 && cell.style.indexOf("&#") < 0) ? null :
        entriesOf(cell.style).filter(function(entry)
        {
          return !isWrittenKey(entry);
        }).join("");
    });

    return { xml: taken, versions: versions };
  }

  /**
   * Marks every edge of a diagram that was drawn just now, for the converters
   * and the semantic engine. An edge that has the key keeps it.
   *
   * @param {string} xml - mxGraphModel or mxfile XML
   * @returns {string}
   */
  function mark(xml)
  {
    return eachCell(xml, function(cell)
    {
      var entries = entriesOf(cell.style);

      if (!cell.edge || entries.some(isWrittenKey))
      {
        return null;
      }

      return cell.style + ((entries[entries.length - 1].trim() === "") ? "" : ";") + KEY + "=" + NEWEST + ";";
    });
  }

  return { versionOf: versionOf, take: take, mark: mark };
}
