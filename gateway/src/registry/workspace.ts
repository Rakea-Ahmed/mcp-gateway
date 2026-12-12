import { realpathSync } from "node:fs";
import path from "node:path";
import { db } from "../db.js";
import type { Principal } from "../auth/tokens.js";

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly code: "FORBIDDEN" | "NOT_FOUND" | "BAD_INPUT" | "APPROVAL_REQUIRED",
  ) {
    super(message);
  }
}

export function projectAllowed(principal: Principal, projectId: string): boolean {
  return principal.projects.includes("*") || principal.projects.includes(projectId);
}

export async function getProject(principal: Principal, id: string) {
  const project = await db.project.findUnique({ where: { id } });
  if (!project) throw new GatewayError(`unknown project '${id}'`, "NOT_FOUND");
  if (!projectAllowed(principal, id)) throw new GatewayError(`no access to project '${id}'`, "FORBIDDEN");
  return project;
}

// Resolve a user-supplied relative path inside the project root. Rejects
// absolute paths, .. escapes and symlink escapes.
export function resolveInWorkspace(rootPath: string, rel = "."): string {
  if (path.isAbsolute(rel)) throw new GatewayError(`absolute paths are not allowed: ${rel}`, "FORBIDDEN");
  const root = realpathSync(rootPath);
  const abs = path.resolve(root, rel);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    // New file: walk up to the nearest existing ancestor and verify that.
    let dir = path.dirname(abs);
    for (;;) {
      try {
        real = realpathSync(dir) + abs.slice(dir.length);
        break;
      } catch {
        const parent = path.dirname(dir);
        if (parent === dir) throw new GatewayError(`workspace root does not exist: ${rootPath}`, "NOT_FOUND");
        dir = parent;
      }
    }
  }
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new GatewayError(`path escapes workspace: ${rel}`, "FORBIDDEN");
  }
  return real;
}
