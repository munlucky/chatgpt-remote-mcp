import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";

import type { AppConfig } from "./config.js";
import { McpToolError, errorMessage } from "./errors.js";
import { assertHostExecutorAvailable, createHostExecutorJob, mapContainerPathToHost } from "./host-executor.js";
import { createCachedToolRegistrar, TOOL_ANNOTATIONS, toolAuthMetadata } from "./tool-metadata.js";
import { runToolResult, runTool } from "./tool-result.js";

const registry = z.object({ mcpServers: z.record(z.string(), z.unknown()) });
const definition = z.strictObject({
  transport: z.literal("stdio").default("stdio"),
  executionTarget: z.enum(["host", "local"]),
  command: z.string().min(1),
  cwd: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().min(1).max(1800000).default(300000),
});

async function readServers(file: string) {
  return new Map(Object.entries(registry.parse(JSON.parse(await readFile(file, "utf8"))).mcpServers));
}

async function withWorker<T>(
  config: AppConfig,
  file: string,
  name: string,
  signal: AbortSignal,
  operation: (client: Client, options: { signal: AbortSignal; timeout: number }) => Promise<T>,
) {
  const servers = await readServers(file);
  if (!servers.has(name)) {
    throw new McpToolError("MCP_SERVER_NOT_CONFIGURED", `Local MCP server '${name}' is not registered`);
  }
  const worker = definition.parse(servers.get(name));
  let { command, args, env } = worker;
  let cleanup: (() => Promise<void>) | undefined;
  if (worker.executionTarget === "host") {
    const host = await assertHostExecutorAvailable(config.hostExecutor, config.buildId);
    const windows = host.platform === "win32";
    const quote = (value: string) => "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
    const job = await createHostExecutorJob(config.hostExecutor, {
      command: (windows ? "& " : "exec ") + [command, ...args].map(quote).join(" "),
      cwd: worker.cwd ?? mapContainerPathToHost(config.defaultCwd, config.hostExecutor.pathMappings),
      login: false,
      env,
    });
    command = process.execPath;
    args = [job.clientScript, job.jobDir];
    env = undefined;
    cleanup = async () => {
      // The companion can still be finalizing after the proxy closes. Its queue
      // is the termination record and must stay available until then.
      if (existsSync(path.join(job.jobDir, "result.json")) || !existsSync(path.join(job.jobDir, "client.json"))) {
        await job.cleanup();
      }
    };
  }
  const transport = new StdioClientTransport({ command, args, env, cwd: worker.executionTarget === "local" ? worker.cwd ?? config.defaultCwd : config.defaultCwd, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-1024); });
  const client = new Client({ name: "moonremote-local-mcp", version: "1" });
  const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(worker.timeoutMs)]), timeout: worker.timeoutMs };
  try {
    options.signal.throwIfAborted();
    await client.connect(transport, options);
    return await operation(client, options);
  } catch (error) {
    throw new McpToolError("local_mcp_failed", `${name}: ${errorMessage(error)}${stderr.trim() ? "\n" + stderr.trim() : ""}`);
  } finally {
    try {
      await client.close();
    } finally {
      await cleanup?.();
    }
  }
}

export function createLocalMcpRegistrar(config: AppConfig) {
  return createCachedToolRegistrar(server => {
    const file = config.localMcpConfigFile;
    if (!file) return;
    const meta = { _meta: toolAuthMetadata(config), annotations: TOOL_ANNOTATIONS.readOnlyClosed };
    const serverName = z.string().min(1).describe("Name from list_local_mcp_servers.");
    server.registerTool("list_local_mcp_servers", {
      ...meta, title: "List local MCP servers", description: "List operator-registered stdio servers without starting them.", inputSchema: {},
    }, () => runTool(async () => ({ servers: [...(await readServers(file)).keys()] })));
    server.registerTool("list_local_mcp_tools", {
      ...meta, title: "List local MCP tools", description: "Start the registered server and return one page of tool definitions.",
      inputSchema: { server: serverName, cursor: z.string().optional().describe("Continuation cursor from the previous page.") },
    }, ({ server, cursor }, extra) => runTool(() => withWorker(config, file, server, extra.signal,
      (client, options) => client.listTools({ cursor }, options))));
    server.registerTool("call_local_mcp_tool", {
      ...meta, annotations: TOOL_ANNOTATIONS.destructiveNonIdempotentOpen, title: "Call a local MCP tool",
      description: "Invoke a tool on a fresh stdio connection to the registered server and return its result.",
      inputSchema: { server: serverName, tool: z.string().min(1).describe("Exact tool name from list_local_mcp_tools."),
        arguments: z.record(z.string(), z.unknown()).describe("Arguments matching the child tool's input schema.") },
    }, ({ server, tool, arguments: args }, extra) => runToolResult(() =>
      withWorker(config, file, server, extra.signal, (client, options) =>
        client.callTool({ name: tool, arguments: args }, CallToolResultSchema, options) as Promise<CallToolResult>)));
  });
}
