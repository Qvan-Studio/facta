# Facta

Long-term memory for coding agents that runs on your machine and syncs between your devices
without anyone else being able to read it.

> **Status: design stage.** There is no code yet. This repository holds the design and the
> build plan; each build step lands as its own pull request. Watch or star the repo to follow
> along, and see [docs/design.md](docs/design.md) for the full design.

## What it will be

Facta will remember what your coding agents learn: decisions, conventions, gotchas and
preferences, and give that memory back when it is relevant. Agents will use it through MCP, so it
is designed to work with Claude Code, Codex, Cursor, opencode and any other MCP client.

- **Local first.** Everything will run on your machine: SQLite with full-text and vector search,
  a local embedding model and a small daemon. No account is needed, and after a one-time setup
  that downloads the embedding model, no network either.
- **Sync you can trust.** Devices will sync through a relay that only ever sees ciphertext. Every
  change is a signed operation, encrypted end to end with post-quantum key exchange.
- **Free self-hosted sync.** Run the relay yourself and sync your own devices at no cost. Shared
  groups, planned after the first release, will use the same open protocol.
- **A signed history.** Every memory will have a history of signed operations, so you can see
  who changed what. A forget propagates to every device and the relay deletes the content.

## How it will work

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

The project is at the design stage, so the most useful contributions right now are questions
and design feedback in issues. See [CONTRIBUTING.md](CONTRIBUTING.md). To report a security
problem, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
