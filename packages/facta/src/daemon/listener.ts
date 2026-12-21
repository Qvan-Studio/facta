/** A server the daemon starts and stops: the socket server now, the HTTP server in #21. */
export interface Listener {
  start(): Promise<{ httpPort?: number }>;
  /** Stop accepting and wait up to `graceMs` for in-flight work. */
  stop(graceMs: number): Promise<void>;
}
