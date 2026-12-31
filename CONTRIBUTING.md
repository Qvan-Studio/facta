# Contributing to Facta

Thanks for your interest. Facta is in development: the design is in
[docs/design.md](docs/design.md), and code arrives one build step at a time.

## How to help now

- **Design feedback:** open an issue that quotes the part of the design you are questioning and
  says what could go wrong. Concrete failure cases (two devices, a clock jump, a lost key) are
  the most useful.
- **Build steps:** each step in the design's build order becomes an issue. Comment on an issue
  before starting work on it, so two people don't build the same thing.

## Pull requests

- Branch from `main`; never push to `main` directly. Changes land through pull requests with
  squash merges.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for titles: `feat:`, `fix:`,
  `docs:`, `test:`, `refactor:`, `chore:`, `perf:`, `ci:`.
- Keep a pull request to one change. Write the failing test first for features and bug fixes.
- CI must pass. It runs a secret scan (gitleaks) on every pull request.
- Never commit secrets, real memories, transcripts or personal data, including in test
  fixtures. Use made-up values.

## Development

Requires Node 24.12 or newer (`.nvmrc` pins the version CI uses) and [Bun](https://bun.sh)
(the version in `package.json`'s `packageManager` field). Bun installs packages; tests run
under Node.

```bash
bun install --frozen-lockfile   # install from bun.lock
bun run typecheck               # tsc -b over every package
bun run test                    # vitest, under Node
bun run depcruise               # dependency-boundary check
```

The sync end-to-end test runs the real relay and two real daemons, on macOS and Linux:

```bash
bun run build && bun run test:e2e:sync
```

Its processes see only a temporary directory: `HOME`, `FACTA_HOME`, `CLAUDE_CONFIG_DIR` and
`CODEX_HOME` are inside it, `PATH` holds nothing but decoys of the service managers' programs, and
no service is installed. It does not touch your own Facta or agents. The first run downloads the
embedding model (about 111 MB) and keeps it under `node_modules/.cache/facta-e2e`.
`FACTA_E2E_ARTIFACTS=<dir>` keeps the logs. A run you interrupt leaves an `fe-*` folder in the
temporary directory: delete it. To run it in a container instead, on what is committed:

```bash
docker run -d --init --name facta-sync-e2e node:26-bookworm sleep infinity
docker exec facta-sync-e2e npm install --global bun@1.4.5
docker exec facta-sync-e2e mkdir /src
git archive HEAD | docker exec -i facta-sync-e2e tar -x -C /src
docker exec -w /src facta-sync-e2e sh -c "bun install --frozen-lockfile && bun run build && bun run test:e2e:sync"
docker rm -f -v facta-sync-e2e
```

The check with two real machines is in [docs/runbook.md](docs/runbook.md).

Relative imports use the `.ts` extension (`import { x } from "./hlc.ts"`).

Maintainers: [docs/releasing.md](docs/releasing.md) says how to cut a release.

## License

By contributing, you agree that your contribution is licensed under the
[GNU AGPL v3.0 only](LICENSE), the license of this project.
