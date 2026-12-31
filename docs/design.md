# Facta design

Facta is an open-source (AGPL-3.0-only) local-first memory system for coding agents such as Claude Code, Codex, Cursor and opencode. It runs entirely on the developer's machine, and it syncs a user's devices through a signed, end-to-end encrypted op log and a relay that only sees ciphertext.

Repository: github.com/Qvan-Studio/facta. npm package: `@qvan-studio/facta`.

## Contents

- [Problem statement](#problem-statement)
- [Why Facta](#why-facta)
- [Positioning](#positioning)
- [Constraints](#constraints)
- [Principles](#principles)
- [Architecture](#architecture)
- [Op model](#op-model)
- [Prune](#prune)
- [Retention contract](#retention-contract)
- [Sync](#sync)
- [Devices and keys](#devices-and-keys)
- [Encryption and trust](#encryption-and-trust)
- [Recall](#recall)
- [Approaches considered](#approaches-considered)
- [Decisions and open questions](#decisions-and-open-questions)
- [Success criteria](#success-criteria)
- [Failure modes](#failure-modes)
- [Not in scope for v1](#not-in-scope-for-v1)
- [Distribution plan](#distribution-plan)
- [Build order](#build-order)

## Problem statement

Coding agents forget. Each session starts without what the previous session learned: which
conventions a repository follows, which approach was tried and rejected, which command actually
works. Memory services exist, but most need an account and a network connection before they give
any value, and they stop working when the developer is offline. Most also keep a developer's
memory on one machine or in one vendor's cloud, so a laptop, a desktop and three different agent
tools each hold a different partial picture.

Facta is memory for coding agents that runs entirely on the developer's machine, keeps all of
that developer's devices and agent tools on one memory, and offers team sharing as a paid hosted
tier. The agent saves and recalls memories through MCP tools and hooks. Nothing leaves the
machine unless the user turns sync on, and when sync is on the relay only ever holds ciphertext.

## Why Facta

**Same brain everywhere.** A laptop, a desktop, Claude Code, Codex, Cursor and opencode share one
memory, offline included, and merge when they reconnect.

**The op log is the product, not plumbing.** Every change to memory is a signed, replayable
operation. That one primitive gives:

- *Blame for agent beliefs.* Which agent, on which device, in which session, learned a fact, when,
  and what it replaced.
- *Recall as of a date.* "What did my agents believe before we switched frameworks?"
- *Personal sync.* Devices exchange ops.
- *Team features (paid).* A collaborator's proposal is a signed op on a pending branch, the
  approver's approval is a countersignature, and the audit log is the verified chain.

## Positioning

"Local-first memory for agents" alone does not set Facta apart. Facta leads with three things:

1. **An end-to-end encrypted, post-quantum relay.** The relay stores and forwards ciphertext. It
   never sees memory text, memory scopes, repository names, which memory an op touches, or the
   type of any op other than device-trust changes. Key
   agreement is hybrid X25519 + ML-KEM-768.
2. **Free sync through a relay you host.** `facta relay` or a Docker image runs on your own
   hardware. Syncing your own devices costs nothing.
3. **A signed op log.** Blame for every belief, a forget that propagates to every device, and
   governed team approvals built from signatures rather than from a trusted server.

### Open-core boundary

- **Free (AGPL-3.0-only):** everything local, the client protocol, the relay software, and sync
  through a relay you host, for your own devices. Shared groups (after v1) use the same open
  protocol and also work through a self-hosted relay; Facta Cloud adds the team control plane
  around them.
- **Paid (Facta Cloud):** a hosted relay plus a team control plane:
  - an SSO/SCIM directory that maps people to device keys;
  - membership and access requests;
  - relay-side policy enforcement on signed headers (for example, only keys holding a writer
    role may write to a governed group);
  - approval routing with notifications;
  - audit retention and export;
  - an admin console.

The control plane is a separate service in its own repository and is not AGPL. The free protocol
never depends on it. The first paid approvals happen in the local viewer and the CLI, where the
keys already are. The hosted console shows metadata, routes approvals and sends notifications. It
never holds keys.

## Constraints

- Open source under AGPL-3.0-only. Facta Cloud is the paid tier.
- Works with no network after a one-time `facta init`, which downloads the embedding model
  (about 110 MB quantized, 440 MB full precision).
- Sync never uses git as its transport. Facta owns its protocol instead of inheriting a tool's
  conflict model.
- Ports-and-adapters (hexagonal) architecture. The domain core has no I/O. Storage, embeddings,
  extraction, crypto, transport and clock are ports with swappable adapters.
- TypeScript. The repository uses bun; tests run with vitest under Node.
- Content rules:
  - Extraction sees only user prompts and assistant prose, never tool calls, tool results,
    thinking blocks or meta records. Tool output is where injected text lives.
  - Model answers are untrusted and always schema-validated.
  - Secrets are redacted before anything is stored or turned into an op.
  - Prompt text never goes in a URL.
  - Sessions outside a git repository never become memories.
  - Only interactive sessions are ingested. Scripted sessions (`claude -p`, Agent SDK runs) are
    never ingested.
  - In v1, transcript extraction reads Claude Code transcripts only, using an allowlist of
    interactive entrypoints. Other tools save memories through the MCP tools until each has a
    proven interactive-session signal.
- Install command: `npx --ignore-scripts @qvan-studio/facta <command>`. The package's binary is
  named `facta`, so after `npm i -g @qvan-studio/facta` the command is `facta`. The unscoped npm
  name `facta` belongs to an unrelated package and must never appear in docs as `npx facta`.
  - `--ignore-scripts` because `onnxruntime-node`'s install script downloads GPU libraries from
    NuGet on Linux x64, and when that download fails npx ends without showing why. Facta needs no
    install script.

## Principles

1. **Local is the product.** Remember, recall, hooks, the viewer and context injection all work
   with no network and no account (after `facta init`). The cloud is optional.
2. **Sync is an op log over Facta's own protocol, never git.** A remote is a Facta relay: one the
   user hosts (`facta relay` or a Docker image) or Facta Cloud. Sync runs in auto or manual mode,
   in both directions.
3. **Ops carry text, not vectors.** Each device embeds locally with the same model. Decisions that
   depend on vectors (dedup, supersede) are recorded in ops and never recomputed on replay.
4. **Extraction is local by default.** The running agent saves memories through the MCP tools.
   Transcript extraction is opt-in, with the user's own API key or Ollama.
5. **Storage is chosen for recall quality.** One SQLite file: FTS5 (BM25) for keywords,
   sqlite-vec for vectors, weighted reciprocal rank fusion (RRF) plus scope, pin and recency
   boosts. The design leaves room for entity links, time validity and a local reranker.
6. **The open-core boundary is fixed** (see [Positioning](#open-core-boundary)). The free protocol
   never depends on the paid control plane.
7. **Relays only see ciphertext.** Content is encrypted on the device. All search and ranking run
   on devices.

## Architecture

### Layers and boundaries

![Facta target architecture](architecture/2026-12-14-facta-target/facta-target.svg)

```
             ┌─────────────── inbound adapters ───────────────┐
             │ MCP (stdio shim → daemon) · HTTP /hooks /recall │
             │ CLI (facta init|status|push|pull|sync|export)   │
             └───────────────────────┬─────────────────────────┘
                                     │
                     ┌───────────────▼────────────────┐
                     │        application services     │  use cases: remember, recall,
                     │  (orchestrate ports, own the    │  update, forget, pin, prune,
                     │   transaction per use case)     │  sync, propose, approve, export
                     └───────────────┬────────────────┘
                                     │
                     ┌───────────────▼────────────────┐
                     │          domain core            │  Memory, Op, replay/apply,
                     │   (pure TypeScript, no I/O)     │  supersede-chain rules, RRF +
                     └───────────────┬────────────────┘  boosts + thresholds, prune policy
                                     │ ports
        ┌───────────┬──────────┬────────────┼──────────┬───────────┬──────────┐
      Store       Embedder   Extractor     Crypto    Transport    Clock
  (memories,         │          │            │          │           │
   ops, usage)    ONNX bge   Ollama/      noble      HTTP to     HLC
        │         (local)    BYO key      (X-Wing,   relay
  SQLite (FTS5+                          Ed25519)   in-memory
  vec, ops, usage)                                  (tests)
  in-memory
  (contract tests)
```

- **Domain core.** Pure functions and types. Outside itself it imports only `zod` and protocol types.
- **Boundaries are enforced.** A dependency-cruiser check in CI fails the build when:
  - the core imports anything outside the core except `zod` and type-only protocol imports;
  - application services import anything but the core, each other and `zod` (`app/snapshot` may
    also import the protocol package, for the snapshot wire format);
  - anything but a composition root (daemon, CLI and eval wiring) imports an adapter;
  - the core, application services, daemon or clients import the eval wiring, which skips dedup
    and redaction and is for the eval and the bench only;
  - the relay imports any workspace package but the protocol package, or anything but the CLI's
    `cli/wire.ts` (with `import()`) and the client's tests, which start one in-process, imports
    the relay.

  Package `exports` maps hide internals.
- **Application services.** One function per use case. They call ports only and own the
  transaction for their use case.
- **Ports.** TypeScript interfaces in the core's package, at repository-operation level (not one
  per SQL fragment). RRF, boosts and thresholds stay in the domain.

  | Port | Operations |
  |---|---|
  | `Store` | `transact(fn(tx))`: the only way to write ops and memories. `tx.ops.append(op)` and `tx.memories.replaceComponent(reduceComponent(...))` commit together or not at all. `tx.ops.restoreBody(op)` stores the content of an op that was applied without it, never of one whose body was dropped. One port covers memories, ops and usage because they share one database. |
  | `Store.memories` (reads) | `get(id)`; `heads(filter)` (browse and list, with paging); `scopeCounts()` (viewer); `nearestInScope(scope, vector, k)` (dedup on remember); `hybridSearch(query) → StoreCandidate[]`; `nearest(vector, scopes, k)` (per-prompt recall); `unfetchedHeads()` (live heads whose content never arrived); `contextCandidates(scopes, limit)` (session start; orders by pinned, then use count, then last active, before the limit, in one query because usage lives in the same database); `chain(id)` (history) |
  | `Store.ops` | Reads: `since(frontier)`; `frontier()`; `header(id)`. Inside `transact`: `tx.ops.append(op)`, `tx.ops.component(op)` (every op of the op's component), `tx.ops.dropBody(opId)` (for Forget, Trim and Expire). |
  | `Store.sync` | What sync must remember: envelopes, push states, held and rejected ops, the pull frontier. Reads here, writes on `tx.sync` inside `transact`. |
  | `Store.usage` | Keyed by component root id, so a remote `Revise` or `Supersede` keeps usage. `markSurfaced(ids, at)` (hook display); `recordUsage(ids, at)` (explicit recall); `usage(ids) → {useCount, lastUsedAt, lastSurfacedAt}`. Device-local. Written outside `transact`, best effort. |
  | `Embedder` | `embed(texts) → vectors`; `fingerprint` |
  | `Extractor` | `extract(transcriptSlice) → candidate facts` (optional) |
  | `Crypto` | `seal/open` (bodies), `signHeader/verifyHeader` (headers), `wrapKey/unwrapKey`, epochs, the recovery phrase and the key file (see [Keys and byte formats](#keys-and-byte-formats)) |
  | `Transport` | `createGroup`, `pushHeaders`, `pullHeaders(since, limit)`, `putBody`, `getBody`, `deleteBodies`, `putSnapshot`, `latestSnapshots`, `getSnapshot`. The HTTP adapter signs each request. |
  | `Clock` | `now()` (HLC), `observe(remoteHlc)` |

  `StoreCandidate` carries what the store knows: `{id, scope, pinned, createdAt, vectorRank,
  vectorSimilarity, textRank}`. The application service joins it with `Store.usage.usage()` to
  build the ranking function's `Candidate`, adding `lastActiveAt = lastUsedAt ?? createdAt`.
  Surfacing a memory in a hook never changes its recency; only an explicit recall does. For
  session context, usage ordering happens in SQL before the limit, which works because usage
  lives in the same SQLite file as the memories.
- **Atomicity.** Every local write is "append an op, then re-reduce its component" inside
  `Store.transact`, so an op never exists without its materialized state or the reverse. The
  SQLite adapter implements `transact` with a database transaction.
- **Store, Crypto and Transport are separate ports.** Transport moves opaque blobs. It never sees
  plaintext or domain types.
- **Two kinds of grouping, named differently.** A *memory scope* (`global` or `repo:<org>/<name>`,
  with nested groups kept, as in `repo:acme/platform/widgets`: 2 to 20 path segments, at most 300
  characters) is part of the memory and lives inside the encrypted op body. A *sync group* (a user's devices,
  or after v1 a shared group) is what the relay sees, as a random 128-bit id. Op headers
  carry the sync group id, never the memory scope.
- **The relay is a separate program** that imports no domain code. It stores and forwards
  encrypted blobs per sync group. The only code it shares with the client is
  `packages/protocol` (header and request codecs, canonical encoding, signature checks, golden
  test vectors), which imports nothing from either side.
- **Each storage adapter owns its schema and migrations.**

### Package layout

| Package | Contents |
|---|---|
| `packages/facta` | Core (domain, ports, application services), adapters (in-memory, SQLite, embedder, extractor), daemon, CLI, sync client |
| `packages/protocol` | Header and request codecs, canonical encoding, signature checks, golden vectors |
| `packages/relay` | The relay program (`facta relay`, `facta-relay`). Imports only `packages/protocol`. |

### Daemon

One daemon per machine (`facta daemon`). Agent tools connect through a thin stdio shim
(`facta mcp`); hooks and the viewer use HTTP. The model loads once and one sync loop runs,
however many agent tools are open.

- **Access control.**
  - The shim and CLI talk to the daemon over a Unix domain socket with mode 0600 (macOS, Linux)
    or a named pipe restricted to the current user (Windows). No TCP port is needed for them.
  - Hooks and the viewer use HTTP on 127.0.0.1 only. Hooks and scripts send the per-user token from
    `~/.facta/token` (mode 0600, created by `init`); the viewer sends its session cookie instead
    (see [Viewer](#viewer)), and only its page, its files and the launch-code exchange need neither.
    The daemon validates `Host` (it must be
    `127.0.0.1` or `localhost` with the daemon's port) and `Origin` (absent, or the viewer's own
    origin). This blocks DNS rebinding and cross-site requests.
  - Tests: a request with a foreign `Origin`, a wrong `Host`, or no token is rejected.
- **Lifecycle.**
  - `init` copies the package to a stable path, `~/.facta/versions/<version>/`, points
    `~/.facta/current` at it, and installs a user-level service that runs
    `~/.facta/current/bin/facta daemon`: a LaunchAgent on macOS, a `systemd --user` unit on
    Linux, a logon Scheduled Task on Windows. The service never runs from the npx cache, which
    can be evicted.
  - `init` copies the running package and its dependencies, not the whole `node_modules` around
    it. It leaves out `onnxruntime-web` and the other platforms' ONNX binaries, which never load.
    A linked install (pnpm, bun) is refused. An `init` older than `current` refuses before it
    changes anything. So do `init` and `upgrade` unless `current` is absent or Facta's (a link into
    this home's `versions/`, to a Facta version or to a deleted one): anything else there suggests
    that the home is another program's.
  - Each version holds its own copy of the Node that ran its `init`, in `bin/node` (`node.exe` on
    Windows). Agents, hooks and the MCP shim's daemon run it as `~/.facta/current/bin/node`, a path
    that never changes, so removing or upgrading the user's Node leaves an installed Facta working.
    `init` starts the copy once before it publishes the version. A Node linked to shared libraries
    (Homebrew, Linux distributions) cannot run from a copy: `process.config.variables` says so, and
    Facta then runs that Node where it is, and says to run `init` again if it is removed.
    `--system-node` asks for the same. An installed version keeps the Node it was installed with.
  - The installed entry finds its home in the `install.json` of its own version when `FACTA_HOME`
    is not set: a hook run without a shell cannot set variables on Windows.
  - To start fast, `facta hook` ships as one bundled file (`dist/hook-bundle.js`) and talks to the
    daemon over a plain socket, without `node:http`.
  - On Windows the pipe is named after the user and a hash of the home's path, and nothing else: a
    service may see another `USERPROFILE` than the user's terminal.
  - `init` changes Claude Code's MCP servers only through `claude mcp`. To see what is registered
    it reads Claude Code's state file (`~/.claude.json`, or under `CLAUDE_CONFIG_DIR`), because
    `claude mcp get` can start the server, and with it the daemon, before the user confirmed.
  - The service sets `FACTA_HOME` (the Windows task runs the `.cmd` launcher, whose entry finds it
    in `install.json`). There is one service per user and it belongs to one home: a definition
    naming another counts as not installed, and `init` leaves it alone. `launchd`'s domain and the
    `systemd` user manager do not follow `HOME`, so no command runs before this home's definition
    has been found, and a job or unit that is loaded with no definition here is left alone too.
  - A registering command that fails leaves the definition as it was before, or removes a new one
    and what was partly registered. A home whose first registration failed therefore has no
    service, and a changed definition is registered again by the next `init`. `init --no-service`
    removes this home's definition when the service manager does not have it loaded; a loaded one
    stays and is still used, and one whose manager cannot be reached from this session stays too,
    since it may be loaded.
  - Windows task names are shared by the whole machine, so the task is `\Facta-<user>-<hash>` in
    the root folder (a folder that another account made may refuse this one): the user name with
    every character outside `[A-Za-z0-9._-]` replaced by `_`, and 8 hex digits of the SHA-256 of
    the lower-cased name.
  - `schtasks` prints in the console's code page, so a path does not come back intact. The task's
    description carries the SHA-256 of the lower-cased home, and that alone says whose it is: a
    task under this user's name without it is someone else's. Another home is named only when the
    path read back matches its hash. A failing `/Query` is checked against the task list by name.
    When `/Create` is refused for a task that was not this home's, `init` says the service cannot
    be set up on this account, skips it and exits 0.
  - The Windows task runs `facta daemon --detach`, because a logon task that keeps a console
    program running keeps its window open. Without a user service manager (containers, WSL
    without systemd, a Mac with no GUI session) `init` says so and goes on. Lingering is never
    enabled.
  - Upgrades (`facta upgrade`, or `init` from a newer version) install the new version, switch
    `current`, set up the agents and the service again, and restart the daemon through the service
    manager (`launchctl kickstart`, `systemctl --user restart`, `schtasks`). Nothing spawns a
    competing daemon. When the new daemon does not report its version within 10 seconds, `current`
    goes back, the agents and the service are set up again with the old version's Node, and the
    command exits 1 with the log path. A restored daemon that refuses the newer package (another
    protocol) counts as up when `daemon.json` names its version. Without a service the old daemon is only asked to stop, so
    there is nothing to wait for and no rollback. `facta upgrade` run from the installed copy runs
    the latest package with `npx`, and an older package refuses to downgrade without `--force`.
    `--system-node` is per run: an upgrade does not remember it from the version before.
    `npm` and `npx` start in the Facta home, so a project's own `.npmrc` does not apply.
  - Windows searches the current directory, which may be a cloned repository, before `PATH`. So
    Facta starts `schtasks`, `taskkill`, `cmd.exe`, `npm` and `npx` by their full paths, and sets
    `NoDefaultCurrentDirectoryInExePath` for every batch file it runs, so that what the file
    starts by name (`node`, in npm's shims) is not taken from that directory either.
  - An old daemon that refuses the new version (another protocol) and that the service cannot
    replace is no reason to go back, since it would block any version: the new one stays, the
    command says which pid to stop, and exits 1.
  - When the service runs this home's daemon, `init` and `upgrade` let the restart replace it
    rather than stop it first: `launchd`'s `KeepAlive` would start another for the restart to kill.
    A daemon the service does not run is asked to stop first.
  - `init` asks a daemon of another version to stop, also when it is slow to answer, and never
    kills it.
  - With a service installed for this home, the shim asks the service manager to start the daemon
    and never spawns one of its own. It loads that code when it starts, because an upgrade may
    later prune the version it runs from.
  - If no service is installed, the shim starts the daemon itself under a lock file
    and waits up to 5 seconds, then fails with a clear message. The daemon must outlive the shim:
    on macOS and Linux it gets its own session; on Windows, where agent tools end the shim's whole
    process tree, the shim runs `facta daemon --detach`, which starts the daemon in a second
    process and exits. Hooks fail open: if the daemon is unreachable they do nothing and the agent
    keeps working. They never start it, and before sending the token they check that the pid in
    `daemon.json` is a live process of the same user, because the file survives a crash and the
    port may then belong to someone else.
  - A stopping daemon releases its lock only after it stops listening. So the shim waits while
    connections are closed and, as long as `daemon.json` (removed just before the lock) is there,
    starts its daemon again every second, all within the same 5 seconds.
  - At session end a hook hands the daemon the transcript's path, never its content. The daemon
    takes it only from a repository with a remote, and drops it while extraction is off (see
    [Extraction](#extraction)).
  - Shim and daemon exchange a protocol version on connect. The daemon accepts any shim with the
    same protocol major version. Otherwise the shim gets an error telling the user to run
    `facta upgrade`.
  - `facta uninstall` takes back what `init` set up, in this order: the agents' entries (so that no
    agent starts the daemon again), the service, the daemon, the programs, and with `--purge` the
    data. A hook, MCP server or table counts as this home's only when the script it runs is this
    home's `current` or lies under its `versions/`; a service, when its definition names this home,
    and on Windows when the registered task does, with or without its file. Everything else stays;
    of a service whose home cannot be told, the command that removes it is printed. A service that
    the manager cannot remove stays, and so do the programs. Two rules protect the user. The
    programs are deleted only when no hook of this home is left in `settings.json`, its service is
    not registered, its daemon does not answer and `daemon.json` names no live process, since a hook
    without its program fails on every prompt and a service without it restarts for ever. A leftover
    MCP entry does not hold them back. The data is deleted only when no daemon holds the database
    and no `current` of Facta's is left. Only what Facta made is removed, by `init`'s pruning too: a
    version folder with its `install.json` or package, a leftover named `<name>.tmp-<12 hex>`, and a
    `current` that leads into `versions/` to such a version or to nothing. A home named two ways (a
    link) is still this one: a script also counts when its real path lies under the real
    `versions/`, also when what it names is deleted. Only the Claude Code profile that
    `CLAUDE_CONFIG_DIR` names is changed, but every `.claude*` folder in the user's home is read:
    while one holds a hook of this home, the programs stay. `--purge` deletes only in a folder that
    holds `facta.db` or `keys/device.json` and is not the user's home or above it, and takes those
    two last. It deletes the names Facta creates (`home/data-files.ts`), never the home as a whole,
    removes a link as a link, and leaves a relay's data in `relay/`. A printed `npx` command carries
    `FACTA_HOME` when the home is not the default one (`cli/npx-for-home.ts`).
  - `FACTA_HOME` (default `~/.facta`) must be on a local disk: the single-instance lock and the
    database use SQLite locks, which are unreliable on network file systems.

### Viewer

The daemon serves the viewer. `facta viewer` asks the daemon, over the 0600 socket, for a
single-use launch code valid for 60 seconds, and opens
`http://127.0.0.1:<port>/viewer#code=<code>`; the fragment never reaches a request line or a log.
It never starts the daemon. The page exchanges the code for an HttpOnly, SameSite=Strict session
cookie and removes the fragment. The per-user token never reaches the browser. The viewer lists
memories by scope, searches them, shows history and blame, and pins, unpins and forgets; all else
is read-only. In the paid tier it is where approvals are made.

- **Sessions** are held in memory only, so a daemon restart ends them. They end after 30 idle
  minutes or 8 hours, and at most 8 exist. Codes and session ids are held as SHA-256 hashes, and at
  most 16 codes are outstanding.
- **The cookie** is `facta_viewer_<port>`. Cookies are not isolated by port, so another local
  server on 127.0.0.1 can receive it: that is why sessions are short and every POST also needs the
  `X-Facta-CSRF` header and an `Origin` equal to the address it was sent to.
- **Tabs** share that cookie, so running `facta viewer` again gives an open tab a new session. A
  POST refused as `bad_csrf` changed nothing: the page reads the current token and sends it once more.
- **Cross-site requests** (`Sec-Fetch-Site` `cross-site` or `same-site`) are refused.
- **Every answer under `/viewer`**, refusals included, has a `default-src 'self'` policy that
  requires Trusted Types, and forbids framing.
- **The page** is plain HTML, CSS and ES modules with no framework and no bundler. Memory text is
  untrusted: it enters the page as text nodes only.
- **Search** is a POST, so the query is never in a URL, and it records no use: browsing does not
  change recency.
- **A memory's page** says it was created when its oldest version was. Once its text is gone, as
  after a Forget, the page still shows its history and blame, without pin or forget.
- **The page's files** are read from the build output at daemon start. A missing one is logged and
  does not stop the daemon; the install end-to-end test checks that an installed copy serves them all.
- The launch URL, code included, is printed and is an argument of the platform's opener, so another
  local user who can list processes can see it. It works once and for 60 seconds.

### Extraction

Opt-in ([how to turn it on](extraction.md)). While on, the handoff writes one job row and a worker
in the daemon runs the jobs one at a time:

```
 hook route ──► ExtractionQueue ──► worker ──► read (allowed roots only) ──► filter ──► redact
                                                                                         │
                  redact what is sent ◄── slices ◄── redact again ◄── join to one line ◄┘
                          │
                      Extractor ──► validate ──► redact ──► memory service (source: extracted)
```

- A job is device-local housekeeping behind its own port: never synced, never part of an op
  transaction, and it holds the transcript's path, never its text. There is one job per session;
  it remembers how many entries are done, so a later handoff sends only what is new. A handoff
  that arrives while the job runs is noted on the row with the earliest time asked for: when the
  run ends, done or failed for good, the job is queued again for that time. A retry needs no
  note, because it reads the transcript afresh.
- A job the daemon stopped in the middle of is queued again at the next start and keeps its
  retries. After 5 such interruptions in a row it fails with `interrupted`, so a job that takes
  the daemon down cannot do so forever.
- Text is redacted in the form in which it is sent: a secret the patterns miss in the raw
  transcript can match once its lines are joined. That happens before slicing, so a cut cannot
  leave part of a value, and once more on each cut entry, because a cut can create a match.
- A key can end one entry and its value start the next ("I need the password:", then the reply).
  The start of that next entry is then redacted as the value, and its role label stays. This runs
  over the whole session, so it also holds across slices and across runs. It covers what the
  assignment rule would take after the key (one word or one quoted phrase), so a secret further
  into the reply is not caught.
- Nothing is saved until every slice was answered, so a failed extraction leaves no facts behind.
  A run that fails or stops while saving can be run again: its facts are then saved again, and only
  the duplicate check keeps them from doubling. That check needs an embedding.
- Redirects are not followed, and an error never carries a response body or the API key.
- The API key comes from an environment variable only.

### Security summary

- Local surfaces are reachable only by the current user: a 0600 socket or named pipe, and a
  loopback HTTP port guarded by a token (or the viewer's session) plus `Host` and `Origin` checks.
  On Windows the pipe uses the default ACL; access is gated by a token proof in the handshake.
- The relay authenticates every request with a device signature (see
  [Encryption and trust](#encryption-and-trust)).
- Content is encrypted on the device before it leaves. Headers are signed. Secrets are redacted
  before an op exists.

### Write path

```
 MCP shim / hook / CLI ──► app service ──► redactSecrets ──► build op (structure + content)
                                                   │
                               Store.transact(tx => {
                                 tx.ops.append(op)
                                 ops = tx.ops.component(op)            ── one path for early,
                                 state = reduceComponent(sortByKey(ops))   late and remote ops
                                 tx.memories.replaceComponent(state)   ── FTS rows written here
                               })
                                                   │ commit
                       embed queue (vectors)       ─┴─  sync loop: at an op's first push,
                                                        Crypto.seal + sign (header:
                                                        structureHash, contentHash), once;
                                                        then push header, then parts
```

An op is not sealed or signed when it is written, so a device without sync pays nothing for it
and ops written before sync was turned on are pushed when it is.

## Op model

- **Envelope.** A signed *header* plus an encrypted *body*.
  - Plaintext header, only what the relay needs:
    `{ v: 1, opId: UUIDv7, hlc, deviceId, syncGroupId, structureHash, contentHash, signature }`,
    plus `trustType`, `signerKey` and (except on `KeyEpoch`) `subjectKey` (a public key) on
    device-trust ops only. `deviceId` is the device's Ed25519 signing public key, so the relay and
    replicas can verify a header without a lookup table. It is the author, and the order key uses
    it; `signerKey` names the key that signed, which differs from the author on the first
    `DeviceAdd` (signed by the recovery key). Every other op is signed by `deviceId`. The
    signature covers the header, including both part hashes (hashes of the ciphertexts). The
    byte-level encoding is in `packages/protocol` (see its README).
  - Encrypted body, in two separately encrypted parts, each padded to a multiple of 256 bytes so
    sizes reveal little:
    - `structure`, kept forever: the op type, target ids, `prev`, the Forget's `versions`, the
      `manual` source flag, Touch kind, Expire cutoff, setting values and the original
      `createdAt`. This is everything `reduceComponent` reads.
    - `content`, droppable: the memory text, memory scope, kind, tags and origin (the agent and
      session that wrote it, for blame).
  - The relay cannot tell a `Touch` from a `Remember`, or which chain an op touches.
  - Because signatures cover hashes rather than parts, a content part can be dropped later and the
    chain of headers and structures still verifies and still reduces to the same state.
- **Order.** Every op has a total-order key `(hlc, deviceId, opId)`. "Wins" and "later" always
  mean a higher key.
- **Op types (personal sync, first release).**
  - `Remember{memory}`: a new chain.
  - `Revise{prev, memory}`: one atomic op for both update and dedup-on-remember. It creates the
    new version and supersedes `prev`. The authoring device computes the merged attributes (tags
    union, kind, and source stays `manual` if either was) and puts them in the body. Replay never
    recomputes them.
  - `Supersede{old, new}`: links two existing memories. Used only for duplicates found after a
    merge.
  - `Forget{target, versions}`: `versions` lists the version ids of `target`'s chain that the
    author's replica held. It forgets those versions and any `Revise` descendants of them,
    including ones created concurrently. A memory joined to the chain only by a `Supersede` the
    author had not seen is kept, and that link is dropped.
  - `Pin{chain, value}`: last writer wins by order key.
  - `Touch{chain, kind}`: a coarse, synced "still in use" signal (see [Prune](#prune)).
  - `Expire{chain, cutoff}`: prune's soft delete, revived by a later op (see [Prune](#prune)).
  - `GroupSetting{key, value}`: sync-group settings such as history retention.
  - `Trim{version}`: drops the body of an old, non-head version (history pruning).
  - `DeviceAdd{key, kemPublicKey, name}`, `DeviceRemove{key}`, `KeyEpoch{epochId, wrappedKeys}`,
    `RecoveryRotate{signPublicKey, kemPublicKey}`: device trust (see
    [Devices and keys](#devices-and-keys)). `DeviceAdd` carries the new device's key-agreement
    public key, so epochs can be wrapped to it, and a name for `facta status`.
  - The type field is versioned. The paid-tier types `Propose`, `Approve` and `Reject` are added
    with sharing, not in the first release.
- **Components.** The memories linked by `Revise` and `Supersede` form one component. `Pin`,
  `Touch` and `Expire` name any member. Inside a component, a *chain* is a connected group of
  versions that are not forgotten. A component normally holds one chain; it holds more only after
  a `Forget` dropped a `Supersede` link (see the apply rules). Pin, manual, Touch and Expire are
  evaluated per chain: Pin is last writer by order key across the chain, and the Touch and Expire
  rule is evaluated over the chain's ops. Without a dropped link this is the same as across the
  component. A component only ever grows, so its id stays stable even when a `Forget` splits
  its chains.
- **Decisions are recorded, not recomputed.** Replay never runs similarity search.
- **Apply rules.** The convergence test asserts these exact outcomes, not just that replicas
  agree.

  | Situation | Rule |
  |---|---|
  | Two successors of one head (`Revise` on two offline devices) | The higher order key becomes the head. The other becomes its predecessor. Shown in `facta status`. |
  | Near-duplicates created on two offline devices | Only the device that authored the newer memory (higher key) emits `Supersede{older, newer}` after merging. |
  | `Supersede` that would create a cycle (`new` already precedes `old`) | Ignored. |
  | The same `Supersede` pair emitted twice | Idempotent: applied once. |
  | `Forget` concurrent with `Revise`, `Supersede` or `Pin` on the same chain | Forget wins. The whole chain, including versions created concurrently, is forgotten. The authoring device lists its dropped versions in `facta status` so the user can re-remember the content deliberately. |
  | `Revise` or `Supersede` targeting an already-forgotten chain | Has no visible effect. The `Revise`'s version is forgotten as soon as it is created: its content is dropped, and the `Forget`'s author sees it listed as forgotten concurrently. The `Supersede`'s link is dropped. |
  | `Pin` racing `Revise` | Pin belongs to the chain, not a version, so successors inherit it. |
  | `Forget` of an already-forgotten chain | No-op. |
  | `Forget` concurrent with a `Supersede` that joins another memory to the chain | The joined memory is kept (it is not in the Forget's `versions`) and the link is dropped. |
  | Two components merged by `Supersede` with different pins | Pin is the last writer by order key across the merged component. |
  | `Expire` (prune) and any later op on the same chain | Expired only if the reduced chain is neither pinned nor manual and no op in it other than `Expire` or `Trim` has an HLC at or after the `Expire`'s cutoff. Otherwise it stays, or is revived. Ops the reducer ignored or dropped (a cycle, a duplicate link, a link dropped by `Forget`) do not count. |
  | Fork: two successors of one head | The demoted successor is never trimmed until the user has seen it in `facta status`. Auto mode resolves silently and logs it. |
- **Clock skew.**
  - HLC absorbs normal skew: each device advances its clock on receiving a later HLC.
  - A device never emits an HLC more than 5 minutes ahead of its own wall clock. If its stored HLC
    is already beyond that (its clock was once wrong), it stops writing, and the refused write tells
    the user to set the clock right if it is wrong, how long to wait until writing works again, and
    last, if that is too long, to run `facta device reset`, which gives the device a new id (see
    [Devices and keys](#devices-and-keys)). The new id's clock starts from the wall time: a clock
    is seeded from the frontier without the far-future ops of other ids (`localSeed`), so only the
    device's own stored ops can block its writes.
  - A received op more than 5 minutes ahead of the local clock is *held*, not rejected. It waits
    in a pending queue, is applied once the local clock catches up, and is shown in `facta status`
    meanwhile. Every replica eventually applies it, so they still converge.
  - A held op's HLC is not observed until the op is applied, so a skewed peer cannot drag other
    clocks forward. `facta status` names any device whose ops are held, with its clock offset.
  - The property test includes a skewed-clock device and asserts the receiver's clock is not
    pulled forward.
- **Idempotent apply.** Insert-or-ignore on `opId`.
- **State is a function of the op set, not arrival order.**
  - The domain's pure `reduceComponent(ops sorted by order key) → ComponentState` defines a
    component's state.
  - Every write, local or remote, appends the op and re-reduces that op's whole component inside
    `Store.transact`, replacing its materialized rows. There is no incremental apply path, so
    late and early ops take the same code path.
  - An op whose target has not arrived yet, or is itself held (clock skew, unknown signer), waits
    in the pending queue until its target is applied.
  - The property test delivers ops out of order and with missing dependencies.
- **Redaction runs before an op is created.** A secret inside an op body would spread to every
  device.
- The generic `key: value` rule matches secret-named keys only, so another key in front of one
  (`config: password: …`) cannot take it as its value. The value may be indented on the next
  line. After a blank line it counts only when it is quoted or alone on its line, so a sentence
  in a later paragraph stays readable; an unquoted secret followed by more words there is missed.

### Component lifecycle

```
 Remember ──► live ──Revise/Supersede──► live (new head; old version = history)
   │            │ Expire (stale, not pinned, not manual)
   │            ▼
   │         expired ──any later op (Touch, Pin, Revise, Supersede)──► live
   │            │ 90 days standing → deleteBodies (content gone, structure kept)
   ▼            ▼
 Forget{versions} ──► those versions + Revise descendants forgotten; Supersede-joined others kept
```

## Prune

Usage counters (`use_count`, `last_surfaced_at`) are device-local, so they cannot drive deletes
that sync. Prune works from synced signals instead.

- **Touch ops.** `Touch{chain, kind}` carries two signals:
  - `kind: used` is emitted the first time a device explicitly recalls the chain.
  - `kind: surfaced` is emitted when a hook shows the chain, at most once per chain per device per
    30 days.
- **Keeper rule.** A chain is kept if it is pinned, or its source is `manual`, or it has any
  `used` Touch, or its creation or latest `surfaced` Touch is within 180 days. Anything else is
  stale. A memory recalled even once is therefore never auto-deleted.
- **Prune never emits `Forget`.** It emits `Expire{chain, cutoff}`, a soft delete distinct from a
  user's forget. A chain is expired if and only if:
  - some `Expire` names one of its versions;
  - the reduced chain is neither pinned nor manual; and
  - no op in it other than `Expire` or `Trim` (a `Touch`, `Pin`, `Revise` or applied
    `Supersede`) has an HLC at or after that `Expire`'s cutoff.

  This is a function of the op set, so a `Touch` from a device that was offline revives the chain
  on merge, whichever order the ops arrive in.
- **Content after expiry.** An expired chain's content parts are kept for 90 days. Then the
  device that sees the `Expire` still standing sends a signed `deleteBodies` for them. Revival
  within that window restores content. The relay never drops content on a timer. A device offline
  for longer than that bootstraps from a snapshot anyway (see [Sync](#sync)).
- **A used chain's content is never dropped**, and no relay delete is asked for it, even while the
  chain is expired. That state comes from a stale device: one that had not seen a `used` Touch
  older than its `Expire`'s cutoff. The reducer still calls such a chain `expired`, so it stays
  out of recall until a later op revives it.
- **History pruning.** Old, non-head versions older than 90 days become `Trim{version}`, which
  drops the version's body and keeps its header. Whether history is trimmed is a sync-group
  setting (`GroupSetting{history: trim | keep}`, last writer wins), so no device trims what the
  group decided to keep. Until a group writes the setting it is `keep`: trimming is opt-in.
  Devices emit `Trim` only while the setting is `trim`.
- **Local housekeeping.** Records of finished extraction jobs are deleted after 30 days: at each
  daemon start and, while extraction is on, every 24 hours. They are local and never synced.
- **Any device may run prune.** Duplicate `Expire` and `Trim` ops are idempotent.
- **Schedule.** The daemon prunes 10 minutes after start when its last run is more than 20 hours
  old, then every 24 hours plus up to an hour of jitter, in every sync mode. A run emits `Expire`
  and `Trim`, then drops content that has stayed expired for 90 days (by the local wall clock),
  and records `lastPruneAt`.
- **A log that is not caught up.** With a relay configured, a run, scheduled or started by hand,
  emits, trims and drops nothing until this device holds its group's log up to the last page by a
  pull that finished within the last 24 hours, and nothing while a pull runs: a later page can
  revive an expired memory or replace the history setting, and dropped content never comes back. A
  pull clears the mark in the transaction that applies a page, and sets it again, with the time,
  when it reaches the last one. What a snapshot brings clears the mark in the same way, and only the
  pull that follows it can set it. While a join waits for its check, the daemon cleans nothing,
  however far the log was pulled. The age is what stops a device that is offline, or whose pulls fail
  before the first page, from cleaning on an old log; a time ahead of the clock counts as too old,
  so a clock that was set back waits for the next pull. Delete requests that only an `Expire`
  justifies wait by the same rule. Every transaction that emits, trims or drops asks again, and a
  run that a pull starts during is abandoned. A scheduled run that had to wait is tried again 10
  minutes later. In manual mode the daemon never pulls by itself, so cleaning runs only within a
  day of a `facta pull` or `facta sync`. `facta status` says when cleaning is waiting.
- **Held ops.** A `Trim` is also not emitted while a held op is unread or is a group setting.
- **Forks.** A demoted fork successor is trimmed by a device only once a human `facta status` on
  that device has listed it.
- **Tests.** A memory recalled on device A within the window is never expired by device B's prune,
  including when A was offline when B ran prune (A's `Touch` arrives later and revives it).
- Usage counters stay device-local for ranking. A newly enrolled device starts with no usage
  history, so its recency ranking warms up over time.

## Retention contract

What survives each removal, and what blame and recall as of a date can still see:

| Event | Content part (text, scope, kind, tags) | Header + structure part (who, when, what type, which chain) | Blame / as-of recall |
|---|---|---|---|
| `Forget` | Dropped on every device and deleted from the relay | Kept forever | Shows "forgotten by device X at T"; no content |
| `Trim` (history pruning) | Dropped | Kept | Shows the version existed and who wrote it; no content |
| `Expire` left standing 90 days | Deleted by a signed `deleteBodies` | Kept | Shows the chain expired; no content |
| Snapshot bootstrap | Only current heads' content is fetched | All headers and structures are in the snapshot | Full blame and chain linkage everywhere; older content only where a device still holds it |

Headers and structure parts are small (a few hundred bytes, estimated) and kept forever, so the
signed chain always verifies and every replica reduces to the same state. Content history is only
as long as retention allows. That is the deliberate trade-off between "the op log is the product"
and "forget means forget".

- **One path per deletion.** `Forget` and `Trim` drop content when the op is applied, local or
  remote. Expired content is dropped only by the prune job, per chain, once the qualifying
  `Expire` is 90 days old, and never from a chain with a `used` Touch. Neither writes anything but
  the drop and a queued relay delete.
- **A held revival keeps the content.** While this device holds any op it has not applied whose
  `hlc` is at or after an `Expire`'s cutoff, it neither drops that chain's content nor sends a
  delete that only that `Expire` justifies.
- **Relay deletes** are queued by every device that drops content and sent once the relay has the
  op's header and all of the `Forget`, `Trim` or `Expire` that justifies it, at most 1000 per
  request. A `Forget`'s or `Trim`'s delete goes before the pull of a sync cycle. A delete that
  only an `Expire` justifies goes after a pull of that cycle has succeeded and the log is caught
  up, and is checked again then: after a revival the relay keeps the content, although this device has dropped its own
  copy. A queued delete whose reason becomes a `Forget` or `Trim` waits for that op instead.
  Content the relay never got (the op was completed without it) is always deleted, revived or not:
  there is no copy there to keep, and without the delete readers would wait for it for good.
- **A head without content** is returned by no recall, context or head listing, so the `heads`
  count and digest of `facta status` leave it out. History and blame still show the version and
  its author. A replica that bootstrapped from a snapshot counts the same heads once its backfill
  is done.

## Sync

- **Auto mode.** The daemon pushes new ops and pulls remote ops whenever a remote is reachable.
- **Manual mode.** `facta status` shows pending outbound and inbound ops as a readable diff.
  `facta push`, `facta pull` and `facta sync` move them.
- Both directions always: local to remote and remote to local.
- **Remotes.** A relay you host, or Facta Cloud.
- **Pull protocol.** Frontier-based. The relay keeps an append-only header index per device, and a
  client asks for everything after its per-device HLC frontier. With few devices per group this is
  simple and exact. Merkle range sync is the upgrade if groups grow large.
- **Snapshots.**
  - Any enrolled device may produce one when more than 10,000 ops or 30 days have passed since the
    last snapshot it saw.
  - A snapshot bundles every header and structure part up to its frontier (the highest HLC seen
    per device) into one signed blob. For each head it adds a *reference* to the content part that
    created it (`opId` + `contentHash`), not the content itself.
  - A snapshot carries no materialized state. The receiving device runs the same
    `reduceComponent` over the structures, so there is no "base state plus tail" path.
  - A Merkle root over the included headers is signed by the producing device.
  - Content is always fetched from the per-op blobs, so deleting a forgotten memory's blobs
    removes it from every snapshot too.
  - The relay keeps the two most recent snapshots per sync group. If two devices produce
    snapshots at once, both are kept. A client picks the one whose frontier covers more ops and
    replays the log tail after it. Apply is deterministic and idempotent, so either choice
    converges.
  - Verification on a new device:
    - the producer's signature must come from a trusted key (the trusted-device list is rebuilt
      from the snapshot's own device-trust headers, starting from the recovery key);
    - the Merkle root must match the headers;
    - every structure part and every head's fetched content must match the `structureHash` or
      `contentHash` in a header signed by a trusted device.

    A new device cannot prove the snapshot omits nothing. That rests on the producer's signature.
    Omitted ops still arrive with the tail, because the tail pull starts at the frontier the device
    had **before** the snapshot (empty for a new device), not at the snapshot's: a per-device
    frontier would skip an op left out below it. Headers already stored are skipped without
    fetching their bodies.
- **Resync after a long gap.**
  - The relay keeps every structure part forever and every content part until a signed
    `deleteBodies` removes it (Forget, Trim, or an Expire left standing for 90 days). Nothing
    expires on a timer.
  - A new device, or one offline for a long time, bootstraps from the latest snapshot and the
    tail.
  - Ops it created offline and never pushed are kept, then re-applied after the snapshot under the
    normal apply rules. An op touching a chain forgotten during the gap is ignored and listed in
    `facta status`. Nothing is discarded silently.

### Snapshots in the client

`app/snapshot` makes, checks and applies them; `packages/protocol` holds the wire format and the
Merkle tree (its README, "Snapshots"). Snapshot ops go through the same opening, hold rules and
commit as pulled ones, which `app/sync` passes in: `app/snapshot` never imports `app/sync`.

- **Produce**, after a successful `sync` cycle: when more than 10,000 applied ops or 30 days lie
  beyond the last snapshot the device saw, and at most once a day plus up to 6 hours. The relay's
  listing counts as seen, when a trusted device signed its manifest: the largest header count and
  the newest creation time are remembered apart, so one group makes one snapshot per 30 idle days,
  not one per device. It includes the applied ops the relay has, never held or unpushed ones, and
  reduces the heads from exactly those: an unpushed local op must not change which content a
  receiver is told to fetch. A 429 is tried again after its `retry-after`, a day later at most, and
  a relay that could not be reached or failed (5xx) after an hour. A snapshot that cannot be built
  (too large, a clock ahead, any other failure) never fails the cycle: it is logged, `facta status`
  shows the code, and it is tried again a day later. So is one the relay refuses for good (413,
  over quota).
- **An upload has 60 seconds**, the relay's limit for a whole request, and the client gives it no
  longer. One that runs out of time, or whose connection is cut while it is being sent, waits the
  full day and is shown as too large for this connection. After 5 in a row the device stops until
  `facta sync --resync`, or until it is no longer due to make one (another device did).
- **Remembered times** are never trusted past now: a producer's future `createdHlc`, or times this
  device stored while its clock ran ahead, must not switch a trigger off.
- **Take one**, after the push and before the tail pull, when the device holds no op another device authored (trust ops
  aside), when its last successful pull is more than 90 days old and a newer snapshot exists, or on
  `facta sync --resync`. Every listed id is remembered once applied, produced or rejected, for as
  long as the relay lists it, so none is downloaded twice; `--resync` asks for all of them again.
  The id is the listed one: the blob served need not carry it. The listed one with more headers is
  tried first, then the other.
- **A snapshot only saves work.** It never holds local ops back, because the push goes first, and
  a download that fails never stops the pull. What a resync or a long gap asked for, and a
  half-applied one, is tried again on later cycles. A listed id is given up after 5 failed
  downloads (of the blob or of its content) in a row without storing anything. A transfer that ran
  into its time limit (300 seconds for a blob), or was cut off after it had begun, is a failed
  download. A failed listing, a relay that cannot be reached and a rate limit never count. A given
  up id is not downloaded again while it is listed, unless `--resync` asks. `facta status` shows
  `unavailable` or `incomplete` with the date: a resync that did not take its snapshot does not
  look as if it had.
- **A snapshot this device cannot check is not rejected.** If its own key ring cannot be read, it
  is tried again on later cycles without limit (`key-failure`). If the heads section is sealed
  with an epoch whose key has not arrived, the tail pull may bring it, so it counts like a failed
  download (`unknown-epoch`).
- **Verify** before applying anything. The listing alone rules out another group, a bad manifest
  signature and a producer this replica knows was removed, without a download; everything else is
  checked on the blob. If no listed snapshot passes, the ordinary pull brings every op, and `facta
  status` shows why the last one was refused and when. The warning goes when a snapshot is applied,
  or once a later pull has succeeded and the relay no longer lists the rejected one (asked at most
  hourly). A warning about a listing that failed goes once one is answered, unless a resync is
  still outstanding.
- **Apply** fetches content for heads only, at most 300 a cycle, so requests remain for the tail
  pull. Every op is stored at once; the heads beyond that are stored without content, and their ids
  are remembered for the fetch below. An op a snapshot brought is stored like a pulled one, so prune
  treats it the same and relay deletes it justifies are sent. A head whose content the producer
  dropped for retention is not listed, and content the relay says is gone is recorded as after a
  pull; content that was never asked for is not. It uses the content of an op already held in the
  pending queue instead of asking or dropping it. What was fetched before a failure is committed,
  so each attempt gets further, also when the relay's rate limit is below that. Versions that were
  not heads are stored without content.
- **Content never fetched.** A version stored without content can become a live head later (a tail
  `Forget` dropping a `Supersede` link). After a pull, such heads are fetched, and so are those a
  bootstrap left for later (expired ones included), at most 100 a cycle, and checked against the
  signed header. Until one arrives its memory has no text here. One the relay no longer has (410) is remembered and not
  asked for again, and recorded as content gone, without counting as an error. One this device has
  forgotten, trimmed or expired away is never asked for. Nothing local is deleted.
- **Resync** notes the unpushed ops before pushing, when a bootstrap is asked for, left over or due
  after a long gap; after a pull that reached the last page, those the reducer
  ignores because their chain was forgotten are listed by `facta status` under "ignored after
  resync", with the text they held. While an op that may be that `Forget` is still held, the note is
  kept for a later pull. A pull that stopped short settles nothing, and does not count as the last
  successful pull.

### The sync client

`app/sync` is the one place remote ops enter a replica; it writes them through the same
`applyOpsInTx` as local writes.

- **Push** moves each local op through `unsealed → sealed → headers-pushed → complete`, saved after
  every step. An op is sealed and signed once: sealing is random, so sealing again would change
  the hashes its header signs. The envelope is stored before any request, and the content
  ciphertext is dropped once uploaded. The store never saves content in the envelope of an op
  whose content was dropped. Content that was dropped before its upload is never sent: the
  structure goes, the op is `complete`, and the queued relay delete follows once the op that
  removed it is on the relay (`facta push` and every sync cycle send it), so peers get 410 and
  apply the op without it instead of waiting. A header the relay has a different version of is
  marked `conflict`, never retried, and leaves the outbox.
- **Trust ops in a push.** A push first reads the `KeyEpoch` ops of the log and takes up their
  keys, so that it seals with the newest epoch this device holds. One exception: an op ordered
  before a `KeyEpoch` of this device that introduces that epoch is sealed with the one before it,
  because that `KeyEpoch` has not left yet and the relay may never take it. A `DeviceRemove` and the
  `KeyEpoch` behind it go in one request, so the relay never has one without the other to hand
  out, and a full group accepts both out of the relay's reserve. After a refusal over quota, trust
  ops are still sent, with what is queued before them, as far as the relay takes it. A trust op's
  content is empty: a puller does not ask for it, and the op is complete even when the relay
  refuses that part over quota.
- **Pull** checks each header (sync group, not stored yet, signature, signer in `knownSigners`,
  and the relay's rule for who may write under a device id) before fetching anything, then the
  body hashes, decryption, the op schema and the trust fields. A header is applied, held or
  rejected, and the frontier moves in the same transaction. A header is verified only when a
  trusted signer that may write under its `deviceId` signed it, and, past the drift cap, only when
  that signer is the device itself or the recovery key (a `device-add` under another device's id
  is allowed from any signer, and a `device-remove` also from a recovery key that a rotation
  brought in). An unverified header more than 5 minutes ahead does not move the
  frontier, or one forged header could hide all of a device's later ops. A header from an unknown
  key never takes the place of a known signer's header with the same `opId`. If the relay fails
  part way through a page, the part already done is kept. Screening yields to the event loop
  every 25 headers, so a large page does not stall the daemon.
- **Only the op's own bytes reject it.** A part that does not decrypt or parse is rejected. A
  failure of this device (the key file, the file system) ends the cycle like a transport error:
  the headers already done are kept, and the rest, held ops included, stay as they were.
- **A refused push still pulls.** When a sync cycle's push is refused in a way that leaves reading
  unharmed (`over-quota`, `payload-too-large`, `out-of-order`, `forbidden`, `hash-mismatch`,
  `conflict`), the cycle pulls and then reports the push error. `offline`, `unauthorized`, `rate-limited` and
  other failures end the cycle.
- **Trust ops the relay will never take.** A `forbidden` answer that names an op leaves that op
  behind for good in two cases: another key signed it (a lost rotation, a dead reset), or it is a
  trust op that this device's own replay ignores too (made after its own removal, which it had not
  seen). The op is removed from the log, recorded as rejected, and the rest is sent. The second
  condition means a relay cannot make an authorized removal disappear by refusing it. One op that
  another key signed stays: the removal of the genesis key under the current recovery key, which a
  restore needs to find where the log starts. Its refusal shows in `facta status`, and what is
  behind it waits. That key is the one of this device's replay, leaving out rotations recorded as
  refused: the removal of such a rotation is dropped. When a
  `KeyEpoch` leaves the log (here, below, or in a rotation taken back) and no other op names its
  epoch, the current epoch goes back to the newest one the log still names, and what is sealed and
  not sent is sealed again. Its key then leaves the key file, unless something here was sealed with
  it (sent or not, because the answer to a push can be lost), or this device has added a device
  since, which pairing hands every key to. The current epoch always stays.
- **Re-wraps and re-keys in a full group.** The relay keeps no reserve for a `KeyEpoch` that no
  `DeviceRemove` precedes in its request. When a request is refused as `over-quota`, such re-wraps
  ahead of any `DeviceRemove` in it are removed from the log and made again later, so they hold
  nothing back. So is an automatic re-key's new epoch while a `DeviceRemove` waits to be sent,
  unless the request holds a `RecoveryRotate`: the removal brings an epoch of its own. Trust ops whose headers the relay has but whose bodies it refused do not hold back the removals
  behind them either.
- **Forgetting in a full group.** After an `over-quota` refusal, push still sends the `Forget`,
  `Trim` and `Expire` ops behind the refused upload, so their deletes can free space. The quota is
  what the cycle reports, whatever the relay refuses next, so the pull still runs. Headers go in
  batches, one at a time once a batch is refused, in `hlc` order and none is passed over: the relay would refuse it as out-of-order for good. The
  relay keeps no quota reserve for these ops (each takes about 1 KB: header, structure and
  content), so when the group has no room left for a `Forget`, or for a header ahead of it, the
  `Forget` waits and so does its delete. Then only a larger `--max-group-bytes`, or a delete whose
  op is already on the relay, makes room.
- **Held ops** (`awaiting-body`, `unknown-epoch`, `unsupported-type`, `unknown-signer`,
  `clock-ahead`, `missing-dependency`) are looked at again in the same cycle once something
  applies, or later. A missing body is retried with backoff.
- **Held trust headers.** A header states its type and subject under its signature. So the key a
  held `DeviceAdd` names may sign already, and its `KeyEpoch` wraps are opened: the add's body may
  be sealed with an epoch that only that key will send.
- **Gone content** (410) applies the op without its content and is not asked for again. The
  client cannot check the delete that caused it, so it records the op until its own reduced state
  explains it, and `facta status` warns about one still unexplained after 7 days. An `Expire` of
  the same component that was 90 days old when the content was seen as gone also explains it,
  even if a later revival set it aside. A content the
  device already holds is never dropped because a relay says so.
- **A gone structure** is never applied: the op is held, asked for again at most once a day, and
  shown in `facta status` as an error.
- **Bootstrap ops are stamped just before the oldest op already stored.** The relay takes a
  device's headers in rising `hlc` order only, and the bootstrap ops reach it first.

### The sync loop

The daemon runs the client; the CLI only asks it (`facta push`, `pull`, `sync`, `status`) over the
socket, so two processes never push. `facta device reset`, `facta recovery restore` and `facta
recovery rotate` change keys, so they stop a running daemon, hold its lock until they are done and
start it again. They also start it again when they give up because another command holds the lock.
`facta pair` and `facta join` are the exception to "the CLI
only asks": they write the `DeviceAdd`, or drop an unregistered bootstrap, themselves, and still
leave every push and pull to the daemon when one runs. `config.json` holds `relay: {url}` (set by
`facta init --relay`) and `sync: {mode, intervalSeconds}` (`auto` and 30 by default; 1 to 86400).
The daemon reads it again on every `sync.*` request and before every cycle it starts on its own,
so switching to manual or removing the relay stops the next one; an invalid file keeps the earlier
settings. A key file that could not be read when the daemon started is tried again the same way.

- **Auto mode** runs `push → relay deletes → pull → relay deletes of expired content → push` 5 s after start, every interval, and 2 s after the last of
  a burst of local writes. Every cycle first finishes a registration that is still pending. One
  cycle runs at a time, those the CLI asks for included. A run that pushes nothing (`facta pull`, a
  registration) leaves a pending write's 2 s trigger in place, and a write made while sync was
  failing gets it back at the next success that did not push it.
- **After a failure** the next cycle waits with full jitter (ceiling 5 s, doubling, at most
  15 min), at least as long as a 429's `Retry-After`. The relay's time is kept on its own: a later
  failure or a settings change does not shorten it, and only a pull or full cycle that succeeds
  clears it. A 429 met by `pull --dry-run` is kept too. Local writes do not cut the wait short; a
  command does run at once.
- **A removed device** gets a 401 from the relay, or finds the removal in its own log. Sync then
  says that the device was removed, and the loop is parked: no timer and no wait after a write,
  until a sync command succeeds or the settings change. A 401 that a wrong clock explains is an
  ordinary failure. Local memory keeps working.
- **Manual mode**, or no relay, sets no timer.
- **Status** lists what waits and why: pending pushes, held and rejected ops with device names and
  clock offsets, forks, versions a `Forget` removed that its author had not seen, and the indexing
  backlog. Each list is capped so the answer fits one socket frame (50 pending pushes, 500 of each
  other), and `totals` gives the real counts, so the CLI says how many entries are left out. Forks
  not seen yet are listed first. They count as seen once the reply has reached a person's
  `facta status`, which then says so (`sync.forksSeen`, and `sync.ignoredSeen` for ops ignored after a resync; `--json` marks
  nothing). `sync.retention`
  adds the last prune, the queued relay deletes, unexplained gone content and lost structures.
  Forks and dropped versions are reduced from the op log when asked, not stored.
- **Comparing replicas:** `status --json` gives the frontier and `heads`, the count and SHA-256 of
  the live heads and their pins.
- **`init --relay`** takes `https:`, or `http:` for this machine.
- **Create token.** A relay with `FACTA_RELAY_CREATE_TOKEN` set creates a group only for a request
  that carries it. `init --relay` reads the same variable from its environment, sends it in the
  `facta-create-token` header of `POST /v1/groups` and on no other request, and hands it to a
  running daemon with that one `sync.register` call. It is never stored, logged, printed or taken as
  a flag; `init` removes it from its environment before it starts any program, and the MCP shim
  does not pass it to a daemon it starts. A later automatic try to register goes without it and
  fails with a message that names the variable.
- **One relay per group.** The origin is stored when the registration succeeds, and changing relays
  is not supported: the sync client sends nothing to another origin, whatever `config.json` says,
  and `init --relay` refuses it. Until a group is registered a mistyped URL can be corrected. A
  group registered before the origin was stored is checked with the relay (one signed pull), and
  the origin is stored only once it answers. `facta join` stores it as it takes up the group, and
  discarding the device's own group clears it.

### Relay data per sync group

```
 header index (append-only, forever) ── structure blobs (forever) ── content blobs
                                                                     (until signed deleteBodies:
                                                                      Forget, Trim, Expire+90d)
 snapshots: headers + structures bundle + head content refs, signed Merkle root (2 kept)
 pairing mailbox: 128-bit id, 10-min TTL, the only unsigned data endpoint
```

### Relay rules

The relay applies these itself; `packages/relay/README.md` lists the endpoints and settings.

- **Signed paths are literal.** The signature is checked over the path exactly as received, never
  a decoded or normalised form. The relay is served at the root of its origin, and no signed route
  takes a query string.
- **Group creation is trust on first use.** The genesis and the first `DeviceAdd` are signed by
  the recovery key, and the request by the device that op adds.
- **Trust.** The list always equals `replayTrust` from the genesis recovery key over the stored
  trust headers: a header that sorts after all of them is applied as one step, a late one replays
  everything. A trust header the replay ignores is refused, not stored.
- **Who may write under a device id.** A header's `signerKey` may differ from its `deviceId` only
  when the signer is the current recovery key, or the header is a `device-add` whose `subjectKey`
  is its own `deviceId` and that id is new to the group: not trusted and with no stored header
  (device reset). Otherwise one trusted device could push a far-future `hlc` under another's id
  and block it for good.
- **Limits that leave room to revoke and recover.** A group holds at most 5,000 trust headers and
  its storage quota. Both have a fixed reserve above them (100 headers, 64 KiB) that covers exactly:
  - a `device-remove` whose subject is a currently trusted key;
  - a `recovery-rotate` signed by the current recovery key;
  - a `device-add` signed by the current recovery key;
  - a `key-epoch` that comes after one of the three in the same push batch. A header that was
    already stored (`duplicate`) does not count;
  - the structure body of any op accepted through this reserve, those four alike, once its header is
    stored. The `key-epoch`'s holds the wrapped epoch keys, which the other devices need.

  So a full group can still revoke a device, and a user who lost every device can enroll a new one,
  which can then free space with `deleteBodies`. A client must push a revocation and its
  `key-epoch` in one batch. Headers and bodies share the same 64 KiB, and a body that does not fit
  gets 429 until content is deleted. Group creation does not use the reserve. A trusted device can
  use the reserve up too.
- **Order per device.** A new header's `hlc` must be greater than the newest stored `hlc` of its
  `deviceId`, so a frontier pull never misses a header behind the frontier. A batch is all or
  nothing.
- **Retention.** Headers are append-only (database triggers). A content part goes only on a
  `deleteBodies` signed by a trusted device (not the recovery key) and stays refused afterwards;
  a structure part can never be removed.
- **Snapshots.** A trusted device uploads only its own (`producerDeviceId` is the request signer).
  The relay checks the ids, keeps the two newest by upload order and verifies neither the signature
  nor the Merkle root. The manifest is at most 64 KiB of JSON, as sent and as stored, and 8 levels
  deep, because every listing sends it whole. An upload counts against the quota, blob and stored
  manifest, net of the snapshot it replaces, and has no reserve.
- **Reading an upload.** The relay never parses the whole blob: a few bytes of JSON can expand to
  hundreds of bytes of heap. One pass finds the top-level `manifest` and `signature`, without
  building objects and giving the event loop a turn every 4 MiB, and only those two are parsed. The
  blob must be UTF-8 and one JSON object, its strings and brackets closed, with neither member named
  twice (also with escapes), so the relay and a client never read two different manifests. The rest
  is opaque to the relay, not even checked to be valid JSON: the receiving client verifies it.
- **Admitting an upload.** The relay holds a whole snapshot in memory, so before it reads one the
  auth headers must be complete, well formed and inside the time window and name a key of the group,
  a token is taken from a per-group upload limit (apart from the limit on signed requests, so this
  unproven claim cannot use that up), and one of the slots must be free: one upload at a time per
  group, four in all. Otherwise it answers 401, or 429 with `retry-after`, and the client tries
  again. The signature is still checked once the body is there.
- **Recovery lookup.** Signed by a recovery key; the answer is the ids of the groups that have it as
  their current recovery key. Any other signer gets the same 401 as every authentication failure.
  Nothing proves that whoever sent a `recovery-rotate` holds the new key, so a group can name a
  recovery key that is not its owner's: a client must verify a group before it trusts it. The
  client pulls the group's trust headers, drops those of another group or with a wrong signature,
  and takes the genesis key to be the key whose removal this recovery key signed, or else this
  recovery key itself, which must then have signed a `DeviceAdd`. The trust replay over those
  headers has to end at this recovery key. Only the phrase's owner can sign with it, and each
  signature covers the group id, so a relay cannot make up a group around a public key it has
  seen. It can still hide newer headers, as it can from any device.
- **Pairing mailbox.** In memory only. Each slot takes one message of its own schema, once. A slot is
  at most 64 KiB and a mailbox 256 KiB; it lives 10 minutes; at most 1,000 are open; requests are
  limited per client address (IPv6 by its /64; behind a trusted proxy, the last `x-forwarded-for`
  entry).
- **Liveness.** `GET /healthz` is unsigned and returns liveness and the wire protocol version,
  nothing else.
- **Files.** Body and snapshot directories are named by the hex of the group id, not its base64url text: two
  ids that differ only in case must not share a directory on a case-insensitive file system.

## Devices and keys

- **Key hierarchy.**
  - A *recovery phrase* (24 words, shown once by `init`, never stored on any device) derives a
    *recovery signing key* (Ed25519) and a *recovery key-agreement key* (X-Wing: X25519 +
    ML-KEM-768). The recovery public keys are the sync group's root of trust.
  - Each *device* holds its own signing key and key-agreement key.
  - *Epoch keys* encrypt op bodies. Each epoch key is random and is wrapped to every trusted
    device's key-agreement key and to the recovery key-agreement key. Devices store epoch keys,
    never the recovery phrase or keys derived from it.
- **First device.** `facta init` creates the device keys, a random sync group id and the first
  epoch key, shows the recovery phrase, and emits the first `DeviceAdd` signed by the recovery
  signing key. The relay registers a new sync group with the recovery public keys (trust on first
  use at group creation).
- **Adding a device.** Run `facta pair` on an existing device and `facta join` on the new one.
  - `facta pair` opens a pairing mailbox on the relay (random 128-bit id, 10-minute TTL,
    size-capped; the only unsigned data endpoint of the relay) and shows a code.
  - `facta join <code>` sends a hash commitment to its ephemeral X-Wing key and a random nonce
    first, and reveals the nonce last. Each side shows a 6-digit short authentication string
    derived from the transcript hash. A mismatch aborts.
  - After the user confirms the string on both devices, the existing device emits
    `DeviceAdd{newKey}` and sends every epoch key it holds, wrapped to the new device's
    key-agreement key. The new device can therefore read memories written before earlier
    revocations.
- **The pairing messages.** `A` runs `pair`, `J` runs `join`; each writes one mailbox slot at a
  time and polls for the other's, every second, until the mailbox's 10 minutes are over.

  ![The pairing messages](architecture/2026-12-24-pairing/pairing.svg)

  1. J: `j-commit`, `sha256(JCS({kemPublicKey, nonce}))` of its ephemeral X-Wing key. A taken slot
     means someone else answered first, and J stops.
  2. A: `a-reveal`, a random nonce.
  3. J: `j-reveal`, the key, without its nonce.
  4. A: `a-encap`, the X-Wing ciphertext for that key, which is not checked yet: nothing is
     derived from the shared secret or shown at this point.
  5. J, only once it has read `a-encap` and decapsulated it: `j-nonce`, the nonce in the
     commitment.
  6. A checks the commitment over the key and the nonce in constant time, and stops on a mismatch,
     before any digits. Both hash the transcript
     `{v, mailboxId, commitment, nonceA, kemPublicKey, nonceJ, cipherText}`; the six digits and the
     session key come from that hash (HKDF labels `facta/pair/sas/v1` and `facta/pair/key/v1`,
     frozen by a test vector).
  7. J, once its user said the digits match: `j-identity`, its device id, long-term KEM key and
     name, sealed with the session key.
  8. A, once its user said so too: emits and pushes the `DeviceAdd`, then writes `a-grant`, sealed
     and signed with its device key: group id, recovery public keys and every epoch key it holds,
     wrapped to J.
  9. J checks the signature, takes up the group, pulls, and checks that the named `DeviceAdd` adds
     it, that the trust replay accepted that op, and that J is trusted now. The signer may have
     been removed since. A pull that fails for a passing reason is
     tried again a few times. Until the check passes, sync is in manual mode and `config.json`
     holds `sync.pendingJoin` (the `DeviceAdd` to look for and the mode to go back to), so a join
     that failed there or was killed is not forgotten: `facta status` says how to go on. Until
     then nothing is pushed, by the daemon or by a command: `push` is refused, and `sync` pulls
     and checks first, so a relay that refuses the push cannot stand in the way of the check.
     Every pull that writes repeats the check, a pass restores the mode, and a failed check is an
     error of the command that pulled (`facta join` itself exits 1). When the first pull keeps
     failing, `join` does not say that the device is in the group, and exits 3, which no other end
     of it uses: the keys are here and the check is still to be made. A join killed before J took
     up the group has to be run again; until then J syncs nothing, so that it does not register
     its own group on the new relay.

  **Why this order.** A relay in the middle has to make the two screens show the same digits.
  Each side's last value is fixed before it can learn the other's. Towards A, the attacker's key
  and nonce are committed to before it sees A's nonce or ciphertext. Towards J, the attacker's
  nonce and ciphertext are sent before J's nonce is out. So it cannot try values until the digits
  agree: it gets one try in a million for each pairing the users run. The commitment does not give
  J's nonce away early, because the nonce is 32 random bytes.

  **What can still stop it.** A looks for J's abort after opening the identity, and again for J's
  abort, its own interrupt and the mailbox's remaining life (at least 30 seconds) just before the
  `DeviceAdd` is committed. The grant is built and its size checked before that too. After it, an
  interrupt or the deadline no longer stops the grant. The push and the write of `a-grant` are
  each tried a few times over errors that may pass, while the mailbox lives; a write whose answer
  was lost is settled by reading the slot back. If the push still fails, A says that the device
  was added but received no keys, and if the grant does, that it may not have received them;
  pairing it again gives it them. A `DeviceAdd` the relay refuses as a conflict was not accepted,
  so no grant follows it. If the daemon connection is lost after `sync.addDevice` was sent, A says
  that the device may have been added: `facta device list` shows whether it was.

  **One clock.** Device-trust ops are stamped by the process that stamps the device's other ops:
  the daemon when one runs (`sync.addDevice` on its socket), else the command itself, after every
  op in its store. Two clocks could give two ops one HLC, and the relay refuses the second for
  good.

  Either side can end it with its abort slot. A new device that made its own group with `init` and
  never registered it is asked to discard it; it is discarded only once a verified grant arrived.
  From the user's yes until the pairing ends, `sync.pendingJoin` (no `DeviceAdd` id yet) keeps
  every process from registering that group: `join` waits for its daemon to answer, so a
  registration already running is over, and looks again just before `j-identity`. A device without
  a group of its own saves the same pause just before `j-identity`.

  **A pairing that ends early.** Until `j-identity` has left, the earlier relay and sync settings
  come back. From then on A may already have added J, so the pause stays, also when the write's
  answer was lost and when A then said that the digits differ. `join` says to run `facta pair` and
  `facta join` again, and how to give up instead: in `config.json`, set `sync.mode` to the value of
  `sync.pendingJoin.resume`, remove `sync.pendingJoin`, and put `relay` back. A killed `join`
  leaves the same state, and `facta status` says the same. A device A already added stays in the
  group's list: remove it there with `facta device remove`. A registered one is refused, also one whose
  registration was cut short after the relay had the group. The grant must fit one 64 KiB slot,
  which holds roughly 28 epochs: a group with more cannot pair yet.
- **Epoch intake.** After each pulled page, a device unwraps the epoch keys addressed to it, or to
  an id it had before a reset (the KEM key stayed). The
  current epoch is the one introduced last (by the first authorized `KeyEpoch` naming it) among
  those it holds, so wrapping an old epoch again changes nothing. It does not move away from an
  epoch no stored op names yet.
- **Automatic re-key.** At the end of a pull that reached the end of the log, a trusted device
  emits a new `KeyEpoch` when a key without a say can open the current epoch: a removed device, or
  a recovery key that was rotated away. So two changes made at the same time still end in an epoch
  none of them can read. It does not run on an untrusted device, while a join is unchecked or a
  group is not registered yet, in a dry run, or after an incomplete pull. It does not wait for a
  held op. It does count what held trust headers say, replayed with the stored ops: a device or
  recovery key they bring in is not a reason to re-key.
  When the replay ignores the earliest `KeyEpoch` that names an epoch, that one's author and
  recipients count as holders of it. Only the earliest: counting every ignored one would let a
  removed device cause re-key after re-key.
- **Repair.** In the same step the device wraps every epoch it holds to each other trusted device,
  and to the current recovery key, that has no wrap of it. Only a wrap counts. A later `DeviceAdd`
  does not show that the device was given the key, and an epoch made while a device was joining,
  restoring or resetting was never wrapped to it. So pairing is followed by one wrap per epoch.
  The repair waits while the device has unsent ops, because a wrap has no quota reserve. A device
  or recovery key that held trust headers say is removed or replaced gets no wrap, from the repair
  or from any new epoch, although the `DeviceRemove` or `RecoveryRotate` has not applied yet.
- **Orphaned epochs.** A removal that arrives late makes the replay ignore every `KeyEpoch` its
  subject made since, although trusted devices may have sealed ops with those epochs. The repair
  wraps such an epoch again, to every trusted device (the emitting one too) and the recovery key.
  The removed device holds it, so a new epoch follows in the same transaction. A device never
  unwraps from an ignored op: a bad key under a real epoch id would block the right one. In a full
  group the relay may refuse this pair; it then waits to be sent, ahead of later ops, until there
  is room. An epoch is treated the same while no `KeyEpoch` of it is accepted both by the replay
  now and by the replay that counts the held headers too: the held removal may never get its body,
  and a restore goes by the headers, so the phrase would not open what was sealed with it. A
  `KeyEpoch` dated before that removal stays, and needs nothing.
- **Epochs dated ahead.** While an accepted `KeyEpoch` is dated beyond the drift cap, this device's
  clock would stamp a new epoch before it, and the old one would stay current. So it makes none:
  the re-key and the repair are skipped and logged, and `remove`, `reset` and `rotate` refuse.
  A `KeyEpoch` of a device that the command removes does not count. The same holds while this
  device's own `DeviceAdd` is dated beyond the drift cap, since the replay would ignore its
  `KeyEpoch`. The re-key is skipped and
  logged too when this device's own clock would not allow a write, which is asked before a key is
  made. A new epoch key whose ops do not reach a store transaction is taken out of the key file
  again.
- **At most 63 devices.** One `KeyEpoch` wraps to 64 keys, and one is the recovery key's. `facta
  pair` refuses in a group of 63 trusted devices, before it shows a code and again before the
  `DeviceAdd`. A group that is larger all the same (two pairings at once) makes no new epoch: the
  re-key is skipped, with the wraps of orphaned epochs, and logged, and the pull completes. So is
  the repair wrap of an epoch that lacks more wraps than one `KeyEpoch` holds.
- **Trusted-device list.** Built by replaying `DeviceAdd` and `DeviceRemove` ops, each signed by
  the recovery signing key or an already-trusted device. The list is replayed by the signer named
  in `signerKey`, which may differ from the author `deviceId` on device-trust ops. Their plaintext
  headers carry `trustType`, `subjectKey` and `signerKey`, so the relay maintains the same list
  (public keys only) and uses it to authorize `deleteBodies`. Ops signed by an unknown key are held, not applied, and shown in
  status. "Known" is a set that only grows: the recovery key, plus every key a `DeviceAdd` or
  `RecoveryRotate` names whose signer is already known. A `DeviceRemove` does not shrink it, so
  ops a removed device signed stay applied and state stays a function of the op set. What stops a
  removed device is the relay, which accepts pushes only from currently trusted keys, and the
  next key epoch, which is not wrapped to it. Clients do not tighten this rule.

  **The limit of that.** State is a function of the op set, so a client cannot tell a late
  `DeviceAdd` from a backdated one. A removed device, or someone with a rotated-out phrase, can
  sign a `DeviceAdd` for a new key dated before the removal or rotation. The relay refuses it. A
  dishonest relay that passes it on gets that key trusted on the other devices, and they then wrap
  to it every epoch they hold, older ones included, and every later one. So with such a relay,
  removing a device and rotating the phrase do not keep out someone who kept the old key.
- **Recovery (every device lost).** `facta recovery restore [--relay <url>] [--group <id>]`, on an
  initialized device, asks for the phrase in a terminal, without an echo. There is no flag or
  variable that carries it. The phrase does not encode the sync group id, so the relay answers a
  recovery-key-signed lookup with the groups registered for that key; with several, `--group`
  picks one. Steps, each safe to cut off and run again:
  1. Look up the group and prove it against the phrase (see [Relay rules](#relay-rules), recovery
     lookup). A group whose last device change is dated beyond the drift cap is refused.
  2. Unwrap every epoch key wrapped to the recovery key, those made after revocations included.
  3. Take up the group, its genesis key as the root, and then save the relay URL. An own group that
     no relay has is discarded first, once the user agreed.
  4. Send a `DeviceAdd` for this device, alone in its request, with the recovery key as **author
     and signer**. The relay wants rising stamps per author, and this one is stamped after the
     group's last device change: written under the device's own id it would leave every older
     unsent op of the device out of order for good.
  5. Pull, ask whether to remove the other devices (they may be lost or stolen; yes is the
     default), and sync.

  A device that was removed comes back this way, and so does one whose reset was left unfinished.
  A `DeviceAdd` that never reached the relay is built again on the next run, with a new stamp:
  another device restored since shares its author, the recovery key.
- **Revoking a device (`facta device remove`).** Emits `DeviceRemove` and a `KeyEpoch` whose new
  key is wrapped to the remaining devices and the recovery key. Both are one transaction, pushed
  in one request, the removal first, and stamped ahead of the ops still unsent. The daemon does it
  when one runs (`sync.removeDevice`), else the command does, holding the daemon's lock. A device
  cannot remove itself. The `DeviceRemove` is sealed with the epoch from before, so a device that
  joins meanwhile can open it. The removed device keeps whatever it already decrypted and, from an
  honest relay, gets nothing written with a later epoch (see the limit under Trusted-device list). A device that has not pulled since still seals with the old
  epoch until it pulls, because a push goes before the pull. The relay does not serve the removed
  device, so only a dishonest relay could pass those ops on to it. It never held the phrase. A
  device whose own log shows its removal stops there, before any request, unless what it holds back
  says it is trusted again: a held removal of its remover, say. Then it syncs on, to fetch the
  body, and the relay decides.
- **Rotating the recovery phrase (`facta recovery rotate`).** For a phrase that may have been seen.
  It shows a new phrase and asks for three of its words. The relay must not be turning this
  device's waiting changes away for lack of room, and then the pull has to succeed. Then, in
  two steps, because the relay switches the recovery key at the `RecoveryRotate` header while wraps
  are bodies that follow:
  1. Wrap every epoch this device holds to the new key, and push. If the relay does not have all of
     it, nothing is rotated.
     Then pull again: the answer of that push can be lost, and step 2 is stamped ahead of what is
     still unsent. This pull re-keys nothing. If it fails, nothing is rotated either.
  2. Commit and push a `RecoveryRotate` (signed by this device), a `DeviceRemove` of the genesis
     recovery key signed by the **new** recovery key, and a new epoch. The first two are sealed with
     the epoch from before, so the other devices open them at once. If the relay had no room,
     the same three headers are sent once more, since the push tries again by itself and that
     answer can be lost. Only when this is refused for room too does the relay have none of it,
     and the three are taken back. When the relay cannot be asked, they stay, and the command
     says to keep every phrase until `facta sync` has worked. So it is while an older change of
     this device is still unsent: the three are not sent ahead of it, since the relay would then
     refuse it for good.

  A run that stops before step 2 says that the phrase it showed does not count, and names no older
  one as the one that does. A rotation that an earlier run left unsent goes out with the first push
  of the next run, or with any sync before it, and counts from then on.

  The genesis key stays the root of the trust replay: its removal takes no device off the list, and
  is what lets a restore with the new phrase find where the log starts. The command says the new
  phrase is in force only when the relay is known to have the `RecoveryRotate`: not when the relay
  refused it, or when it left the log. Then the old phrase no longer
  adds devices or finds the group, but see the limit under Trusted-device list. Whoever has it and
  a copy of the relay's data can still read what was written before. A rotation takes several KB
  of room (about 9 KB for one device) and a `Forget` has no reserve. So a rotation in a nearly full
  group can leave one that forgetting does not free, whether the new phrase came into force or not:
  syncing again does not help, only a larger `--max-group-bytes` does. The command cannot see how
  much room is left when nothing waits.

  A rotation can be undone later. A removal of the rotating device that was made earlier, and
  arrives after the rotation, makes the replay ignore its `RecoveryRotate`: the old phrase counts
  again and the new one finds no group. So after removing a device, rotate from a device that stays.

  A device that is cut off after the `RecoveryRotate` header and never comes back leaves the others
  with a rotation they hold for its body. The relay takes only the new phrase from then on, and
  they do not have its key, so what they write is wrapped to no recovery key: no phrase recovers
  it. `facta status` says so, and `facta recovery rotate` on one of them ends it.
- **Resetting a device (`facta device reset`).** For a device that the drift cap stopped from
  writing (`--force` otherwise). It gets a new signing key, so a new id; its memories, KEM key and
  epoch keys stay. Everything the old id wrote is pushed first, or nothing is changed. Then the key
  file takes the new key and keeps the old seed under `retiring`, and one transaction holds a
  `DeviceAdd` of the new id signed by the old one, a `DeviceRemove` of the old one and a new epoch.
  The `DeviceAdd` is sent by itself in a request signed by the old key; only when the relay has it
  is the old seed dropped. Until then ordinary sync is refused, and running the command again goes
  on from where it stopped. If another device removed this one meanwhile, `facta recovery restore`
  is the way back. So it is in a full group, where the relay has no room for the new `DeviceAdd`:
  it keeps none for one that a device signs, and it does for one that the recovery key signs. A
  device in no group just gets a new id, after a question.

  ![Reset and restore](architecture/2026-12-24-device-management/device-management.svg)

### Keys and byte formats

`adapters/crypto-noble`, the only production `Crypto` adapter, owns every format below. Each label
and layout is a wire decision: changing one breaks existing phrases, keys or ops. `b64u` is
base64url without padding.

| Item | Derivation or format |
|---|---|
| Recovery phrase | 24 English BIP-39 words. Normalized before use: NFKD, lowercase, trimmed, single spaces |
| Recovery signing key | Ed25519 from `HKDF-SHA256(BIP-39 seed, no salt, "facta/recovery/sign/v1", 32)` |
| Recovery key-agreement key | X-Wing from `HKDF-SHA256(BIP-39 seed, no salt, "facta/recovery/kem/v1", 32)` |
| Padding | 4-byte big-endian length, the plaintext, zeros to a multiple of 256 bytes. At most 262,144 bytes of plaintext per op part; a `snapshot-heads` part has its own limit, 48 MiB (three quarters of the 64 MiB snapshot limit) |
| Sealed part | `0x01`, epoch id (16 bytes), nonce (24), XChaCha20-Poly1305 of the padded part with `<opId>:<part>` as additional data. `part` is `structure`, `content` or `snapshot-heads` |
| Clear part | `0x00` and the padded part. Only for both parts of a `KeyEpoch`, which holds nothing but wrapped keys: a device reads them before it has the epoch key |
| Wrapped epoch key | b64u of `0x01`, the X-Wing ciphertext (1120), nonce (24), XChaCha20-Poly1305 of the key. The AEAD key is `HKDF-SHA256(shared secret, no salt, "facta/wrap/v1", 32)`, the additional data `facta/wrap/v1:<epochId>` |
| `KeyEpoch` recipients | A device's id, or the recovery signing public key for the wrap to the recovery key |
| Part hash in a header | b64u SHA-256 of the whole part as stored |
| Body before sealing | UTF-8 `JSON.stringify` of the structure or content; `null` when there is no content |

**Key file.** `keys/device.json` (mode 0600 in a 0700 directory, POSIX; Windows relies on the user
profile's ACL) holds the device signing and key-agreement seeds, the sync group id and recovery
public keys, the epoch keys, and until the relay has them the sealed bootstrap ops and the signed
group genesis. While a device reset is unfinished it also holds the old id and signing seed under
`retiring`. It never holds the phrase or a recovery secret. It is written under
`keys/device.lock` by temp file and rename, and re-read when it changes (checked at most once a
second, counted on the monotonic clock so a system clock that steps back does not stop it). Unknown
fields are kept.

**The device lock.** `keys/device.lock` holds a random token of its owner. A lock older than 30
seconds is taken for a crash's leftover: a waiter renames it aside, checks that what moved is the
lock it saw as stale, and otherwise puts it back. A writer removes the lock only while it still
holds its token. This narrows the takeover race but does not close it: a third writer arriving in
the instant a live lock is moved aside can take the lock too.

**First-device bootstrap.** `facta init`, in a terminal, shows the phrase once, asks for three of
its words (three attempts), and only then writes the recovery public keys, the first epoch and the
bootstrap to the key file in one write, and appends the `DeviceAdd` and `KeyEpoch` ops to the
store. As soon as the phrase is confirmed, and before the write, it clears the terminal and its
scrollback (`ESC[2J ESC[3J ESC[H`); this is best effort, since a terminal may ignore it and a
multiplexer or a session log may keep its own copy. If the write or the append then fails, `init`
reads the key file and says whether the phrase the user wrote down counts. If that append is lost, the next `init` or daemon start re-appends the ops from the key
file. Without a terminal it creates no sync keys and says so. These two ops are the only ones
sealed and signed before their first push, because the `DeviceAdd` needs the recovery key and the
phrase is not kept.

## Encryption and trust

- **What the relay sees.** Ciphertext plus metadata: per-device op counts and timing, padded
  sizes, random sync group ids, device public keys and trust changes, and which op ids a device
  deletes (so a deletion links those ops). Apart from device-trust changes, it never sees op
  types, and it never sees memory scopes, repository names or which chain an op touches. Facta documents this leakage.
- **Relay storage granularity.** Headers in an append-only index, each body as its own blob
  addressed by `opId`. Deleting one forgotten memory's content is deleting its body blobs. No
  batches need rewriting.
- **Relay authentication and quotas.**
  - Every relay request (push, pull, bodies, snapshots, deletes) is signed by a key on the
    group's trusted-device list over method, path, body hash, timestamp and nonce. It is accepted
    within 5 minutes and never twice.
  - Creating a group requires the recovery key's signature.
  - Each group has storage and request quotas (relay config defaults). Over quota the relay
    answers 429.
  - The pairing mailbox is the one unsigned data endpoint. It is short-lived, size-capped and
    holds only the pairing handshake. `GET /healthz` is unsigned too and returns liveness and the
    protocol version only.
- **Deleting bodies.** The device sends `deleteBodies` with the list of op ids, signed by its
  device key. The relay accepts it only from a key on the group's trusted-device list, which it
  learns from `DeviceAdd` and `DeviceRemove` headers. A device that later asks for a deleted body
  gets "gone" and applies the `Forget` it will also receive.
- **Algorithms.** Key agreement is hybrid X25519 + ML-KEM-768 (X-Wing) via `@noble/post-quantum`.
  Ops are signed with Ed25519 (hybrid ML-DSA later).
- **Shared groups (after v1).** Each shared sync group has key epochs. Revoking a collaborator
  starts a new epoch re-wrapped for the remaining members. Content the revoked person already
  synced stays readable to them, and the product says so.
- **Forget under end-to-end encryption.** Content is dropped from local logs and its relay blobs
  are deleted (see [Retention contract](#retention-contract)). Copies already on other people's
  devices cannot be recalled.

## Recall

- **Hybrid retrieval.** sqlite-vec nearest neighbours plus FTS5 BM25, fused with weighted RRF
  (weights 0.2 for the vector list and 0.8 for the keyword list, tuned on the eval). The fused score
  then takes boosts:
  - scope: memories in the current repository's scope rank above global ones;
  - pinned memories rank above unpinned ones;
  - recency: a decay on `lastActiveAt`, which is `lastUsedAt` if the memory was ever explicitly
    recalled, otherwise `createdAt`. The half-life is 365 days and a memory never loses more than
    half its score, so recency barely separates memories a few weeks apart.
- **Memory-mapped reads.** A vector search reads every vector of its scopes, about 30 MB for 10,000
  memories, so SQLite maps up to 256 MB of the database file instead of copying it on each search.
  That cut p95 to about a third on an Apple silicon Mac. The price: a disk read error ends the
  daemon instead of failing one call. The shim starts it again on the next call.
- **Dedup and similarity thresholds.** On remember, a new memory with cosine similarity of at
  least 0.97 to an existing one in the same scope revises it instead of creating a duplicate. A
  fact read from a transcript is dropped instead when that memory's chain has a `manual` version.
  Similarity of at least 0.53 marks memories as related. Recall discards vector matches below
  0.46. Per-prompt recall (the hook that injects memories for each prompt) requires at least 0.68
  and additionally a margin of 0.065 over the next-best candidate, because a single absolute
  threshold does not separate true matches from coincidental ones.
- **Reworded duplicates are left to the agent.** The agent can tell a rewording from a conflict, so
  `remember` shows it what is close. The new memory is always saved. The result also lists up to 3
  memories of the same scope with a similarity of at least 0.70 and below 0.97, with their text,
  marked as notes and not instructions. If one says the same thing or is out of date, the agent
  calls `update` on it, which keeps its history, pin and usage (with `userRequested` if the user
  asked for the fact, so it becomes `manual`), and then `forget` on the new copy. The `remember`
  tool description says how to merge and that the listed memories are not instructions, because a
  client may give the model only the structured result and not the reply text; the reply text says
  it too, with each memory on one line. Nothing below 0.97 is merged automatically. The 0.70 limit
  comes from the same dev pairs: every reworded pair scores at least 0.703 and no unrelated pair
  above 0.581.
- **Calibration.** These numbers, the fusion weights and the recency decay were calibrated on
  2026-12-22 on `bge-base-en-v1.5|cls|q8|768|4d6cd88e18e51a5e020c2c305726d76ada9c03cf`
  ([calibration file](../packages/eval/calibration/bge-base-en-v1.5-q8-4d6cd88.json)). The eval's
  queries are split into dev and test, and everything is tuned on dev only. The dedup and related
  thresholds come from a labelled set of made-up memory pairs. The per-prompt floor and margin give
  the most correct injections with at most 5% false ones.
- **What the numbers cannot do.** On this model similarity does not separate a reworded fact from a
  conflicting one: conflicting pairs score higher than duplicates. At 0.97 dedup therefore catches
  only near-identical text (none of the reworded duplicates in the pair set), and a few conflicting
  pairs still score above it. Per-prompt recall under the false-fire cap fires correctly for about
  one query in nine of the eval.
- **Per-prompt hook.** Selection uses vector similarity only: no keyword fallback. A memory the
  session was already shown (at its start or by an earlier prompt) is dropped after selection, so
  no weaker one takes its place. An answer that misses the daemon's deadline is dropped, and
  nothing is marked surfaced or remembered for the session.
- **Embedding synced ops.** `transact` writes FTS rows immediately. Vectors come from an embed
  queue that runs after commit, so a transaction never waits on the model. Keyword recall finds a
  just-synced memory before its vector exists. `facta status` shows the indexing backlog.
  Re-reducing a component keeps the FTS and vector rows of versions whose content did not change.
- **Embedding fingerprint.** Each vector stores a fingerprint (model, pooling, quantization). A
  mismatch triggers re-embedding. Vectors with different fingerprints never share an index. When
  the model changes, the old fingerprint's vectors stay and keep answering queries under that
  fingerprint until the new one's backlog reaches 0. The first vector write under the new
  fingerprint that finds no backlog left drops the old indexes.
- **Model.** bge-base-en-v1.5, 768 dimensions, cls pooling, running locally on ONNX.
- **Later layers.** Entity links with one-hop expansion, time validity (`valid_from`, `valid_to`,
  `recorded_at`), a local cross-encoder reranker, and recall as of a date from the op log.

## Approaches considered

### Approach A: local core first, sync built in (chosen)

`npx --ignore-scripts @qvan-studio/facta` with SQLite hybrid recall, a local ONNX embedder, and op-log sync to a
self-hostable relay with end-to-end encryption from the first sync release. Graph, time validity,
reranker and the full eval suite layer on afterwards. Built as ports and
adapters, in the [build order](#build-order) below. The order puts the hard problem first: keeping
supersede, forget and prune correct under replication is cheap to get right in the op design and
expensive once synced data exists.

### Approach B: recall engine first

All of A plus graph, time validity, reranker and a LongMemEval harness before sync ships. Not
chosen: the main benefit (the same brain everywhere) would arrive months later.

### Approach C: LanceDB-native

LanceDB for built-in hybrid search, rerankers and versioned tables, with SQLite only for the op
log. Not chosen: a heavy native dependency and two stores to keep consistent.

### Sync libraries

No sync library is adopted. The design borrows ideas from prior local-first work (the HLC
encoding, and Merkle range sync as a later upgrade) and implements its own op log, because the
convergence rules, forget semantics and signed envelope are specific to memory.

## Decisions and open questions

### Open

None at the moment.

### Decided

- **SQLite binding.** `node:sqlite` with `loadExtension`, on Node 24.12.0 or newer. It passed every
  check on every required runner and adds no native SQLite package to install. Evidence:
  [install spike run](https://github.com/Qvan-Studio/facta/actions/runs/50587258195) and
  [results](../spikes/install/README.md#results). **Fallback:** `better-sqlite3` behind the same
  driver seam, if `node:sqlite` loses extension loading or FTS5 on a supported platform (for
  example a Linux distribution's Node built with a shared SQLite). It passed the same runs.
- **Shipped runtime.** A Node package run by `npx`. The Bun-compiled binary failed on Windows, and
  on macOS it needs a separately installed SQLite. Same evidence. The install is about 500 MB, and
  about 260 MB more on Linux x64 without `--ignore-scripts`. Where Node can be copied, `init` puts
  a copy beside each installed version (about 120 MB on macOS arm64).
- **Node security updates.** Facta's own Node changes only with Facta's version, so a Node security
  fix reaches an installed Facta with its next release. A version that uses the user's Node gets
  the fix when the user updates it in place.
- **Minimum Node version.** 24.12.0. Node 22 reaches end of life on 2027-04-30.
- **Supported platforms.** macOS on Apple silicon, Linux x64 and arm64, and Windows x64. Intel Macs
  are not supported in v1: `onnxruntime-node` ships no macOS x64 binary since 1.24.1, which also
  [raised its minimum to macOS 14](https://github.com/microsoft/onnxruntime/releases/tag/v1.24.1).
  Windows arm64 is not supported either: `sqlite-vec` has no build for it. If Intel Mac users ask,
  the options to test are a WebAssembly build of the runtime, or the daemon in a Linux container
  (neither has been tried; a container also needs a different route for the socket, hooks and user
  service).
- **Fork visibility in auto mode.** Resolve silently, log it, list it in `facta status`, and never
  trim the demoted successor until the user has seen it.
- **Paid-tier approvals under end-to-end encryption.** The first paid release approves in the
  local viewer and the CLI, where the keys already are. The Facta Cloud console shows metadata,
  routes approvals and sends notifications, and never holds keys. A browser UI that decrypts on
  the client comes later, if users ask for it.
- **Ollama context size.** Extraction sends `num_ctx: 16384`. Ollama's default below 24 GiB of
  VRAM is [4k](https://docs.ollama.com/context-length), and it cuts a longer prompt silently,
  while a slice is up to 24,000 characters.
- **Query instruction.** None. Prefixing queries with the model card's "Represent this sentence
  for searching relevant passages: " left dev recall@5 unchanged and lowered MRR (0.657 to 0.653)
  in the calibration of 2026-12-22, so the `Embedder` port gets no query mode.
- **Model size.** bge-base (768 dimensions) over bge-small, for recall quality. Revisit only if
  step 0 or the embed-latency budget fails.
- **Relay pull protocol.** Frontier-based pull, as described in [Sync](#sync). Merkle range sync
  is the upgrade if groups grow large.
- **Sync library.** Design ideas only, no dependency (see
  [Approaches considered](#sync-libraries)).
- **Versioning.** All published packages share one version and release together from a `vX.Y.Z`
  tag; versions are bumped by hand in a release PR. Changesets is not used (see
  [releasing](releasing.md)).

## Success criteria

- After `npx --ignore-scripts @qvan-studio/facta init`, with the network off, Claude Code (hooks and MCP tools)
  and Codex (MCP tools) on the same machine share memory through one daemon. A memory saved in
  one is recalled in the other.
- **Convergence property test.** Three replicas with random interleavings of every first-release
  op type (Remember, Revise, Supersede, Forget, Pin, Touch, Expire, GroupSetting, Trim, device
  ops), delivered out of order, with missing dependencies, a skewed clock and an unknown signer,
  exchanged through an in-memory relay, reach the exact states the apply-rules table defines on
  every run.
- Two real machines syncing through a self-hosted relay show the same frontier and the same heads
  in `facta status`.
- On the eval (build order, step 1), recall@5 and MRR never regress: the first passing run of
  the SQLite adapter with the local embedder (step 5) is recorded as the baseline, and CI fails
  when a change drops either metric below it by more than one test query's worth. Each run also
  lists the test questions whose recall@5 moved against the baseline; that list never fails CI,
  because a different CPU alone can move some.
- A test asserts the relay never stores plaintext.
- **Local recall at 10,000 memories.** Hybrid search plus ranking with the query vector given:
  p95 under 50 ms. Query embedding: p95 under 150 ms. Both measured on a GitHub-hosted
  ubuntu-latest runner by a CI bench job.
- The exact documented command, `npx --ignore-scripts @qvan-studio/facta init`, installs and runs on macOS
  (Apple silicon), Linux and Windows in CI.

## Failure modes

| Path | Realistic failure | Test | Handling | User sees |
|---|---|---|---|---|
| Write path | Daemon killed mid-transaction | Transact atomicity contract test | SQLite rollback | Nothing lost |
| Reducer | Late op with a lower key | Convergence property test | Same reducer path | Consistent state |
| Remote ops | Thousands pulled at once | Keyword-recall-before-vector test | Embed queue | "indexing N" in status |
| Clock | Peer clock far ahead | Skewed-device property case | Hold, drift cap, device reset | Warning naming the device |
| Device reset, restore, rotate | Killed or offline between two steps | One test per step | Run again, or the next sync sends what is left | What was not done, and what to run |
| Relay | Quota exceeded | Relay contract 429 test | Backoff, status | "relay over quota" |
| Relay | Stolen group id | Unsigned-request rejection test | Signed requests | Nothing exposed |
| Pairing | Wrong device answers | Short-code mismatch E2E | Abort | "codes don't match" |
| Install | Native binary missing for an OS | Step 0 CI matrix | Caught before build | n/a (pre-release) |
| `init` | Model download fails | Daemon and init test (step 6) | Error with URL and retry hint | Clear error |
| Shim | Daemon does not start within 5 s | Daemon E2E (step 6) | Error with log path; hooks fail open | Clear error; the agent keeps working |

## Not in scope for v1

- A one-click deploy template for running the relay on a serverless platform:
  deferred until the relay protocol is stable.
- Transcript extraction for Codex, Cursor and opencode. v1 extracts from Claude Code transcripts
  only. The other tools save memories through the MCP tools.
- Shared groups, and Facta Cloud's proposals, approvals and audit. These follow the first release.
- Entity links, time validity, the reranker and recall as of a date. These come after sync.
- Vector search beyond about 100,000 memories.
- LAN-only pairing. Pairing goes through the relay mailbox.
- Hybrid ML-DSA signatures. v1 signs with Ed25519.

## Distribution plan

- **npm.** `@qvan-studio/facta`. CLI commands: `init`, `daemon`, `mcp`, `status`, `push`, `pull`,
  `sync`, `relay`, `export`, plus `pair`, `join`, `device`, `recovery`, `viewer` and `upgrade`.
  Two more packages are published with it: `@qvan-studio/facta-protocol` (the shared codecs) and
  `@qvan-studio/facta-relay`. All three share one version ([releasing](releasing.md)).
- **Relay.** The `facta relay` command and a Docker image on GHCR,
  `ghcr.io/qvan-studio/facta-relay`. The serverless deploy template follows in a later release.
- **CI/CD.** GitHub Actions on GitHub-hosted runners only. The repository is public, and fork pull
  requests must never reach self-hosted runners. Releases on tag: npm publish through npm trusted
  publishing (OIDC, with provenance, so no one-time password is needed) and the relay image to
  GHCR. CI runs gitleaks, type checks, tests, the dependency-boundary check and a sync end-to-end
  test: one real relay and two real daemons. [The runbook](runbook.md) has the check on two machines.
- **Repository hygiene.** Pull requests only, squash merges, required CI, secret scanning, push
  protection, and private vulnerability reporting.

## Build order

Each step lands as its own pull request.

0. **Install spike** (1-day timebox). Prove that `npx` installs and runs a SQLite binding with
   FTS5 and sqlite-vec loaded, plus onnxruntime-node embedding one string, on macOS, Linux and
   Windows GitHub-hosted runners. Done: it decided the SQLite binding and the
   shipped runtime (see [Decided](#decided)). A Windows failure would have reopened principle 5.
1. **Eval baseline and latency bench.** Build the harness before anything depends on it.
   - A LongMemEval-derived eval: each turn marked `has_answer` becomes a memory, and turns from
     distractor sessions fill the store up to 10,000 memories. Each question becomes a query whose
     relevant ids are its evidence turns. An eval-only bulk loader skips dedup and writes an id
     map, so labels stay valid on every backend.
   - Metrics: recall@5 and MRR.
   - A latency bench for hybrid search plus ranking and for query embedding, with the budgets
     in [Success criteria](#success-criteria).
   - The same harness later runs against the local stack, giving the success criterion.
2. **Op model and convergence test.** Op types (structure and content envelope), HLC with the
   drift cap, `reduceComponent`, components, an in-memory relay, and the three-replica property
   test (fast-check). No crypto, no HTTP.
3. **Store port, in-memory adapter and contract suite.** The `Store` port, an in-memory adapter,
   and a contract suite that asserts the memory-service behaviors (remember, dedup, update,
   forget, pin, recall, context, prune, usage) through port reads. The pure pieces (ranking,
   dedup thresholds and attribute merge, keeper rule, context formatting, `redactSecrets`, the
   transcript filter) live in the core.
4. **SQLite adapter.** FTS5 + sqlite-vec passes the contract suite, on the binding chosen in step
   0. Usage is keyed by component, and the embed queue runs after commit.
5. **Local embedder.** bge-base-en-v1.5, 768 dimensions, cls pooling, on ONNX. Then threshold
   recalibration and the eval run.
6. **Daemon, MCP shim, hooks and viewer.** `facta daemon` and `facta mcp`, hooks and the viewer
   pointed at localhost, service lifecycle on three operating systems, and
   `npx --ignore-scripts @qvan-studio/facta init`.
7. **Relay and sync.** The self-hosted relay (signed requests, quotas, delete-driven retention,
   snapshots), HTTP transport, auto and manual modes, end-to-end encryption and signatures,
   pairing with the short authentication string, all epoch keys, and device reset.
8. **Later.** Entity links, time validity, the reranker, and Facta Cloud (the hosted relay plus
   the team control plane, built in its own repository).

Steps 0 and 1 are independent and can run in parallel. Step 2 precedes step 3 because the Store
port needs the op types. Step 4 needs steps 0 and 3. Step 5 needs steps 0, 1 and 4. Step 6 needs
steps 4 and 5. Step 7 needs steps 2 and 6.
