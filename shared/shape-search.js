// ── Shape search ─────────────────────────────────────────────────────────────
//
// Shared shape-search algorithm: Soundex phonetic matching, compound-token
// splitting, and scored AND/OR ranking over the flat shape index produced by
// shape-search/generate-index.js.
//
// Single source of truth for the `search_shapes` tool in both the MCP App
// server (mcp-app-server) and the MCP Tool server (mcp-tool-server). The tool
// server copies this file into src/ via its `copy-shared` build step; the app
// server imports it directly.

/**
 * Soundex phonetic encoding — matches the implementation in draw.io's Editor.js.
 * Returns a 4-character code (letter + 3 digits).
 */
function soundex(name)
{
  if (name == null || name.length === 0)
  {
    return "";
  }

  var s = [];
  var si = 1;
  var mappings = "01230120022455012603010202";

  s[0] = name[0].toUpperCase();

  for (var i = 1, l = name.length; i < l; i++)
  {
    var c = name[i].toUpperCase().charCodeAt(0) - 65;

    if (c >= 0 && c <= 25)
    {
      if (mappings[c] !== "0")
      {
        if (mappings[c] !== s[si - 1])
        {
          s[si] = mappings[c];
          si++;
        }

        if (si > 3)
        {
          break;
        }
      }
    }
  }

  while (si <= 3)
  {
    s[si] = "0";
    si++;
  }

  return s.join("");
}

/**
 * Build a tag-to-entries lookup from the flat shape index array.
 * Each tag (and its Soundex equivalent) maps to a Set of indices.
 *
 * @param {Array} shapeIndex - Array of {style, w, h, title, tags, type}.
 * @returns {Object} tagMap - { tag: Set<number> }
 */
export function buildTagMap(shapeIndex)
{
  // Maps without a prototype here and below: a tag such as "constructor"
  // is a word like any other, not a property every object has.
  var tagMap = Object.create(null);

  for (var i = 0; i < shapeIndex.length; i++)
  {
    var rawTags = shapeIndex[i].tags;

    if (!rawTags)
    {
      continue;
    }

    var tokens = rawTags.toLowerCase().replace(/[\/,()]/g, " ").split(" ");
    var seen = Object.create(null);

    for (var j = 0; j < tokens.length; j++)
    {
      var token = tokens[j];

      if (token.length < 2 || seen[token])
      {
        continue;
      }

      seen[token] = true;

      if (!tagMap[token])
      {
        tagMap[token] = new Set();
      }

      tagMap[token].add(i);

      // Also index by Soundex
      var sx = soundex(token.replace(/\.*\d*$/, ""));

      if (sx && sx !== token && !seen[sx])
      {
        seen[sx] = true;

        if (!tagMap[sx])
        {
          tagMap[sx] = new Set();
        }

        tagMap[sx].add(i);
      }
    }
  }

  return tagMap;
}

// Base URL for resolving relative image paths in built-in shape styles
// (e.g. image=img/lib/... or image=/img/clipart/... in the clip art and
// Active Directory libraries). Those paths only resolve inside the draw.io
// editor's own origin — MCP consumers render elsewhere (inline viewer
// iframe, exported files), so they are rewritten to absolute URLs at
// search time.
var IMAGE_BASE_URL = "https://app.diagrams.net/";

/**
 * Rewrite a relative image= style value to an absolute app.diagrams.net
 * URL. Absolute (http/https) and data: URI values are left untouched.
 */
function toAbsoluteImageUrl(style)
{
  if (typeof style !== "string")
  {
    return style;
  }

  return style.replace(/(^|;)image=(?!https?:|data:)\/?/g, "$1image=" + IMAGE_BASE_URL);
}

/**
 * Split a token at its lowercase-to-uppercase steps, in its original case.
 * e.g. "discInst" → ["disc", "Inst"], "awsS3" → ["aws", "S3"]
 *
 * @param {string} token - A single query token in its original case.
 * @returns {Array<string>} The camelCase words, also those of one letter;
 *   isCamelWord says which are long enough to be searched for.
 */
