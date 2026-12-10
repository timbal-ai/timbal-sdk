import type { Timbal } from '../lib/timbal';
import { clearProjectAuthConfigCache, getCachedProject } from '../auth/config';
import { clearRuntimeChannelsCache, getCachedRuntimeChannels } from '../channels/runtime';

/**
 * Platform-config refresh — the push complement to the 60s TTL caches.
 *
 * The platform fires the SDK's refresh endpoint (best-effort, fire-and-
 * forget) after any project-config mutation it knows the SDK consumes:
 * channel writes, auth-mode/provider changes, and whatever joins the
 * payload later. The TTL stays as the correctness fallback — a missed call
 * degrades to ≤60s staleness, never wrongness.
 *
 * This module is the shared core: cache eviction + a hook registry so each
 * feature (channels, auth, future config consumers) can attach follow-up
 * work without this file knowing about them.
 */

export type ConfigRefreshHook = () => void | Promise<void>;

// Named registry: re-mounting a plugin (tests, HMR) replaces its hook
// instead of accumulating stale closures.
const hooks = new Map<string, ConfigRefreshHook>();

/**
 * Register follow-up work to run after every config refresh (e.g. channels
 * re-runs programmatic webhook registration so a Telegram binding added in
 * the UI gets its `setWebhook`). Same-name registration replaces. Returns an
 * unregister function.
 */
export function registerConfigRefreshHook(name: string, hook: ConfigRefreshHook): () => void {
  hooks.set(name, hook);
  return () => {
    if (hooks.get(name) === hook) hooks.delete(name);
  };
}

/** Drop all refresh hooks (tests). */
export function clearConfigRefreshHooks(): void {
  hooks.clear();
}

export interface RefreshPlatformConfigOptions {
  /** Client used to warm the caches after eviction. Skipped when omitted. */
  timbal?: Timbal;
  /**
   * Refetch (not just evict) so the next end-user request doesn't pay the
   * platform round trip. @default true when `timbal` is provided
   */
  warm?: boolean;
}

/**
 * In-flight refresh, if any. Concurrent callers (e.g. a transitional app that
 * still mounts both `timbalAuth()`'s built-in refresh and an explicit
 * `timbalConfigRefresh()`, or a platform that double-fires) join this promise
 * instead of starting a refresh of their own.
 */
let inFlight: Promise<void> | null = null;

/**
 * Options of the latest call that joined the running refresh, or `null`:
 * when set, the refresh runs one more pass with them once its current pass
 * is done.
 */
let again: RefreshPlatformConfigOptions | null = null;

/** Clear both platform-config caches; fetches already running no longer write to them. */
function evictPlatformConfig(): void {
  clearProjectAuthConfigCache();
  clearRuntimeChannelsCache();
}

/** One refresh pass: evict, warm, then run the hooks. */
async function refreshPass(options: RefreshPlatformConfigOptions): Promise<void> {
  evictPlatformConfig();

  const { timbal } = options;
  if (timbal && options.warm !== false) {
    await Promise.allSettled([getCachedProject(timbal), getCachedRuntimeChannels(timbal)]);
  }

  for (const hook of hooks.values()) {
    try {
      await hook();
    } catch {
      /* refresh must never take the app down */
    }
  }
}

/**
 * Evict every cached platform-config fetch (project payload — auth gate
 * topology and `project.channels` — plus the runtime channels/credentials
 * payload), optionally warm them, then run registered hooks.
 *
 * Concurrent calls are single-flighted: a call that finds a refresh running
 * joins it. Such a call may announce a change the running pass started too
 * early to see: its warm fetch, or its hooks (Telegram `setWebhook` for a
 * channel just added), can predate the change. So the joining call evicts
 * at once, bumping the caches' generations so that fetch no longer writes
 * and the next lookup fetches anew, and the refresh runs one more pass
 * (evict, warm, hooks) when the current one is done. Every call that joins
 * during one pass shares that one extra pass, and its promise settles once
 * the extra pass is done. Hook and warm failures are swallowed — refresh is
 * an optimization on top of the TTL, it must never take the app down.
 */
export async function refreshPlatformConfig(
  options: RefreshPlatformConfigOptions = {}
): Promise<void> {
  if (inFlight) {
    evictPlatformConfig();
    again = options;
    return inFlight;
  }

  const run = async (): Promise<void> => {
    try {
      let pass: RefreshPlatformConfigOptions | null = options;
      while (pass) {
        again = null;
        await refreshPass(pass);
        pass = again;
      }
    } finally {
      // Cleared in the same step that sees no call joined the last pass, so
      // no call can join a refresh that has already decided to stop.
      again = null;
      inFlight = null;
    }
  };
  inFlight = run();
  return inFlight;
}
