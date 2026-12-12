import { db } from "../db.js";

const MAX_ARG_BYTES = 4000;

function truncateArgs(args: unknown): unknown {
  try {
    const s = JSON.stringify(args);
    if (s.length <= MAX_ARG_BYTES) return args;
    return { _truncated: s.slice(0, MAX_ARG_BYTES) };
  } catch {
    return null;
  }
}

// Every tool invocation is logged. A failed audit write must not break the
// tool call itself, so it falls back to stderr.
export async function audit(entry: {
  principal: string;
  tool: string;
  projectId?: string | null;
  args?: unknown;
  ok: boolean;
  error?: string;
  durationMs: number;
}): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        principal: entry.principal,
        tool: entry.tool,
        projectId: entry.projectId ?? null,
        args: truncateArgs(entry.args) as object,
        ok: entry.ok,
        error: entry.error?.slice(0, 2000),
        durationMs: entry.durationMs,
      },
    });
  } catch (e) {
    console.error("audit write failed:", e, entry.tool, entry.ok);
  }
}
