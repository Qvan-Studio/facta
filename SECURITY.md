# Security policy

Facta's design depends on its security model: memories are encrypted end to end, every change
is signed, and the relay only sees ciphertext. Reports about any weakness in that model are
welcome, including in the design before code exists.

## Reporting a vulnerability

Please **do not open a public issue.** Report privately through GitHub:
[Report a vulnerability](https://github.com/Qvan-Studio/facta/security/advisories/new).

Include what you found, how to reproduce it or why the design allows it, and what an attacker
could do with it. We aim to acknowledge a report within 3 business days and to agree on a fix
and disclosure timeline with you.

## Scope

- The design in [docs/design.md](docs/design.md): the op format, signatures, key handling,
  pairing, the relay protocol and retention.
- Code in this repository, once it exists.

Facta Cloud, the hosted service, is out of scope for this repository; report issues with it
the same way and we will route them.

## Dependencies

- Keys and encryption use the `@noble/*` libraries and `@scure/bip39`. The X-Wing key agreement
  comes from `@noble/post-quantum`, whose README says it has not been independently audited and
  does not claim constant-time execution. Its version is pinned.
- JavaScript cannot reliably erase memory. Facta overwrites seeds and derived keys where it can, on
  a best-effort basis.

## Supported versions

There are no releases yet. Once there are, security fixes go to the latest release.
