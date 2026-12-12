import path from "node:path";
import type { Project } from "@prisma/client";
import { GatewayError } from "../registry/workspace.js";
import { LocalDriver } from "./local.js";
import { RemoteDriver } from "./remote.js";

// A workspace is where a project's files live: local rootPath on the gateway
// host, or a LocalBridge agent reached over HTTPS for remote workspaces.
export interface Driver {
  read(path: string, offset?: number, limit?: number): Promise<string>;
  write(path: string, content: string): Promise<number>;
  search(pattern: string, path?: string): Promise<string[]>;
  exec(command: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string }>;
  shell(command: string, timeoutMs: number): Promise<{ code: number | null; out: string }>;
  status(): Promise<Record<string, unknown>>;
}

// Paths forwarded to a remote agent can't be realpath-checked here, so the
// gateway only enforces a lexical "relative, inside the workspace" rule; the
// agent must enforce its own boundary.
export function assertRelativePath(p: string): void {
  if (path.isAbsolute(p)) throw new GatewayError(`absolute paths are not allowed: ${p}`, "FORBIDDEN");
  const norm = path.posix.normalize(p);
  if (norm === ".." || norm.startsWith("../")) throw new GatewayError(`path escapes workspace: ${p}`, "FORBIDDEN");
}

const cache = new Map<string, Driver>();

// Drivers are cached per project so a remote driver's MCP session survives
// across tool calls. project_register evicts the stale entry.
export function driverFor(project: Project, agentToken: string | null): Driver {
  const cached = cache.get(project.id);
  if (cached) return cached;
  const driver = createDriver(project, agentToken);
  cache.set(project.id, driver);
  return driver;
}

export function evictDriver(projectId: string): void {
  cache.delete(projectId);
}

function createDriver(project: Project, agentToken: string | null): Driver {
  if (project.type === "remote") {
    if (!project.agentUrl || !agentToken) {
      throw new GatewayError(`project '${project.id}' is remote but has no agentUrl/agentToken`, "BAD_INPUT");
    }
    return new RemoteDriver(project.agentUrl, agentToken);
  }
  if (!project.rootPath) throw new GatewayError(`project '${project.id}' has no rootPath`, "NOT_FOUND");
  return new LocalDriver(project.rootPath);
}
