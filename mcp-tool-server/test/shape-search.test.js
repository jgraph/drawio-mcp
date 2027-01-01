import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildTagMap,
  searchShapes,
  searchShapesWithMeta,
} from "../../shared/shape-search.js";

const SHAPE_INDEX =
[
  { style: "image;html=1;image=img/lib/clip_art/general/Battery_100_128x128.png", w: 128, h: 128, title: "Battery 100", tags: "battery charge power clip art" },
  { style: "image;html=1;image=/img/clipart/Gear_128x128.png", w: 128, h: 128, title: "Gear", tags: "gear settings clip art" },
  { style: "shape=image;imageAspect=0;image=https://example.com/abs.png", w: 40, h: 40, title: "Absolute", tags: "absolute remote" },
  { style: "shape=image;image=data:image/png,iVBORw0KGgo=", w: 40, h: 40, title: "Data URI", tags: "embedded inline" },
  { style: "rounded=1;whiteSpace=wrap;html=1;", w: 120, h: 60, title: "Box", tags: "box rectangle" },
];
const TAG_MAP = buildTagMap(SHAPE_INDEX);

function styleOf(query)
{
  const results = searchShapes(SHAPE_INDEX, TAG_MAP, query, 5);

  assert.equal(results.length, 1, "expected exactly one result for " + query);

  return results[0].style;
}

test("relative image paths are rewritten to absolute app.diagrams.net URLs", function ()
{
  assert.equal(styleOf("battery"),
    "image;html=1;image=https://app.diagrams.net/img/lib/clip_art/general/Battery_100_128x128.png");
  assert.equal(styleOf("gear"),
    "image;html=1;image=https://app.diagrams.net/img/clipart/Gear_128x128.png");
});

test("absolute, data URI, and non-image styles are left untouched", function ()
{
  assert.equal(styleOf("absolute"), "shape=image;imageAspect=0;image=https://example.com/abs.png");
  assert.equal(styleOf("embedded"), "shape=image;image=data:image/png,iVBORw0KGgo=");
  assert.equal(styleOf("box"), "rounded=1;whiteSpace=wrap;html=1;");
});

test("strong flag reflects exact full-term coverage", function ()
{
  // Every term exact-matched by the best result
  assert.equal(searchShapesWithMeta(SHAPE_INDEX, TAG_MAP, "clip art", 5).strong, true);

  // "panel" hits nothing, "battery" is exact — OR fallback, not strong
  assert.equal(searchShapesWithMeta(SHAPE_INDEX, TAG_MAP, "solar battery", 5).strong, false);

  // Soundex-only match ("botery" ~ "battery") is not strong
  assert.equal(searchShapesWithMeta(SHAPE_INDEX, TAG_MAP, "botery", 5).strong, false);

  // No match at all
  assert.equal(searchShapesWithMeta(SHAPE_INDEX, TAG_MAP, "zzzz", 5).strong, false);
});

test("a camelCase word is split, unless it is a tag itself", function ()
{
  const index =
  [
    { style: "rounded=1;", w: 1, h: 1, title: "Load Balancer", tags: "load balancer" },
    { style: "rounded=0;", w: 1, h: 1, title: "Discrete Instrument", tags: "discinst" },
  ];
  const tagMap = buildTagMap(index);

  function titles(query)
  {
    return searchShapes(index, tagMap, query, 5).map(function(shape)
    {
      return shape.title;
    });
  }

  assert.deepEqual(titles("loadBalancer"), ["Load Balancer"]);
  assert.deepEqual(titles("discInst"), ["Discrete Instrument"]);
});

