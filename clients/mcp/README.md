# MCP client examples

The official server is stdio-only and independent of Electron:

```bash
node <repo>/packages/agent/bin/kreoda.mjs mcp \
  --project <repo>/projects/model.icad \
  --workdir <repo>/projects
```

Set `KREODA_CORE` if the native core is not in the standard build layout.

| Client | File |
|---|---|
| Claude Desktop / generic `mcpServers` JSON | `claude-desktop.json` |
| Codex `config.toml` shape | `codex.toml` |
| Hermes Agent | `hermes.json` |
| Internal agent provider (OpenAI-compatible) | `generic-openai.json` |

Paths in the examples are placeholders; replace them. Do not expose the stdio
server on a public TCP listener. For live Desktop/Quest collaboration, use the
existing authenticated Kreoda session bridge documented in
`docs/HERMES_MCP_VOICE.md`; the standalone server is a headless document owner.

Protocol check without a GUI client:

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{}}}' \
  | node packages/agent/bin/kreoda.mjs mcp --project /tmp/model.icad --workdir /tmp
```
