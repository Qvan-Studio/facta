import { commitOps } from "../../../src/app/commit.ts";
import { remember, revise } from "../../support/ops.ts";
import { describe, expect, it } from "vitest";
import { statusJsonSchema, type SyncStatus } from "../../../src/app/sync/status.ts";
import { runStatus } from "../../../src/cli/commands/status.ts";
import { renderStatus } from "../../../src/cli/status-text.ts";
import { StatusReportJson, type StatusReport } from "../../../src/cli/status-schema.ts";
import { useSyncHomes, startGroupIn } from "../../support/sync-homes.ts";

const DEVICE = "d".repeat(43);
const SYNC: SyncStatus = {
  mode: "auto",
  relayUrl: "https://relay.example.com",
  state: "offline",
  lastPushAt: "2026-01-01T10:00:00.000Z",
  lastPullAt: null,
  nextAttemptAt: "2026-01-01T10:00:30.000Z",
  lastError: "the relay could not be reached",
  frontier: {},
  outbound: {
    count: 52,
    items: [{ opId: "op-1", type: "remember/v1", scope: "repo:acme/widgets", excerpt: "Use\u001b]0;x\u0007 pnpm", at: "2026-01-01T09:59:00.000Z" }],
  },
  inbound: { awaitingBody: 1 },
  held: [
    { opId: "0123456789-held", deviceId: DEVICE, deviceName: "desk\u001btop", reason: "clock-ahead", clockOffsetMs: 600_000, since: "2026-01-01T09:00:00.000Z" },
    { opId: "abcdefghij-held", deviceId: DEVICE, deviceName: "desktop", reason: "awaiting-body", clockOffsetMs: -5_000, since: "2026-01-01T09:01:00.000Z" },
  ],
  rejected: [{ opId: "rejected-op-id", deviceId: DEVICE, why: "bad-signature", at: Date.UTC(2026, 0, 1, 8) }],
  forks: [
    { componentId: "component-1", winnerId: "winner-id-00", demotedId: "demoted-id-0", seen: false },
    { componentId: "component-2", winnerId: "winner-id-11", demotedId: "demoted-id-1", seen: true },
  ],
  droppedVersions: [{ versionId: "version-id-0", forgetOpId: "forget-op", forgottenBy: "laptop", at: "2026-01-01T07:00:00.000Z" }],
  indexingBacklog: 2,
  retention: { lastPruneAt: null, pruneWaitsForPull: false, queuedRelayDeletes: 0, contentGone: [], lostStructures: [], totals: { contentGone: 0, lostStructures: 0 } },
  ignoredAfterResync: [
    { opId: "ignored-op-00", type: "revise/v1", excerpt: "Use\u001b[2J bun", forgottenBy: "lap\u001btop", at: "2026-01-01T06:00:00.000Z", seen: false },
  ],
  snapshot: {
    lastSeenId: "snapshot-id-0",
    lastProducedAt: null,
    lastBootstrapAt: "2026-01-01T05:00:00.000Z",
    lastRejection: "merkle-root",
    lastRejectedAt: "2026-01-01T04:00:00.000Z",
    lastProduceError: "too-large",
  },
  totals: { held: 2, rejected: 1, forks: 2, droppedVersions: 1, ignoredAfterResync: 1 },
};

const REPORT: StatusReport = {
  cliVersion: "0.1.0",
  home: "/tmp/made-up",
  setUp: true,
  daemon: { state: "running", pid: 1, httpPort: null, daemonVersion: "0.1.0", protocolVersion: "1.0", startedAt: null, embedBacklog: 0, log: "/tmp/made-up/log" },
  install: { current: null, versions: [], nodePath: null, nodePathExists: null },
  memories: { total: 0, byScope: [] },
  agents: { claudeCode: { mcp: "not installed", hooks: "not installed" }, codex: { mcp: "not installed" } },
  service: { kind: "none", state: "not-installed", definitionPath: null },
  sync: SYNC,
  heads: { count: 0, digest: "0".repeat(64) },
};

const utc = (at: string | number): string => new Date(at).toISOString().slice(0, 16).replace("T", " ");
const syncSection = (report: StatusReport): string => {
  const shown = renderStatus(report, utc);
  return shown.slice(shown.indexOf("\nsync ") + 1);
};

