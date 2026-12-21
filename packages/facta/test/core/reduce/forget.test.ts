import { beforeEach, describe, expect, it } from "vitest";
import { expire, forget, pin, remember, resetOpBuilders, revise, supersede, touch, trim } from "../../support/ops.ts";
import { onlyChain, reduceAll, versionOf } from "../../support/reduce.ts";

beforeEach(resetOpBuilders);

describe("Forget versions semantics", () => {
  it("forgets every listed id, the target and every transitive Revise descendant, even a higher-key one", () => {
    const r = remember({}, { at: 1000 });
    const v2 = revise(r.opId, {}, { at: 2000 });
    const v3 = revise(v2.opId, {}, { at: 3000 }); // not listed, and a higher key than the Forget
    const v4 = revise(v3.opId, {}, { at: 4000 });
    const f = forget(r.opId, [r.opId, v2.opId], { at: 2500 });
    const state = reduceAll(r, v2, v3, v4, f);
    expect(state.versions.map((v) => v.status)).toEqual(["forgotten", "forgotten", "forgotten", "forgotten"]);
    expect(state.versions.map((v) => v.forgottenBy)).toEqual([f.opId, f.opId, f.opId, f.opId]);
    expect(state.forgottenConcurrent).toEqual([
      { forgetOpId: f.opId, versionId: v3.opId },
      { forgetOpId: f.opId, versionId: v4.opId },
    ]);
    expect(state.chains).toEqual([]);
  });

  it("forgets a memory joined by a Supersede the author had seen", () => {
    const a = remember({}, { at: 1000 });
    const b = remember({}, { at: 1100 });
    const link = supersede(a.opId, b.opId, { at: 2000 });
    const f = forget(a.opId, [a.opId, b.opId], { at: 3000 });
    const state = reduceAll(a, b, link, f);
    expect(versionOf(state, b.opId).status).toBe("forgotten");
    expect(state.forgottenConcurrent).toEqual([]);
    expect(state.chains).toEqual([]);
  });

  it("keeps a joined memory the author had not seen, and drops the link", () => {
    const a = remember({}, { at: 1000 });
    const b = remember({}, { at: 1100 });
    const link = supersede(a.opId, b.opId, { at: 2000 });
    const f = forget(a.opId, [a.opId], { at: 3000 });
    const state = reduceAll(a, b, link, f);
    expect(versionOf(state, b.opId)).toMatchObject({ status: "live", forgottenBy: null });
    expect(state.droppedLinks).toEqual([{ opId: link.opId, old: a.opId, new: b.opId, forgetOpId: f.opId }]);
  });

  it("keeps a Revise descendant of a kept, joined memory", () => {
    const a = remember({}, { at: 1000 });
    const b = remember({}, { at: 1100 });
    const link = supersede(a.opId, b.opId, { at: 2000 });
    const f = forget(a.opId, [a.opId], { at: 3000 });
    const b2 = revise(b.opId, {}, { at: 4000 });
    const state = reduceAll(a, b, link, f, b2);
    expect(onlyChain(state)).toMatchObject({ headId: b2.opId, versionIds: [b.opId, b2.opId] });
    expect(versionOf(state, b2.opId).status).toBe("live");
  });

  it("clears content, head and successor of forgotten versions and lists their op ids to drop", () => {
    const r = remember({}, { at: 1000 });
    const v2 = revise(r.opId, {}, { at: 2000 });
    const f = forget(r.opId, [r.opId, v2.opId], { at: 3000 });
    const state = reduceAll(f, v2, r);
    for (const v of state.versions) {
      expect(v).toMatchObject({ content: null, headId: null, successorId: null, status: "forgotten" });
    }
    expect(state.contentToDrop).toEqual([r.opId, v2.opId]);
  });

  it("ignores Pin, Touch, Expire and Trim naming a forgotten version", () => {
    const r = remember({}, { at: 1000 });
    const f = forget(r.opId, [r.opId], { at: 2000 });
    const ops = [
      pin(r.opId, true, { at: 3000 }),
      touch(r.opId, "used", { at: 3100 }),
      expire(r.opId, 100, { at: 3200 }),
      trim(r.opId, { at: 3300 }),
    ];
    const state = reduceAll(r, f, ...ops);
    expect(state.ignored).toEqual(ops.map((op) => ({ opId: op.opId, reason: "target-forgotten" })));
    expect(versionOf(state, r.opId).trimmedBy).toBeNull();
  });

  it("ignores a Forget whose target is unknown and still forgets nothing", () => {
    const r = remember({}, { at: 1000 });
    const stray = forget("no-such-memory", [r.opId], { at: 2000 });
    const state = reduceAll(r, stray);
    expect(state.ignored).toEqual([{ opId: stray.opId, reason: "unknown-target" }]);
    expect(versionOf(state, r.opId).status).toBe("live");
  });
});