// Unusual and malicious queries for the camelCase split (takes over #250).
const CAMEL_INDEX =
[
  { style: "a=1;", w: 1, h: 1, title: "Load Balancer", tags: "load balancer" },
  { style: "a=2;", w: 1, h: 1, title: "Application Load Balancer", tags: "application load balancer" },
  { style: "a=3;", w: 1, h: 1, title: "Discrete Instrument", tags: "discinst" },
  { style: "a=4;", w: 1, h: 1, title: "Constructor", tags: "constructor" },
  { style: "a=5;", w: 1, h: 1, title: "Prototype", tags: "__proto__" },
  { style: "a=6;", w: 1, h: 1, title: "Own Property", tags: "has own property" },
  { style: "a=7;", w: 1, h: 1, title: "Misc", tags: "pid misc" },
  { style: "a=8;", w: 1, h: 1, title: "Strasse", tags: "straße bahn" },
];
const CAMEL_TAG_MAP = buildTagMap(CAMEL_INDEX);

function camelTitles(query)
{
  return searchShapes(CAMEL_INDEX, CAMEL_TAG_MAP, query, 10).map(function(shape)
  {
    return shape.title;
  });
}

test("a camelCase query finds what its spaced form finds", function ()
{
  assert.deepEqual(camelTitles("loadBalancer"), camelTitles("load balancer"));
  assert.deepEqual(camelTitles("applicationLoadBalancer"), ["Application Load Balancer"]);
  assert.deepEqual(camelTitles("applicationLoadBalancer"), camelTitles("application load balancer"));

  // Several words, each with its own capitals, and white space of any kind
  assert.deepEqual(camelTitles(" \tloadBalancer\n applicationLoadBalancer "), ["Application Load Balancer"]);
  assert.equal(searchShapesWithMeta(CAMEL_INDEX, CAMEL_TAG_MAP, "loadBalancer", 10).strong, true);
});

test("a word with a single letter before or after its capitals is not searched as the rest of it", function ()
{
  const index = CAMEL_INDEX.concat([{ style: "a=9;", w: 1, h: 1, title: "Cloud", tags: "cloud commerce plan" }]);
  const tagMap = buildTagMap(index);
  const brands = ["iCloud", "eCommerce", "planB", "myECloud iCloud"];

  for (var i = 0; i < brands.length; i++)
  {
    // As in lower case: no exact match, so the icon service is asked as well
    assert.equal(searchShapesWithMeta(index, tagMap, brands[i], 10).strong, false, brands[i]);
  }

  assert.deepEqual(searchShapesWithMeta(index, tagMap, "iCloud", 10),
    searchShapesWithMeta(index, tagMap, "icloud", 10));
  assert.equal(searchShapesWithMeta(index, tagMap, "cloud", 10).strong, true);

  // A tag with such a letter is still found, and so is the word beside one
  assert.deepEqual(camelTitles("iCloud loadBalancer"), camelTitles("icloud load balancer"));
});

test("a letter with a digit after a capital step, as in awsS3, is searched for and not dropped", function ()
{
  const index = CAMEL_INDEX.concat([{ style: "a=9;", w: 1, h: 1, title: "Generic", tags: "aws amazon azure plan" }]);
  const tagMap = buildTagMap(index);
  const names = { awsS3: "aws s3", AmazonS3: "amazon s3", planB2: "plan b2", azureB2C: "azure b2c", loadBalancerV2: "load balancer v2" };

  for (const name in names)
  {
    // No shape has the letter and digit: no full match, so the icon service is asked as well
    assert.equal(searchShapesWithMeta(index, tagMap, name, 10).strong, false, name);
    assert.deepEqual(searchShapesWithMeta(index, tagMap, name, 10),
      searchShapesWithMeta(index, tagMap, names[name], 10), name);
  }

  // A shape that has them is the match
  const withS3 = index.concat([{ style: "a=10;", w: 1, h: 1, title: "S3", tags: "aws amazon s3" }]);
  const found = searchShapesWithMeta(withS3, buildTagMap(withS3), "awsS3", 10);

  assert.equal(found.strong, true);
  assert.equal(found.results[0].title, "S3");
});

