import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createMcpServer, createServices } from "../src/mcp-server.js";

it("isolates missing, invalid and unavailable workers and preserves child results", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "local-mcp-"));
  const file = path.join(cwd, "servers.json");
  const config = loadConfig({ MCP_AUTH_TOKEN: "test", MCP_LOCAL_SERVERS_FILE: file }, cwd);
  const server = createMcpServer(config, createServices(config));
  const client = new Client({ name: "bridge-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const worker = `
    import { McpServer } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js"))};
    import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))};
    const server = new McpServer({name:"fixture",version:"1"});
    server.registerTool("sample", {inputSchema:{}}, () => ({
      isError: true, structuredContent: {reason:"offline"}, content:[{type:"text",text:"backend offline"}]
    }));
    await server.connect(new StdioServerTransport());
  `;
  try {
    await server.connect(b);
    await client.connect(a);
    const { validateOptionalToolCatalog, catalogFeaturesFromEnv } = await import(
      new URL("../scripts/kernel-review-catalog.mjs", import.meta.url).href
    );
    validateOptionalToolCatalog((await client.listTools()).tools, catalogFeaturesFromEnv({ MCP_LOCAL_SERVERS_FILE: file }));
    expect((await call("list_local_mcp_servers", {})).isError).toBe(true);
    await writeFile(file, JSON.stringify({ mcpServers: {
      broken: {}, missing: { executionTarget: "local", command: path.join(cwd, "absent") },
      working: { executionTarget: "local", command: process.execPath, args: ["--input-type=module", "-e", worker] },
    } }));
    expect((await call("list_local_mcp_servers", {})).structuredContent).toEqual({ servers: ["broken", "missing", "working"] });
    expect((await call("list_local_mcp_tools", {server:"unknown"})).structuredContent).toMatchObject({code:"MCP_SERVER_NOT_CONFIGURED"});
    for (const name of ["missing", "broken"]) expect((await call("list_local_mcp_tools", {server:name})).isError).toBe(true);
    expect((await call("list_local_mcp_tools", {server:"working"})).structuredContent).toMatchObject({tools:[{name:"sample"}]});
    expect(await call("call_local_mcp_tool", {server:"working",tool:"sample",arguments:{}})).toMatchObject({
      isError:true, structuredContent:{reason:"offline"}, content:[{type:"text",text:"backend offline"}],
    });
  } finally { await client.close(); await server.close(); await rm(cwd, {recursive:true, force:true}); }
}, 30000);
