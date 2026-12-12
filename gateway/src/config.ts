import { readFileSync } from "node:fs";
import path from "node:path";

export interface TokenEntry {
  token: string;
  principal: string;
  role: "admin" | "developer" | "reader";
  projects: string[]; // ["*"] = all registered projects
}

const CONFIG_DIR = process.env.CONFIG_DIR ?? path.resolve(process.cwd(), "../config");
const TOKENS_FILE = process.env.TOKENS_FILE ?? path.join(CONFIG_DIR, "tokens.json");
const ALLOWLIST_FILE = process.env.ALLOWLIST_FILE ?? path.join(CONFIG_DIR, "command-allowlist.json");

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  // Command binaries any developer may run. Anything else needs an admin-approved call.
  commandAllowlist: new Set(readJson<string[]>(ALLOWLIST_FILE, [])),
  tokens: new Map(readJson<TokenEntry[]>(TOKENS_FILE, []).map((t) => [t.token, t])),
};

export const ROLE_TOOLS: Record<string, string[]> = {
  reader: [
    "project_list",
    "project_select",
    "project_info",
    "file_read",
    "file_search",
    "git_status",
    "diagnostics",
    "service_status",
  ],
  developer: [
    "project_list",
    "project_select",
    "project_info",
    "file_read",
    "file_search",
    "git_status",
    "diagnostics",
    "service_status",
    "file_write",
    "git_commit",
    "test_run",
    "terminal_run",
  ],
  admin: ["*"],
};
