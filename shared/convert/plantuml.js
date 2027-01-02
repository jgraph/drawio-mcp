// PlantUML → draw.io cells on the server: sequence diagrams (drawn by
// sequence.js, as Mermaid's) and activity diagrams in the current syntax
// (`:action;`, `if`, `while`, `repeat`, `fork`, `|lanes|`, laid out as a
// flowchart by shared/semantic). Every other family (class, use case,
// component, state, …, `@startmindmap`, `@startgantt`, …) is answered with
// `fallback`, for draw.io's own converter in the viewer. Syntax errors name
// the line and how to fix it; what has no place in the drawing (skinparam,
// the preprocessor, headers and footers) is listed as a warning.

import { shortenGaps, syntaxError, plainLabel, unquote, cssColor, listText } from "./common.js";

const ERR = "PlantUML";

const PARTICIPANT_KINDS = ["participant", "actor", "boundary", "control", "entity", "database", "collections", "queue"];

// Lines that say the diagram is of a family this module leaves to draw.io:
// class, object, use case, component and deployment, state, timing, …
// (a link to a use case is looked for only in a line that ends with `)`, so
// a long line of `-(` is read once)
const OTHER_FAMILY =
[
  [/^\s*(abstract\s+class|abstract|class|interface|enum|annotation|struct|protocol|exception|metaclass|stereotype)\s+\S/i, "class"],
  [/(<\|--|--\|>|\*--|--\*|o--|--o\b|<\|\.\.|\.\.\|>)/, "class"],
  // an entity relation: crow's feet or a bar at one end (`}|..|{`, `||--||`)
  [/(?:\}[|o]|\|[|o])(?:--|\.\.|-\[|-[a-z]+-)|(?:--|\.\.|\]-|-[a-z]+-)(?:[|o]\{|[|o]\|)/i, "class"],
  [/^\s*object\s+\S/i, "object"],
  [/^\s*(usecase|\(.+\)\s*(-|\.)|(?=.*\)\s*$).*?(-|\.)>?\s*\(.+\)\s*$)/i, "usecase"],
  [/^\s*(component|node|cloud|artifact|folder|frame|package|rectangle|card|storage|agent|file|stack|hexagon|port|portin|portout)\s+\S/i,
    "component"],
  [/^\s*\[[^\]\-<>?][^\]]*\]\s*(-|\.|$)/, "component"],
  [/^\s*(state\s+\S|\[\*\])/i, "state"],
  [/^\s*(robust|concise|clock|binary|analog)\s+\S/i, "timing"],
  [/^\s*(map|json)\s+\S.*\{\s*$/i, "object"],
  [/\(\*\)/, "activity (old syntax)"]
];

// A link after the word a line starts with, so that the word is the name of
// an element (`Loop --|> Base`, `group "1" *-- "n" Item`, `Group }o--o{ User`):
// a number at its end, the marks of its left end, `--`, `..`, `-up-` or
// `-[#red]-`, the marks of its right end, a number, then one name and at most
// activation marks, a stereotype, a color or `: text`. More words
// after the name make it a text (`title x-ray o-- see`).
const LINK = "\\s*(?:\"[^\"]*\"\\s*)?[<|*#{}+^\\\\/]*[ox]?[-.]+(?:[a-z]+[-.]+|\\[[^\\]]*\\][-.]*)?" +
  "(?:[ox](?=[\\s{|]))?[>|*#{}+^\\\\/]*(?:(?:[ox]|[()0@]+)(?=\\s))?\\s*(?:\"[^\"]*\"\\s*(?=[^\\s:]))?" +
  "(?:\"[^\"]*\"|\\([^)]*\\)|\\[[^\\]]*\\]|:[^:]+:|(?![-.>|*#{}+^\\\\/])[^\\s:]+(?=[\\s:]|$))" +
  "\\s*(?:$|[:#]|<<|(?:(?:\\+\\+|--|\\*\\*|!!)\\s*)+(?:$|[:#]))";
const LINK_NEXT = "(?!" + LINK + ")";

// A link with a mark at one of its ends (`<|--`, `->`, `}o--o{`). After a
// setting or a partition only such a link makes the word a name: a plain dash
// starts its text (`title - (draft)`, `header -- v2`).
const MARKED_LINK = "(?=\\s*(?:\"[^\"]*\"\\s*)?(?:[<|*#{}+^\\\\/ox]|[-.]+(?:[a-z]+[-.]+|\\[[^\\]]*\\][-.]*)?" +
  "(?:[>|*#{}+^\\\\/]|[ox](?=[\\s{|])|[()0@]+\\s)))" + LINK;
const MARKED_LINK_NEXT = "(?!" + MARKED_LINK + ")";

// Lines only an activity diagram has
const ACTIVITY_LINE = /^\s*(#\S+)?:|^\s*(start|stop|detach|kill)\s*$|^\s*(if|while|elseif)\s*\(|^\s*repeat\b|^\s*fork\b|^\s*split\b|^\s*switch\s*\(|^\s*\|[^|]*\|[^|]*$|^\s*(endif|endwhile|end fork|end split|end merge|endswitch)\b/i;

// A partition of an activity diagram, not a link from an element of that name
const PARTITION_LINE = new RegExp("^partition(?=\\s)" + MARKED_LINK_NEXT, "i");

// A message of a sequence diagram from a participant whose name is or starts
// with the word of a setting (`Header -> Server : GET`, `Legend->Server`,
// `Showcase -> Api`, `Scale.Unit -> Api`), not a title, header, … whose text
// starts with a dash (`title - Login`). The name is read to its end, so a long
// one is tried once. `hide <<-internal>>` names a stereotype.
const SETTING_LINK = new RegExp("^(?!(?:hide|show)\\s+<<[\\s-]*[^<>\\s\\[-][^<>]*>>)(?:title|caption|header|footer|legend|mainframe|scale|hide|show|newpage|skinparam|allowmixing)" +
  "[^\\s<>|*#{}+^\\\\/\\-:\"()\\[\\]]*(?![^\\s<>|*#{}+^\\\\/\\-:\"()\\[\\]])(?=" + MARKED_LINK + ")", "i");

// A mark after a message's receiver with its color, which ends at the next mark
const MARK = "(?:\\+\\+|--|\\*\\*|!!)(?:\\s*#(?:(?!\\+\\+|--|\\*\\*|!!)\\S)+)?\\s*";

// A name that only starts with the word of a setting in front of an arrow with
// nothing but a receiver's marks and a text after it (`title.Status -> : reply`,
// `title.Status -> ++ : reply`): a message without its receiver, no title. ARROW
// then tells whether the arrow has a head, readReceiver whether it is too long.
const SETTING_NAME = new RegExp("^(?:title|caption|header|footer|legend|mainframe|scale|hide|show|newpage|skinparam|allowmixing)" +
  "[^\\s<>|*#{}+^\\\\/\\-:\"()\\[\\]]+(?=\\s*[ox]?[<\\\\/]*-+(?!-)(?:\\[[^\\]]*\\]-*(?!-))?[>\\\\/]*[ox]?\\s*(?:" + MARK + ")*(?:$|:))", "i");

// The word of a setting alone, not a name that only starts with it (`title.Status`)
const SETTING_WORD = /^(?:title|caption|header|footer|legend|mainframe|scale|hide|show|newpage|skinparam|allowmixing)$/i;

// Lines only a sequence diagram has
const SEQUENCE_LINE = new RegExp("^\\s*(" + PARTICIPANT_KINDS.join("|") + ")\\s+\\S|^\\s*(activate|deactivate|destroy|create|autonumber|autoactivate|" +
  "return)\\b|^\\s*(alt|opt|loop|par2?|break|critical|group)\\b|^\\s*note\\s+over\\b|^\\s*ref\\s+over\\b|^\\s*==.*==\\s*$|^\\s*\\.\\.\\.|" +
  "^\\s*\\|\\|", "i");

// A message: the sender, the arrow, the receiver, then ++ -- ** !! and `: text`
// (an `o` or `x` at either end only apart from the names: `Bo->Max`)
const ARROW = /^(.*?)\s*((?:(?<=^|\s|\[|\?)[ox])?(?:<<|<|\\\\|\\|\/\/|\/)?-+(?:\[[^\]]*\]-*)?(?:>>|>|\\\\|\\|\/\/|\/)?(?:[ox](?=\s|$|:|\]|\?))?)\s*(.*)$/;

/**
 * The lines of a PlantUML diagram between its `@start…` and `@end…` lines,
 * without comments, with their line numbers.
 *
 * @param {string} text
 * @param {boolean} partial - still streaming in: the `@end…` line may be missing
 * @returns {{keyword: string, lines: Array<{text: string, line: number}>}|{error: string}}
 */
