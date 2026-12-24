import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The outside labels the viewer hands to the libavoid routing core
// (libavoidOutsideLabel in the app's HTML), run on a stand-in for the view and
// routed with the core and the router the tool server vendors.

const VENDOR = new URL("../../mcp-tool-server/vendor/libavoid/", import.meta.url);
const { AvoidLib } = await import(new URL("libavoid-node.mjs", VENDOR).href);

await import(new URL("libavoid-routing.js", VENDOR).href);
await AvoidLib.load(fileURLToPath(new URL("libavoid.wasm", VENDOR)));

const source = readFileSync(new URL("../src/shared.js", import.meta.url), "utf-8");
const code = source.match(/\nfunction libavoidOutsideLabel\([^)]*\)\n\{\n[\s\S]*?\n\}\n/);

assert.ok(code, "libavoidOutsideLabel not found in src/shared.js");

const outsideLabel = new Function("mxConstants", code[0] + "return libavoidOutsideLabel;")(
  { DIRECTION_NORTH: "north", DIRECTION_SOUTH: "south", DIRECTION_EAST: "east", DIRECTION_WEST: "west" });

const SHAPE = { x: 0, y: 0, w: 100, h: 40 };

// box: the label as drawn, [x, y, width, height]
function label(side, box)
{
  const state = { x: 0, y: 0, text: { boundingBox: { x: box[0], y: box[1], width: box[2], height: box[3] } } };

  return outsideLabel({ view: { scale: 1, getState: function() { return state; },
    getLabelPerimeterSide: function() { return side; } } }, {}, SHAPE);
}

function route(outside)
{
  const a = Object.assign({ id: "a" }, SHAPE);

  if (outside != null)
  {
    a.label = outside;
  }

  return globalThis.AvoidRouting.computeRoutes(AvoidLib.getInstance(),
    [a, { id: "b", x: 300, y: 200, w: 100, h: 40 }], [{ id: "e", source: "a", target: "b" }]);
}

test("a label outside the shape is handed to the router", function()
{
  assert.deepEqual(label("south", [10, 40, 80, 20]), { side: "S", x: 10, y: 40, w: 80, h: 20 });
  assert.deepEqual(label("west", [-90, 10, 80, 20]), { side: "W", x: -90, y: 10, w: 80, h: 20 });
});

test("a label with a box out of the router's range doesn't change the routes", function()
{
  const plain = route(null);

  for (const n of [1e300, 1e308, Infinity, NaN])
  {
    for (const [side, box] of [["south", [0, 40, 100, n]], ["north", [0, -n, 100, n]],
      ["east", [100, 0, n, 40]], ["west", [-n, 0, n, 40]], ["south", [0, n, 100, 20]]])
    {
      assert.deepEqual(route(label(side, box)), plain, side + " " + box);
    }
  }
});
