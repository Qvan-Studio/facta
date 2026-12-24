# Facta

Long-term memory for coding agents that runs on your machine and syncs between your devices
without anyone else being able to read it.

> **Status: in development.** Local memory works when built from this repository: the daemon, the
> MCP tools, the Claude Code hooks, `facta init`, `facta status`, the user service,
> `facta upgrade`, `facta viewer` and opt-in transcript extraction. So do the
> [self-hosted relay](packages/relay/README.md), the sync client (`facta init --relay`, `push`,
> `pull`, `sync`) and pairing a second device (`facta pair`, `facta join`); removing a device is not
> built yet. Nothing is published to npm yet, so to try it you build and pack it
> yourself ([the install test](.github/workflows/e2e.yml) shows how). Anything, including the
> formats, may change before the first release.

## What it is

Facta remembers what your coding agents learn: decisions, conventions, gotchas and preferences,
and gives that memory back when it is relevant. Agents use it through MCP. `facta init` sets up
Claude Code and Codex; Cursor, opencode and other MCP clients you add yourself.

- **Local first.** Everything runs on your machine: SQLite with full-text and vector search, a
  local embedding model and a small daemon that runs as a user service. No account is needed, and
  after a one-time setup that downloads the embedding model, no network either.
- **Sync you can trust.** Devices sync through a relay that only ever sees
  ciphertext, with end-to-end encryption and post-quantum key exchange.
- **Free self-hosted sync.** You run the relay yourself and sync your own
  devices at no cost. Shared groups, planned after the first release, will use the same open protocol.
  Until the open problem in [docs/design.md](docs/design.md) is fixed, pair only through a relay
  that you run yourself.
- **Transcript extraction, if you turn it on.** Facta can also save facts from your Claude Code
  sessions, with a local Ollama model or your own key: see
  [docs/extraction.md](docs/extraction.md).
- **A history of changes.** Every memory has a history of operations, so you can see who
  changed what. Signing comes with sync, and with it a forget will propagate to every device and
  the relay will delete the content.

For installing, upgrading and what `init` changes on your machine, see
[packages/facta/README.md](packages/facta/README.md).

## How it works

The diagrams show the target. Facta Cloud is not built yet.

```
  coding agent ──MCP──▶ facta mcp (shim) ──▶ facta daemon ──▶ SQLite (FTS5 + vectors)
                                                  │
                                                  ▼
                                    signed, encrypted op log
                                                  │
                                                  ▼
                                   relay (self-hosted or Facta Cloud)
                                     sees ciphertext only
```

![Facta target architecture](docs/architecture/2026-12-14-facta-target/facta-target.svg)

An interactive version is in
[docs/architecture/2026-12-14-facta-target/facta-target.html](docs/architecture/2026-12-14-facta-target/facta-target.html)
(download and open it in a browser). See [docs/design.md](docs/design.md) for the op model, the sync protocol, keys and trust, and
the build order.

## Open source and Facta Cloud

Facta is licensed under the [GNU AGPL v3.0 only](LICENSE). The free, open-source part covers
everything local, the sync protocol, the relay, and sync through a relay you host. Shared groups,
planned after the first release, use the same open protocol and also work through a self-hosted
relay.

Facta Cloud is a planned paid service: a hosted relay and a team control plane (single sign-on
and directory sync, membership and access requests, write policies, approval routing, audit
retention and export). It is a separate service, and the open-source protocol never depends on
it.

## Contributing

Questions, design feedback and code are welcome: see the
[open issues](https://github.com/Qvan-Studio/facta/issues) and the
[roadmap](https://github.com/Qvan-Studio/facta/issues/1), and read
[CONTRIBUTING.md](CONTRIBUTING.md). To report a security
problem, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
