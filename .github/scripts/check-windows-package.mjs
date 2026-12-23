import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const client = new Client({ name: "windows-package-test", version: "0.0.0" });

try
{
  await client.connect(new StdioClientTransport(
  {
    command: "cmd.exe",
    args: ["/d", "/c", "node_modules\\.bin\\drawio-mcp.cmd"],
  }));

  const { tools } = await client.listTools();

  assert.ok(tools.some(function(tool)
  {
    return tool.name === "open_drawio_xml";
  }), "Missing open_drawio_xml in the installed package");
}
finally
{
  await client.close();
}
