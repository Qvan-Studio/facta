// `.js` for types from the server side (all of web/ does this): TypeScript refuses to rewrite a `.ts`
// path that leaves this project. The imports are type-only, so nothing of them is emitted.
import type { ErrorResponse, SessionResponse } from "../api-types.js";

/* The calls to the daemon. Same origin, the session cookie, JSON, and the CSRF token on POSTs. */

export class ApiError extends Error {
  readonly status: number;
  /** The daemon's error code; "" when the answer carried none. */
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function send<T>(path: string, init: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, credentials: "same-origin", cache: "no-store" });
  const data: unknown = await res.json().catch(() => null);
  if (res.ok) return data as T;
  const failure = (data as ErrorResponse | null)?.error;
  throw new ApiError(res.status, failure?.code ?? "", failure?.message ?? `The daemon answered ${res.status}`);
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
  let token = csrfToken;
  const sendPost = <T>(path: string, body: unknown): Promise<T> => send(path, postInit(body, { "x-facta-csrf": token }));

  /**
   * The cookie is shared by all tabs, so a later `facta viewer` leaves this one with an old token.
   * A `bad_csrf` refusal changed nothing: take the cookie's token and send once more.
   */
  async function renewing<T>(path: string, body: unknown): Promise<T> {
    try {
      return await sendPost<T>(path, body);
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "bad_csrf")) throw error;
      token = (await currentSession()).csrfToken;
      return sendPost<T>(path, body);
    }
  }

  async function watched<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onEnded();
      throw error;
    }
  }
  return {
    get: <T>(path: string) => watched(() => send<T>(path, {})),
    post: <T>(path: string, body: unknown = {}) => watched(() => renewing<T>(path, body)),
  };
}
