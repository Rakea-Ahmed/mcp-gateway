import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { GatewayError } from "../registry/workspace.js";
import { assertRelativePath, type Driver } from "./driver.js";

// LocalBridge (darshangupta.localbridge) is itself an MCP server: Streamable
// HTTP at {tunnelUrl}/mcp with `Authorization: Bearer <token>`. The gateway is
// an MCP client here — the Driver ops map onto LocalBridge's own tools:
//   read   → read_file {path, offset?, limit?}
//   write  → write_file {path, content} (create_file when the file is new)
//   search → search_file {query, path?, isRegex, caseSensitive, maxResults}
//   exec   → run_command {command, timeout_ms}
//   shell  → run_command {command, timeout_ms}
//   status → get_workspace_info {}
// LocalBridge keeps its own approval prompts in VS Code (or Turbo Mode); a
// denied op comes back as isError and surfaces as a tool error.
export class RemoteDriver implements Driver {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;

  constructor(
    private agentUrl: string,
    private token: string,
  ) {}

  private async ensure(): Promise<Client> {
    if (this.client) return this.client;
    this.connecting ??= (async () => {
      const url = new URL(this.agentUrl);
      if (!url.pathname || url.pathname === "/") url.pathname = "/mcp";
      const transport = new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${this.token}` } },
      });
      const client = new Client({ name: "arafat-mcp-gateway", version: "0.1.0" });
      try {
        await client.connect(transport);
        return client;
      } catch (e) {
        throw new GatewayError(`LocalBridge agent unreachable: ${e instanceof Error ? e.message : e}`, "NOT_FOUND");
      }
    })();
    try {
      this.client = await this.connecting;
      return this.client;
    } finally {
      this.connecting = null;
    }
  }

  // One reconnect-and-retry: VS Code restarts and tunnel drops kill the MCP
  // session; a fresh handshake is the right recovery.
  private async callTool(name: string, args: Record<string, unknown>, timeoutMs = 30_000): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await this.ensure().then((c) => c.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs }));
        const text = ((res.content ?? []) as { type: string; text?: string }[])
          .filter((c) => c.type === "text")
          .map((c) => c.text ?? "")
          .join("\n");
        if (res.isError) throw new GatewayError(text || "agent tool error", "BAD_INPUT");
        return text;
      } catch (e) {
        if (e instanceof GatewayError && e.code === "BAD_INPUT") throw e; // tool-level error: don't retry
        this.client?.close().catch(() => {});
        this.client = null;
        if (attempt === 1) {
          throw new GatewayError(`LocalBridge call failed: ${e instanceof Error ? e.message : e}`, "NOT_FOUND");
        }
      }
    }
    throw new GatewayError("unreachable", "NOT_FOUND");
  }

  async read(p: string, offset?: number, limit?: number): Promise<string> {
    assertRelativePath(p);
    return this.callTool("read_file", { path: p, offset, limit });
  }

  async write(p: string, content: string): Promise<number> {
    assertRelativePath(p);
    try {
      await this.callTool("write_file", { path: p, content });
    } catch (e) {
      if (!/not found/i.test(e instanceof Error ? e.message : String(e))) throw e;
      await this.callTool("create_file", { path: p, content });
    }
    return content.length;
  }

  async search(pattern: string, p?: string): Promise<string[]> {
    if (p) assertRelativePath(p);
    const out = await this.callTool("search_file", {
      query: pattern,
      path: p,
      isRegex: true,
      caseSensitive: false,
      maxResults: 100,
    });
    return out.split("\n").filter(Boolean);
  }

  exec(command: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string }> {
    const cmd = [command, ...args.map(shQuote)].join(" ");
    return this.command(cmd, timeoutMs);
  }

  shell(command: string, timeoutMs: number): Promise<{ code: number | null; out: string }> {
    return this.command(command, timeoutMs);
  }

  private async command(cmd: string, timeoutMs: number): Promise<{ code: number | null; out: string }> {
    const text = await this.callTool("run_command", { command: cmd, timeout_ms: timeoutMs }, timeoutMs + 30_000);
    // run_command returns JSON-ish text; pull code/stdout/stderr if parseable.
    try {
      const r = JSON.parse(text) as { code?: number; exitCode?: number; stdout?: string; stderr?: string; output?: string };
      const out = [r.stdout, r.stderr].filter(Boolean).join("\n");
      return { code: r.code ?? r.exitCode ?? null, out: out || r.output || "" };
    } catch {
      return { code: null, out: text };
    }
  }

  async status(): Promise<Record<string, unknown>> {
    const text = await this.callTool("get_workspace_info", {});
    try {
      return { type: "remote", ...(JSON.parse(text) as object) };
    } catch {
      return { type: "remote", raw: text };
    }
  }
}

function shQuote(s: string): string {
  return /^[a-zA-Z0-9._/-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
