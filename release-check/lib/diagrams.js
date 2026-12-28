import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";

// The fixed set (where its diagrams come from: AGENTS.md). Pinned here, so
// that a set that lost diagrams can't let a release pass.
export const SET =
{
  file: new URL("../diagrams.json.br", import.meta.url),
  sha256: "89e8606dc3dd384eb23aafe96827db153aa1c00e7971209286458634893aaba7",
  counts: { diagram: 463, template: 116, written: 690, recorded: 30, text: 39 }
};

/** The kind of a diagram: the part of its name before the colon. */
export function kindOf(diagram)
{
  return diagram.name.slice(0, diagram.name.indexOf(":"));
}

/**
 * @returns {Array<{name: string, xml?: string, source?: Object}>} xml for a diagram, source ({mermaid}, …) for one
 * that a chat holds as text
 */
export function loadDiagrams(set = SET)
{
  const json = brotliDecompressSync(readFileSync(set.file));
  const sha256 = createHash("sha256").update(json).digest("hex");

  if (sha256 !== set.sha256)
  {
    throw new Error("the diagrams are not the fixed set (SHA-256 " + sha256 + ", expected " + set.sha256 + ")");
  }

  const diagrams = JSON.parse(json);
  const counts = {};

  for (const diagram of diagrams)
  {
    counts[kindOf(diagram)] = (counts[kindOf(diagram)] ?? 0) + 1;
  }

  if (JSON.stringify(counts) !== JSON.stringify(set.counts))
  {
    throw new Error("the fixed set has " + JSON.stringify(counts) + ", expected " + JSON.stringify(set.counts));
  }

  return diagrams;
}
