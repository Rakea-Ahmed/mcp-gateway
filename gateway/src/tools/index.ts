import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { audit } from "../audit/log.js";
import { config, ROLE_TOOLS } from "../config.js";
import { seal, open } from "../crypto.js";
import { db } from "../db.js";
import { GatewayError, getProject, projectAllowed } from "../registry/workspace.js";
import { sessions, type Session } from "../session.js";
import { assertRelativePath, driverFor, evictDriver, type Driver } from "../workspace/driver.js";
import type { Principal } from "../auth/tokens.js";

interface Ctx {
  principal: Principal;
  session: Session;
}

function caller(extra: unknown): Ctx {
  const sid = (extra as { sessionId?: string }).sessionId;
  const session = sid ? sessions.get(sid) : undefined;
  if (!session) throw new GatewayError("unknown or expired session", "FORBIDDEN");
  return { principal: session.principal, session };
}

async function pickProject(ctx: Ctx, projectId?: string): Promise<{ id: string; driver: Driver; testCommand: string | null; allowedCommands: string[]; services: unknown; type: string; raw: Awaited<ReturnType<typeof getProject>> }> {
  const id = projectId ?? ctx.session.selectedProject;
  if (!id) throw new GatewayError("no project selected (pass `project` or call project_select)", "BAD_INPUT");
  const p = await getProject(ctx.principal, id);
  return {
    id: p.id,
    raw: p,
    type: p.type,
    testCommand: p.testCommand,
    allowedCommands: p.allowedCommands,
    services: p.services,
    driver: driverFor(p, p.agentToken ? open(p.agentToken) : null),
  };
}

const projectArg = { project: z.string().optional().describe("project id; defaults to project_select choice") };

