/* The headers on every answer under /viewer, refusals included. */

export const VIEWER_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; font-src 'none'; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'";

export function viewerHeaders({ api }: { api: boolean }): Record<string, string> {
  return {
    "content-security-policy": VIEWER_CSP,
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    ...(api ? { "cache-control": "no-store" } : {}),
  };
}

/** The headers for a request URL, or null outside the viewer. Decodes segments as the router does. */
export function headersForUrl(url: string): Record<string, string> | null {
  const [, first = "", second = ""] = (url.split("?")[0] ?? "").split("/");
  const decode = (segment: string): string => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  };
  if (decode(first) !== "viewer") return null;
  return viewerHeaders({ api: decode(second) === "api" || decode(second) === "session" });
}
