// Secure project-registration CLI. Agent tokens are typed into a hidden
// prompt (or piped via stdin/env) and stored AES-256-GCM-sealed — they never
// echo and never appear in argv, shell history, or chat.
//
//   npm run register
//   npm run register -- --id buul --type remote --agent-url https://x.trycloudflare.com/mcp
//   AGENT_TOKEN=... npm run register -- --id buul --type remote --agent-url ... (CI/scripted)
import readline from "node:readline";
import { seal } from "./crypto.js";
import { db } from "./db.js";

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((a, i, all) => (a.startsWith("--") ? [[a.slice(2).replace(/-/g, "_"), all[i + 1]?.startsWith("--") ? true : all[i + 1]]] : [])),
) as Record<string, string | boolean>;

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let stdinClosed = false;
rl.on("close", () => (stdinClosed = true));
const ask = (q: string, def?: string): Promise<string> =>
  stdinClosed
    ? Promise.resolve(def ?? "")
    : new Promise((res) => rl.question(def ? `${q} [${def}]: ` : `${q}: `, (a) => res(a.trim() || def || "")));

function askHidden(q: string): Promise<string> {
  if (stdinClosed) return Promise.resolve("");
  return new Promise((res) => {
    const mute = (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput;
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
    rl.question(q, (a) => {
      (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = mute;
      process.stdout.write("\n");
      res(a.trim());
    });
  });
}

const id = (args.id as string) || (await ask("Project id (slug, e.g. buul)"));
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new Error(`invalid project id '${id}'`);
const name = (args.name as string) || (await ask("Display name", id));
const type = ((args.type as string) || (await ask("Type (local|remote)", "remote"))) as "local" | "remote";
if (type !== "local" && type !== "remote") throw new Error("type must be local or remote");

let rootPath: string | null = null;
let agentUrl: string | null = null;
let agentToken: string | null = null;
if (type === "local") {
  rootPath = (args.root_path as string) || (await ask("Workspace root path"));
} else {
  agentUrl = (args.agent_url as string) || (await ask("Agent URL (LocalBridge /mcp endpoint)"));
  agentToken =
    process.env.AGENT_TOKEN ||
    (args.token_stdin
      ? await new Promise<string>((res) => {
          let s = "";
          process.stdin.on("data", (d) => (s += d)).on("end", () => res(s.trim()));
        })
      : await askHidden("Agent token (hidden): "));
  if (!agentUrl || !agentToken) throw new Error("remote projects need agentUrl and agentToken");
  // Validate the agent before saving: perform the MCP handshake and read
  // workspace identity so a wrong URL/token can't be registered silently.
  const { RemoteDriver } = await import("./workspace/remote.js");
  const status = await new RemoteDriver(agentUrl, agentToken).status().catch((e) => {
    throw new Error(`agent handshake failed: ${e instanceof Error ? e.message : e}`);
  });
  console.log(`agent OK — ${JSON.stringify(status)}`);
}
const testCommand = (args.test_command as string) || (await ask("Test command (optional)")) || null;

await db.project.upsert({
  where: { id },
  create: { id, name, type, rootPath, agentUrl, agentToken: agentToken ? seal(agentToken) : null, testCommand },
  update: { name, type, rootPath, agentUrl, ...(agentToken ? { agentToken: seal(agentToken) } : {}), testCommand },
});
console.log(`registered '${id}' (${type})`);
rl.close();
await db.$disconnect();