describe("facta status, the sync section", () => {
  it("lists every waiting op and why, without control characters", () => {
    expect(syncSection(REPORT)).toMatchInlineSnapshot(`
      "sync         auto, https://relay.example.com, offline
      last push    2026-01-01 10:00
      last pull    never
      next sync    2026-01-01 10:00
      last error   the relay could not be reached
      to push      52
        remember/v1  repo:acme/widgets  "Use ]0;x  pnpm"  2026-01-01 09:59
        and 51 more
      to receive   1 waiting for their content
      to delete    0 on the relay
      held ops     2
        01234567 from desk top: clock-ahead, its clock is 10 min ahead; held since 2026-01-01 09:00
        abcdefgh from desktop: awaiting-body; held since 2026-01-01 09:01
      rejected     1
        rejected from dddddddd: bad-signature; 2026-01-01 08:00
      forks        2
        winner-i kept, demoted- demoted (new)
        winner-i kept, demoted- demoted
      dropped      1
        version-: forgotten by laptop on 2026-01-01 07:00
      ignored after resync 1
        revise/v1  "Use [2J bun": its chain was forgotten by lap top on 2026-01-01 06:00 (new)
      snapshot     seen snapshot; produced never; applied 2026-01-01 05:00
      warning      the last snapshot was not applied on 2026-01-01 04:00 (merkle-root); synced from the op log instead
      warning      this device could not make a snapshot (too-large); sync is not affected
      last prune   never
      indexing     2 to embed"
    `);
  });

  it("says how many entries each capped list leaves out", () => {
    const shown = syncSection({ ...REPORT, sync: { ...SYNC, totals: { held: 512, rejected: 511, forks: 510, droppedVersions: 509, ignoredAfterResync: 508 } } });
    expect(shown).toMatch(/held ops +512\n.*\n.*\n  and 510 more\nrejected +511\n.*\n  and 510 more\nforks +510\n.*\n.*\n  and 508 more\ndropped +509\n.*\n  and 508 more\nignored after resync 508\n.*\n  and 507 more\n/);
  });

  it.each([
    ["upload-too-slow", "the snapshot is too large for this connection (the relay allows 60 seconds)"],
    ["upload-given-up", "the snapshot is too large for this connection; given up after 5 tries"],
    ["payload-too-large", "the relay takes no snapshot this large"],
    ["over-quota", "the group's space on the relay is full"],
  ])("says in plain words why a snapshot was not uploaded: %s", (lastProduceError, words) => {
    const shown = syncSection({ ...REPORT, sync: { ...SYNC, snapshot: { ...SYNC.snapshot, lastProduceError } } });
    expect(shown).toContain(`this device could not upload a snapshot: ${words}`);
  });

  it("is one line when there is no relay", () => {
    const off: SyncStatus = {
      ...SYNC, mode: "off", relayUrl: null, state: "off", lastPushAt: null, nextAttemptAt: null, lastError: null,
      outbound: { count: 0, items: [] }, inbound: { awaitingBody: 0 }, held: [], rejected: [], forks: [], droppedVersions: [], ignoredAfterResync: [], indexingBacklog: 0,
      totals: { held: 0, rejected: 0, forks: 0, droppedVersions: 0, ignoredAfterResync: 0 },
    };
    expect(syncSection({ ...REPORT, sync: off })).toBe("sync         off; run facta init --relay <url>\nlast prune   never");
  });

  it("shows the last prune, the queued deletes and what the relay lost", () => {
    const retention: SyncStatus["retention"] = {
      lastPruneAt: "2026-01-01T06:00:00.000Z",
      pruneWaitsForPull: true,
      queuedRelayDeletes: 3,
      contentGone: [{ opId: "gone-op-id-00", deviceId: DEVICE, seenAt: Date.UTC(2026, 0, 1, 5) }],
      lostStructures: [{ opId: "lost-op-id-00", deviceId: DEVICE, since: "2026-01-01T04:00:00.000Z" }],
      totals: { contentGone: 1, lostStructures: 2 },
    };
    const shown = syncSection({ ...REPORT, sync: { ...SYNC, retention } });
    expect(shown).toContain("to delete    3 on the relay\n");
    expect(shown).toContain(
      [
        "last prune   2026-01-01 06:00",
        "  warning: prune waits for a pull that reached the end of the log in the last 24 hours",
        "  warning: content deleted on the relay without a matching Forget, Trim or Expire: gone-op- from dddddddd; 2026-01-01 05:00",
        "  error: the relay says the structure of lost-op- from dddddddd is gone, so it is not applied; since 2026-01-01 04:00",
        "  and 1 more",
      ].join("\n"),
    );
  });

  it("says why there is no sync section", () => {
    const { sync: _sync, heads: _heads, ...without } = REPORT;
    expect(syncSection({ ...without, syncProblem: "made up" })).toBe("sync         unavailable: made up");
    expect(syncSection(without)).toBe("sync         n/a");
  });
});

describe("facta status against a daemon", () => {
  const { home, daemon } = useSyncHomes();

  async function run(paths: Awaited<ReturnType<typeof home>>, args: string[]): Promise<string> {
    const out: string[] = [];
    const facts = { paths, env: {}, userHome: paths.home, platform: process.platform, nodePath: process.execPath, service: null };
    expect(await runStatus(args, { facts, out: (line) => out.push(line), err: (line) => out.push(line) })).toBe(0);
    return out.join("\n");
  }

  it("--json parses with statusJsonSchema and marks nothing seen", async () => {
    const paths = await home();
    await startGroupIn(paths);
    const one = await daemon(paths);
    const json = JSON.parse(await run(paths, ["--json"])) as unknown;
    expect(statusJsonSchema.parse(json).sync).toMatchObject({ mode: "off", state: "off" });
    expect(StatusReportJson.parse(json).heads).toEqual({ count: 0, digest: expect.any(String) });
    expect(await one.runtime.deps.store.sync.getValue("seenForks")).toBeUndefined();
  });

  it("marks forks seen only for a person, once the reply has arrived", async () => {
    const paths = await home();
    await startGroupIn(paths);
    const one = await daemon(paths);
    const { store } = one.runtime.deps;
    const created = remember();
    await commitOps(store, [created, revise(created.opId), revise(created.opId)]);
    const unseen = async (): Promise<boolean[]> => (await one.client.call("sync.status", {})).sync.forks.map((f) => f.seen);

    await run(paths, ["--json"]);
    expect(await unseen()).toEqual([false]); // asking the daemon marks nothing by itself
    expect(await run(paths, [])).toContain("(new)");
    expect(await unseen()).toEqual([true]);
  });
});