function readBlock(text, partial)
{
  // a Unicode line separator ends no line here, but `.` in an expression stops
  // at it: as a space, a line is matched to its end at the first try
  const raw = String(text || "").replace(/[\u2028\u2029]/g, " ").split(/\r\n|\r|\n/);
  let start = -1;
  let keyword = "";

  for (let i = 0; i < raw.length; i++)
  {
    const m = /^\s*@start([a-z]+)\b/i.exec(raw[i]);

    if (m != null)
    {
      start = i;
      keyword = m[1].toLowerCase();
      break;
    }
  }

  if (start < 0)
  {
    return { error: "The PlantUML diagram has no `@startuml` line. Start it with `@startuml` and end it with `@enduml`." };
  }

  const lines = [];
  let ended = false;
  let comment = false;

  for (let i = start + 1; i < raw.length; i++)
  {
    let t = raw[i];

    if (/^\s*@end[a-z]+\b/i.test(t))
    {
      ended = true;
      break;
    }

    if (comment)
    {
      const close = t.indexOf("'/");

      if (close < 0)
      {
        continue;
      }

      comment = false;
      t = t.substring(close + 2);
    }

    // /' block comments '/
    let open;

    while ((open = t.indexOf("/'")) >= 0)
    {
      const close = t.indexOf("'/", open + 2);

      if (close < 0)
      {
        comment = true;
        t = t.substring(0, open);
        break;
      }

      t = t.substring(0, open) + t.substring(close + 2);
    }

    if (/^\s*'/.test(t))
    {
      continue;
    }

    lines.push({ text: t.trim(), line: i + 1 });
  }

  if (!ended && !partial)
  {
    return { error: syntaxError(ERR, start + 1, raw[start], "the diagram has no `@end" + keyword + "` line.",
      "end it with a line `@end" + keyword + "`.") };
  }

  // the gaps on both sides of a comment are one now, which can be as wide as
  // the text is long: all lines at once, so that different gaps stay different
  const texts = shortenGaps(lines.map(function(l) { return l.text; }).join("\n")).split("\n");

  lines.forEach(function(l, i) { l.text = texts[i]; });

  return { keyword: keyword, lines: lines.filter(function(l) { return l.text !== ""; }) };
}

// A name in quotes at the start of a line, and one without quotes that has
// hyphens inside it (`Web-Service`). A line of the preprocessor, a divider and
// a delay start with no name.
const QUOTED_NAME = /^"[^"]*"/;
const HYPHEN_NAME = /^(?![!$]|==|\.\.)[^\s<>|*#{}+^\\/\-:"()[\]]+(?:-[^\s<>|*#{}+^\\/\-:"()[\]]+)+/;

/**
 * Whether a match of ARROW has an arrow with a head, circle or cross, and
 * something at one of its ends.
 *
 * @param {Array<string>|null} m
 * @returns {boolean}
 */
function isMessage(m)
{
  return m != null && /[<>\\/xo]/.test(m[2].replace(/\[[^\]]*\]/, "")) && !/^\s*$/.test(m[1] + m[3]);
}

/**
 * The sender, the arrow and the rest of a message whose line starts with this
 * name, or null if no arrow follows the name.
 *
 * @param {string} s
 * @param {string} name
 * @returns {Array<string>|null}
 */
function messageFrom(s, name)
{
  const m = ARROW.exec(s.substring(name.length));

  return m != null && m[1] === "" && isMessage([s, name, m[2], m[3]]) ? [s, name, m[2], m[3]] : null;
}

/**
 * A message's sender, arrow and rest, as ARROW matches them, or null. A dash
 * inside the sender's name, in quotes or not, is no arrow.
 *
 * @param {string} s
 * @returns {Array<string>|null}
 */
function messageParts(s)
{
  const quoted = QUOTED_NAME.exec(s);
  const m = (quoted != null ? messageFrom(s, quoted[0]) : null) || ARROW.exec(s);

  return isMessage(m) ? m : null;
}

// What ends a name in a note's or ref's list of participants, and what stands
// for it inside quotes there
const NAME_ENDS = ":#,";
const NAME_MASKS = "\u0001\u0002\u0003";

/**
 * A line of a note or ref with `:`, `#` and `,` inside the names in quotes
 * masked, so that they end no name (`note over "B: East", C : text`).
 *
 * @param {string} s
 * @returns {string}
 */
