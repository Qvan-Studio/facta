# Facta

Local-first memory for coding agents, synced through a signed, end-to-end encrypted op log.
The design is [docs/design.md](docs/design.md); read it before changing anything, and keep it
up to date when a decision changes.

## Status

Building. The workspace scaffold, the install spike (step 0) and the op model are merged; the
rest is tracked as GitHub issues. Build steps land in the order the design's "Build Order"
section gives, one pull request per issue.

## Rules

- Never push to `main`. Branch, open a pull request, squash-merge. Conventional Commits
  (`feat|fix|docs|test|refactor|chore|perf|ci: description`).
- TDD for features and bug fixes: write the failing test first.
- Public repository: never commit secrets, real memories, transcripts, personal data, account
  ids or hosted URLs, including in tests and fixtures. Use made-up values.
- CI runs on GitHub-hosted runners only. Never add a self-hosted runner to this repository:
  pull requests from forks would run untrusted code on it.
- The relay must never see plaintext or hold keys. Code that sends anything to a relay or to
  Facta Cloud sends encrypted, signed ops only.
- Model output and synced ops are untrusted input: validate them at the boundary.
- Facta Cloud's team control plane is a separate service in its own repository. Nothing in
  this repository may depend on it.