function splitCamelCase(token)
{
  return token.replace(/([a-z])([A-Z])/g, "$1 $2").split(" ");
}

/**
 * Split a word on letter-digit boundaries.
 * e.g. "pid2misc" → ["pid", "misc"], "pid2inst" → ["pid", "inst"],
 *      "hello" → ["hello"], "s3" → []
 *
 * @param {string} token - A single word of a query.
 * @returns {Array<string>} Sub-tokens (lowercased, length >= 2 only).
 */
function splitCompoundToken(token)
{
  // Split on: digit-to-letter, letter-to-digit
  var parts = token.replace(/([a-zA-Z])(\d)/g, "$1 $2")
                   .replace(/(\d)([a-zA-Z])/g, "$1 $2")
                   .toLowerCase()
                   .split(/\s+/);

  return parts.filter(function(p) { return p.length >= 2; });
}

/**
 * Collect all shape indices that match a single term (exact + Soundex).
 * Returns an object with separate exact and phonetic sets.
 *
 * @param {Object} tagMap - Pre-built tag→indices map.
 * @param {string} term - A single search term (lowercase).
 * @returns {{ exact: Set<number>, phonetic: Set<number> }}
 */
function matchTerm(tagMap, term)
{
  var exact = new Set();
  var phonetic = new Set();

  var exactHits = tagMap[term];

  if (exactHits)
  {
    exactHits.forEach(function(idx) { exact.add(idx); });
  }

  var sx = soundex(term.replace(/\.*\d*$/, ""));

  if (sx && sx !== term)
  {
    var phoneticHits = tagMap[sx];

    if (phoneticHits)
    {
      phoneticHits.forEach(function(idx)
      {
        if (!exact.has(idx))
        {
          phonetic.add(idx);
        }
      });
    }
  }

  return { exact: exact, phonetic: phonetic };
}

// The least number of characters each word of a camelCase word has for
// the word to be split into them
var MIN_CAMEL_WORD = 3;

// Added to the score of a shape that matches a camelCase word as a whole,
// too small to outweigh a term
var WHOLE_WORD_BONUS = 0.001;

/**
 * The search terms of one lowercase word: its parts between digits, or
 * the word itself where that leaves nothing, as for "s3".
 *
 * @param {string} word - A lowercase word of a query.
 * @returns {Array<string>} Its search terms, none for a single character.
 */
function termsOfWord(word)
{
  var subTokens = splitCompoundToken(word);

  // If splitting produced nothing useful, keep the original if long enough
  if (subTokens.length === 0 && word.length >= 2)
  {
    subTokens = [word];
  }

  return subTokens;
}

/**
 * The shapes that match every one of the given terms, each with its score:
 * the mean over the terms of 1.0 for an exact and 0.5 for a Soundex-only
 * match, so 1.0 where all terms match exactly.
 *
 * @param {Object} tagMap - Pre-built tag→indices map.
 * @param {Array<string>} terms - Lowercase search terms.
 * @returns {Map<number, number>|null} Shape index → score; null without terms.
 */
function allOf(tagMap, terms)
{
  if (terms.length === 0)
  {
    return null;
  }

  var sums = null;

  for (var i = 0; i < terms.length; i++)
  {
    var match = matchTerm(tagMap, terms[i]);
    var next = new Map();

    match.exact.forEach(function(idx)
    {
      if (sums === null || sums.has(idx))
      {
        next.set(idx, (sums === null ? 0 : sums.get(idx)) + 1.0);
      }
    });

    match.phonetic.forEach(function(idx)
    {
      if (sums === null || sums.has(idx))
      {
        next.set(idx, (sums === null ? 0 : sums.get(idx)) + 0.5);
      }
    });

    sums = next;

    if (sums.size === 0)
    {
      break;
    }
  }

  if (terms.length > 1)
  {
    sums.forEach(function(sum, idx)
    {
      sums.set(idx, sum / terms.length);
    });
  }

  return sums;
}

