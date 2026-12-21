import { beforeEach, describe, expect, it } from "vitest";
import { forget, pin, remember, resetOpBuilders, revise, supersede, touch, trim, expire } from "../../support/ops.ts";
import { KEY_ORDERS, devA, devB, onlyChain, reduceAll, versionOf, withoutOpBookkeeping } from "../../support/reduce.ts";

beforeEach(resetOpBuilders);

// "Concurrent" ops share an hlc and differ in device, so each case runs with both key orders.
describe.each(KEY_ORDERS)("apply rules (first op of a pair on %s, second on %s)", (devFirst, devSecond) => {
  describe("Near-duplicates created on two offline devices", () => {
    it("reduces Remember, Remember and Supersede{older, newer} to one chain headed by the newer", () => {
      const older = remember({}, { at: 1000, device: devFirst });
      const newer = remember({}, { at: 1100, device: devSecond });
      const link = supersede(older.opId, newer.opId, { at: 2000, device: devSecond });
      const state = reduceAll(older, newer, link);
      expect(onlyChain(state)).toMatchObject({ headId: newer.opId, versionIds: [older.opId, newer.opId] });
      expect(versionOf(state, older.opId)).toMatchObject({ status: "superseded", successorId: newer.opId });
      expect(versionOf(state, newer.opId).status).toBe("live");
      expect(state.ignored).toEqual([]);
    });
  });

  describe("`Forget` concurrent with `Revise`, `Supersede` or `Pin` on the same chain", () => {
    it("forgets a concurrent Revise whose version is not in versions", () => {
      const base = remember({}, { at: 1000 });
      const f = forget(base.opId, [base.opId], { at: 2000, device: devFirst });
      const rev = revise(base.opId, {}, { at: 2000, device: devSecond });
      const state = reduceAll(base, f, rev);
      expect(versionOf(state, rev.opId)).toMatchObject({ status: "forgotten", forgottenBy: f.opId, content: null });
      expect(state.forgottenConcurrent).toEqual([{ forgetOpId: f.opId, versionId: rev.opId }]);
      expect(state.chains).toEqual([]);
    });

    it("ignores a concurrent Pin and leaves no chain", () => {
      const base = remember({}, { at: 1000 });
      const f = forget(base.opId, [base.opId], { at: 2000, device: devFirst });
      const p = pin(base.opId, true, { at: 2000, device: devSecond });
      const state = reduceAll(base, f, p);
      expect(state.ignored).toEqual([{ opId: p.opId, reason: "target-forgotten" }]);
      expect(state.chains).toEqual([]);
    });
  });

  describe("`Forget` concurrent with a `Supersede` that joins another memory to the chain", () => {
    // The joined memory has its own earlier version, which must survive with it.
    const setup = (joinedIsNew: boolean) => {
      const chainRoot = remember({}, { at: 1000 });
      const joinedRoot = remember({}, { at: 1100 });
      const joinedHead = revise(joinedRoot.opId, {}, { at: 1200 });
      const f = forget(chainRoot.opId, [chainRoot.opId], { at: 2000, device: devFirst });
      const link = joinedIsNew
        ? supersede(chainRoot.opId, joinedHead.opId, { at: 2000, device: devSecond })
        : supersede(joinedHead.opId, chainRoot.opId, { at: 2000, device: devSecond });
      return { chainRoot, joinedRoot, joinedHead, f, link, state: reduceAll(chainRoot, joinedRoot, joinedHead, f, link) };
    };

    it.each([
      ["new", true],
      ["old", false],
    ])("keeps the joined memory (as %s) with its own versions and drops the link", (_label, joinedIsNew) => {
      const { chainRoot, joinedRoot, joinedHead, f, link, state } = setup(joinedIsNew);
      expect(versionOf(state, chainRoot.opId).status).toBe("forgotten");
      expect(onlyChain(state)).toMatchObject({ headId: joinedHead.opId, versionIds: [joinedRoot.opId, joinedHead.opId] });
      expect(versionOf(state, joinedHead.opId).status).toBe("live");
      expect(state.droppedLinks).toEqual([
        {
          opId: link.opId,
          old: link.structure.old,
          new: link.structure.new,
          forgetOpId: f.opId,
        },
      ]);
    });
  });

  describe("`Pin` racing `Revise`", () => {
    it("pins the chain whose head is the revised version", () => {
      const base = remember({}, { at: 1000 });
      const p = pin(base.opId, true, { at: 2000, device: devFirst });
      const rev = revise(base.opId, {}, { at: 2000, device: devSecond });
      const state = reduceAll(base, p, rev);
      expect(onlyChain(state)).toMatchObject({ headId: rev.opId, pinned: true, pinOpId: p.opId });
    });

    it("inherits the pin when the Pin has the higher key", () => {
      const base = remember({}, { at: 1000 });
      const rev = revise(base.opId, {}, { at: 2000, device: devFirst });
      const p = pin(base.opId, true, { at: 2000, device: devSecond });
      expect(onlyChain(reduceAll(base, rev, p))).toMatchObject({ headId: rev.opId, pinned: true });
    });
  });
});

