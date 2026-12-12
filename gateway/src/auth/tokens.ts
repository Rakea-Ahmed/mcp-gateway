import type { NextFunction, Request, Response } from "express";
import { config, type TokenEntry } from "../config.js";

export interface Principal {
  name: string;
  role: TokenEntry["role"];
  projects: string[];
}

declare module "express-serve-static-core" {
  interface Request {
    principal?: Principal;
  }
}

// Bearer-token auth for every MCP request. Tokens live in config/tokens.json,
// never in the repo or in code.
export function authenticate(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
  const entry = token ? config.tokens.get(token) : undefined;
  if (!entry) {
    res.status(401).json({ error: "invalid or missing bearer token" });
    return;
  }
  req.principal = { name: entry.principal, role: entry.role, projects: entry.projects };
  next();
}