/**
 * The shapes that match at least one of the given terms, each with the
 * score allOf gives, a term that doesn't match counting 0.
 *
 * @param {Object} tagMap - Pre-built tag→indices map.
 * @param {Array<string>} terms - Lowercase search terms.
 * @returns {Map<number, number>} Shape index → score.
 */
function someOf(tagMap, terms)
{
  var sums = new Map();

  for (var i = 0; i < terms.length; i++)
  {
    var match = matchTerm(tagMap, terms[i]);

    match.exact.forEach(function(idx)
    {
      sums.set(idx, (sums.get(idx) || 0) + 1.0 / terms.length);
    });

    match.phonetic.forEach(function(idx)
    {
      sums.set(idx, (sums.get(idx) || 0) + 0.5 / terms.length);
    });
  }

  return sums;
}

/**
 * Whether a word of a camelCase word is long enough to be searched for by
 * itself: three characters or more, or a letter with a digit, as "S3".
 */
function isCamelWord(word)
{
  return word.length >= MIN_CAMEL_WORD || (word.length === 2 && /\d/.test(word));
}

/**
 * The shapes of either of two results of allOf, each with the higher of
 * its two scores.
 */
function eitherOf(a, b)
{
  if (a === null || b === null)
  {
    return a || b;
  }

  b.forEach(function(score, idx)
  {
    if (!a.has(idx) || a.get(idx) < score)
    {
      a.set(idx, score);
    }
  });

  return a;
}

/**
 * Search the shape index with scored ranking and graceful fallback.
 *
 * Algorithm:
 * 1. Normalize query terms (split at digit boundaries; a camelCase word
 *    whose words all have three characters or more also counts as matched
 *    by a shape that matches all of those words)
 * 2. Try strict AND across all terms
 * 3. If AND produces results → score and rank them
 * 4. If AND produces nothing → fall back to scored OR (best partial matches)
 *
 * Scoring counts distinct query terms matched (primary) with a small
 * bonus for exact over Soundex matches (tiebreaker).
 * Score per term: +1.0 for exact tag match, +0.5 for Soundex-only match.
 *
 * The returned `strong` flag reports whether the best match exact-matched
 * every query term — the signal that local stencil coverage for this query
 * is genuine rather than Soundex or OR-fallback noise (e.g. patch panels
 * matching only the "panel" in "solar panel").
 *
 * @param {Array} shapeIndex - The flat shape array.
 * @param {Object} tagMap - Pre-built tag→indices map from buildTagMap().
 * @param {string} query - Space-separated search terms.
 * @param {number} limit - Maximum results to return.
 * @returns {{results: Array, strong: boolean}} Matching shapes
 *   [{style, w, h, title}] plus the match-quality flag.
 */