describe("Two successors of one head (`Revise` on two offline devices)", () => {
  it.each(KEY_ORDERS)("makes the higher key the head and demotes the other (first Revise on %s, second on %s)", (d1, d2) => {
    const base = remember({}, { at: 1000 });
    const first = revise(base.opId, { text: "first" }, { at: 2000, device: d1 });
    const second = revise(base.opId, { text: "second" }, { at: 2000, device: d2 });
    const [winner, demoted] = d1 > d2 ? [first, second] : [second, first];
    const state = reduceAll(base, first, second);
    const chain = onlyChain(state);
    expect(chain.headId).toBe(winner.opId);
    expect(versionOf(state, winner.opId)).toMatchObject({ status: "live", forkDemoted: false, successorId: null });
    expect(versionOf(state, demoted.opId)).toMatchObject({
      status: "superseded",
      successorId: winner.opId,
      forkDemoted: true,
      headId: winner.opId,
    });
    expect(versionOf(state, base.opId)).toMatchObject({ status: "superseded", forkDemoted: false });
    expect(chain.forks).toEqual([{ winnerId: winner.opId, demotedId: demoted.opId }]);
  });
});

describe("Near-duplicates created on two offline devices: opposite Supersedes", () => {
  it("applies the lower-key Supersede and ignores the opposite one as a cycle", () => {
    const a = remember({}, { at: 1000, device: devA });
    const b = remember({}, { at: 1000, device: devB });
    const loLink = supersede(a.opId, b.opId, { at: 2000, device: devA });
    const hiLink = supersede(b.opId, a.opId, { at: 2000, device: devB });
    const state = reduceAll(a, b, loLink, hiLink);
    expect(onlyChain(state).headId).toBe(b.opId);
    expect(versionOf(state, a.opId).status).toBe("superseded");
    expect(state.ignored).toEqual([{ opId: hiLink.opId, reason: "cycle" }]);
  });
});

describe("`Supersede` that would create a cycle (`new` already precedes `old`)", () => {
  it("ignores it as a cycle and gives the state without the op", () => {
    const a = remember({}, { at: 1000 });
    const b = remember({}, { at: 1100 });
    const ok = supersede(a.opId, b.opId, { at: 2000 });
    const back = supersede(b.opId, a.opId, { at: 3000 });
    const state = reduceAll(a, b, ok, back);
    expect(state.ignored).toEqual([{ opId: back.opId, reason: "cycle" }]);
    expect(withoutOpBookkeeping(state)).toStrictEqual(withoutOpBookkeeping(reduceAll(a, b, ok)));
  });

  it("ignores Supersede{x, x}", () => {
    const a = remember({}, { at: 1000 });
    const self = supersede(a.opId, a.opId, { at: 2000 });
    const state = reduceAll(a, self);
    expect(state.ignored).toEqual([{ opId: self.opId, reason: "cycle" }]);
    expect(withoutOpBookkeeping(state)).toStrictEqual(withoutOpBookkeeping(reduceAll(a)));
  });

  it("ignores a Supersede that closes a cycle through a Revise edge", () => {
    const a = remember({}, { at: 1000 });
    const rev = revise(a.opId, {}, { at: 2000 });
    const back = supersede(rev.opId, a.opId, { at: 3000 });
    const state = reduceAll(a, rev, back);
    expect(state.ignored).toEqual([{ opId: back.opId, reason: "cycle" }]);
    expect(onlyChain(state).headId).toBe(rev.opId);
  });
});

describe("The same `Supersede` pair emitted twice", () => {
  it("applies once and ignores the higher-key copy as a duplicate-link", () => {
    const a = remember({}, { at: 1000 });
    const b = remember({}, { at: 1100 });
    const first = supersede(a.opId, b.opId, { at: 2000 });
    const second = supersede(a.opId, b.opId, { at: 3000 });
    const state = reduceAll(a, b, first, second);
    const single = reduceAll(a, b, first);
    expect(state.ignored).toEqual([{ opId: second.opId, reason: "duplicate-link" }]);
    expect(state.versions).toStrictEqual(single.versions);
    expect(state.chains).toStrictEqual(single.chains);
  });
});

