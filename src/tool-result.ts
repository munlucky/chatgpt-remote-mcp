import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { errorMessage, McpToolError, safeErrorCode } from "./errors.js";
import { requestMetrics } from "./telemetry.js";

export interface SuccessResultFormatter {
  contentText(data: Record<string, unknown>): string;
  structuredContent(data: Record<string, unknown>): Record<string, unknown>;
  content?(data: Record<string, unknown>): CallToolResult["content"];
}

export function successResult(
  data: Record<string, unknown>,
  formatter?: SuccessResultFormatter,
): CallToolResult {
  return {
    content: formatter?.content
      ? formatter.content(data)
      : [
          {
            type: "text",
            text: formatter ? formatter.contentText(data) : JSON.stringify(data),
          },
        ],
    structuredContent: formatter ? formatter.structuredContent(data) : data,
  };
}

export function errorResult(error: unknown): CallToolResult {
  const data: Record<string, unknown> = { error: errorMessage(error) };
  if (error instanceof McpToolError) {
    data.code = error.code;
    if (error.details) data.details = error.details;
  }
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError: true,
  };
}

export async function runTool(
  operation: () => Promise<Record<string, unknown>> | Record<string, unknown>,
  formatter?: SuccessResultFormatter,
): Promise<CallToolResult> {
  const metrics = requestMetrics.getStore();
  return runToolResult(async () => {
    const data = await operation();
    if (metrics && typeof data.running === "boolean") {
      metrics.processRead = { running: data.running, ...(typeof data.hasMore === "boolean" ? {hasMore:data.hasMore} : {}),
        ...(typeof data.output === "string" ? {outputBytes:Buffer.byteLength(data.output),droppedOutputBytes:Number(data.droppedOutputBytes)||0} : {}),
        ...Object.fromEntries(["waitMode","requestedWaitMs","effectiveWaitMs","drainOnly","requestedAfterSeq","nextSeq","responseElapsedMs","responseBudgetMs","responseDeadlineExceeded","persistenceVerification","persistenceState","outputAvailability"].filter(key => data[key] !== undefined).map(key=>[key,data[key]])) };
    }
    return successResult(data, formatter);
  });
}

export async function runToolResult(operation: () => Promise<CallToolResult>): Promise<CallToolResult> {
  const metrics = requestMetrics.getStore();
  const started = performance.now();
  try {
    const result = await operation();
    if (metrics) metrics.toolError = Boolean(result.isError);
    return result;
  } catch (error) {
    if (metrics) {
      metrics.toolError = true;
      const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
      metrics.errorCode = safeErrorCode(code);
      metrics.errorCategory = code === "ENOENT" ? "file_missing"
        : code === "EACCES" || code === "EPERM" ? "permission_denied" : "tool_failure";
    }
    return errorResult(error);
  } finally {
    if (metrics) metrics.toolMs = Math.round((performance.now() - started) * 10) / 10;
  }
}