test("queries without a lowercase-to-uppercase step find what they found before", function ()
{
  assert.deepEqual(camelTitles("LOAD BALANCER"), camelTitles("load balancer"));
  assert.deepEqual(camelTitles("Load Balancer"), camelTitles("load balancer"));
  assert.deepEqual(camelTitles("pid2misc"), ["Misc"]);
  assert.deepEqual(camelTitles("PID2MISC"), ["Misc"]);

  // A tag in any case is the tag, not its parts
  assert.deepEqual(camelTitles("DiscInst"), ["Discrete Instrument"]);
  assert.deepEqual(camelTitles("DISCINST"), ["Discrete Instrument"]);
  assert.deepEqual(camelTitles("discinst"), ["Discrete Instrument"]);
});

test("words that are properties of every object are split and found like any other", function ()
{
  assert.deepEqual(camelTitles("constructor"), ["Constructor"]);
  assert.deepEqual(camelTitles("Constructor"), ["Constructor"]);
  assert.deepEqual(camelTitles("__proto__"), ["Prototype"]);
  assert.deepEqual(camelTitles("hasOwnProperty"), ["Own Property"]);
  assert.deepEqual(camelTitles("toString"), []);
  assert.deepEqual(camelTitles("valueOf"), []);
  assert.equal(Object.prototype.loadBalancer, undefined);
});

test("letters outside ASCII and control characters in a query do not throw", function ()
{
  assert.deepEqual(camelTitles("straßeBahn"), ["Strasse"]);

  var odd = ["İstanbulBridge", "ǅungla", "loadBalancer\u0000", "\ud83d", "\ud83d\ude00Load", "a\u200bB",
    "<script>alert(1)</script>", "javascript:loadBalancer", "$1 $2 $&", "(?=x)[", "\\", "ªB"];

  for (var i = 0; i < odd.length; i++)
  {
    assert.ok(Array.isArray(camelTitles(odd[i])), "no list for " + JSON.stringify(odd[i]));
  }

  // Nothing of the query reaches a result
  assert.deepEqual(camelTitles("<script>alert(1)</script>"), []);
});

test("a query that is no string finds nothing instead of throwing", function ()
{
  var wrong = [5, 0, true, null, undefined, {}, [], ["loadBalancer"], { toLowerCase: 1, split: 1 },
    function() {}, Symbol("loadBalancer"), new String("loadBalancer")];

  for (var i = 0; i < wrong.length; i++)
  {
    assert.deepEqual(searchShapesWithMeta(CAMEL_INDEX, CAMEL_TAG_MAP, wrong[i], 10),
      { results: [], strong: false });
    assert.deepEqual(searchShapes(CAMEL_INDEX, CAMEL_TAG_MAP, wrong[i], 10), []);
  }
});

test("a very long camelCase query stays within seconds", function ()
{
  // 200,000 humps of one word, and 50,000 different ones
  var same = new Array(200001).join("aB");
  var different = "";

  for (var i = 0; i < 50000; i++)
  {
    different += "Word" + i.toString(36).replace(/\d/g, "x");
  }

  var start = Date.now();

  assert.ok(Array.isArray(camelTitles(same)));
  assert.ok(Array.isArray(camelTitles(different)));
  assert.ok(Array.isArray(camelTitles(same + " " + different + " loadBalancer")));
  assert.ok(Date.now() - start < 5000, "took " + (Date.now() - start) + " ms");
});

test("a camelCase word is split only where each of its words has three characters or more", function ()
{
  const index = CAMEL_INDEX.concat([
    { style: "a=9;", w: 1, h: 1, title: "Cloud", tags: "cloud" },
    { style: "a=10;", w: 1, h: 1, title: "Dev and Ops", tags: "dev ops" },
    { style: "a=11;", w: 1, h: 1, title: "Valve", tags: "la te fi wi mc afee to string" },
  ]);
  const tagMap = buildTagMap(index);

  // Not split: as in lower case, whatever their parts would match
  const whole = ["iCloud", "eCloud", "LaTeX", "WiFi", "McAfee", "toString", "aB", "aBc", "abCd", "AbcDe"];

  for (var i = 0; i < whole.length; i++)
  {
    assert.deepEqual(searchShapesWithMeta(index, tagMap, whole[i], 10),
      searchShapesWithMeta(index, tagMap, whole[i].toLowerCase(), 10), whole[i]);
  }

  // Split: three and three characters
  assert.deepEqual(searchShapes(index, tagMap, "DevOps", 10).map(function(shape) { return shape.title; }),
    ["Dev and Ops"]);
  assert.equal(searchShapesWithMeta(index, tagMap, "DevOps", 10).strong, true);
});

