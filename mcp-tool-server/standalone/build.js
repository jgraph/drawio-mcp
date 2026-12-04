import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const BUN_VERSION = "1.4.5";
const root = fileURLToPath(new URL("../", import.meta.url));
const assets = new URL("./.assets/", import.meta.url);
const target = process.argv[2] ?? "bun-linux-x64";

if (Bun.version !== BUN_VERSION) throw new Error(`Build with Bun ${BUN_VERSION}`);
if (!/^bun-(linux|darwin)-(x64|arm64)$/.test(target) || process.argv.length > 3)
{
  throw new Error("Usage: npm run build:standalone -- [bun-linux-x64|bun-darwin-arm64|...]");
}

await mkdir(assets, { recursive: true });

async function download(name, url, sha256)
{
  const file = new URL(name, assets);
  const matches = function(bytes)
  {
    return createHash("sha256").update(bytes).digest("hex") === sha256;
  };
  const cached = await readFile(file).catch(function(error)
  {
    if (error.code !== "ENOENT") throw error;
    return null;
  });

  if (cached != null && matches(cached)) return;

  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`Download failed for ${name} (HTTP ${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!matches(bytes)) throw new Error(`SHA-256 mismatch for ${name}`);
  await writeFile(file, bytes);
}

const drawioCommit = "c72c9a98b7a6ce392556ed04c05e0ff19f43f5c3"; // draw.io v32.6.10
await download("drawio-elk.js",
  `https://raw.githubusercontent.com/jgraph/drawio/${drawioCommit}/src/main/webapp/js/elk/drawio-elk.min.js`,
  "25847b1ded5d2fed2e175ec0d781d6e36b6d2971d29d3959c6aac70ddfedd394");

const shared = Bun.spawnSync(["npm", "run", "copy-shared"], { cwd: root, stdout: "inherit", stderr: "inherit" });
if (!shared.success) throw new Error("Could not prepare shared tool server sources");

const built = Bun.spawnSync([
  process.execPath, "build", "--compile", `--target=${target}`,
  "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
  "standalone/index.js", "--outfile", `dist/drawio-mcp-${target.slice(4)}`,
], { cwd: root, stdout: "inherit", stderr: "inherit" });
process.exit(built.exitCode);
