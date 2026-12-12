# Arafat MCP Gateway

Centralized MCP gateway for AI development infrastructure. One public endpoint
(`https://mcp.yourdomain.com/mcp`, MCP Streamable HTTP) fronts multiple
registered project workspaces with token auth, RBAC, workspace isolation and
full audit logging.

## Layout

```text
gateway/          Node.js + TypeScript MCP gateway
  src/
    server.ts     Express + StreamableHTTPServerTransport, /mcp + /health
    auth/         Bearer token authentication
    registry/     Project registry + workspace path containment
    tools/        MCP tool catalogue
    audit/        Per-invocation audit log (Postgres)
  prisma/         Schema + seed
config/           tokens.json (secrets) + command-allowlist.json
docker-compose.yml  gateway + postgres on a private internal network
```

## Setup

1. `cp .env.example .env` and set `DB_PASSWORD`.
2. `cp config/tokens.example.json config/tokens.json` and set real tokens
   (long random strings). Each token maps to a principal with a role
   (`admin` | `developer` | `reader`) and a project allowlist (`["*"]` or ids).
3. `docker compose up -d`
4. `docker compose exec gateway npx prisma db push` then
   `docker compose exec gateway npx tsx prisma/seed.ts` (or call
   `project_register` as an admin client).
5. Point `mcp.yourdomain.com` at the gateway (e.g. Dokploy + TLS). Only port
   3000 is published, bound to localhost — terminate TLS in front of it.

### Local dev

```sh
cd gateway
npm install
DATABASE_URL=postgresql://... CONFIG_DIR=../config npx tsx src/server.ts
```

## Security model

- Every `/mcp` request requires `Authorization: Bearer <token>`.
- Roles gate tools: `reader` is read-only, `developer` adds writes/git/test/
  allowlisted terminal, `admin` adds `project_register` and can run
  non-allowlisted commands with `approved: true`.
- File and git operations are confined to the project's registered `rootPath`
  (`..`, absolute paths and symlink escapes are rejected).
- `terminal_run` executes allowlisted binaries with `shell: false`. Everything
  else requires admin approval — the allowlist is enforced gateway-side even
  for remote workspaces, before anything is forwarded to the agent.
- Every tool invocation is written to `AuditLog` (principal, tool, project,
  args, result, duration); `diagnostics` reads it back.
- LocalBridge `agentToken`s are stored AES-256-GCM-sealed (key: `SECRETS_KEY`).

## Remote workspaces (LocalBridge)

LocalBridge (`darshangupta.localbridge`, verified v1.0.5) is itself an MCP
server. A `remote` project points the gateway's MCP client at its endpoint:

- Transport: MCP Streamable HTTP at `{tunnelUrl}/mcp` (cloudflared quick
  tunnel, or `http://127.0.0.1:<port>/mcp` on the same host).
- Auth: `Authorization: Bearer <token>` — get it via the extension command
  `LocalBridge: Copy MCP Endpoint (with token)`. `X-LocalBridge-Token` and
  OAuth 2.1 (`/.well-known/oauth-protected-resource`) also work; the gateway
  uses the static bearer.

Register a remote project without putting the token in chat or shell history
— the prompt is hidden and the value is sealed before it reaches Postgres:

```sh
cd gateway
DATABASE_URL=... SECRETS_KEY=... npm run register
# or non-interactive:
AGENT_TOKEN=... npm run register -- --id buul --type remote \
  --agent-url https://<tunnel>/mcp --name "Buul"
```

Equivalent MCP call for admin clients: `project_register {id, name,
type:"remote", agentUrl, agentToken, testCommand}`.

Gateway driver op → LocalBridge tool:

| gateway op | LocalBridge tool | args |
| ---------- | ---------------- | ---- |
| `read` | `read_file` | `{path, offset?, limit?}` |
| `write` | `write_file`, falls back to `create_file` when the file doesn't exist | `{path, content}` |
| `search` | `search_file` | `{query, path?, isRegex:true, caseSensitive:false, maxResults:100}` |
| `exec` | `run_command` | `{command, timeout_ms}` — args are shell-quoted into the command string |
| `shell` | `run_command` | `{command, timeout_ms}` |
| `status` | `get_workspace_info` | `{}` |

Notes:

- The MCP session is cached per project and reconnects once on failure
  (covers VS Code / tunnel restarts).
- LocalBridge enforces its own boundary and VS Code approval prompts
  (`USER_PERMISSION_DENIED` surfaces as a tool error). Enable Turbo Mode for
  unattended writes, or approve in VS Code.
- `write_file` only modifies existing files; the driver retries with
  `create_file` on "not found".
- LocalBridge has no `git_commit` tool — the gateway's `git_commit` uses
  `run_command`, still gated by the gateway-side allowlist/approval.
- If the laptop disconnects, remote tools fail with
  `LocalBridge agent unreachable`/`call failed`; local projects keep working.

## Tools

`project_list`, `project_select`, `project_info`, `project_register`,
`file_read`, `file_write`, `file_search`, `terminal_run`, `git_status`,
`git_commit`, `test_run`, `diagnostics`, `service_status`.

Most tools take an optional `project` argument; otherwise the session default
set by `project_select` is used.
