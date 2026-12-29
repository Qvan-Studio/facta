# @qvan-studio/facta

The Facta client: local-first memory for coding agents. It holds the domain core, the application
services, the storage and embedding adapters, the daemon, the MCP shim and the CLI. The design is
in [docs/design.md](../../docs/design.md).

## Install

The package is not published yet, so the commands below do not work from the npm registry today.

```
npx --ignore-scripts @qvan-studio/facta init
```

It needs Node 24.12.0 or newer, and runs on macOS on Apple silicon, Linux x64 and arm64, and
Windows x64. It lists what it will change and asks once. `--yes` skips the question, and is
required when there is no terminal.

`--ignore-scripts` keeps install scripts from running. The one in `onnxruntime-node`, the package
that runs the embedding model, downloads about 260 MB of GPU libraries on Linux x64. Facta never
uses them, and no install script does anything Facta needs.

`init` also installs a service that runs the daemon when you log in, and starts it: a LaunchAgent
on macOS, a `systemd --user` unit on Linux, a logon Scheduled Task on Windows. It needs no
administrator rights. `--no-service` leaves it out, and then the MCP server starts the daemon when
it needs it; the same happens where there is no user service manager, and on a Windows account
that Task Scheduler does not let create the task. There is one service per user: a second Facta
home does not take it over. When registering the service fails, `init` leaves no new definition
behind. Run with `--no-service` where a service is already set up, `init`
removes a definition that is not loaded; a loaded service stays and is still used, and so does one
whose service manager cannot be reached from that session.