describe("`Revise` or `Supersede` targeting an already-forgotten chain", () => {
  it("forgets a later Revise of the forgotten chain and drops its content", () => {
    const base = remember({}, { at: 1000 });
    const f = forget(base.opId, [base.opId], { at: 2000 });
    const rev = revise(base.opId, {}, { at: 3000 });
    const state = reduceAll(base, f, rev);
    expect(versionOf(state, rev.opId)).toMatchObject({ status: "forgotten", content: null, headId: null });
    expect(state.contentToDrop).toContain(rev.opId);
    expect(state.forgottenConcurrent).toEqual([{ forgetOpId: f.opId, versionId: rev.opId }]);
  });

  it("does not apply a later Supersede that names a forgotten version, and lists it as dropped", () => {
    const base = remember({}, { at: 1000 });
    const other = remember({}, { at: 1100 });
    const f = forget(base.opId, [base.opId], { at: 2000 });
    const link = supersede(base.opId, other.opId, { at: 3000 });
    const state = reduceAll(base, other, f, link);
    expect(state.droppedLinks).toEqual([{ opId: link.opId, old: base.opId, new: other.opId, forgetOpId: f.opId }]);
    expect(onlyChain(state)).toMatchObject({ headId: other.opId, versionIds: [other.opId] });
  });
});

describe("`Forget` of an already-forgotten chain", () => {
  it("changes nothing except that it is reduced; forgottenBy stays the lower-key Forget", () => {
    const base = remember({}, { at: 1000 });
    const late = revise(base.opId, {}, { at: 1500 });
    const first = forget(base.opId, [base.opId], { at: 2000 });
    const second = forget(base.opId, [base.opId, late.opId], { at: 3000 });
    const state = reduceAll(base, late, first, second);
    const single = reduceAll(base, late, first);
    expect(state.versions.map((v) => v.forgottenBy)).toEqual([first.opId, first.opId]);
    expect(state.forgottenConcurrent).toStrictEqual(single.forgottenConcurrent);
    expect(withoutOpBookkeeping(state)).toStrictEqual(withoutOpBookkeeping(single));
    expect(state.opIds).toContain(second.opId);
  });
});

describe("Two components merged by `Supersede` with different pins", () => {
  const setup = (unpinLater: boolean) => {
    const a = remember({}, { at: 1000 });
    const b = remember({}, { at: 1100 });
    const pinA = pin(a.opId, true, { at: unpinLater ? 2000 : 3000 });
    const pinB = pin(b.opId, false, { at: unpinLater ? 3000 : 2000 });
    const link = supersede(a.opId, b.opId, { at: 4000 });
    return { pinA, pinB, state: reduceAll(a, b, pinA, pinB, link) };
  };

  it("takes the value of the highest-key Pin when the pinning one is later", () => {
    const { pinA, state } = setup(false);
    expect(onlyChain(state)).toMatchObject({ pinned: true, pinOpId: pinA.opId });
  });

  it("takes the value of the highest-key Pin when the unpinning one is later", () => {
    const { pinB, state } = setup(true);
    expect(onlyChain(state)).toMatchObject({ pinned: false, pinOpId: pinB.opId });
  });
});

describe("`Expire` (prune) and any later op on the same component", () => {
  // The full case list lives in expire.test.ts; this pins the row itself.
  it("expires a chain with no op at or after the cutoff and revives it on a later Touch", () => {
    const base = remember({}, { at: 1000 });
    const e = expire(base.opId, 5000, { at: 6000 });
    expect(onlyChain(reduceAll(base, e))).toMatchObject({ expired: true, expireOpId: e.opId });
    const revived = reduceAll(base, e, touch(base.opId, "used", { at: 5500 }));
    expect(onlyChain(revived)).toMatchObject({ expired: false, expireOpId: null });
    expect(versionOf(revived, base.opId).status).toBe("live");
  });
});

describe("Fork: two successors of one head", () => {
  it("records the fork and still applies a Trim naming the demoted successor", () => {
    const base = remember({}, { at: 1000 });
    const loRev = revise(base.opId, { text: "devFirst" }, { at: 2000, device: devA });
    const hiRev = revise(base.opId, { text: "devSecond" }, { at: 2000, device: devB });
    // Whether a demoted successor may be trimmed ("never until seen") is an emission rule in
    // prune, not a reduce rule: a replica that dropped the body must converge with one that did not.
    const t = trim(loRev.opId, { at: 3000 });
    const state = reduceAll(base, loRev, hiRev, t);
    expect(onlyChain(state).forks).toEqual([{ winnerId: hiRev.opId, demotedId: loRev.opId }]);
    expect(versionOf(state, loRev.opId)).toMatchObject({ trimmedBy: t.opId, content: null, forkDemoted: true });
    expect(state.contentToDrop).toEqual([loRev.opId]);
  });
});