export function registerTools(server: McpServer): void {
  // shortcut: args typed as any — the zod schema validates them at the boundary.
  const tool = (
    name: string,
    description: string,
    schema: z.ZodRawShape,
    handler: (args: any, ctx: Ctx) => Promise<string>,
  ) =>
    server.registerTool(name, { description, inputSchema: schema }, async (args, extra) => {
      const started = Date.now();
      let ctx: Ctx;
      try {
        ctx = caller(extra);
      } catch {
        return { content: [{ type: "text" as const, text: "error: unauthenticated session" }], isError: true };
      }
      let projectId: string | null = (args as { project?: string }).project ?? ctx.session.selectedProject ?? null;
      try {
        const allowed = ROLE_TOOLS[ctx.principal.role];
        if (!allowed?.includes(name) && !allowed?.includes("*")) {
          throw new GatewayError(`role '${ctx.principal.role}' cannot call ${name}`, "FORBIDDEN");
        }
        const text = await handler(args, ctx);
        void audit({ principal: ctx.principal.name, tool: name, projectId, args, ok: true, durationMs: Date.now() - started });
        return { content: [{ type: "text" as const, text }] };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        void audit({ principal: ctx.principal.name, tool: name, projectId, args, ok: false, error: msg, durationMs: Date.now() - started });
        return { content: [{ type: "text" as const, text: `error: ${msg}` }], isError: true };
      }
    });

  tool("project_list", "List registered projects you have access to", {}, async (_a, ctx) => {
    const all = await db.project.findMany({ orderBy: { id: "asc" } });
    const visible = all.filter((p) => projectAllowed(ctx.principal, p.id));
    return visible.map((p) => `${p.id} — ${p.name} (${p.type})`).join("\n") || "no projects registered";
  });

  tool(
    "project_select",
    "Select the default project for this session",
    { project: z.string() },
    async (a, ctx) => {
      const p = await getProject(ctx.principal, a.project);
      ctx.session.selectedProject = p.id;
      return `selected project '${p.id}' (${p.name})`;
    },
  );

  tool("project_info", "Show details about a project, including agent/git status", { ...projectArg }, async (a, ctx) => {
    const p = await pickProject(ctx, a.project);
    let status: unknown;
    try {
      status = await p.driver.status();
    } catch (e) {
      status = { unreachable: e instanceof Error ? e.message : String(e) };
    }
    const { agentToken, ...rest } = p.raw; // never leak the sealed token
    return JSON.stringify({ ...rest, status }, null, 2);
  });

  tool(
    "file_read",
    "Read a file inside a project workspace",
    { ...projectArg, path: z.string(), offset: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(2000).optional() },
    async (a, ctx) => {
      const p = await pickProject(ctx, a.project);
      const text = await p.driver.read(a.path, a.offset, a.limit);
      const lines = text.split("\n");
      const start = (a.offset ?? 1) - 1;
      const end = a.limit ? start + a.limit : lines.length;
      return lines.slice(start, end).map((l, i) => `${start + i + 1}\t${l}`).join("\n");
    },
  );

  tool(
    "file_write",
    "Write content to a file inside a project workspace",
    { ...projectArg, path: z.string(), content: z.string() },
    async (a, ctx) => {
      const p = await pickProject(ctx, a.project);
      const bytes = await p.driver.write(a.path, a.content);
      return `wrote ${bytes} bytes to ${a.path}`;
    },
  );

  tool(
    "file_search",
    "Search for a regex pattern in project files",
    { ...projectArg, pattern: z.string(), path: z.string().optional() },
    async (a, ctx) => {
      const p = await pickProject(ctx, a.project);
      const matches = await p.driver.search(a.pattern, a.path);
      return matches.join("\n") || "no matches";
    },
  );

  tool(
    "terminal_run",
    "Run an allowlisted command in the project workspace. Non-allowlisted commands require admin + approved:true.",
    {
      ...projectArg,
      command: z.string(),
      args: z.array(z.string()).default([]),
      approved: z.boolean().default(false),
      timeoutMs: z.number().int().min(1000).max(300_000).default(60_000),
    },
    async (a, ctx) => {
      const p = await pickProject(ctx, a.project);
      const bin = path.basename(a.command);
      const allowed = config.commandAllowlist.has(bin) || p.allowedCommands.includes(bin);
      if (!allowed) {
        if (ctx.principal.role === "admin" && a.approved) {
          // explicit admin approval for one-off commands
        } else {
          throw new GatewayError(`command '${bin}' is not allowlisted; admin approval required`, "APPROVAL_REQUIRED");
        }
      }
      const { code, out } = await p.driver.exec(a.command, a.args, a.timeoutMs);
      return `exit ${code}\n${out}`.trim();
    },
  );

  tool("git_status", "Show git branch and working tree status", { ...projectArg }, async (a, ctx) => {
    const p = await pickProject(ctx, a.project);
    const { out } = await p.driver.exec("git", ["status", "--porcelain=v1", "-b"], 30_000);
    return out || "clean";
  });

  tool(
    "git_commit",
    "Stage files and create a commit",
    { ...projectArg, message: z.string(), files: z.array(z.string()).optional(), all: z.boolean().default(false) },
    async (a, ctx) => {
      const p = await pickProject(ctx, a.project);
      if (!a.all && (!a.files || a.files.length === 0)) {
        throw new GatewayError("pass files[] or all:true to stage", "BAD_INPUT");
      }
      if (a.all) {
        await p.driver.exec("git", ["add", "-A"], 30_000);
      } else {
        const paths = a.files as string[];
        paths.forEach(assertRelativePath); // agent re-checks remotely; local realpaths
        await p.driver.exec("git", ["add", "--", ...paths], 30_000);
      }
      const { code, out } = await p.driver.exec("git", ["commit", "-m", a.message], 60_000);
      if (code !== 0) throw new GatewayError(`git commit failed: ${out}`, "BAD_INPUT");
      return out;
    },
  );

  tool("test_run", "Run the project's configured test command", { ...projectArg }, async (a, ctx) => {
    const p = await pickProject(ctx, a.project);
    if (!p.testCommand) throw new GatewayError(`project '${p.id}' has no testCommand configured`, "BAD_INPUT");
    const { code, out } = await p.driver.shell(p.testCommand, 300_000);
    return `exit ${code}\n${out}`.trim();
  });

  tool("diagnostics", "Show recent failed tool invocations for a project", { ...projectArg }, async (a, ctx) => {
    const p = await pickProject(ctx, a.project);
    const rows = await db.auditLog.findMany({
      where: { projectId: p.id, ok: false },
      orderBy: { at: "desc" },
      take: 20,
    });
    if (rows.length === 0) return "no recent errors";
    return rows.map((r) => `${r.at.toISOString()} ${r.principal} ${r.tool}: ${r.error}`).join("\n");
  });

  tool("service_status", "Check the health URLs configured for a project", { ...projectArg }, async (a, ctx) => {
    const p = await pickProject(ctx, a.project);
    const services = (p.services ?? []) as { name: string; url: string }[];
    if (services.length === 0) return `project '${p.id}' has no services configured`;
    const lines = await Promise.all(
      services.map(async (s) => {
        const t = Date.now();
        try {
          const res = await fetch(s.url, { signal: AbortSignal.timeout(5000) });
          return `${s.name}: HTTP ${res.status} (${Date.now() - t}ms)`;
        } catch (e) {
          return `${s.name}: DOWN — ${e instanceof Error ? e.message : e}`;
        }
      }),
    );
    return lines.join("\n");
  });

  tool(
    "project_register",
    "Register or update a project workspace (admin)",
    {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      name: z.string(),
      type: z.enum(["local", "remote"]).default("local"),
      rootPath: z.string().optional(),
      agentUrl: z.string().url().optional().describe("LocalBridge agent base URL, e.g. a Cloudflare tunnel"),
      agentToken: z.string().optional().describe("Bearer token the agent requires; stored encrypted"),
      testCommand: z.string().optional(),
      services: z.array(z.object({ name: z.string(), url: z.string() })).optional(),
      allowedCommands: z.array(z.string()).optional(),
    },
    async (a, ctx) => {
      if (a.type === "local") {
        if (!a.rootPath) throw new GatewayError("local projects need rootPath", "BAD_INPUT");
      } else {
        if (!a.agentUrl || !a.agentToken) throw new GatewayError("remote projects need agentUrl + agentToken", "BAD_INPUT");
      }
      const data = {
        name: a.name,
        type: a.type,
        rootPath: a.rootPath ?? null,
        agentUrl: a.agentUrl ?? null,
        testCommand: a.testCommand,
        services: a.services ?? undefined,
        allowedCommands: a.allowedCommands ?? [],
        ...(a.agentToken ? { agentToken: seal(a.agentToken) } : {}),
      };
      await db.project.upsert({ where: { id: a.id }, create: { id: a.id, ...data }, update: data });
      evictDriver(a.id);
      return `registered project '${a.id}' (${a.type})`;
    },
  );
}
