import path from "node:path";
import os from "node:os";

import { parseHostPathMappings, type HostExecutorConfig } from "./host-executor.js";

export interface AppConfig {
  artifactTtlSeconds: number;
  artifactMaxBytes: number;
  artifactMaxActive: number;
  operatorApprovalEnabled: boolean;
  operatorApprovalKey: string | undefined;
  operatorApprovalTtlSeconds: number;
  localMcpConfigFile?: string;
  hostExecutor: HostExecutorConfig;
  kernelHome: string;
  kernelReview: { enabled: boolean; target: "local" | "host"; codexExecutable: string; timeoutMs: number };
  host: string;
  port: number;
  endpoint: string;
  publicUrl: string | undefined;
  allowedHosts: string[] | undefined;
  trustProxyHops: number;
  authToken: string | undefined;
  allowNoAuth: boolean;
  oauthEnabled: boolean;
  oauthApprovalKey: string | undefined;
  oauthIssuerUrl: string | undefined;
  oauthResourceUrl: string | undefined;
  oauthStateFile: string;
  oauthAccessTokenTtlSeconds: number;
  oauthRefreshTokenTtlSeconds: number;
  oauthAuthorizationCodeTtlSeconds: number;
  oauthMaxRegisteredClients: number;
  defaultCwd: string;
  defaultShell: string;
  maxRequestBody: string;
  maxOutputBytes: number;
  defaultProcessOutputBytes: number;
  defaultProcessYieldMs: number;
  processReadWaitMaxMs: number;
  maxRetainedProcessOutputBytes: number;
  maxTotalRetainedProcessOutputBytes: number;
  processRetentionMs: number;
  maxProcesses: number;
  maxRunningProcesses: number;
  maxFileChunkBytes: number;
  maxEditFileBytes: number;
  usageLogDir?: string;
  usageLogMaxBytes?: number;
  usageLogFiles?: number;
  usageConsoleLog: boolean;
  buildId?: string;
  probeSecret?: string;
  continuityStateDir: string;
  executionTracking: "optional" | "required";
  continuityWorkspaceAliases: Array<{ alias: string; canonical: string }>;
  continuityMaxSnapshotBytes: number;
  continuityMaxTotalBytes: number;
  continuityCheckpointMaxBytes: number;
  continuityContextMaxBytes: number;
  continuitySnapshotMaxFiles: number;
  continuitySnapshotMaxBytes: number;
  continuitySnapshotMaxDurationMs: number;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") {
    return fallback;
  }
  if (["1", "true", "yes", "on"].includes(value.toLowerCase())) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(value.toLowerCase())) {
    return false;
  }
  throw new Error(`Invalid boolean value: ${value}`);
}

function parseInteger(
  value: string | undefined,
  fallback: number,
  name: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined || value === "") {
    return fallback;
  }
  const normalized = value.trim();
  const parsed = /^[+-]?\d+$/.test(normalized) ? Number(normalized) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    const range = maximum === Number.MAX_SAFE_INTEGER
      ? `greater than or equal to ${minimum}`
      : `between ${minimum} and ${maximum}`;
    throw new Error(`${name} must be an integer ${range}`);
  }
  return parsed;
}

function parseWorkspaceAliases(value: string | undefined): Array<{ alias: string; canonical: string }> {
  if (!value?.trim()) return [];
  return value.split(",").map((entry) => {
    const separator = entry.indexOf("=");
    if (separator <= 0 || separator === entry.length - 1) {
      throw new Error("MCP_WORKSPACE_ALIASES entries must use alias=canonical form");
    }
    const alias = entry.slice(0, separator).trim();
    const canonical = entry.slice(separator + 1).trim();
    if (!path.isAbsolute(alias) || !path.isAbsolute(canonical)) {
      throw new Error("MCP_WORKSPACE_ALIASES paths must be absolute");
    }
    return { alias: path.resolve(alias), canonical: path.resolve(canonical) };
  });
}

