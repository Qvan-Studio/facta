import { launchdManager } from "./launchd.ts";
import { schtasksManager } from "./schtasks.ts";
import { systemdManager } from "./systemd.ts";
import type { ServiceDeps, ServiceManager } from "./types.ts";

export { serviceSpec } from "./spec.ts";
export * from "./types.ts";

const MANAGERS: Partial<Record<NodeJS.Platform, (deps: ServiceDeps) => ServiceManager>> = {
  darwin: launchdManager,
  linux: systemdManager,
  win32: schtasksManager,
};

/** Null on a platform without a service manager Facta knows. */
export function createServiceManager(platform: NodeJS.Platform, deps: ServiceDeps): ServiceManager | null {
  return MANAGERS[platform]?.(deps) ?? null;
}
