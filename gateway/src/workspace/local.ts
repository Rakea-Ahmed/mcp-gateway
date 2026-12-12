import { spawn } from "node:child_process";
import { readdir, readFile, stat, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { resolveInWorkspace } from "../registry/workspace.js";
import type { Driver } from "./driver.js";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", "coverage", ".turbo", "vendor"]);
const MAX_SEARCH_MATCHES = 100;

export function runProc(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, shell: false, timeout: timeoutMs });
    let out = "";
    child.stdout.on("data", (d) => (out += out.length < 50_000 ? d : ""));
    child.stderr.on("data", (d) => (out += out.length < 50_000 ? d : ""));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

async function searchDir(dir: string, re: RegExp, relPrefix: string, matches: string[], budget: { files: number }): Promise<void> {
  if (matches.length >= MAX_SEARCH_MATCHES || budget.files > 20_000) return;
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    if (matches.length >= MAX_SEARCH_MATCHES || budget.files > 20_000) return;
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      await searchDir(full, re, path.join(relPrefix, ent.name), matches, budget);
    } else if (ent.isFile()) {
      budget.files++;
      const st = await stat(full).catch(() => null);
      if (!st || st.size > 1_000_000) continue;
      const text = await readFile(full, "utf8").catch(() => null);
      if (text == null) continue;
      text.split("\n").forEach((line, i) => {
        if (matches.length < MAX_SEARCH_MATCHES && re.test(line)) {
          matches.push(`${path.join(relPrefix, ent.name)}:${i + 1}: ${line.trimEnd().slice(0, 300)}`);
        }
      });
    }
  }
}

export class LocalDriver implements Driver {
  constructor(private rootPath: string) {}

  async read(p: string): Promise<string> {
    return readFile(resolveInWorkspace(this.rootPath, p), "utf8");
  }

  async write(p: string, content: string): Promise<number> {
    const abs = resolveInWorkspace(this.rootPath, p);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
    return content.length;
  }

  async search(pattern: string, p?: string): Promise<string[]> {
    const dir = resolveInWorkspace(this.rootPath, p ?? ".");
    const matches: string[] = [];
    await searchDir(dir, new RegExp(pattern, "i"), p ?? ".", matches, { files: 0 });
    return matches;
  }

  exec(command: string, args: string[], timeoutMs: number) {
    return runProc(command, args, this.rootPath, timeoutMs);
  }

  shell(command: string, timeoutMs: number) {
    return runProc("sh", ["-c", command], this.rootPath, timeoutMs);
  }

  async status(): Promise<Record<string, unknown>> {
    let branch = "(no git)";
    try {
      branch = (await runProc("git", ["branch", "--show-current"], this.rootPath, 10_000)).out.trim();
    } catch {}
    return { type: "local", rootPath: this.rootPath, branch };
  }
}
