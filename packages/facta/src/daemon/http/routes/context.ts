import type { ListenerEnv } from "../../listener.ts";

/** What a route may use: the listener env without the HTTP server's own `paths` and `token`. */
export type RouteContext = Omit<ListenerEnv, "paths" | "token">;
