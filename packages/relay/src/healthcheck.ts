/* The image's HEALTHCHECK: exit 0 when the relay in this container answers /healthz, else 1. */
const port = process.env.FACTA_RELAY_PORT || "8710";
const TIMEOUT_MS = 2_000; // under the HEALTHCHECK's own 3 s

try {
  const reply = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  process.exit(reply.status === 200 ? 0 : 1);
} catch {
  process.exit(1);
}
