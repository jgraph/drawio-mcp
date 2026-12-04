import { readFileSync } from "node:fs";
import { Resvg, initWasm } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm" with { type: "file" };
import liberationRegular from "./.assets/LiberationSans-Regular.ttf" with { type: "file" };
import liberationBold from "./.assets/LiberationSans-Bold.ttf" with { type: "file" };
import liberationItalic from "./.assets/LiberationSans-Italic.ttf" with { type: "file" };
import liberationBoldItalic from "./.assets/LiberationSans-BoldItalic.ttf" with { type: "file" };
import elkSource from "./.assets/drawio-elk.js" with { type: "text" };
import libavoidWasm from "../vendor/libavoid/libavoid.wasm" with { type: "file" };
import packageInfo from "../package.json";
import shapeIndex from "../../shape-search/search-index.json" with { type: "text" };
import xmlReference from "../../shared/xml-reference.md" with { type: "text" };
import xmlEssentials from "../../shared/xml-essentials.md" with { type: "text" };
import mermaidReference from "../../shared/mermaid-reference.md" with { type: "text" };
import { convertSource } from "../../shared/convert/index.js";
import { configureStandalone } from "../src/runtime.js";
import { diagramFiles } from "./files.js";

const PNG_SCALE = 2;
const MAX_PNG_PIXELS = 16 * 1024 * 1024;
let rasterizer;

async function rasterize(preview)
{
  if (Math.ceil(preview.width * PNG_SCALE) * Math.ceil(preview.height * PNG_SCALE) > MAX_PNG_PIXELS)
  {
    throw new Error("The PNG would exceed 16 megapixels. Save it as .drawio.svg instead.");
  }

  rasterizer ??= (async function()
  {
    const fontBuffers = [liberationRegular, liberationBold, liberationItalic, liberationBoldItalic]
      .map(function(path) { return readFileSync(path); });
    await initWasm(readFileSync(resvgWasm));
    return { fontBuffers, defaultFontFamily: "Liberation Sans", sansSerifFamily: "Liberation Sans" };
  })();

  // resvg uses SVG paint attributes and does not resolve CSS custom properties.
  const svg = preview.svg
    .replace(/((?:fill|stroke|stop-color)=")var\(--drawio-[\w-]+,\s*([^")]+)\)"/g, '$1$2"')
    .replace(/<svg\b/, '<svg font-family="Liberation Sans"');
  const engine = new Resvg(svg, { fitTo: { mode: "zoom", value: PNG_SCALE }, font: await rasterizer });

  try
  {
    const image = engine.render();
    try { return Buffer.from(image.asPng()); }
    finally { image.free(); }
  }
  finally
  {
    engine.free();
  }
}

configureStandalone({
  packageInfo,
  elkSource,
  libavoidWasm,
  shapeIndex,
  references:
  {
    "xml-reference.md": xmlReference,
    "xml-essentials.md": xmlEssentials,
    "mermaid-reference.md": mermaidReference,
  },
  convertSource,
  files: diagramFiles(rasterize),
});

await import("../src/index.js");