function maskNames(s)
{
  return s.replace(/(?<=[\s,])"[^"]*"(?=\s*(?:[,:#]|$))/g, function(name)
  {
    return name.replace(/[:#,]/g, function(c) { return NAME_MASKS.charAt(NAME_ENDS.indexOf(c)); });
  });
}

/**
 * A part of a line maskNames changed, as it was written.
 *
 * @param {string} s
 * @returns {string}
 */
function unmaskNames(s)
{
  return s.replace(/[\u0001-\u0003]/g, function(c) { return NAME_ENDS.charAt(NAME_MASKS.indexOf(c)); });
}

/**
 * A line with its sender in quotes if that is a name with hyphens
 * (`Web-Service -> Api` as `"Web-Service" -> Api`), so that neither its dash
 * is read as an arrow nor its first word as a command (`End-User`,
 * `Show-Room`). Any other line stays as it is, `A-x B` too, where the dash is
 * the arrow.
 *
 * @param {string} s
 * @returns {string}
 */
function quoteSender(s)
{
  const m = HYPHEN_NAME.exec(s);

  if (m == null)
  {
    return s;
  }

  // `Web-Service-x Api`, `Web-Service-x?`: the last dash is an arrow with a
  // cross or a circle
  const short = m[0].replace(/-[ox]\??$/, "");
  const name = messageFrom(s, m[0]) != null ? m[0] :
    (short !== m[0] && short.indexOf("-") > 0 && messageFrom(s, short) != null ? short : null);

  return name != null ? "\"" + name + "\"" + s.substring(name.length) : s;
}

// A frame both a component and an activity diagram may have
const FRAME_LINE = /^(?:package|rectangle|card)\s[^{]*\{$/i;

/**
 * The family of a PlantUML diagram: "sequence", "activity", or the name of
 * one this module leaves to draw.io.
 *
 * @param {{keyword: string, lines: Array<{text: string}>}} block
 * @returns {string}
 */
function familyOf(block)
{
  if (block.keyword !== "uml")
  {
    return block.keyword;
  }

  let activity = 0;
  let sequence = 0;
  let framed = false;
  let flow = false;

  for (const text of familyLines(block.lines))
  {
    if (FRAME_LINE.test(text))
    {
      // a frame of an activity diagram too, as the lines around it tell
      framed = true;
      continue;
    }

    for (const f of OTHER_FAMILY)
    {
      if (f[0].test(text))
      {
        return framed ? "component" : f[1];
      }
    }

    flow = flow || /^(?::|start|stop)$/i.test(text);

    if (ACTIVITY_LINE.test(text) || PARTITION_LINE.test(text))
    {
      activity++;
    }
    else if (SEQUENCE_LINE.test(text) || /^[^:]*?[-.][>\\/]/.test(text) || /^[^:]*?[<\\/]-/.test(text) ||
      COLORED_ARROW.test(messageStart(text)) || CROSS_ARROW.test(text))
    {
      sequence++;
    }
  }

  if (framed && !(flow && activity >= sequence))
  {
    return "component";
  }

  if (activity > 0 && activity >= sequence)
  {
    return "activity";
  }

  return sequence > 0 ? "sequence" : "uml";
}

// Lines that hold free text after what tells their kind, and what familyOf
// reads of each: a title, a note on one line, the words of a condition, a
// lane, a group, a divider, …
const FREE_TEXT =
[
  [new RegExp("^(?:(?:left|right|center)\\s+)?(?:title|caption|header|footer|mainframe)(?=[\\s:])" + MARKED_LINK_NEXT, "i"), "title"],
  [/^(?:\/\s*)?(?:floating\s+)?[hr]?note\s+(?:left|right|top|bottom|over|across|on\s+link)\b[^:]*:/i, null],
  [/^ref\s+over\b[^:]*:/i, null],
  [/^(?:if|elseif|while|switch|case)\s*\(/i, null],
  [/^(?:else|end\s*while|backward|repeat\s+while)\s*[(:]/i, null],
  [new RegExp("^par2\\b" + LINK_NEXT, "i"), null],
  [/^repeat\s*:/i, null],
  [PARTITION_LINE, "partition x"],
  [/^\|[^|]+\|(?:[^|]+\|)?[^|]*$/, "| |"],
  [/^==.*==$/, "===="],
  [/^\.\.\./, "..."],
  // the label of an arrow in an activity diagram: `-[#blue]-> done;`
  [/^-+(?:\[[^\]]*\]-*)?>(?=.*;$)/, null],
  // right before a `.` or `-` the word is part of a name (`Group.User <|-- Admin`)
  [new RegExp("^(?:alt|else|opt|loop|par|break|critical|group|return|box)\\b(?![-.])" + LINK_NEXT, "i"), null]
];

// An arrow's color right before its head: `A -[#red]> B`
const COLORED_ARROW = /-\[[^\[\]]*\][>\\/]/;

// A message whose arrow has only a cross or a circle, from the start of its
// line with the names in quotes emptied: `Api -x Web`, `""-[#red]o Web`,
// `Api x- Web`
const CROSS_ARROW = /^(?:""|[^\s:"-]+)(?:\s*-(?:\[[^\]]*\])?[ox](?=[\s:?\]]|$)|\s+[ox]-(?=\s))/;

// The marks and colors after a message's receiver (`Studio-- : reply`)
const RECEIVER_MARKS = new RegExp("(?:" + MARK + "){1,4}$");

// A message's receiver and its marks, or a color alone, apart from it. One
// dash inside the receiver's name is part of it, as in the sender's
// (HYPHEN_NAME).
const RECEIVER = new RegExp("^(\".*?\"|(?:[^\\s+\\-*!]+(?:-(?=[^\\s<>|*#{}+^\\\\/\\-:\"()[\\]])[^\\s+\\-*!]+)*)?)" +
  "(?:\\s+#\\S+\\s*|\\s*((?:" + MARK + ")*))$", "u");

/**
 * Whether a text has the pair of characters that makes an arrow (`->`, `.>`,
 * `<-`), or a color in front of a head.
 *
 * @param {string} s
 * @returns {boolean}
 */
function hasArrow(s)
{
  return /[-.][>\\/]|[<\\/]-/.test(s) || COLORED_ARROW.test(s);
}

/**
 * A line up to its first `:`.
 *
 * @param {string} s
 * @returns {string}
 */
function messageStart(s)
{
  const colon = s.indexOf(":");

  return colon < 0 ? s : s.substring(0, colon);
}

/**
 * The index of the line an action's text ends on, from the one it starts on:
 * the first that ends with one of the marks that close an action.
 *
 * @param {Array<{text: string}>} lines
 * @param {number} i
 * @returns {number}
 */
function actionEnd(lines, i)
{
  while (!/[;|<>/\]}]\s*$/.test(lines[i].text) && i + 1 < lines.length)
  {
    i++;
  }

  return i;
}

/**
 * The lines familyOf reads, without the free text in them, where a word
 * such as `package`, `class` or `state` names no family: what a note, ref,
 * legend, title, header or footer says over several lines, the lines after
 * the first of an action (`:Download` / `file from server;`), the text of an
 * action, of a message after its `:`, between quotes and in the lines of
 * FREE_TEXT, and a `<style>` block, whose selectors (`note {`,
 * `component {`) are no elements. A use case actor (`:Main Admin: as Admin`)
 * starts no action, unless a line `start` came before it, which no use case
 * diagram has. A line with a link (`Note --> [Server]`) opens no note,
 * only position words may follow `legend`, and only a `title` alone starts
 * one over several lines (`title Top` is its text). A colon inside `( )`,
 * `[ ]` or `" "` starts no message text (`Customer --> (UC1: Browse)`).
 * The arrows are tested by the pair of characters that makes one (`->`,
 * `.>`, `<-`), so a long run of dashes is read once.
 *
 * @param {Array<{text: string}>} lines
 * @returns {string[]}
 */
function familyLines(lines)
{
  const result = [];
  let started = false;

  for (let i = 0; i < lines.length; i++)
  {
    const s = quoteSender(lines[i].text);
    // what is between quotes is a name or a text: no link, no `:`
    const masked = s.replace(/"[^"]*"/g, "\"\"");
    let close = null;
    let m;

    if (/^<style>/i.test(s))
    {
      while (!/<\/style>/i.test(lines[i].text) && i + 1 < lines.length)
      {
        i++;
      }

      continue;
    }

    // a line with a link opens no note: `Note --> [Server]` names an element
    const link = /--|\.\./.test(masked) || hasArrow(masked);

    if (!link && /^(?:\/\s*)?(?:floating\s+)?[hr]?note\b(?!\s*")[^:]*$/i.test(masked))
    {
      close = /^end\s*[hr]?note\b/i;
    }
    else if (!link && /^ref\s+over\b[^:]*$/i.test(masked))
    {
      close = /^end\s*ref\b/i;
    }
    else if ((m = /^(?:(?:left|right|center)\s+)?(legend|header|footer|title)\b(.*)$/i.exec(s)) != null &&
      (/^\s*$/.test(m[2]) ||
      (!/^title$/i.test(m[1]) && /^\s*(left|right|center|top|bottom)(\s+(left|right|center))?\s*$/i.test(m[2]))))
    {
      close = new RegExp("^end\\s*" + m[1] + "\\b", "i");
    }

    if (close != null)
    {
      result.push(masked);

      while (i + 1 < lines.length && !close.test(lines[i + 1].text))
      {
        i++;
      }

      continue;
    }

    started = started || /^start$/i.test(s);

    if (/^(#[^:]+)?:/.test(s) && (started || !isActor(s)))
    {
      result.push(":");
      i = actionEnd(lines, i);
      continue;
    }

    // its numbers may have any signs between them (`1(*)2`); one with a link
    // is an element of that name
    if (/^autonumber(?:\s+(?:stop|resume|inc)\b|\s+\d|\s*$)/i.test(s))
    {
      result.push("autonumber");
      continue;
    }

    // a link from a field (`Group::id --> User::group_id`) holds no free text
    const free = /^\w+::/.test(s) ? null : FREE_TEXT.find(function(f) { return f[0].test(s); });

    if (free != null)
    {
      result.push(free[1] != null ? free[1] : (free[0].exec(masked) || [masked])[0]);

      if (/^repeat\s*:/i.test(s))
      {
        // the action a loop starts with, over several lines as any other
        i = actionEnd(lines, i);
      }

      continue;
    }

    const colon = messageColon(s);

    // a message without its text and the marks of its receiver, whose `--` is
    // no link
    const head = (colon > 0 ? s.substring(0, colon) : s).replace(/"[^"]*"/g, "\"\"");

    result.push(hasArrow(head) || CROSS_ARROW.test(head) ? head.replace(RECEIVER_MARKS, "") : masked);
  }

  return result;
}

/**
 * Where the text of a message starts: the first `:` outside a pair of
 * `( )`, `[ ]` or `" "`, so that a use case `(UC1: Browse catalog)`, a
 * component `[Store: main]` or a name `"Bob: 2"` stays whole, or -1. A `[`
 * that ends an arrow (`[->`, `[o->`, `[<-`) opens no pair. Each closing
 * character is looked up once for every pair it may close, so a long line
 * is read once.
 *
 * @param {string} s
 * @returns {number}
 */
function messageColon(s)
{
  const next = {};

  for (let i = 0; i < s.length; i++)
  {
    const c = s.charAt(i);

    if (c === ":")
    {
      return i;
    }

    const close = c === "(" ? ")" : (c === "[" ? "]" : (c === "\"" ? "\"" : null));

    if (close != null && !(c === "[" && /^[ox]?[-<]/.test(s.substring(i + 1, i + 3))))
    {
      if (next[close] == null || (next[close] >= 0 && next[close] <= i))
      {
        next[close] = s.indexOf(close, i + 1);
      }

      if (next[close] > i)
      {
        i = next[close];
      }
    }
  }

  return -1;
}

/**
 * Whether a line that starts `:Name:` is a use case actor, not the first
 * line of an action: after the name (and a business actor's `/`) comes
 * nothing, an alias, a stereotype or a color (`:Main Admin: as Admin`,
 * `:User: <<Human>>`), or a link (`:User: --> (Login)`, `:User:-->(Login)`,
 * `:User: - (Login)`). `:Status: fetching` and `:Todo: - pack` start actions.
 *
 * @param {string} s
 * @returns {boolean}
 */
function isActor(s)
{
  const m = /^:[^:;]*:\/?\s*/.exec(s);

  if (m == null)
  {
    return false;
  }

  // without the number at its end of a link (`:User: "1" --> (Login)`)
  const rest = s.substring(m[0].length).replace(/^"[^"]*"\s*(?=[-.<])/, "");

  if (/^(?:as\s+(?:"[^"]*"|[^\s"<#]+)\s*)?(?:<<[^<>]*>>\s*)*(?:#[^\s<]+\s*)?$/i.test(rest))
  {
    return true;
  }

  // the link: `--`, `->`, `..>`, `<|--`, `-up->`, `-[#red]->`, then its other end
  const link = /^(<\|?)?([-.]+(?:(?:[a-z]+|\[[^\]]*\])[-.]+)?)(\|?>)?(\s*)(.?)/i.exec(rest);

  if (link == null)
  {
    return false;
  }

  // an end written as one (`(Login)`, `:Admin:`, `[Server]`, `"A"`), or any after a head
  if (/^[("[:]$/.test(link[5]) || ((link[1] != null || link[3] != null) && link[5] !== ""))
  {
    return true;
  }

  // `--` or `..` with a space after it: `:Todo: -- check` is a link, `:Wait: ...done` text
  return link[2].length > 1 && (link[4] !== "" || link[5] === "");
}

/**
 * A family as the messages that name it say it: `usecase` → `use case`, a
 * diagram of its own start line (`mindmap`) → `` `@startmindmap` ``, and an
 * `@startuml` diagram of no family this module tells apart → null.
 *
 * @param {string} family - from familyOf
 * @returns {string|null}
 */
export function plantUmlTypeName(family)
{
  if (family === "uml")
  {
    return null;
  }

  if (family === "usecase")
  {
    return "use case";
  }

  if (family === "activity (old syntax)")
  {
    return "old-syntax activity";
  }

  return OTHER_FAMILY.some(function(f) { return f[1] === family; }) ? family : "`@start" + family + "`";
}

/**
 * Whether the server converts this PlantUML diagram (a sequence or an
 * activity diagram), decided by what has arrived of it.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function plantUmlConverts(text)
{
  const block = readBlock(text, true);

  if (block.error != null)
  {
    return false;
  }

  const family = familyOf(block);

  return family === "sequence" || family === "activity";
}

/**
 * Converts a PlantUML diagram: a sequence model for sequence.js or a
 * flowchart description for shared/semantic, or `fallback` for a family
 * draw.io's converter handles.
 *
 * @param {string} text
 * @param {{partial?: boolean}} [options]
 * @returns {{sequence: object, type: string, warnings: string[], stats: object}|
 *   {semantic: object, type: string, warnings: string[], stats: object}|{error: string}|{fallback: true, type: string}}
 */
export function convertPlantUml(text, options)
{
  const partial = options != null && options.partial === true;
  const block = readBlock(text, partial);

  if (block.error != null)
  {
    return block;
  }

  const family = familyOf(block);

  if (family === "sequence")
  {
    const r = parseSequence(block.lines, partial);

    return r.error != null ? r : { sequence: r.model, type: "sequence", warnings: r.warnings, stats: r.stats };
  }

  if (family === "activity")
  {
    const r = parseActivity(block.lines, partial);

    // steps in a package, rectangle or card: draw.io's converter may read what
    // this one doesn't
    if (r.error != null && familyLines(block.lines).some(function(text) { return FRAME_LINE.test(text); }))
    {
      return { fallback: true, type: "component" };
    }

    return r.error != null ? r : { semantic: r.spec, type: "activity", warnings: r.warnings, stats: r.stats };
  }

  return { fallback: true, type: family };
}

// ─── Lines both families share ──────────────────────────────────────────────

/**
 * Settings and blocks that have no place in the drawing: skipped, with a
 * warning. Returns the index of the last line used, or -1.
 */
function skipSetting(lines, i, ignored)
{
  const s = lines[i].text;
  let m;

  // skinparam X { … }, <style> … </style>, legend … endlegend, multi-line
  // header/footer
  if (/^skinparam\b.*\{\s*$/i.test(s) || /^<style>/i.test(s))
  {
    ignored.add(/^<style>/i.test(s) ? "`<style>`" : "skinparam");

    // the blocks in a `<style>` end with `}` too, the style with its own tag
    const close = /^<style>/i.test(s) ? /<\/style>/i : /^\}\s*$/;
    let j = i;

    while (j < lines.length && !close.test(lines[j].text))
    {
      j++;
    }

    return Math.min(j, lines.length - 1);
  }

  if ((m = /^(legend|header|footer|center\s+header|center\s+footer|right\s+header|right\s+footer|left\s+header|left\s+footer)\b(.*)$/i
    .exec(s)) != null)
  {
    const word = m[1].toLowerCase().replace(/^(center|right|left)\s+/, "");

    ignored.add(word);

    // multi-line: legend … endlegend / end legend
    if (/^legend/i.test(word) || m[2].trim() === "" || /^(left|right|center|top|bottom)(\s+(left|right|center))?\s*$/i.test(m[2].trim()))
    {
      let j = i + 1;
      const close = new RegExp("^end\\s*" + word + "\\b", "i");

      while (j < lines.length && !close.test(lines[j].text))
      {
        j++;
      }

      return j < lines.length ? j : i;
    }

    return i;
  }

  if ((m = /^(skinparam|scale|caption|hide|show|mainframe|newpage|left to right direction|top to bottom direction|allowmixing|!theme|!pragma|!option|!include\w*|!import|!define\w*|!undef|!procedure|!function|!unquoted|!if|!ifdef|!ifndef|!else|!elseif|!endif|!end\w*|!while|!foreach|!log|!dump\w*|!assert|!\$\w+|\$\w+\s*=)/i
    .exec(s)) != null)
  {
    ignored.add(m[1].charAt(0) === "!" || m[1].charAt(0) === "$" ? "the preprocessor (" + m[1].split(/\s/)[0] + ")" : m[1].toLowerCase());

    return i;
  }

  return -1;
}

function ignoredWarning(ignored)
{
  return ignored.size > 0 ? ["Not drawn: " + listText(Array.from(ignored), 8) + ". The diagram takes draw.io's calm colors " +
    "with the colors written on its elements."] : [];
}

/**
 * A color as PlantUML writes it (`#red`, `#FFAA00`, `#lightblue/white`): the
 * first color, as draw.io writes it, or null.
 */
function colorOf(s)
{
  const m = /^#?([A-Za-z]+|[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})(?:[/\\|-].*)?$/.exec(String(s || "").trim());

  if (m == null)
  {
    return null;
  }

  return cssColor(/^[0-9A-Fa-f]{3}$|^[0-9A-Fa-f]{6}$/.test(m[1]) ? "#" + m[1] : m[1].toLowerCase());
}

/**
 * A title: `title Text`, or `title` … `end title` over several lines.
 */
function readTitle(lines, i)
{
  const m = /^title\b\s*(.*)$/i.exec(lines[i].text);

  if (m[1].trim() !== "")
  {
    return { title: plainLabel(m[1]), end: i };
  }

  const parts = [];
  let j = i + 1;

  while (j < lines.length && !/^end\s*title\b/i.test(lines[j].text))
  {
    parts.push(lines[j].text);
    j++;
  }

  return { title: plainLabel(parts.join("\n")), end: Math.min(j, lines.length - 1) };
}

/**
 * A label as PlantUML writes it: `\n` and `<br>` line breaks, Creole
 * emphasis (`**bold**`, `//italic//`, `""mono""`, `__under__`), HTML-like tags.
 */
function label(s)
{
  return plainLabel(String(s || "").replace(/\/\/([^/]+)\/\//g, "$1").replace(/""([^"]+)""/g, "$1").replace(/~~([^~]+)~~/g, "$1")
    .replace(/<<([^<>]+)>>/g, "«$1»"));
}

// ─── Sequence diagrams ──────────────────────────────────────────────────────

// `autonumber 1.1.1 5`: the start, whose parts may have any signs between them,
// and the step. Both are kept short, as every message repeats the number.
const AUTONUMBER_START = /^\d{1,12}(?:[^\p{L}\p{N}\s"]{1,3}\d{1,12}){0,9}$/u;
const AUTONUMBER_STEP = /^\d{1,12}$/;

/**
 * Parses the lines of a PlantUML sequence diagram into the model of
 * sequence.js.
 */
function parseSequence(lines, partial)
{
  const warnings = [];
  const ignored = new Set();
  const participants = [];
  const byId = new Map();
  const events = [];
  const blocks = [];
  const boxes = [];
  const calls = [];

  // the last call that activated a participant is over
  function endCall(id)
  {
    for (let k = calls.length - 1; k >= 0; k--)
    {
      if (calls[k].id === id)
      {
        calls.splice(k, 1);
        break;
      }
    }
  }

  let box = null;
  let title = "";
  // autonumber: the next message's number, its parts and what stands between
  // them (`1.1.1`: digits at the even places), and whether it is shown
  let number = [1];
  let step = 1;
  let numbered = false;
  let autoactivate = false;
  let pendingCreate = null;
  let lastMessage = null;

  // the number of the message written next, null while they are off
  function nextNumber()
  {
    if (!numbered)
    {
      return null;
    }

    const n = number.join("");

    number[number.length - 1] += step;

    return n;
  }

  function participant(id, text, kind, color)
  {
    let p = byId.get(id);

    if (p == null)
    {
      p = { id: id, label: text != null && text !== id ? text : nameOf(id), kind: kind || "participant", created: false, color: color || "" };
      participants.push(p);
      byId.set(id, p);

      if (box != null)
      {
        box.members.push(id);
      }
    }

    return p;
  }

  // a name as written: "Long name" or an id
  function nameOf(s)
  {
    const t = unmaskNames(s).trim();

    return /^".*"$/.test(t) ? t.substring(1, t.length - 1) : t;
  }

  // the id of a participant from its name: one called "[" or "]" keeps its
  // quotes, as without them these are the diagram's edges
  function idOf(s)
  {
    const id = nameOf(s);

    return isEdge(id) ? "\"" + id + "\"" : id;
  }

  // the diagram's edge, where a participant's name stands
  function isEdge(id)
  {
    return id === "[" || id === "]";
  }

  for (let i = 0; i < lines.length; i++)
  {
    const st = lines[i];
    const s = quoteSender(st.text);
    let m;

    const arrow = SETTING_LINK.test(s) || SETTING_NAME.test(s) ? ARROW.exec(s) : null;
    // one with only a cross or a circle needs no text either (`Legend -x Api`);
    // where nothing after it can be a receiver, it is the setting's text
    // (`title -x (draft copy)`, `title -x : draft`), unless the name only
    // starts with its word (`title.Status -x : draft`)
    const message = arrow != null && isMessage(arrow) &&
      (!SETTING_WORD.test(arrow[1]) || hasReceiver(arrow[2], readReceiver(arrow)));
    const skipped = message || s !== st.text ? -1 : skipSetting(lines, i, ignored);

    if (skipped >= 0)
    {
      i = skipped;
      continue;
    }

    if (!message && /^title\b/i.test(s))
    {
      const t = readTitle(lines, i);

      title = t.title;
      i = t.end;
      continue;
    }

    // participant "Long name" as L <<stereotype>> #color order 10
    if ((m = new RegExp("^(" + PARTICIPANT_KINDS.join("|") + ")\\s+(.+)$", "i").exec(s)) != null)
    {
      let rest = m[2].replace(/\s+order\s+-?\d+\s*/i, " ").trim();
      let color = "";
      let stereo = "";
      const c = /\s+(#\S+)\s*$/.exec(rest) || /^(#\S+)$/.exec(rest);

      if (c != null)
      {
        color = colorOf(c[1]) || "";
        rest = rest.substring(0, rest.length - c[0].length).trim();
      }

      const st2 = rest.lastIndexOf(">>") > rest.indexOf("<<") ? /\s*<<(.+?)>>\s*/.exec(rest) : null;

      if (st2 != null)
      {
        stereo = "«" + st2[1].replace(/^\([^)]*\)\s*/, "").trim() + "»";
        rest = (rest.substring(0, st2.index) + " " + rest.substring(st2.index + st2[0].length)).trim();
      }

      const as = /^(".*?"|[^\s"]+)\s+as\s+(".*?"|[^\s"]+)$/i.exec(rest);
      let id = idOf(rest);
      let text = nameOf(rest);

      if (as != null)
      {
        // `"Long name" as L`, `Alice as A`: the alias is the id; `L as "Long name"` the other way round
        const firstQuoted = /^"/.test(as[1]);
        const secondQuoted = /^"/.test(as[2]);

        if (secondQuoted && !firstQuoted)
        {
          id = idOf(as[1]);
          text = nameOf(as[2]);
        }
        else
        {
          id = idOf(as[2]);
          text = nameOf(as[1]);
        }
      }

      const p = participant(id, label(text), m[1].toLowerCase(), color);

      p.kind = m[1].toLowerCase();
      p.label = label(text) + (stereo !== "" ? "\n" + stereo : "");

      if (color !== "")
      {
        p.color = color;
      }

      continue;
    }

    // box "Name" #color … end box
    if ((m = /^box\b\s*(.*)$/i.exec(s)) != null)
    {
      let rest = m[1].trim();
      let color = "";
      const c = /(?:^|\s)(#\S+)\s*$/.exec(rest);

      if (c != null)
      {
        color = colorOf(c[1]) || "";
        rest = rest.substring(0, rest.length - c[0].length).trim();
      }

      box = { label: label(unquote(rest)), color: color, members: [] };
      boxes.push(box);
      continue;
    }

    if (/^end\s*box$/i.test(s))
    {
      box = null;
      continue;
    }

    if ((m = /^autonumber\b\s*(.*)$/i.exec(s)) != null)
    {
      const words = m[1].trim().split(/\s+/);

      if (/^stop$/i.test(words[0]))
      {
        numbered = false;
        continue;
      }

      if (/^inc$/i.test(words[0]))
      {
        // one part up, the ones after it back to 1: the part before the last,
        // or the one a letter names (A is the first)
        const name = words.slice(1).join(" ");
        const part = (name === "") ? Math.max(0, number.length - 3) :
          (/^[a-z]$/i.test(name) ? 2 * (name.toLowerCase().charCodeAt(0) - 97) : number.length);

        if (part >= number.length)
        {
          ignored.add("an `autonumber inc` that names no part of the number");
        }
        else
        {
          number = number.map(function(n, i) { return (i === part) ? n + 1 : (i > part && i % 2 === 0 ? 1 : n); });
        }

        continue;
      }

      numbered = true;

      // the format may stand where the step does
      if (words[1] != null && !words[0].startsWith('"') && !words[1].startsWith('"') && !AUTONUMBER_STEP.test(words[1]))
      {
        ignored.add("the step of an autonumber line (it isn't a number it can count by)");
      }

      if (/^resume$/i.test(words[0]))
      {
        // on from the last number, by the same step unless it names another
        step = AUTONUMBER_STEP.test(words[1] || "") ? Number(words[1]) : step;
      }
      else
      {
        number = AUTONUMBER_START.test(words[0]) ?
          words[0].split(/(\d+)/).slice(1, -1).map(function(n, i) { return (i % 2 === 0) ? Number(n) : n; }) : [1];
        step = AUTONUMBER_STEP.test(words[1] || "") ? Number(words[1]) : 1;

        if (words[0] !== "" && !words[0].startsWith('"') && !AUTONUMBER_START.test(words[0]))
        {
          ignored.add("the start of an autonumber line (it counts from 1)");
        }
      }

      if (/"/.test(m[1]))
      {
        ignored.add("the autonumber format");
      }

      continue;
    }

    // autoactivate on: a call activates its receiver, a reply (dashed) ends
    // the sender's activation, as PlantUML's own `++` and `--`
    if ((m = /^autoactivate\s+(on|off)\s*$/i.exec(s)) != null)
    {
      autoactivate = /^on$/i.test(m[1]);
      continue;
    }

    if ((m = /^activate\s+("[^"]*"|\S+)(\s+#\S+)?\s*$/i.exec(s)) != null)
    {
      const id = idOf(m[1]);
      // after a message out of the diagram, its sender
      const out = lastMessage != null && lastMessage.from === id && isEdge(lastMessage.to);

      if (m[2] != null)
      {
        ignored.add("activation colors");
      }

      participant(id, id);
      events.push({ type: "activate", id: id, line: st.line });
      calls.push({ id: id, caller: out ? lastMessage.to : lastMessage != null && lastMessage.to === id ? lastMessage.from : null, out: out });
      continue;
    }

    if ((m = /^deactivate\s+("[^"]*"|\S+)\s*$/i.exec(s)) != null)
    {
      const id = idOf(m[1]);

      participant(id, id);
      events.push({ type: "deactivate", id: id, line: st.line });

      endCall(id);

      continue;
    }

    if ((m = /^destroy\s+("[^"]*"|\S+)\s*$/i.exec(s)) != null)
    {
      const id = idOf(m[1]);

      participant(id, id);
      events.push({ type: "destroy", id: id, line: st.line });
      continue;
    }

    // create [kind] X: its head stands at the message that creates it
    if ((m = new RegExp("^create\\s+(?:(" + PARTICIPANT_KINDS.join("|") + ")\\s+)?(.+)$", "i").exec(s)) != null)
    {
      const rest = m[2].trim();
      const as = /^(".*?"|\S+)\s+as\s+("[^"]*"|\S+)$/i.exec(rest);
      const id = idOf(as != null ? as[2] : rest);

      if (byId.has(id))
      {
        byId.get(id).kind = (m[1] || byId.get(id).kind).toLowerCase();
      }
      else
      {
        participant(id, label(nameOf(as != null ? as[1] : rest)), (m[1] || "participant").toLowerCase());
      }

      pendingCreate = id;
      continue;
    }

    // return text: back to the caller of the last activation
    if ((m = /^return\b\s*(.*)$/i.exec(s)) != null)
    {
      const call = calls.pop();

      if (call == null || call.caller == null)
      {
        return { error: syntaxError(ERR, st.line, s, "`return` has no call to return from.",
          "activate the callee first (`Alice -> Bob ++ : call` or `activate Bob` after the message), or write the reply " +
          "as a message: `Bob --> Alice : text`.") };
      }

      // the reply to a message out of the diagram comes back from its edge
      const from = call.out ? call.caller : call.id;
      const to = call.out ? call.id : call.caller;

      events.push({ type: "message", from: from, to: to, label: label(m[1]), dotted: true, head: "open",
        both: false, number: nextNumber(), activate: false, deactivate: !call.out, line: st.line });

      if (call.out)
      {
        events.push({ type: "deactivate", id: call.id, line: st.line });
      }

      lastMessage = { from: from, to: to };
      continue;
    }

    // notes: note left of A : text, note over A, B : text, note across: text,
    // or over several lines up to `end note`; hnote and rnote alike
    if ((m = /^(?:\/\s*)?([hr]?note)\s+(left|right|over|across)\b\s*(?:of\s+)?([^:#\s][^:#]*?)?\s*(?:(#\S+)\s*)?(?::(.*))?$/i.exec(maskNames(s))) != null)
    {
      let text = m[5] != null ? unmaskNames(m[5]) : null;
      const side = m[2].toLowerCase();
      let ids = m[3] == null ? [] : m[3].split(",").map(function(x) { return idOf(x); }).filter(function(x) { return x !== ""; });

      if (text == null)
      {
        const parts = [];
        let j = i + 1;

        while (j < lines.length && !/^end\s*[hr]?note$/i.test(lines[j].text))
        {
          parts.push(lines[j].text);
          j++;
        }

        if (j >= lines.length && !partial)
        {
          return { error: syntaxError(ERR, st.line, s, "the note has no `end note`.",
            "close it with a line `end note`, or write it on one line: `note left of Alice : text`.") };
        }

        text = parts.join("\n");
        i = j;
      }

      if (side === "across")
      {
        ids = participants.length > 0 ? [participants[0].id, participants[participants.length - 1].id] : [];
      }
      else if (ids.length === 0)
      {
        // a note on the message before it
        if (lastMessage != null)
        {
          // at the diagram's edge stands no participant: the message's other end
          ids = (side === "right" ? [lastMessage.to, lastMessage.from] : [lastMessage.from, lastMessage.to])
            .filter(function(id) { return !isEdge(id); }).slice(0, 1);
        }

        if (ids.length === 0 && participants.length > 0)
        {
          ids = [participants[0].id];
        }
      }

      if (ids.length === 0)
      {
        continue;
      }

      ids.forEach(function(id) { participant(id, id); });
      events.push({ type: "note", side: side === "across" ? "over" : side, ids: ids, text: label(text), line: st.line });
      continue;
    }

    // ref over A, B : text, or over several lines up to `end ref`
    if ((m = /^ref\s+over\s+([^:]+?)\s*(?::(.*))?$/i.exec(maskNames(s))) != null)
    {
      let text = m[2] != null ? unmaskNames(m[2]) : null;
      const ids = m[1].split(",").map(function(x) { return idOf(x); }).filter(function(x) { return x !== ""; });

      if (text == null)
      {
        const parts = [];
        let j = i + 1;

        while (j < lines.length && !/^end\s*ref$/i.test(lines[j].text))
        {
          parts.push(lines[j].text);
          j++;
        }

        if (j >= lines.length && !partial)
        {
          return { error: syntaxError(ERR, st.line, s, "the `ref` has no `end ref`.",
            "close it with a line `end ref`, or write it on one line: `ref over Alice, Bob : text`.") };
        }

        text = parts.join("\n");
        i = j;
      }

      ids.forEach(function(id) { participant(id, id); });
      events.push({ type: "ref", ids: ids, label: label(text), line: st.line });
      continue;
    }

    // == divider ==, ... delay ..., ||| space, ||45||
    if ((m = /^(?:====+|==+(?!=)\s*(.*?)\s*(?<!=)==+)$/.exec(s)) != null)
    {
      events.push({ type: "divider", label: label(m[1] || ""), line: st.line });
      continue;
    }

    if ((m = /^\.\.\.+\s*(.*?)\s*(?:(?<!\.)\.\.\.+)?$/.exec(s)) != null)
    {
      events.push({ type: "delay", label: label(m[1]), line: st.line });
      continue;
    }

    if ((m = /^\|\|(\d*)\|\|?$/.exec(s)) != null)
    {
      events.push({ type: "space", size: m[1] !== "" ? Number(m[1]) : 20, line: st.line });
      continue;
    }

    // groups: alt … else … end, loop, opt, par, break, critical, group
    if ((m = /^(alt|opt|loop|par|par2|break|critical|group)\b\s*(?:#\S+\s*)?(.*)$/i.exec(s)) != null)
    {
      const kind = m[1].toLowerCase() === "par2" ? "par" : m[1].toLowerCase();
      let text = label(m[2]);
      let shownKind = kind;

      // group Title [secondary]: the title in the tab
      if (kind === "group")
      {
        const sec = m[2].trim().endsWith("]") ? /^(.*?)\s*\[(.*)\]\s*$/.exec(m[2]) : null;

        shownKind = label(sec != null ? sec[1] : m[2]) || "group";
        text = sec != null ? label(sec[2]) : "";
      }

      blocks.push({ kind: kind, line: st.line, raw: s });
      events.push({ type: "start", kind: shownKind, label: text, color: "", line: st.line });
      continue;
    }

    if ((m = /^else\b\s*(?:#\S+\s*)?(.*)$/i.exec(s)) != null)
    {
      if (blocks.length === 0)
      {
        return { error: syntaxError(ERR, st.line, s, "`else` is outside any `alt` or `par` group.",
          "put it between `alt …` and its `end`.") };
      }

      events.push({ type: "else", label: label(m[1]), line: st.line });
      continue;
    }

    if (/^end$/i.test(s) || /^end\s+(alt|opt|loop|par|break|critical|group)$/i.test(s))
    {
      if (blocks.length === 0)
      {
        return { error: syntaxError(ERR, st.line, s, "`end` closes no group.",
          "remove it, or open a group with `alt`, `opt`, `loop`, `par`, `break`, `critical` or `group` before it.") };
      }

      blocks.pop();
      events.push({ type: "end", line: st.line });
      continue;
    }

    if (/^(hide|show)\s+(footbox|unlinked)/i.test(s) || /^\|\|\|/.test(s))
    {
      continue;
    }

    // A message
    m = messageParts(s);

    if (m != null)
    {
      const msg = readMessage(m, st, idOf);

      if (msg.error != null)
      {
        return msg;
      }

      [msg.from, msg.to].forEach(function(id)
      {
        if (!isEdge(id))
        {
          participant(id, id);
        }
      });

      if (msg.barColor)
      {
        ignored.add("activation colors");
      }

      // a message from or to the diagram's edge has one participant only: as in
      // PlantUML, its marks activate and deactivate that one, either way
      const callee = isEdge(msg.to) ? msg.from : msg.to;
      const replier = isEdge(msg.from) ? msg.to : msg.from;

      // as PlantUML: only a message with no `++ -- ** !!` of its own, and not
      // one with a cross head
      if (autoactivate && !msg.marked && msg.head !== "cross")
      {
        msg.activate = !msg.dotted;
        msg.deactivate = msg.dotted;
      }

      msg.activate = msg.activate && !isEdge(callee);
      msg.deactivate = msg.deactivate && !isEdge(replier);

      // `--++` ends the sender's activation, then starts the receiver's
      const endFirst = msg.activate && msg.deactivate && msg.deactivateFirst;

      // as in PlantUML, only the first mark of a message from or to the edge counts
      if (msg.activate && msg.deactivate && (isEdge(msg.from) || isEdge(msg.to)))
      {
        msg.activate = !endFirst;
        msg.deactivate = endFirst;
      }

      // a message to itself: the two are for one participant, so their order
      // counts, while a message's own marks activate first
      const restart = endFirst && msg.activate && msg.from === msg.to;

      if (pendingCreate != null && msg.to === pendingCreate)
      {
        byId.get(pendingCreate).created = true;
        events.push({ type: "create", id: pendingCreate, line: st.line });
        pendingCreate = null;
      }

      if (msg.create && byId.has(msg.to) && !byId.get(msg.to).created)
      {
        byId.get(msg.to).created = true;
        events.push({ type: "create", id: msg.to, line: st.line });
      }

      events.push({ type: "message", from: msg.from, to: msg.to, label: msg.label, dotted: msg.dotted, head: msg.head,
        both: msg.both, start: msg.start, color: msg.color, bold: msg.bold, number: nextNumber(),
        activate: msg.activate && callee === msg.to && !restart,
        deactivate: msg.deactivate && replier === msg.from && !restart, line: st.line });

      if (restart)
      {
        events.push({ type: "deactivate", id: replier, line: st.line });
        events.push({ type: "activate", id: callee, line: st.line });
        endCall(replier);
      }

      if (msg.activate)
      {
        if (callee !== msg.to)
        {
          events.push({ type: "activate", id: callee, line: st.line });
        }

        calls.push({ id: callee, caller: callee === msg.to ? msg.from : msg.to, out: callee !== msg.to });
      }

      if (msg.deactivate && !restart)
      {
        if (replier !== msg.from)
        {
          events.push({ type: "deactivate", id: replier, line: st.line });
        }

        endCall(replier);
      }

      if (msg.destroy)
      {
        events.push({ type: "destroy", id: msg.to, line: st.line });
      }

      lastMessage = { from: msg.from, to: msg.to };
      continue;
    }

    warnings.push("Line " + st.line + " (`" + s.substring(0, 60) + "`) is not a statement this conversion reads and is left out.");
  }

  // a preview of text still streaming in: the open groups end here
  while (blocks.length > 0 && partial)
  {
    blocks.pop();
    events.push({ type: "end", line: 0 });
  }

  if (blocks.length > 0)
  {
    const b = blocks[blocks.length - 1];

    return { error: syntaxError(ERR, b.line, b.raw, "the `" + b.kind + "` group has no `end`.", "close it with a line `end`.") };
  }

  if (participants.length === 0)
  {
    return { error: "The PlantUML sequence diagram has no participants or messages. Add messages such as `Alice -> Bob : Hello`." };
  }

  const messages = events.filter(function(e) { return e.type === "message"; }).length;

  return {
    model: { title: title, participants: participants, events: events, boxes: boxes },
    warnings: ignoredWarning(ignored).concat(warnings),
    stats: { nodes: participants.length, edges: messages, groups: boxes.length }
  };
}

// What is left of an arrow's head right behind it, more than PlantUML has
// (`->>>`, `-///`): no name starts with `>`, and one that starts with a slash
// has more than slashes (`A ->/api`)
const HEAD_LEFT = /^(?:>|[\\/]+(?=\s|\+\+|--|\*\*|!!|$))/;

/**
 * What follows the arrow of a message, as ARROW matches the line: its receiver
 * with the marks after it, as RECEIVER matches them (null: no receiver), and
 * the text after the `:`.
 */
function readReceiver(m)
{
  const rest = m[3].trim();
  const apart = /\s/.test(m[0].charAt(m[0].length - m[3].length - 1));
  // a colon in the quotes of the receiver's name starts no text
  const quoted = QUOTED_NAME.exec(rest);
  const colon = rest.indexOf(":", quoted != null ? quoted[0].length : 0);
  const name = (colon < 0 ? rest : rest.substring(0, colon)).trim();

  return { name: name, tail: !apart && HEAD_LEFT.test(name) ? null : RECEIVER.exec(name), text: colon < 0 ? "" : rest.substring(colon + 1) };
}

/**
 * Whether a message with this arrow goes somewhere: to a receiver, or to the
 * diagram's edge, which needs no name (`->]`, `-> ?`).
 */
function hasReceiver(arrow, receiver)
{
  return receiver.tail != null && (receiver.tail[1] !== "" || /[\])]$/.test(arrow) || /^[\[?]/.test(receiver.name));
}

/**
 * One message: the arrow's ends, line and color, the receiver's ++ -- ** !!
 * and the text after `:`.
 */
function readMessage(m, st, idOf)
{
  const arrow = m[2];
  let from = idOf(m[1]);

  // the receiver, then ++ (activate it), -- (deactivate the sender),
  // ** (create it), !! (destroy it), each with an optional color, or the
  // color alone (the color of the activation `autoactivate on` makes)
  const receiver = readReceiver(m);
  const { tail, text } = receiver;

  if (!hasReceiver(arrow, receiver))
  {
    if (tail != null && tail[1] === "" && from !== "")
    {
      return { error: syntaxError(ERR, st.line, st.text, "the message has no receiver after `" + arrow + "`.",
        "write it as `Alice -> Bob : text`, or `Alice ->] : text` for a message out of the diagram.") };
    }

    return { error: syntaxError(ERR, st.line, st.text, "this is not a message PlantUML reads.",
      "write messages as `Alice -> Bob : text` (the text after `:`).") };
  }

  let to = idOf(tail[1]);
  const marks = tail[2] || "";
  const bracket = /\[([^\]]*)\]/.exec(arrow);
  const plain = arrow.replace(/\[[^\]]*\]/, "");
  const startHead = /^[ox]?(<<|<|\\\\|\\|\/\/|\/)/.test(plain) || /^[ox]/.test(plain) && /-/.test(plain.charAt(1));
  const endHead = /(>>|>|\\\\|\\|\/\/|\/)[ox]?$/.test(plain) || /-[ox]$/.test(plain);
  let color = "";
  let bold = false;
  let dotted = /--|\.\./.test(plain);

  if (bracket != null)
  {
    bracket[1].split(/[,;]/).forEach(function(part)
    {
      const p = part.trim();

      if (/^#/.test(p))
      {
        color = colorOf(p) || color;
      }
      else if (/^(dashed|dotted)$/i.test(p))
      {
        dotted = true;
      }
      else if (/^bold$/i.test(p))
      {
        bold = true;
      }
    });
  }

  // `[->` and `->]`: from and to the edge of the diagram; `?` alike, while
  // one in quotes is a participant's name
  if (/^[[\]?]?$/.test(m[1].trim()) || from === "")
  {
    from = "[";
  }

  if (/^[[\]?]?$/.test(tail[1]) || to === "")
  {
    to = "]";
  }

  // the end the arrowhead is at
  function headOf(s)
  {
    if (/x/.test(s))
    {
      return "cross";
    }

    if (/o/.test(s))
    {
      return "circle";
    }

    if (/>>|<<|\\\\|\/\/|\\|\//.test(s))
    {
      return "open";
    }

    return "block";
  }

  const endPart = (/(>>|>|\\\\|\\|\/\/|\/)?[ox]?$/.exec(plain) || [""])[0];
  const startPart = (/^[ox]?(<<|<|\\\\|\\|\/\/|\/)?/.exec(plain) || [""])[0];
  let head = endHead ? headOf(endPart) : headOf(startPart);
  let both = false;
  let start = null;

  if (startHead && !endHead)
  {
    // A <- B: B sends to A
    const t = from;

    from = to === "]" ? "]" : to;
    to = t === "[" ? "[" : t;
  }
  else if (startHead && endHead)
  {
    // a head at each end, `<->`, or a circle or cross at the start, `[o->`,
    // `A x->o B`: the start's own, as the end's
    both = true;
    head = headOf(endPart);
    start = headOf(startPart);
  }

  return {
    from: from, to: to, label: label(text), dotted: dotted, head: head, both: both, start: start, color: color, bold: bold,
    activate: /\+\+/.test(marks), deactivate: /--/.test(marks), create: /\*\*/.test(marks), destroy: /!!/.test(marks),
    deactivateFirst: /^\s*--/.test(marks),
    marked: /\+\+|--|\*\*|!!/.test(marks), barColor: tail[2] == null || /#/.test(marks)
  };
}

// ─── Activity diagrams ──────────────────────────────────────────────────────

const START_STYLE = "ellipse;fillColor=#1B1F24;strokeColor=none;";
const STOP_STYLE = "ellipse;shape=endState;fillColor=#1B1F24;strokeColor=#1B1F24;";
const END_STYLE = "ellipse;shape=sumEllipse;perimeter=ellipsePerimeter;fillColor=#FFFFFF;strokeColor=#1B1F24;";
const BAR_STYLE = "rounded=0;fillColor=#1B1F24;strokeColor=none;";
const NOTE_STYLE = "shape=note;size=12;rounded=0;align=left;spacingLeft=6;";

/**
 * Parses a PlantUML activity diagram (the current syntax) into a flowchart
 * description: actions as steps, `if`, `while`, `repeat` and `switch` as
 * decisions, forks as bars, lanes (`|Lane|`) as lanes, partitions as frames.
 */
function parseActivity(lines, partial)
{
  const warnings = [];
  const ignored = new Set();
  const nodes = [];
  const edges = [];
  const groups = [];
  const groupIds = new Map();
  const stack = [];
  let title = "";
  let tails = [];
  let lane = "";
  let partitions = [];
  let pendingLabel = null;
  let pendingStyle = "";
  let count = 0;
  let lastNode = null;

  function groupOf()
  {
    return partitions.length > 0 ? partitions[partitions.length - 1] : lane;
  }

  function node(kind, text, style, size)
  {
    const id = kind === "step" ? "a" + (++count) : kind.charAt(0) + (++count);
    const n = { id: id, label: text, kind: kind === "bar" || kind === "note" ? "step" : kind, group: groupOf(), style: style || "" };

    if (size != null)
    {
      n.width = size.w;
      n.height = size.h;
    }

    nodes.push(n);

    // the edges into it: from every open end of the flow
    tails.forEach(function(t)
    {
      edges.push({ from: t.id, to: id, label: t.label || pendingLabel || "", style: t.style || pendingStyle });
    });

    pendingLabel = null;
    pendingStyle = "";
    tails = [{ id: id, label: "" }];
    lastNode = id;

    stack.forEach(function(f)
    {
      if (f.kind === "repeat" && f.first == null)
      {
        f.first = id;
      }
    });

    return id;
  }

  function open(kind, st)
  {
    for (let k = stack.length - 1; k >= 0; k--)
    {
      if (stack[k].kind === kind || (Array.isArray(kind) && kind.indexOf(stack[k].kind) >= 0))
      {
        return k === stack.length - 1 ? stack[k] : { inner: stack[stack.length - 1] };
      }
    }

    return null;
  }

  function unexpected(st, word, opener)
  {
    const f = open(opener, st);

    if (f != null && f.inner != null)
    {
      return { error: syntaxError(ERR, st.line, st.text, "`" + word + "` comes before the `" + closer(f.inner.kind) +
        "` of the `" + f.inner.kind + "` opened on line " + f.inner.line + ".", "close the inner `" + f.inner.kind +
        "` first.") };
    }

    return { error: syntaxError(ERR, st.line, st.text, "`" + word + "` has no `" + (Array.isArray(opener) ? opener[0] : opener) +
      "` before it.", "open it with `" + OPENERS[Array.isArray(opener) ? opener[0] : opener] + "`, or remove this line.") };
  }

  const size = { bar: null, dot: { w: 30, h: 30 } };

  for (let i = 0; i < lines.length; i++)
  {
    const st = lines[i];
    let s = st.text;
    let m;

    const skipped = skipSetting(lines, i, ignored);

    if (skipped >= 0)
    {
      i = skipped;
      continue;
    }

    if (/^title\b/i.test(s))
    {
      const t = readTitle(lines, i);

      title = t.title;
      i = t.end;
      continue;
    }

    // an action: [#color]:text; over one or more lines, ending in ; | < > / ] }
    if ((m = /^(#[^:]+)?:(.*)$/.exec(s)) != null)
    {
      // `:action; <<input>>`: the stereotype after the `;` picks a shape in
      // PlantUML and is no part of the text
      const bare = function(line) { return line.replace(/;\s*<<[^<>]*>>\s*$/, ";"); };
      const parts = [bare(m[2])];
      let j = i;

      while (!/[;|<>/\]}]\s*$/.test(parts[parts.length - 1]) && j + 1 < lines.length)
      {
        j++;
        parts.push(bare(lines[j].text));
      }

      if (!/[;|<>/\]}]\s*$/.test(parts[parts.length - 1]))
      {
        if (!partial)
        {
          return { error: syntaxError(ERR, st.line, s, "the action is not closed with `;`.", "end it with `;`, e.g. `:Check the order;`.") };
        }

        break;
      }

      i = j;

      const text = parts.join("\n").replace(/\s*[;|<>/\]}]\s*$/, "");
      const color = m[1] != null ? colorOf(m[1]) : null;

      node("step", label(text) || " ", color != null ? "fillColor=" + color + ";" : "");
      continue;
    }

    if (/^start$/i.test(s))
    {
      node("start", " ", START_STYLE, size.dot);
      continue;
    }

    if (/^(stop|end)$/i.test(s))
    {
      node("end", " ", /^stop$/i.test(s) ? STOP_STYLE : END_STYLE, size.dot);
      tails = [];
      continue;
    }

    if (/^(detach|kill)$/i.test(s))
    {
      if (/^kill$/i.test(s))
      {
        node("end", " ", END_STYLE, size.dot);
      }

      tails = [];
      continue;
    }

    // -> label; and -[#red,dashed]-> label;
    if ((m = /^-+(?:\[([^\]]*)\]-*)?>\s*(.*?);?\s*$/.exec(s)) != null)
    {
      let style = "";

      if (m[1] != null)
      {
        m[1].split(/[,;]/).forEach(function(part)
        {
          const p = part.trim();

          if (/^#/.test(p) && colorOf(p) != null)
          {
            style += "strokeColor=" + colorOf(p) + ";";
          }
          else if (/^(dashed|dotted)$/i.test(p))
          {
            style += "dashed=1;";
          }
          else if (/^bold$/i.test(p))
          {
            style += "strokeWidth=2;";
          }
          else if (/^hidden$/i.test(p))
          {
            style += "strokeColor=none;";
          }
        });
      }

      pendingLabel = label(m[2]) || null;
      pendingStyle = style;
      tails.forEach(function(t)
      {
        if (!t.label && pendingLabel != null)
        {
          t.label = pendingLabel;
        }

        t.style = style;
      });
      continue;
    }

    // if (cond) then (yes) / if (a) is (b) then / if (a) equals (b) then
    if ((m = /^if\s*\((.*?)\)\s*(?:(?:is|equals)\s*\((.*?)\)\s*)?(?:then\s*(?:\((.*?)\))?)?\s*$/i.exec(s)) != null)
    {
      const cond = label(m[1] + (m[2] != null ? " " + m[2] : ""));
      const d = node("decision", cond || "?", "");

      stack.push({ kind: "if", line: st.line, raw: s, decision: d, ends: [], hasElse: false });
      tails = [{ id: d, label: label(m[3] || "") }];
      continue;
    }

    if ((m = /^else\s*if\s*\((.*?)\)\s*(?:(?:is|equals)\s*\((.*?)\)\s*)?(?:then\s*(?:\((.*?)\))?)?\s*$/i.exec(s)) != null)
    {
      const f = open("if", st);

      if (f == null || f.inner != null)
      {
        return unexpected(st, "elseif", "if");
      }

      f.ends = f.ends.concat(tails);
      tails = [{ id: f.decision, label: "" }];

      const d = node("decision", label(m[1] + (m[2] != null ? " " + m[2] : "")) || "?", "");

      f.decision = d;
      tails = [{ id: d, label: label(m[3] || "") }];
      continue;
    }

    if ((m = /^else\b\s*(?:\((.*?)\))?\s*$/i.exec(s)) != null)
    {
      const f = open("if", st);

      if (f == null || f.inner != null)
      {
        return unexpected(st, "else", "if");
      }

      f.ends = f.ends.concat(tails);
      f.hasElse = true;
      tails = [{ id: f.decision, label: label(m[1] || "") }];
      continue;
    }

    if (/^end\s*if$/i.test(s))
    {
      const f = open("if", st);

      if (f == null || f.inner != null)
      {
        return unexpected(st, "endif", "if");
      }

      stack.pop();
      tails = f.ends.concat(tails);

      if (!f.hasElse)
      {
        tails.push({ id: f.decision, label: "" });
      }

      continue;
    }

    // switch (x) / case (a) / endswitch
    if ((m = /^switch\s*\((.*)\)\s*$/i.exec(s)) != null)
    {
      const d = node("decision", label(m[1]) || "?", "");

      stack.push({ kind: "switch", line: st.line, raw: s, decision: d, ends: [], started: false });
      tails = [];
      continue;
    }

    if ((m = /^case\s*\((.*)\)\s*$/i.exec(s)) != null)
    {
      const f = open("switch", st);

      if (f == null || f.inner != null)
      {
        return unexpected(st, "case", "switch");
      }

      if (f.started)
      {
        f.ends = f.ends.concat(tails);
      }

      f.started = true;
      tails = [{ id: f.decision, label: label(m[1]) }];
      continue;
    }

    if (/^end\s*switch$/i.test(s))
    {
      const f = open("switch", st);

      if (f == null || f.inner != null)
      {
        return unexpected(st, "endswitch", "switch");
      }

      stack.pop();
      tails = f.ends.concat(tails);
      continue;
    }

    // while (cond) is (yes) … endwhile (no)
    if ((m = /^while\s*\((.*?)\)\s*(?:(?:is|equals)\s*\((.*?)\))?\s*$/i.exec(s)) != null)
    {
      const d = node("decision", label(m[1]) || "?", "");

      stack.push({ kind: "while", line: st.line, raw: s, decision: d });
      tails = [{ id: d, label: label(m[2] || "") }];
      continue;
    }

    if ((m = /^end\s*while\b\s*(?:\((.*?)\))?\s*$/i.exec(s)) != null)
    {
      const f = open("while", st);

      if (f == null || f.inner != null)
      {
        return unexpected(st, "endwhile", "while");
      }

      stack.pop();
      tails.forEach(function(t)
      {
        edges.push({ from: t.id, to: f.decision, label: t.label || "", style: t.style || "" });
      });
      tails = [{ id: f.decision, label: label(m[1] || "") }];
      continue;
    }

    // repeat [:action;] … [backward :text;] repeat while (cond) is (yes) not (no)
    if ((m = /^repeat\s*(:.*)?$/i.exec(s)) != null && !/^repeat\s*while\b/i.test(s))
    {
      stack.push({ kind: "repeat", line: st.line, raw: s, first: null, backward: null });

      if (m[1] != null)
      {
        lines.splice(i + 1, 0, { text: m[1], line: st.line });
      }

      continue;
    }

    if ((m = /^backward\s*(:.*)$/i.exec(s)) != null)
    {
      const f = open("repeat", st);

      if (f == null || f.inner != null)
      {
        warnings.push("Line " + st.line + ": `backward` outside a `repeat` is left out.");
        continue;
      }

      f.backward = label(m[1].replace(/^:/, "").replace(/\s*;\s*$/, ""));
      continue;
    }

    if ((m = /^repeat\s*while\s*(?:\((.*?)\))?\s*(?:(?:is|equals)\s*\((.*?)\))?\s*(?:not\s*\((.*?)\))?\s*$/i.exec(s)) != null)
    {
      const f = open("repeat", st);

      if (f == null || f.inner != null)
      {
        return unexpected(st, "repeat while", "repeat");
      }

      stack.pop();

      const d = node("decision", label(m[1] || "") || "?", "");
      let back = d;

      if (f.backward != null)
      {
        const b = "a" + (++count);

        nodes.push({ id: b, label: f.backward || " ", kind: "step", group: groupOf(), style: "" });
        edges.push({ from: d, to: b, label: label(m[2] || ""), style: "" });
        back = b;
      }

      if (f.first != null)
      {
        edges.push({ from: back, to: f.first, label: back === d ? label(m[2] || "") : "", style: "" });
      }

      tails = [{ id: d, label: label(m[3] || "") }];
      continue;
    }

    // fork / fork again / end fork / end merge, split / split again / end split
    if (/^(fork|split)$/i.test(s))
    {
      const kind = s.toLowerCase();
      const f = { kind: kind, line: st.line, raw: s, ends: [], start: tails, bar: null };

      if (kind === "fork")
      {
        f.bar = node("bar", " ", BAR_STYLE, size.bar);
        f.start = tails;
      }

      stack.push(f);
      continue;
    }

    if ((m = /^(fork|split)\s+again$/i.exec(s)) != null)
    {
      const f = open(m[1].toLowerCase(), st);

      if (f == null || f.inner != null)
      {
        return unexpected(st, s, m[1].toLowerCase());
      }

      f.ends = f.ends.concat(tails);
      tails = f.start.slice();
      continue;
    }

    if ((m = /^end\s*(fork|split|merge)\b.*$/i.exec(s)) != null)
    {
      const f = open(["fork", "split"], st);

      if (f == null || f.inner != null)
      {
        return unexpected(st, s, m[1].toLowerCase() === "split" ? "split" : "fork");
      }

      stack.pop();
      tails = f.ends.concat(tails);

      if (f.kind === "fork" && tails.length > 0)
      {
        node("bar", " ", BAR_STYLE, size.bar);
      }

      if (/\{.*\}/.test(s))
      {
        ignored.add("join specifications");
      }

      continue;
    }

    // |Lane| or |#color|Lane|
    if ((m = /^\|(?:(#[^|]+)\|)?([^|]+)\|\s*$/.exec(s)) != null)
    {
      const name = m[2].trim();
      const id = "lane_" + name.replace(/\W+/g, "_");

      if (!groupIds.has(id))
      {
        groupIds.set(id, true);
        groups.push({ id: id, label: label(name), kind: "lane", parent: "",
          style: (m[1] != null && colorOf(m[1]) != null) ? "swimlaneFillColor=" + colorOf(m[1]) + ";" : "" });
      }

      lane = id;
      continue;
    }

    // partition Name { … }, also package, rectangle, card, group; a color
    // after the name may be a gradient of two (`#white/#lightblue`)
    if ((m = /^(partition|package|rectangle|card|group)\s+(?:(#\S+)\s+)?(".*?"|[^{]+?)\s*(?:(#[^\s#{]+(?:[-/\\|]#[^\s#{]+)?)\s*)?(?:\{\s*)?$/i.exec(s)) != null)
    {
      const id = "group_" + (groups.length + 1);
      const color = colorOf(m[2] || m[4] || "");

      groups.push({ id: id, label: label(unquote(m[3])), kind: "subgraph", parent: groupOf(),
        style: color != null ? "fillColor=" + color + ";" : "" });
      partitions.push(id);

      if (!/\{\s*$/.test(s))
      {
        // `partition Name` alone ends at `end partition` or `}`
      }

      continue;
    }

    if (/^\}$/.test(s) || /^end\s*(partition|package|rectangle|card|group)$/i.test(s))
    {
      if (partitions.length === 0)
      {
        return { error: syntaxError(ERR, st.line, s, "`" + s + "` closes no partition.",
          "remove it, or open a partition with `partition Name {` before it.") };
      }

      partitions.pop();
      continue;
    }

    // note left: text / note right … end note / floating note
    if ((m = /^(floating\s+)?note\s+(?:(left|right|top|bottom)\s*)?(?:(#\S+)\s*)?(?::(.*))?$/i.exec(s)) != null)
    {
      let text = m[4];

      if (text == null)
      {
        const parts = [];
        let j = i + 1;

        while (j < lines.length && !/^end\s*note$/i.test(lines[j].text))
        {
          parts.push(lines[j].text);
          j++;
        }

        if (j >= lines.length && !partial)
        {
          return { error: syntaxError(ERR, st.line, s, "the note has no `end note`.",
            "close it with a line `end note`, or write it on one line: `note right: text`.") };
        }

        text = parts.join("\n");
        i = j;
      }

      if (lastNode != null)
      {
        const id = "n" + (++count);
        const color = colorOf(m[3] || "");

        nodes.push({ id: id, label: label(text) || " ", kind: "step", group: groupOf(),
          style: NOTE_STYLE + "fillColor=" + (color || "#FFF9DB") + ";strokeColor=#E9D58A;" });
        edges.push({ from: lastNode, to: id, label: "", style: "dashed=1;endArrow=none;" });
      }

      continue;
    }

    if (/^(break|goto\b|label\b)/i.test(s))
    {
      ignored.add("`" + s.split(/\s/)[0].toLowerCase() + "`");
      continue;
    }

    warnings.push("Line " + st.line + " (`" + s.substring(0, 60) + "`) is not a statement this conversion reads and is left out.");
  }

  if (stack.length > 0 && !partial)
  {
    const f = stack[stack.length - 1];

    return { error: syntaxError(ERR, f.line, f.raw, "the `" + f.kind + "` has no `" + closer(f.kind) + "`.",
      "close it with a line `" + closer(f.kind) + "`.") };
  }

  if (nodes.length === 0)
  {
    return { error: "The PlantUML activity diagram has no actions. Add actions such as `:Check the order;` between `start` and `stop`." };
  }

  // the bars across the flow, as wide as a step
  nodes.forEach(function(n)
  {
    if (n.style === BAR_STYLE)
    {
      n.width = 120;
      n.height = 8;
    }
  });

  const spec =
  {
    type: "flowchart",
    title: title,
    direction: "vertical",
    groups: groups,
    nodes: nodes,
    edges: edges
  };

  return {
    spec: spec,
    warnings: ignoredWarning(ignored).concat(warnings),
    stats: { nodes: nodes.length, edges: edges.length, groups: groups.length }
  };
}

const OPENERS = { if: "if (condition) then (yes)", switch: "switch (value)", while: "while (condition)", repeat: "repeat",
  fork: "fork", split: "split" };

function closer(kind)
{
  return { if: "endif", switch: "endswitch", while: "endwhile", repeat: "repeat while (condition)", fork: "end fork",
    split: "end split" }[kind] || "end";
}