function normalizeEndpoint(value: string | undefined): string {
  const endpoint = value?.trim() || "/mcp";
  if (!endpoint.startsWith("/")) {
    throw new Error("MCP_ENDPOINT must start with '/'");
  }
  return endpoint.length > 1 ? endpoint.replace(/\/+$/, "") : endpoint;
}

function normalizeOAuthUrl(value: string | undefined, name: string): string {
  if (!value) {
    throw new Error(`${name} is required when MCP_OAUTH_ENABLED=true`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  const isLoopback =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error(`${name} must use HTTPS (HTTP is allowed only for loopback tests)`);
  }
  if (url.username || url.password) {
    throw new Error(`${name} must not contain user credentials`);
  }
  if (url.search || url.hash) {
    throw new Error(`${name} must not contain a query string or fragment`);
  }
  return url.href;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  processCwd = process.cwd(),
): AppConfig {
  const allowNoAuth = parseBoolean(env.MCP_ALLOW_NO_AUTH, false);
  const authToken = env.MCP_AUTH_TOKEN?.trim() || undefined;
  const oauthEnabled = parseBoolean(env.MCP_OAUTH_ENABLED, false);
  const oauthApprovalKey = oauthEnabled
    ? env.MCP_OAUTH_APPROVAL_KEY?.trim() || authToken
    : undefined;
  if (!allowNoAuth && !authToken && !oauthEnabled) {
    throw new Error(
      "MCP_AUTH_TOKEN is required. Set MCP_ALLOW_NO_AUTH=true only when an upstream OAuth gateway or private network authenticates callers.",
    );
  }
  if (oauthEnabled && !oauthApprovalKey) {
    throw new Error(
      "MCP_OAUTH_APPROVAL_KEY (or MCP_AUTH_TOKEN for backward compatibility) is required when OAuth is enabled",
    );
  }

  const defaultCwd = path.resolve(env.MCP_DEFAULT_CWD?.trim() || processCwd);
  const allowedHosts = env.MCP_ALLOWED_HOSTS?.split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);

  const endpoint = normalizeEndpoint(env.MCP_ENDPOINT);
  const publicUrl = env.MCP_PUBLIC_URL?.trim().replace(/\/+$/, "") || undefined;
  const oauthIssuerUrl = oauthEnabled
    ? normalizeOAuthUrl(env.MCP_OAUTH_ISSUER?.trim() || publicUrl, "MCP_OAUTH_ISSUER")
    : undefined;
  const oauthResourceUrl = oauthEnabled
    ? normalizeOAuthUrl(
        env.MCP_OAUTH_RESOURCE?.trim() || (publicUrl ? `${publicUrl}${endpoint}` : undefined),
        "MCP_OAUTH_RESOURCE",
      )
    : undefined;
  const maxOutputBytes = parseInteger(
    env.MCP_MAX_OUTPUT_BYTES,
    1024 * 1024,
    "MCP_MAX_OUTPUT_BYTES",
    16 * 1024,
  );
  const defaultProcessOutputBytes = parseInteger(
    env.MCP_DEFAULT_OUTPUT_BYTES,
    128 * 1024,
    "MCP_DEFAULT_OUTPUT_BYTES",
    16 * 1024,
    maxOutputBytes,
  );
  const maxRetainedProcessOutputBytes = parseInteger(
    env.MCP_MAX_RETAINED_PROCESS_OUTPUT_BYTES,
    4 * 1024 * 1024,
    "MCP_MAX_RETAINED_PROCESS_OUTPUT_BYTES",
    64 * 1024,
  );
  const maxTotalRetainedProcessOutputBytes = parseInteger(
    env.MCP_MAX_TOTAL_RETAINED_OUTPUT_BYTES,
    64 * 1024 * 1024,
    "MCP_MAX_TOTAL_RETAINED_OUTPUT_BYTES",
    64 * 1024,
  );
  const maxProcesses = parseInteger(
    env.MCP_MAX_PROCESSES,
    128,
    "MCP_MAX_PROCESSES",
    1,
  );
  const maxRunningProcesses = parseInteger(
    env.MCP_MAX_RUNNING_PROCESSES,
    Math.min(12, maxProcesses),
    "MCP_MAX_RUNNING_PROCESSES",
    1,
    maxProcesses,
  );
  const executionTracking = env.MCP_EXECUTION_TRACKING?.trim() || "optional";
  if (executionTracking !== "optional" && executionTracking !== "required") {
    throw new Error("MCP_EXECUTION_TRACKING must be optional or required");
  }
  const operatorApprovalEnabled = parseBoolean(env.MCP_OPERATOR_APPROVAL_ENABLED, false);
  const operatorApprovalKey = env.MCP_OPERATOR_APPROVAL_KEY?.trim() || undefined;
  const hostExecutorEnabled = parseBoolean(env.MCP_HOST_EXECUTOR_ENABLED, false);
  const hostExecutorPathMappings = parseHostPathMappings(env.MCP_HOST_EXECUTOR_PATH_MAPPINGS);
  const hostExecutorQueueDir = path.resolve(
    env.MCP_HOST_EXECUTOR_QUEUE_DIR?.trim() || "/shared/.chatgpt-remote-mcp-host-exec",
  );
  if (hostExecutorEnabled && hostExecutorPathMappings.length === 0) {
    throw new Error("MCP_HOST_EXECUTOR_PATH_MAPPINGS is required when MCP_HOST_EXECUTOR_ENABLED=true");
  }
  if (operatorApprovalEnabled) {
    if (!operatorApprovalKey || operatorApprovalKey.length < 32 || operatorApprovalKey.length > 512) {
      throw new Error("MCP_OPERATOR_APPROVAL_KEY must contain 32 to 512 characters when operator approvals are enabled");
    }
    if ([authToken, oauthApprovalKey, env.MCP_PROBE_SECRET?.trim()].includes(operatorApprovalKey)) {
      throw new Error("MCP_OPERATOR_APPROVAL_KEY must be independent of connection and probe secrets");
    }
    normalizeOAuthUrl(publicUrl, "MCP_PUBLIC_URL");
    if (new URL(publicUrl!).pathname !== "/") throw new Error("Operator approvals require MCP_PUBLIC_URL at the origin root");
    if (!authToken && !oauthEnabled) throw new Error("Operator approvals require built-in bearer or OAuth authentication");
  }

  return {
    artifactTtlSeconds: parseInteger(
      env.MCP_ARTIFACT_TTL_SECONDS,
      10 * 60,
      "MCP_ARTIFACT_TTL_SECONDS",
      60,
      24 * 60 * 60,
    ),
    artifactMaxBytes: parseInteger(
      env.MCP_ARTIFACT_MAX_BYTES,
      100 * 1024 * 1024,
      "MCP_ARTIFACT_MAX_BYTES",
      1024,
      1024 * 1024 * 1024,
    ),
    artifactMaxActive: parseInteger(
      env.MCP_ARTIFACT_MAX_ACTIVE,
      64,
      "MCP_ARTIFACT_MAX_ACTIVE",
      1,
      10_000,
    ),
    operatorApprovalEnabled,
    operatorApprovalKey,
    operatorApprovalTtlSeconds: parseInteger(env.MCP_OPERATOR_APPROVAL_TTL_SECONDS, 600, "MCP_OPERATOR_APPROVAL_TTL_SECONDS", 60, 3600),
    localMcpConfigFile: env.MCP_LOCAL_SERVERS_FILE?.trim(),
    hostExecutor: {
      enabled: hostExecutorEnabled,
      queueDir: hostExecutorQueueDir,
      pathMappings: hostExecutorPathMappings,
      heartbeatMaxAgeMs: parseInteger(
        env.MCP_HOST_EXECUTOR_HEARTBEAT_MAX_AGE_MS,
        5000,
        "MCP_HOST_EXECUTOR_HEARTBEAT_MAX_AGE_MS",
        1000,
        60000,
      ),
    },
    kernelHome: path.resolve(env.MOON_RELAY_KERNEL_HOME?.trim() || path.join(os.homedir(), ".moon-relay-kernel")),
    kernelReview: {
      enabled: parseBoolean(env.MCP_KERNEL_REVIEW_ENABLED, false),
      target: (() => { const value = env.MCP_KERNEL_REVIEW_TARGET || "local";
        if (value !== "local" && value !== "host") throw new Error("MCP_KERNEL_REVIEW_TARGET must be local or host");
        return value; })(),
      codexExecutable: env.MCP_KERNEL_REVIEW_CODEX?.trim() || "codex",
      timeoutMs: parseInteger(env.MCP_KERNEL_REVIEW_TIMEOUT_MS, 600000, "MCP_KERNEL_REVIEW_TIMEOUT_MS", 30000, 1800000),
    },
    probeSecret: env.MCP_PROBE_SECRET?.trim() || undefined,
    usageLogDir: env.MCP_USAGE_LOG_DIR?.trim() || undefined,
    usageLogMaxBytes: parseInteger(env.MCP_USAGE_LOG_MAX_BYTES, 10 * 1024 * 1024, "MCP_USAGE_LOG_MAX_BYTES", 4096, 100 * 1024 * 1024),
    usageLogFiles: parseInteger(env.MCP_USAGE_LOG_FILES, 7, "MCP_USAGE_LOG_FILES", 1, 100),
    usageConsoleLog: parseBoolean(env.MCP_USAGE_CONSOLE_LOG, false),
    buildId: /^[a-zA-Z0-9._-]{1,80}$/.test(env.MCP_BUILD_ID || "") ? env.MCP_BUILD_ID : "unknown",
    host: env.MCP_HOST?.trim() || "0.0.0.0",
    port: parseInteger(env.MCP_PORT, 3000, "MCP_PORT", 1, 65_535),
    endpoint,
    publicUrl,
    allowedHosts: allowedHosts && allowedHosts.length > 0 ? allowedHosts : undefined,
    trustProxyHops: parseInteger(
      env.MCP_TRUST_PROXY_HOPS,
      0,
      "MCP_TRUST_PROXY_HOPS",
      0,
      16,
    ),
    authToken,
    allowNoAuth,
    oauthEnabled,
    oauthApprovalKey,
    oauthIssuerUrl,
    oauthResourceUrl,
    oauthStateFile: path.resolve(
      env.MCP_OAUTH_STATE_FILE?.trim() ||
        path.join(processCwd, ".chatgpt-remote-mcp-oauth-state.json"),
    ),
    oauthAccessTokenTtlSeconds: parseInteger(
      env.MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      60 * 60,
      "MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS",
      300,
    ),
    oauthRefreshTokenTtlSeconds: parseInteger(
      env.MCP_OAUTH_REFRESH_TOKEN_TTL_SECONDS,
      30 * 24 * 60 * 60,
      "MCP_OAUTH_REFRESH_TOKEN_TTL_SECONDS",
      3600,
    ),
    oauthAuthorizationCodeTtlSeconds: parseInteger(
      env.MCP_OAUTH_AUTHORIZATION_CODE_TTL_SECONDS,
      5 * 60,
      "MCP_OAUTH_AUTHORIZATION_CODE_TTL_SECONDS",
      60,
    ),
    oauthMaxRegisteredClients: parseInteger(
      env.MCP_OAUTH_MAX_REGISTERED_CLIENTS,
      256,
      "MCP_OAUTH_MAX_REGISTERED_CLIENTS",
      1,
      10_000,
    ),
    defaultCwd,
    defaultShell:
      env.MCP_DEFAULT_SHELL?.trim() || env.SHELL?.trim() || "/bin/bash",
    maxRequestBody: env.MCP_MAX_REQUEST_BODY?.trim() || "8mb",
    maxOutputBytes,
    defaultProcessOutputBytes,
    defaultProcessYieldMs: parseInteger(env.MCP_DEFAULT_PROCESS_YIELD_MS, 750, "MCP_DEFAULT_PROCESS_YIELD_MS", 0, 30_000),
    processReadWaitMaxMs: parseInteger(env.MCP_PROCESS_READ_WAIT_MAX_MS, 60_000, "MCP_PROCESS_READ_WAIT_MAX_MS", 1_000, 300_000),
    maxRetainedProcessOutputBytes,
    maxTotalRetainedProcessOutputBytes,
    processRetentionMs: parseInteger(
      env.MCP_PROCESS_RETENTION_MS,
      60 * 60 * 1000,
      "MCP_PROCESS_RETENTION_MS",
      1000,
    ),
    maxProcesses,
    maxRunningProcesses,
    maxFileChunkBytes: parseInteger(
      env.MCP_MAX_FILE_CHUNK_BYTES,
      1024 * 1024,
      "MCP_MAX_FILE_CHUNK_BYTES",
      4096,
    ),
    maxEditFileBytes: parseInteger(
      env.MCP_MAX_EDIT_FILE_BYTES,
      64 * 1024 * 1024,
      "MCP_MAX_EDIT_FILE_BYTES",
      4096,
    ),
    continuityStateDir: path.resolve(
      env.MCP_CONTINUITY_STATE_DIR?.trim() ||
        path.join(processCwd, ".chatgpt-remote-mcp-continuity"),
    ),
    executionTracking,
    continuityWorkspaceAliases: parseWorkspaceAliases(env.MCP_WORKSPACE_ALIASES),
    continuityMaxSnapshotBytes: parseInteger(
      env.MCP_CONTINUITY_MAX_SNAPSHOT_BYTES,
      8 * 1024 * 1024,
      "MCP_CONTINUITY_MAX_SNAPSHOT_BYTES",
      64 * 1024,
    ),
    continuityMaxTotalBytes: parseInteger(
      env.MCP_CONTINUITY_MAX_TOTAL_BYTES,
      256 * 1024 * 1024,
      "MCP_CONTINUITY_MAX_TOTAL_BYTES",
      1024 * 1024,
    ),
    continuityCheckpointMaxBytes: parseInteger(
      env.MCP_CONTINUITY_CHECKPOINT_MAX_BYTES,
      32 * 1024,
      "MCP_CONTINUITY_CHECKPOINT_MAX_BYTES",
      4096,
    ),
    continuityContextMaxBytes: parseInteger(
      env.MCP_CONTINUITY_CONTEXT_MAX_BYTES,
      64 * 1024,
      "MCP_CONTINUITY_CONTEXT_MAX_BYTES",
      16 * 1024,
    ),
    continuitySnapshotMaxFiles: parseInteger(
      env.MCP_CONTINUITY_SNAPSHOT_MAX_FILES,
      200,
      "MCP_CONTINUITY_SNAPSHOT_MAX_FILES",
      1,
      10_000,
    ),
    continuitySnapshotMaxBytes: parseInteger(
      env.MCP_CONTINUITY_SNAPSHOT_MAX_BYTES,
      16 * 1024 * 1024,
      "MCP_CONTINUITY_SNAPSHOT_MAX_BYTES",
      64 * 1024,
    ),
    continuitySnapshotMaxDurationMs: parseInteger(
      env.MCP_CONTINUITY_SNAPSHOT_MAX_DURATION_MS,
      2000,
      "MCP_CONTINUITY_SNAPSHOT_MAX_DURATION_MS",
      100,
      30_000,
    ),
  };
}
