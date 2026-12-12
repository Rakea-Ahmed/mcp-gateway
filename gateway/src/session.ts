import type { Principal } from "./auth/tokens.js";

export interface Session {
  principal: Principal;
  selectedProject?: string;
}

// MCP Streamable-HTTP session state, keyed by mcp-session-id.
export const sessions = new Map<string, Session>();
