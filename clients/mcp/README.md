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
| Hermes Agent `config.yaml` entry | `hermes.yaml` |
| Internal agent provider (OpenAI-compatible) | `generic-openai.json` |

Replace the placeholder paths with the installed runtime and project paths.
On Windows, use an absolute Node executable path when the client has a
different PATH from the terminal.

For Hermes, merge the `kreoda` entry into `mcp_servers` in the active profile's
`config.yaml` and run `hermes mcp test kreoda` to check discovery.
[Hermes MCP configuration](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/reference/mcp-config-reference.md)

For live Desktop/Quest collaboration, start the Kreoda MCP server with
`--relay` and trusted-device credentials. See
[headless installation](../../docs/headless-install.md#4-mcp-configuration).

Protocol check without a GUI client:

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{}}}' \
  | node packages/agent/bin/kreoda.mjs mcp --project /tmp/model.icad --workdir /tmp
```
