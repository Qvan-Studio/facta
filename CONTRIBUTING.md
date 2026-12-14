# Contributing to Facta

Thanks for your interest. Facta is at the design stage: the design is in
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

## License

By contributing, you agree that your contribution is licensed under the
[GNU AGPL v3.0 only](LICENSE), the license of this project.
