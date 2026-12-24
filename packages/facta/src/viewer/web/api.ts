// `.js` for types from the server side (all of web/ does this): TypeScript refuses to rewrite a `.ts`
// path that leaves this project. The imports are type-only, so nothing of them is emitted.
import type { ErrorResponse, SessionResponse } from "../api-types.js";

/* The calls to the daemon. Same origin, the session cookie, JSON, and the CSRF token on POSTs. */

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function send<T>(path: string, init: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, credentials: "same-origin", cache: "no-store" });
  const data: unknown = await res.json().catch(() => null);
  if (res.ok) return data as T;
  const message = (data as ErrorResponse | null)?.error.message ?? `The daemon answered ${res.status}`;
  throw new ApiError(res.status, message);
}

const postInit = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

export const exchangeCode = (code: string): Promise<SessionResponse> => send("/viewer/session", postInit({ code }));

export const currentSession = (): Promise<SessionResponse> => send("/viewer/api/session", {});

export interface Api {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
}

/** `onEnded` is told when the daemon no longer knows the session. */
export function createApi(csrfToken: string, onEnded: () => void): Api {
  async function watched<T>(path: string, init: RequestInit): Promise<T> {
    try {
      return await send<T>(path, init);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onEnded();
      throw error;
    }
  }
  return {
    get: (path) => watched(path, {}),
    post: (path, body = {}) => watched(path, postInit(body, { "x-facta-csrf": csrfToken })),
  };
}