export function searchShapesWithMeta(shapeIndex, tagMap, query, limit)
{
  // A query that is no string (a number, a list, an object) finds nothing:
  // it has no words to split.
  if (!query || typeof query !== "string" || !shapeIndex || shapeIndex.length === 0)
  {
    return { results: [], strong: false };
  }

  // Normalize: split compound tokens like "pid2misc" → ["pid", "misc"]
  var rawTerms = query.split(/\s+/).filter(function(t) { return t.length > 0; });
  var units = [];
  var seen = Object.create(null);
  var seenWords = Object.create(null);

  for (var i = 0; i < rawTerms.length; i++)
  {
    var term = rawTerms[i].toLowerCase();
    var whole = termsOfWord(term);

    // The camelCase split needs the original case. A word is split only
    // where each of its words has three characters or more: "loadBalancer",
    // but not "iCloud" or "planB", whose short word would be too short to
    // search for, so that the rest would count as the whole name. A letter
    // with a digit, as the "S3" of "awsS3", is a name and long enough.
    var words = splitCamelCase(rawTerms[i]);

    if (words.length > 1 && words.every(isCamelWord))
    {
      // The word as a whole stays a search term beside its words: a shape
      // matches with the whole word, as in lower case, or with all its words
      if (!seenWords[term])
      {
        seenWords[term] = true;

        var split = [];
        var seenSplit = Object.create(null);

        for (var w = 0; w < words.length; w++)
        {
          var subTokens = termsOfWord(words[w].toLowerCase());

          for (var j = 0; j < subTokens.length; j++)
          {
            if (!seenSplit[subTokens[j]])
            {
              seenSplit[subTokens[j]] = true;
              split.push(subTokens[j]);
            }
          }
        }

        var asWritten = allOf(tagMap, whole);

        // A shape that has the word as it is written comes before one that
        // has its words
        if (asWritten != null)
        {
          asWritten.forEach(function(score, idx)
          {
            asWritten.set(idx, score + WHOLE_WORD_BONUS);
          });
        }

        var unit = eitherOf(asWritten, allOf(tagMap, split));

        if (unit != null)
        {
          // Where no shape matches the whole query, one that matches some
          // of the words counts for those, as for a query with spaces
          unit.some = someOf(tagMap, split);
          units.push(unit);
        }
      }

      continue;
    }

    for (var j = 0; j < whole.length; j++)
    {
      if (!seen[whole[j]])
      {
        seen[whole[j]] = true;
        units.push(allOf(tagMap, [whole[j]]));
      }
    }
  }

  if (units.length === 0)
  {
    return { results: [], strong: false };
  }

  // Try strict AND first: the shapes that every term or camelCase word matches
  var andSet = null;

  for (var i = 0; i < units.length; i++)
  {
    if (andSet === null)
    {
      andSet = new Set(units[i].keys());
    }
    else
    {
      var intersection = new Set();

      andSet.forEach(function(idx)
      {
        if (units[i].has(idx))
        {
          intersection.add(idx);
        }
      });

      andSet = intersection;
    }

    if (andSet.size === 0)
    {
      break;
    }
  }

  // Score all candidates — either AND results or OR fallback
  // Per term: +1.0 for exact match, +0.5 for Soundex-only match
  // Each shape can only score once per term (exact wins over Soundex)
  var scores = {};
  var andMatched = andSet != null && andSet.size > 0;

  for (var i = 0; i < units.length; i++)
  {
    var unit = units[i];

    if (!andMatched && unit.some != null)
    {
      unit = eitherOf(unit.some, unit);
    }

    unit.forEach(function(score, idx)
    {
      // AND succeeded: score only the AND results. AND failed: fall back
      // to OR — score every shape that matches any term
      if (!andMatched || andSet.has(idx))
      {
        scores[idx] = (scores[idx] || 0) + score;
      }
    });
  }

  // Sort by score descending, then by title alphabetically
  var candidates = Object.keys(scores).map(function(idx)
  {
    return { idx: parseInt(idx, 10), score: scores[idx] };
  });

  candidates.sort(function(a, b)
  {
    if (b.score !== a.score)
    {
      return b.score - a.score;
    }

    var titleA = shapeIndex[a.idx].title || "";
    var titleB = shapeIndex[b.idx].title || "";

    return titleA.localeCompare(titleB);
  });

  // Convert to result objects
  var results = [];

  for (var i = 0; i < candidates.length && results.length < limit; i++)
  {
    var shape = shapeIndex[candidates[i].idx];

    results.push({
      style: toAbsoluteImageUrl(shape.style),
      w: shape.w,
      h: shape.h,
      title: shape.title
    });
  }

  return {
    results: results,
    strong: candidates.length > 0 && candidates[0].score >= units.length
  };
}

/**
 * Search the shape index, returning only the result array.
 * See searchShapesWithMeta for the algorithm.
 *
 * @param {Array} shapeIndex - The flat shape array.
 * @param {Object} tagMap - Pre-built tag→indices map from buildTagMap().
 * @param {string} query - Space-separated search terms.
 * @param {number} limit - Maximum results to return.
 * @returns {Array} Matching shapes: [{style, w, h, title}].
 */
export function searchShapes(shapeIndex, tagMap, query, limit)
{
  return searchShapesWithMeta(shapeIndex, tagMap, query, limit).results;
}