test("the whole camelCase word stays a search term beside its words", function ()
{
  const index =
  [
    { style: "a=1;", w: 1, h: 1, title: "Data Lake Store", tags: "data lake store" },
    { style: "a=2;", w: 1, h: 1, title: "Datastore", tags: "datastore" },
    { style: "a=3;", w: 1, h: 1, title: "Data", tags: "data" },
    { style: "a=4;", w: 1, h: 1, title: "A Datastor", tags: "datastor" },
  ];
  const tagMap = buildTagMap(index);

  function titles(query)
  {
    return searchShapes(index, tagMap, query, 10).map(function(shape)
    {
      return shape.title;
    });
  }

  // The word as written first, then the shape with its words, then the one
  // that only sounds like the word; none with one of the words alone
  assert.deepEqual(titles("dataStore"), ["Datastore", "Data Lake Store", "A Datastor"]);
  assert.equal(searchShapesWithMeta(index, tagMap, "dataStore", 10).strong, true);

  // Everything the lowercase word finds, the camelCase word finds
  assert.deepEqual(titles("datastore"), ["Datastore", "A Datastor"]);

  // With no shape for the whole query, the words count as for a query with spaces
  assert.deepEqual(titles("dataStore zzzz"), ["Datastore", "Data Lake Store", "A Datastor", "Data"]);
  assert.equal(searchShapesWithMeta(index, tagMap, "dataStore zzzz", 10).strong, false);

  // The same word twice, in any case, counts once
  assert.deepEqual(searchShapesWithMeta(index, tagMap, "dataStore DataStore dataStore", 10),
    searchShapesWithMeta(index, tagMap, "dataStore", 10));
});

test("a camelCase query finds at least what it finds in lower case, on generated indexes", function ()
{
  // A seeded generator, so that a failure can be run again
  var seed = 20270101;

  function random(n)
  {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;

    return seed % n;
  }

  const syllables = ["load", "bal", "ancer", "data", "store", "git", "lab", "hub", "s3", "aws", "i", "x", "cloud",
    "my", "sql", "b2c", "ops", "dev", "la", "tex", "constructor", "__proto__", "2", "net"];

  function word(camel)
  {
    var result = "";

    for (var i = 0, n = 1 + random(3); i < n; i++)
    {
      var part = syllables[random(syllables.length)];

      result += (camel && i > 0) ? part.charAt(0).toUpperCase() + part.substring(1) : part;
    }

    return result;
  }

  for (var run = 0; run < 300; run++)
  {
    var index = [];

    for (var i = 0; i < 30; i++)
    {
      index.push({ style: "a=" + i + ";", w: 1, h: 1, title: "Shape " + i,
        tags: word(false) + " " + word(false) + " " + syllables[random(syllables.length)] });
    }

    var tagMap = buildTagMap(index);
    var query = word(true);
    var camel = searchShapesWithMeta(index, tagMap, query, 100);
    var lower = searchShapesWithMeta(index, tagMap, query.toLowerCase(), 100);
    var found = camel.results.map(function(shape) { return shape.title; });

    for (var i = 0; i < lower.results.length; i++)
    {
      assert.ok(found.indexOf(lower.results[i].title) >= 0,
        query + " misses " + lower.results[i].title + " of " + JSON.stringify(index));
    }

    assert.ok(camel.strong || !lower.strong, query + " is strong in lower case only");
  }
});
