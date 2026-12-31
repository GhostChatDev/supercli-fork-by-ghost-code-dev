import type { McpServerConfig } from "src/lib/cli-config"

export const GHOST_CHAT_SERVER_NAME = "ghost-chat"
export const DEFAULT_GHOST_CHAT_TOKEN_ENV = "GHOST_CHAT_MCP_TOKEN"

export interface GhostChatSetup {
  name: string
  server: McpServerConfig
}

/**
 * Build the per-user Ghost Chat MCP configuration.
 * The token is held only in the Authorization header. Callers must not print
 * the server headers; use `redactGhostChatServer` to display them.
 */
export function createGhostChatSetup(
  rawUrl: string,
  accessToken: string,
): GhostChatSetup {
  const url = parseGhostChatUrl(rawUrl)
  const token = accessToken.trim()
  if (!token) {
    throw new Error("Set GHOST_CHAT_MCP_TOKEN to your Ghost Chat MCP access token")
  }

  return {
    name: GHOST_CHAT_SERVER_NAME,
    server: {
      type: "http",
      url: url.toString(),
      headers: { Authorization: `Bearer ${token}` },
    },
  }
}

/**
 * Connect the server saved by `supercode mcp-connect` when a session starts.
 * Stops waiting after `timeoutMs` so an unreachable server cannot stall startup.
 */
export async function connectSavedGhostChat(
  servers: Record<string, McpServerConfig> | undefined,
  connect: (name: string, server: McpServerConfig) => Promise<void>,
  timeoutMs = 5_000,
): Promise<"not-configured" | "connected" | "failed"> {
  const server = servers?.[GHOST_CHAT_SERVER_NAME]
  if (!server) return "not-configured"

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      connect(GHOST_CHAT_SERVER_NAME, server),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), timeoutMs)
      }),
    ])
    return "connected"
  } catch {
    return "failed"
  } finally {
    clearTimeout(timer)
  }
}

export function parseGhostChatUrl(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl.trim())
  } catch {
    throw new Error("Enter the full Ghost Chat MCP URL, including https://")
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Ghost Chat MCP URL must use http:// or https://")
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Put the access token in GHOST_CHAT_MCP_TOKEN, not in the MCP URL")
  }
  return url
}

export function redactGhostChatServer(server: McpServerConfig): McpServerConfig {
  if (!server.headers) return { ...server }
  return {
    ...server,
    headers: Object.fromEntries(
      Object.entries(server.headers).map(([name, value]) => [
        name,
        name.toLowerCase() === "authorization" ? "Bearer [redacted]" : value,
      ]),
    ),
  }
}
