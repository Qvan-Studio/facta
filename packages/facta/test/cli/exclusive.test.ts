import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withExclusive, type DaemonControl } from "../../src/cli/exclusive.ts";

/* How the device commands get the daemon lock. The daemon and the service are all made up here. */

interface Fake {
  readonly control: DaemonControl;
  readonly calls: string[];
}

/** A lock that is held `busy` times before it is free. */
function fake({ busy = 0, starts = true, stops = async (): Promise<boolean> => true } = {}): Fake {
  const calls: string[] = [];
  let left = busy;
  const control: DaemonControl = {
    lock() {
      if (left > 0) {
        left -= 1;
        return null;
      }
      calls.push("lock");
      return { release: () => void calls.push("release") };
    },
    async stop(timeoutMs) {
      calls.push(`stop ${timeoutMs}`);
      return stops();
    },
    async start() {
      calls.push("start");
      return starts;
    },
  };
  return { control, calls };
}

describe("withExclusive", () => {
  const left: string[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    left.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const run = async <T>(made: Fake, work: () => Promise<T>): Promise<T> => {
    const done = withExclusive(made.control, work, () => void left.push("left stopped"));
    done.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(30_000);
    return done;
  };

  it("runs under a free lock, releases it and starts nothing", async () => {
    const made = fake();

    expect(await run(made, async () => (made.calls.push("run"), 7))).toBe(7);

    expect(made.calls).toEqual(["lock", "run", "release"]);
  });

  it("stops a daemon that holds the lock and starts it again afterwards", async () => {
    const made = fake({ busy: 2 });

    await run(made, async () => void made.calls.push("run"));

    expect(made.calls).toEqual(["stop 5000", "stop 5000", "lock", "run", "release", "start"]);
    expect(left).toEqual([]);
  });

  it("starts no daemon when another command held the lock and none was running", async () => {
    const made = fake({ busy: 2, stops: async () => false });

    await run(made, async () => void made.calls.push("run"));

    expect(made.calls).toEqual(["stop 5000", "stop 5000", "lock", "run", "release"]);
    expect(left).toEqual([]);
  });

  it("says that the daemon stays stopped when no service of this home was started", async () => {
    await run(fake({ busy: 1, starts: false }), async () => undefined);

    expect(left).toEqual(["left stopped"]);
  });

  it("releases and starts again when the work throws", async () => {
    const made = fake({ busy: 1 });

    await expect(run(made, () => Promise.reject(new Error("made up failure")))).rejects.toThrow("made up failure");

    expect(made.calls).toEqual(["stop 5000", "lock", "release", "start"]);
  });

  it("goes on trying when a stop fails", async () => {
    const made = fake({ busy: 2, stops: () => Promise.reject(new Error("did not exit")) });

    await expect(run(made, async () => 1)).resolves.toBe(1);
  });

  it("gives up after 20 seconds, and changes nothing", async () => {
    const made = fake({ busy: Number.POSITIVE_INFINITY, stops: async () => false });
    const work = vi.fn(async () => undefined);

    await expect(run(made, work)).rejects.toThrow(
      "Another Facta command or the daemon is using this home, so nothing was changed. " +
        "Wait for it to finish, or stop the daemon, and try again.",
    );

    expect(work).not.toHaveBeenCalled();
    expect(made.calls).not.toContain("start");
    expect(made.calls.length).toBeGreaterThan(10);
  });

  const IN_USE = "Another Facta command or the daemon is using this home";

  it.each([
    ["starts the daemon it stopped again", true, []],
    ["says that the daemon stays stopped when it cannot start it", false, ["left stopped"]],
  ])("%s, when it gives up on another holder of the lock", async (_, starts, said) => {
    const made = fake({ busy: Number.POSITIVE_INFINITY, starts });

    await expect(run(made, async () => undefined)).rejects.toThrow(IN_USE);

    expect(made.calls.filter((call) => call === "start")).toEqual(["start"]);
    expect(made.calls.at(-1)).toBe("start");
    expect(left).toEqual(said);
  });
});
