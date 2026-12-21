import { describe, expect, it } from "vitest";
import { InvalidInputError } from "../../src/app/index.ts";
import { CTX, makeService, SCOPE } from "./support.ts";

const base = { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" } as const;

describe("input validation", () => {
  it("rejects empty text with field 'text'", async () => {
    const { service } = makeService();
    const error = await service.remember(CTX, { ...base, text: "" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidInputError);
    expect(error).toMatchObject({ code: "invalid_input", field: "text" });
  });

  it("rejects a bad scope with field 'scope'", async () => {
    const { service } = makeService();
    const error = await service.remember(CTX, { ...base, scope: "repo:nope" as never }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "invalid_input", field: "scope" });
  });

  it("rejects a bad source", async () => {
    const { service } = makeService();
    await expect(service.remember(CTX, { ...base, source: "robot" as never })).rejects.toMatchObject({
      code: "invalid_input",
      field: "source",
    });
  });

  it("rejects a bad agent with field 'agent'", async () => {
    const { service } = makeService();
    for (const agent of ["", "Claude Code", "a".repeat(65)]) {
      await expect(service.remember({ agent }, base)).rejects.toMatchObject({ code: "invalid_input", field: "agent" });
    }
    await expect(service.remember({ agent: "ok", sessionId: "" }, base)).rejects.toMatchObject({ field: "sessionId" });
  });

  it("checks the length after redaction, because a marker can be longer than the secret", async () => {
    const { service } = makeService();
    const key = "AKIA" + "B".repeat(16);
    const fits = "a".repeat(4096);
    await expect(service.remember(CTX, { ...base, text: fits })).resolves.toMatchObject({ action: "created" });
    const text = `${"c".repeat(4070)} ${key}`; // 4091 raw units, longer once the key becomes a marker
    expect(text.length).toBeLessThanOrEqual(4096);
    await expect(service.remember(CTX, { ...base, text })).rejects.toMatchObject({ code: "invalid_input", field: "text" });
  });

  it("rejects text that is not valid for an op (lone surrogate)", async () => {
    const { service } = makeService();
    await expect(service.remember(CTX, { ...base, text: "bad \ud800 text" })).rejects.toMatchObject({ field: "text" });
  });

  it("never puts memory text or secrets in an error message", async () => {
    const { service } = makeService();
    const token = "ghp" + "_" + "z".repeat(36);
    const error = await service.remember(CTX, { ...base, text: `${token} ${"d".repeat(5000)}`, scope: "bad" as never }).catch((e: unknown) => e);
    expect((error as Error).message).not.toContain(token);
    expect((error as Error).message).not.toContain("dddd");
  });

  it("validates update, forget, pin, history and export inputs", async () => {
    const { service } = makeService();
    await expect(service.update(CTX, { id: "not-an-id", text: "x", source: "manual" })).rejects.toMatchObject({ field: "id" });
    await expect(service.forget(CTX, { id: "" })).rejects.toMatchObject({ field: "id" });
    await expect(service.pin(CTX, { id: "x", value: "yes" as never })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(service.history(CTX, { id: 3 as never })).rejects.toMatchObject({ field: "id" });
    await expect(service.embedPending({ limit: 0 })).rejects.toMatchObject({ code: "invalid_input", field: "limit" });
    await expect(service.exportJsonl(CTX, { scopes: ["x" as never] }).next()).rejects.toMatchObject({ code: "invalid_input" });
  });
});
