import elkSource from "./.assets/drawio-elk.js" with { type: "text" };
import libavoidWasm from "../vendor/libavoid/libavoid.wasm" with { type: "file" };
import packageInfo from "../package.json";
import shapeIndex from "../../shape-search/search-index.json" with { type: "text" };
import xmlReference from "../../shared/xml-reference.md" with { type: "text" };
import xmlEssentials from "../../shared/xml-essentials.md" with { type: "text" };
import mermaidReference from "../../shared/mermaid-reference.md" with { type: "text" };
import { convertSource } from "../../shared/convert/index.js";
import { configureStandalone } from "../src/runtime.js";
import * as files from "./files.js";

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
  files,
});

await import("../src/index.js");
