# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). All published packages share one
version: see [docs/releasing.md](docs/releasing.md).

## [Unreleased]

Nothing has been released yet. This is what exists.

### Added

- Local memory: the daemon, the MCP tools and the Claude Code hooks, with full-text and vector
  search and a local embedding model.
- The CLI, with `facta init` (sets up Claude Code and Codex), `facta status`, `facta upgrade`,
  `facta viewer`, `facta --version` and a user service that runs the daemon.
- A history of operations for every memory.
- Opt-in transcript extraction from Claude Code sessions, with a local Ollama model or your own
  key.
- A self-hosted relay and a sync client (`facta init --relay`, `push`, `pull`, `sync`) with
  end-to-end encryption and post-quantum key exchange.
- Pairing a second device (`facta pair`, `facta join`) and removing one (`facta device remove`).
