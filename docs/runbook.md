# Runbook

## Two-machine sync check

The maintainer runs this by hand. The `sync-e2e` job runs two replicas on one machine; this check
is the one with two real machines ([success criteria](design.md#success-criteria)).

**When:** once before 1.0, and before every release that changes `packages/relay`,
`packages/protocol` or the sync code of `packages/facta`.

### Setup

- Two physical machines, A and B, if possible with different operating systems and networks.
- On each, a **new user account of the operating system**, logged in at its own desktop. `init`
  registers one service per user and edits that user's agent settings, and there is no uninstall
  command: never use the account that holds your own Facta. Install Node, `jq` and one supported
  agent (Claude Code or Codex) there. Use made-up memories only.
- The relay of the same release, on A or a third host, not on B: B's clock is changed below. In its
  own directory: `npx --ignore-scripts @qvan-studio/facta@<rc-version> relay --data-dir ./relay-check`, or the
  [Docker image](../packages/relay/README.md#docker) built from the release commit.
- A URL for the relay. The client accepts `https://`, or `http://` on a loopback address only. So
  put the relay [behind TLS](../packages/relay/README.md#put-it-behind-tls), or forward its port on
  each machine that does not run it, and use `http://127.0.0.1:8710`:
  `ssh -N -L 8710:127.0.0.1:8710 <relay-host>`

Below, `facta` is `~/.facta/current/bin/facta` (Windows: `%USERPROFILE%\.facta\current\bin\facta.cmd`).

### Steps

1. A, in a terminal: `npx --ignore-scripts @qvan-studio/facta@<rc-version> init --relay <url>`. Answer that this is
   the first device, and note the recovery phrase until the check is over.
2. B, in a terminal: `npx --ignore-scripts @qvan-studio/facta@<rc-version> init`. Answer `n` to "first device".
3. A: `facta pair`. B: `facta join <code> --relay <url>`, with the code that A shows. Do not paste the
   `npx` line that A prints: it names no version, so it runs the latest published release instead of
   the candidate. Compare the six digits on both screens, then answer yes on both. **Check.**
4. Through the agent on A, remember three things; recall them on B. Pin the first on B. **Check.**
5. Cut B off from the relay only. Leave B's internet on: by default the agents need it for every
   turn. Stop B's `ssh` forwarding. If B reaches the relay over TLS instead, add the relay's host
   name to B's hosts file with the addresses `127.0.0.1` and `::1` (for an IP address, block it in
   B's firewall). Run `facta sync` on B: it must fail, and `facta status` there shows `offline`.
   Stay cut off for at least 10 minutes. Meanwhile, through the agents: update the first memory on
   both machines, with different texts; forget the second on A and pin it on B; remember one new
   thing on each. Undo the cut and run `facta sync` on B: after a long outage, its next try of its
   own can be 15 minutes away. **Check:** also, both list one fork, neither recalls the second
   memory, and each recalls what the other remembered.
6. B: turn the whole network off (Wi-Fi off, cable out) for at least 10 minutes and remember
   something on A. Turn it on, start B's `ssh` forwarding again if it uses one, and run
   `facta sync` on B. **Check.**
7. Put B to sleep, remember something on A, wake B. If its `ssh` forwarding stopped, start it again
   and run `facta sync` on B. **Check.**
8. Restart B, log in, and start its `ssh` forwarding again if it uses one. `facta status` shows a
   running daemon before any agent starts. **Check.**
9. B: turn automatic time off, set the clock 2 minutes ahead, remember something. **Check.**
10. B: set the clock 10 minutes ahead and remember something. The relay refuses B now:
    `facta status` on B says that its clock is off from the relay's.
    Set the clock right, turn automatic time on, and run `facta sync` on B at once. Within
    4 minutes, `facta status` on A shows a held op from B with
    `clock-ahead, its clock is <n> min ahead`. Wait 10 minutes; do not run `facta device reset`,
    which B's status may suggest until then. **Check:** also, A recalls it and holds nothing.

**Check** means: wait a minute, then run this on both machines. The output must be identical.

```
facta status --json | jq -S '.sync.frontier, .heads'
```

`facta status` must also show 0 for `to push`, `to receive` and `held ops`.

### Record

In the release pull request: the versions, both operating systems, how the relay was reached, the
date, the result of each step and anything odd. No memory text, URLs, logs or phrase.

Then clean up: remove the service on B and A, delete both accounts, and delete the relay's data
directory.

| System | Remove the service |
|---|---|
| macOS | `launchctl bootout gui/$(id -u)/io.github.qvan-studio.facta` |
| Linux | `systemctl --user disable --now facta.service` |
| Windows | `schtasks /End /TN "<task>"`, then `schtasks /Delete /TN "<task>"`; the task is `\Facta-<user>-<8 hex digits>` |

### What each check proves

**CI proves:** two independent replicas (own home, keys, database and daemon process) converge
through the real relay program, over HTTP with signed requests and end-to-end encryption. They
recover from an outage of a daemon and of the relay. Forget beats Pin, and both resolve a fork the
same way. The relay stores no memory text, no scope and no secret key.

**Only this check proves:** clocks that really differ (CI has one clock; the property test covers
skew in memory only), pairs of different operating systems, real networks (TLS, NAT, proxies,
latency, a connection cut in the middle of a request, sleep and resume), daemons that the service
manager runs across a restart, and an installation from the published package on two machines.
