import { describe, expect, it } from "vitest";
import { bearer, httpCall } from "../../../helpers/http-client.ts";
import { capturingLog, useHookDaemons } from "./support.ts";

const MARKER = "secretmarker";

describe("prompt text stays out of logs and error responses", () => {
  const { start, repo } = useHookDaemons();

  it("on a 400, for a bad body and for bad JSON", async () => {
    const captured = capturingLog();
    const daemon = await start({ log: captured.log });
    const cwd = await repo();
    const bad = [
      { sessionId: "s-1", cwd, prompt: MARKER.repeat(1000) },
      { sessionId: "s-1", cwd, prompt: "hello there", [MARKER]: MARKER },
      `{"prompt":"${MARKER}`,
    ];
    for (const body of bad) {
      const res = await daemon.post("/hooks/prompt", body);
      expect(res.status).toBe(400);
      // A zod issue path or message must not carry the value or the unknown key.
      expect(res.text).not.toContain(MARKER);
    }
    expect(captured.text()).not.toContain(MARKER);
  });

  it("on a thrown service error", async () => {
    const captured = capturingLog();
    const daemon = await start({
      log: captured.log,
      services: { promptRecall: (input) => Promise.reject(new Error(`failed on ${input.prompt}`)) },
    });
    const res = await daemon.post("/hooks/prompt", { sessionId: "s-1", cwd: await repo(), prompt: `${MARKER} please` });
    expect(res.status).toBe(500);
    expect(res.text).not.toContain(MARKER);
    expect(captured.text()).toContain("request failed");
    expect(captured.text()).not.toContain(MARKER);
  });

  it("on success, and on a failed request with the wrong protocol", async () => {
    const captured = capturingLog();
    const daemon = await start({ log: captured.log });
    const body = { sessionId: "s-1", cwd: await repo(), prompt: `${MARKER} please` };
    expect((await daemon.post("/hooks/prompt", body)).status).toBe(200);
    const headers = { ...bearer(daemon.token), "facta-protocol": "9.0" };
    const refused = await httpCall({ port: daemon.httpPort ?? 0, method: "POST", path: "/hooks/prompt", headers, body });
    expect(refused.status).toBe(409);
    expect(refused.text).not.toContain(MARKER);
    expect(captured.text()).not.toContain(MARKER);
  });
});