In a terminal, `init` also creates your sync keys. It asks whether this is the first device of your
sync group, shows a 24-word recovery phrase once and asks for three of its words. **Write the
phrase down:** it is not stored on this device, and you need it if you lose every device. Once you
have confirmed it, `init` clears the screen and the scrollback, then stores the keys; if that
fails, it says whether the words you wrote down still count. A terminal that ignores the clearing,
a terminal multiplexer or a session log may still hold the words. Without
a terminal it creates no sync keys; run `init` in a terminal later. [Sync](#sync) is off until you
name a relay.

`init` downloads the embedding model (about 111 MB). After that, Facta works with no network.

What it changes:

| Where | What |
|---|---|
| `~/.facta/` (or `$FACTA_HOME`) | The token, the device and sync keys (`keys/device.json`), `config.json`, the model, a copy of the package with its dependencies (about 155 MB on macOS; not measured elsewhere) and of Node ([see below](#factas-own-node)) in `versions/<version>/`; `current` points at it |
| `~/.claude/settings.json` | Three hooks: `SessionStart`, `UserPromptSubmit`, `SessionEnd`, and `Stop` while [transcript extraction](#transcript-extraction) is on. Your other settings and hooks stay. Needs Claude Code 2.1.139 or newer |
| Claude Code's MCP servers | The server `facta` in user scope, added with `claude mcp add` |
| `~/.codex/config.toml` | The `[mcp_servers.facta]` table |
| macOS: `~/Library/LaunchAgents/io.github.qvan-studio.facta.plist` | The service, unless `--no-service` |
| Linux: `~/.config/systemd/user/facta.service` (or under `$XDG_CONFIG_HOME`) | The same, enabled with `systemctl --user` |
| Windows: the Scheduled Task `\Facta-<user>-<8 hex digits>` | The same; its XML is in `~/.facta/service/` |

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` are respected. An agent that is not installed is skipped,
and `init` prints what to run or paste for it. Before its first change to `settings.json` or
`config.toml`, `init` saves a copy beside it as `<file>.facta-backup`, and never overwrites that
copy. Running `init` again changes only what is out of date. [`uninstall`](#uninstall) takes it all
back.

To see what is set up and whether the daemon runs:

```
npx --ignore-scripts @qvan-studio/facta status
```

The installed copy answers the same, offline, and `init` ends by printing its full path. It also
works for a home set with `FACTA_HOME`, without setting the variable:

```
~/.facta/current/bin/facta status
```

On Windows it is `<home>\current\bin\facta.cmd`. The command is not on your `PATH`.

`--json` prints the same as one JSON object. `status` never starts the daemon.

### If npx ends without a message

Run the command again with `--ignore-scripts` before the package name. Without it, a failed
download by an install script (a proxy, a firewall, a short outage) can stop npm 11 with exit code
1 and no output. npm's own log, under `~/.npm/_logs`, says what failed.

### Facta's own Node

`init` copies the Node that runs it into the version directory, and agents run that copy as
`~/.facta/current/bin/node`. Removing or upgrading your Node afterwards does not affect Facta. A
new Facta version brings the Node that ran its `init`, so a Node security fix reaches Facta with
its next release.

The copy takes about 120 MB on macOS arm64. APFS and btrfs clone it, which takes no extra space at
first; elsewhere it is a full copy. `init` keeps the previous version too, so allow for two.

A Node linked to shared libraries, such as Homebrew's or a Linux distribution's, cannot run from a
copy. Facta then runs your Node where it is and says so; if you remove it, run `init` again.
`--system-node` asks for the same with any Node. An installed version keeps the Node it was
installed with, so the flag has no effect on a version already installed.

### Cursor and opencode

`init` does not register these. Add Facta yourself as a local (stdio) MCP server, following the
tool's MCP documentation, with this command and these arguments. Use full paths: `~` is not
expanded.

- Command: the Node binary that `facta status` shows under `node`.
- Arguments: `<home>/current/node_modules/@qvan-studio/facta/bin/facta.js`, `mcp`, `--agent`,
  and `cursor` or `opencode`. `<home>` is the full path of `~/.facta` (or of `$FACTA_HOME`).

## Upgrade

```
npx --ignore-scripts @qvan-studio/facta@latest upgrade
```

It installs the new version beside the old one, switches `current`, sets up the agents and the
service again and restarts the daemon. If the new daemon does not start within 10 seconds, the old
version comes back and the command prints where the log is; this check needs the service. The one
exception: an old daemon that refuses the new version and that the service cannot replace would
block any version, so the new one stays and the command prints which process to stop. An older
package refuses to replace a newer one unless you pass `--force`. Running `init` from a newer
package does the same.

`upgrade` takes [`--system-node`](#factas-own-node) too. It does not remember the choice made for
the version before: without the flag, the new version gets its own copy of Node when yours can be
copied.

## Uninstall

```
npx --ignore-scripts @qvan-studio/facta uninstall
```

It lists what it will remove, asks once, and removes the service, Facta's MCP server and hooks in
Claude Code, the `[mcp_servers.facta]` table in Codex's `config.toml`, the running daemon and the
installed programs (`current`, `versions/`). `--yes` skips the question, and is required when there
is no terminal. Your memories, keys, settings, logs and the model stay in the Facta home, so
`init` brings everything back with the same memories.

The commands it prints for a later run start with `FACTA_HOME` when the home is not `~/.facta`: an
`npx` copy does not know where Facta was installed. On Windows they are written for PowerShell.

Only what runs this home is removed: the hooks, servers and service of another Facta home are left,
as is everything else in your files. The `.facta-backup` copies beside your settings stay.

Each Claude Code profile is cleaned by its own run: the one `CLAUDE_CONFIG_DIR` names, else
`~/.claude`. While another `.claude*` folder in your home still has a hook of this Facta, the
programs stay, and the command prints how to run it for that profile. Profiles kept elsewhere are
not looked for.

`uninstall --purge` deletes the data too. It asks you to type `delete`; with `--yes` it does not
ask. It cannot be undone. In a sync group, the other devices still trust this one: run
`facta device remove <this device's id>` on one of them. If it is your only device, the memories
can only come back with the recovery phrase and a relay that has them. `--purge` deletes the files
Facta made, never the home as a whole: your own files there stay, and so does the data of a relay
(`relay/`). It deletes only where `facta.db` or `keys/device.json` is, and never in your home folder
or one above it, so that a wrong `FACTA_HOME` does not cost you a `logs/` or `models/` of your own.

In `versions/` and `current` it removes only what Facta made, so another program's version folders
stay. A leftover of an install that is less than an hour old stays too, and is printed.

The programs stay while a hook, a service or a running daemon of this home still uses them. A step
that fails says what to do by hand, the others still run, and the exit code is 1; run it again
after. On Windows the folder of a running `node.exe` cannot be deleted: the command prints it, and
you delete it by hand. It does not remove Node or npx's cache, and nothing on a relay.

## `facta relay`

```
npx --ignore-scripts @qvan-studio/facta relay
```

Starts a self-hosted relay on `127.0.0.1:8710`, with its data in `$FACTA_HOME/relay`. It takes the
flags of [`@qvan-studio/facta-relay`](../relay/README.md).

## Sync

```
facta init --relay https://relay.example.com   # or http://127.0.0.1:8710 for a relay on this machine
facta status                                   # what waits, and why
facta push | facta pull | facta sync           # one cycle now
facta sync --resync                            # take the best snapshot first
facta pull --dry-run                           # what a pull would bring; applies nothing
facta pair                                     # on a device of the group
facta join <code> --relay <url>                # on the new device; facta pair prints this line
facta device list                              # name, short id, when and by whom it was added
facta device remove <name|id-prefix> [--yes]   # take a device out of the group
facta device reset [--force]                   # a new id for a device whose clock ran ahead
facta recovery restore [--relay <url>] [--group <id>]   # back into the group with the phrase
facta recovery rotate                          # a new recovery phrase
```

A snapshot only saves work: the push goes first, when it cannot be downloaded or applied the sync
still pulls, and `facta status` shows a dated warning. `--resync` also looks again at rejected
ones. A new device with a large history gets the text of its memories over several cycles. When
this device cannot build the snapshot it is due to make, or the relay will not take it,
`facta status` says so and sync goes on.

A snapshot is uploaded in one request, and the relay gives a request 60 seconds to arrive. The
upload speed a snapshot needs is therefore its size times 8, divided by 60: about 0.14 Mbit/s for
1 MiB, 1.4 Mbit/s for 10 MiB, and 9 Mbit/s for the largest one, 64 MiB. Allow some margin. On a
slower connection the upload is tried once a day, five times, and then left alone until
`facta sync --resync`; another of your devices can still make the snapshot.

### Adding a device

Install on the new device with `facta init`, then run `facta pair` on a device that already syncs
and the command it prints on the new one, within 10 minutes. Both show six digits: **answer yes
only when they are the same on both screens.** Anything else aborts the pairing. The new device
then has every memory, older ones included. If `init` made it sync keys of its own that no relay
knows, `join` asks before discarding them and their recovery phrase.

If `join` could not check the group's log, automatic sync stays paused, nothing is pushed and
`facta status` says what to do: usually `facta sync`, which checks again and restores your sync
mode. If `join` ended early after you said yes, or was killed, sync may stay paused too, because
the other device may already have added this one: run `facta pair` and `facta join` again, or
follow what the command and `facta status` say to give up. A group with more than
about 28 key epochs cannot pair yet; every removal and every rotation adds one or more.
The sync after a pairing also sends the new device's copy of each key.

Both exit 0 when paired, 1 when aborted or refused and 2 on wrong usage. `join` exits 3 when it
got the group's keys but could not read the group's log to check that this device was added: run
`facta sync`, which checks. When stdout is not a
terminal, `pair` prints `FACTA_PAIR_CODE=<code>`, both print `FACTA_SAS=<6 digits>`, and each
question is answered by one line (`y` or `n`) on stdin.

### Removing a device

`facta device remove` takes a name or the start of an id, asks, and makes a new key for the
devices that stay. The relay gives the removed device nothing written from then on; what it already
pulled stays readable on it. This relies on the relay being honest: one that is not can let a
removed device add itself back. A device that has not synced since may still write with the old key
until it does. It exits 1 when the relay does not know yet: run `facta sync`, and until then the
removed device can still sync. A device cannot remove itself. The removed one is told at its next
sync and stops syncing on its own; its memories stay on it.

### Lost or stolen device

- **A device is lost or stolen.** Run `facta device remove` on a device you still have. If the
  recovery phrase may have been seen too, run `facta recovery rotate` as well, after the removal
  and from a device that stays. A removal of the rotating device that was made earlier and arrives
  later undoes its rotation, and the old phrase counts again.
- **Every device is lost.** Install on a new one, run `facta init` without setting up sync, then
  `facta recovery restore --relay <url>`. It asks for the phrase, gets the memories back and asks
  whether to remove the old devices. `--group` picks one when the phrase opens several. A removed
  device comes back the same way.
- **The phrase may have been seen.** `facta recovery rotate` shows a new one and asks for three of
  its words. Once it is in force the relay takes no new device from the old one. Whoever has the
  old one and a copy of the relay's data can still read what was written before, and with the help
  of a dishonest relay what is written later too.
- **Writes are blocked because the clock was wrong.** Set the clock right if it is wrong now. If it
  is right, writing works again by itself after the wait the message names. If that is too long,
  `facta device reset` gives the device a new id; its memories stay. `--force` does it when the
  clock is fine.

`restore` and `rotate` only run in a terminal: the phrase is typed or shown there and nowhere else.
`reset`, `restore` and `rotate` stop a running daemon while they work and start it again. All four
exit 0 when done, 1 when they failed or refused and 2 on wrong usage.

If one of them is killed or loses the network:

- `reset`: run it again. Sync is refused until it has finished. If it says the group's storage is
  full, run `facta recovery restore`, or free space from another device first.
- `restore`: run it again. If it says the device is already in the group, run `facta sync`.
- `rotate`: if it said that this rotation did not happen, the phrase it just showed does not
  count; keep every phrase you had before, because an earlier `rotate` that was cut off may still
  have come into force. If it did not say, or said it is not known which phrase counts, keep that
  phrase and the earlier ones and run `facta sync`; then `rotate` again if you want to be sure. If
  the relay's storage is full, syncing does not help: make room or raise the relay's limit first.
  `rotate` itself takes some of that room, so make room before you rotate in a nearly full group.
  If the device that rotated cannot come back, `facta status` on the others says that no phrase
  recovers what they write now: run `rotate` on one of them.
- `remove`: run `facta sync`, or remove it again if `facta device list` still shows it.

`init --relay` needs sync keys, which `init` makes in a terminal. It saves the URL and registers
this device's sync group, without asking for the recovery phrase. If the registration fails, run it
again, with a corrected URL if it was mistyped. Once registered, the group stays on that relay:
changing to another one is not supported, also after removing `relay` from `config.json` (the same
URL works again). The daemon then syncs on its own: every 30 seconds and shortly after you write. To move
ops only when you ask, set this in `config.json`:

```json
{ "sync": { "mode": "manual" } }
```

The daemon reads the file again before every cycle it starts on its own, so switching to manual, or
removing `relay`, stops the next one. In manual mode or without a relay it starts none, so a change
back to auto is picked up by the next `facta push`, `pull`, `sync` or `status`. A file that is
invalid changes nothing: the daemon keeps the settings it had.

`intervalSeconds` sets the interval in auto mode. `push`, `pull` and `sync` need a running daemon
and exit 1 when they fail. `facta status --json` carries the same under `sync`, plus `heads`, a
count and digest of the live memories for comparing two devices.

The daemon prunes once a day. What you forget, and history trimmed by prune, is removed here at
once and deleted from the relay at the next sync; a memory that stays expired for 90 days loses
its text the same way, unless it was ever recalled. With a relay configured, nothing is expired,
trimmed or dropped by prune unless a pull reached the end of the log within the last 24 hours, so
an offline device keeps everything until it has synced again. `facta status` shows the last prune,
whether prune is waiting for such a pull, and the deletes still waiting. Forgetting frees space in a full group only while the relay still has room
for the `Forget` itself (about 1 KB).

## Transcript extraction

Off by default. When you turn it on in `config.json`, the daemon reads finished Claude Code
sessions and saves the facts in them, using a local Ollama model or an OpenAI-compatible endpoint
with your key. See [docs/extraction.md](../../docs/extraction.md) for the settings and for what
leaves your machine.

## Viewer

```
facta viewer            # opens the page in your browser
facta viewer --no-open  # only prints the URL
```

The page lists what your agents remember by scope, searches it, shows each memory's history and
who learned it (also after it was forgotten, without its text), and lets you pin, unpin or forget. It needs a running daemon and does not start
one. The URL works once, for 60 seconds. The session ends after 30 idle minutes, after 8 hours,
or when the daemon restarts; run `facta viewer` again. `init` does not put `facta` on your `PATH`,
so run it as [Cursor and opencode](#cursor-and-opencode) describes: the Node that `facta status`
shows, then `<home>/current/node_modules/@qvan-studio/facta/bin/facta.js viewer`.

## `@qvan-studio/facta/eval` (unstable)

This subpath exists for the recall eval and the latency bench. It builds the SQLite store and the
local embedder behind the same read path as `recall`. Its bulk loader skips dedup and redaction,
so never put real memories or secrets through it. It is not a public API: anything in it may change
or disappear in any release.
