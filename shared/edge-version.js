// The routing rules an edge was drawn for: `edgeVersion=v3` in its style.
//
// Changes to the routing must never change a diagram that was output: neither a
// file somebody sends through a tool again, nor the diagram of an old chat,
// which the app server's viewer draws anew each time the chat is opened. How a
// new one is generated may change. Where the code can't tell the two apart, as
// in the viewer, a new rule asks for a mark that only edges drawn from then on
// have. The model writes it on the edges of a diagram it draws (the references
// tell it to), the converters and the semantic engine set `edgeVersion=1` on
// theirs (`mark`), as they were released, so the same text gives the same
// diagram. An edge without the key keeps the routing of 12 December 2026, and
// what a version does stays as it is once released, as stored chats have edges with it.
//
// The releases with version 2 read every higher number as 2 as well, so a
// diagram that was output with `edgeVersion=3` or `=99` was drawn as version 2,
// and stays so. Version 3 is therefore written `v3`, which no release has read
// as a version. The next change to the routing is version 4, written `v4`; a
// form that isn't known yet counts as no version, never as the newest one.
//
// What version 1 has:
// - room for the arrowhead where a line turns back at its shape
//   (edge-end-room.js), edge by edge,
// - the wider gap where an edge label doesn't fit between two shapes
//   (makeRoomForEdgeLabels in label-perimeter.js) and the better of two
//   libavoid routings (route-choice.js), on a page whose edges all have it,
//   since both move more than one edge.
//
// What version 2 has as well, on a page with such edges and none of version 1
// (`pageHas`):
// - a lane that can't get its room because the lane next to it would come to
//   lie on a shape moves out as far as it can without that one, and lanes keep
//   off straight lines that have no edge style (edge-end-room.js),
// - an edge of one point with a label doesn't keep the tool server from
//   choosing between two routings, and an edge without a version keeps the page
//   on the first one also where it isn't routed itself (straight, loose),
// - the key counts as XML reads it: written with character references, and not
//   where a cell is only the text of a comment or a CDATA section (`take`).
//
// What version 3 has as well, on a page with such edges and none of version 1
// or 2, on the servers only (the viewer draws it as version 2):
// - a lane finds the longest way past several others, and keeps off a line
//   without an edge style also between connection points on the same side
//   (edge-end-room.js).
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
  // The newest version written as a number; a higher number counts as this one,
  // as it did when that was released, so it never goes up
  var NUMBERED = 2;
  // What is written for each version, version 1 first
  var MARKS = ["1", "2", "v3"];
  // What mark() writes. The result for a text, such as Mermaid, that comes again
  // stays as the last release gives it, so this doesn't follow the newest one.
  var MARKED = 1;

  var ENTITIES = { lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&" };

  // A start or end tag of a cell or of the wrapper that has its id. Quoted
  // values are taken whole, since XML allows a `>` in them, and so are comments
  // and CDATA sections, where a cell is only text (one not closed: to the end).
  var TAG = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<(\/?)(mxCell|object|UserObject)(?=[\s\/>])((?:"[^"]*"|'[^']*'|[^<>"'])*)>/g;
  // Version 1 was released with cells in comments and sections counting too
  var TAG_1 = /<(\/?)(mxCell|object|UserObject)(?=[\s\/>])((?:"[^"]*"|'[^']*'|[^<>"'])*)>/g;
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
   * The version in a style: 0 without the key or with a value that names none.
   * The last key counts, as in draw.io.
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

          version = /^[0-9]+$/.test(value) ? Math.min(parseInt(value, 10), NUMBERED) :
            Math.max(0, MARKS.indexOf(value) + 1);
        }
      });
    }

    return version;
  }

  /**
   * Whether a page gets what a version from 2 on has: it has such an edge, and
   * none of a version between, which had been released before. Those without a
   * version are no reason against it, they stay as they are by themselves.
   *
   * @param {number} version
   * @param {number[]} found - the version of each edge of the page, 0 for none
   * @returns {boolean}
   */
  function pageHas(version, found)
  {
    return found.some(function(v) { return v >= version; }) &&
      found.every(function(v) { return v === 0 || v >= version; });
  }

  // Calls change(tag) for each cell's start tag, with its attributes as
  // written: { id, style, edge }. A returned text is its new style. Other tags
  // than TAG finds are for take().
  function eachCell(xml, change, tags)
  {
    var wrapper = null;

    return xml.replace(tags || TAG, function(tag, end, name, attrs)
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
      var style = change({ id: (id != null) ? decode(id) : null, style: found.style || "", edge: decode(found.edge || "") === "1", asWritten: found.edge === "1" });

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

    var first = Object.create(null);

    // The versions as they were read when there was only version 1
    eachCell(xml, function(cell)
    {
      if (cell.asWritten && cell.id != null)
      {
        var version = versionOf(cell.style);

        first[cell.id] = (cell.id in first) ? Math.min(first[cell.id], version) : version;
      }

      return null;
    }, TAG_1);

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

    Object.keys(versions).forEach(function(id)
    {
      versions[id] = (versions[id] < 2) ? Math.min(first[id] || 0, 1) : versions[id];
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

      return cell.style + ((entries[entries.length - 1].trim() === "") ? "" : ";") + KEY + "=" + MARKED + ";";
    });
  }

  return { marks: MARKS, versionOf: versionOf, pageHas: pageHas, take: take, mark: mark };
}
