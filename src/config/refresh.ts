import { AsyncLocalStorage } from 'node:async_hooks';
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
 *
 * A hook may call {@link refreshPlatformConfig} itself: that queues one more
 * pass, and while the hook runs the call settles once the pass is queued,
 * not once it has run (it can only start after the hook returns, so a hook
 * awaiting it would otherwise wait forever). Work the hook leaves running
 * after it returns waits for that pass like any other caller.
 *
 * A hook that returns nothing has finished when it returns. A hook that
 * returns a promise runs until the SDK sees the promise settle: a callback
 * it schedules to run before that (`queueMicrotask`, or a reaction to a
 * promise that has already settled) counts as part of the hook.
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

/** Clear both platform-config caches; fetches already running no longer write to them. */
function evictPlatformConfig(): void {
  clearProjectAuthConfigCache();
  clearRuntimeChannelsCache();
}

/** One hook invocation: `active` until it has returned, and its promise, if any, settled. */
interface HookCall {
  active: boolean;
}

/** The hook invocation a call comes from, seen from inside the hook and the work it starts. */
const hookCall = new AsyncLocalStorage<HookCall>();

/**
 * One refresh pass: warm the caches, then run the hooks. Eviction is not
 * part of it: each call evicts once, when it arrives (see
 * {@link refreshPlatformConfig}).
 */
async function refreshPass(options: RefreshPlatformConfigOptions): Promise<void> {
  const { timbal } = options;
  if (timbal && options.warm !== false) {
    await Promise.allSettled([getCachedProject(timbal), getCachedRuntimeChannels(timbal)]);
  }

  for (const hook of hooks.values()) {
    // Tagged, so a refresh asked for while the hook runs is recognized. Work
    // it leaves running keeps the tag, inactive once the hook has finished.
    const call: HookCall = { active: true };
    try {
      const result = hookCall.run(call, hook);
      // Awaited only when it is a promise: after a hook that returned
      // nothing, an await would let callbacks it queued run while it still
      // counts as running.
      if (isPromiseLike(result)) await result;
    } catch {
      /* refresh must never take the app down */
    } finally {
      call.active = false;
    }
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/** A pass waiting for the running one to end, shared by every call that arrived meanwhile. */
interface QueuedPass {
  /** The latest of those calls' options. */
  options: RefreshPlatformConfigOptions;
  /** Settles as that pass does. */
  done: Promise<void>;
  /** Settle {@link done} as `pass` does. */
  follow(pass: Promise<void>): void;
}

/**
 * The pass running now, if any. Concurrent callers (e.g. a transitional app
 * that still mounts both `timbalAuth()`'s built-in refresh and an explicit
 * `timbalConfigRefresh()`, or a platform that double-fires) don't start a
 * pass of their own: they share the {@link queued} one.
 */
let running: Promise<void> | null = null;
/** The pass to run once {@link running} ends, if any call arrived during it. */
let queued: QueuedPass | null = null;

/** Start a pass; when it ends, start the queued one, if any, in the same step. */
function startPass(options: RefreshPlatformConfigOptions): Promise<void> {
  // The work starts a microtask later, once `running` is set: without warm,
  // the first hook would otherwise run before it, and a hook that calls
  // `refreshPlatformConfig` before its first `await` would start a pass
  // alongside this one instead of queuing behind it.
  const pass = Promise.resolve()
    .then(() => refreshPass(options))
    .finally(() => {
      // In the same step as the check, so a call that arrives later finds
      // the next pass running (and queues behind it) or none.
      const next = queued;
      queued = null;
      running = null;
      if (next) next.follow(startPass(next.options));
    });
  running = pass;
  return pass;
}

/**
 * Evict every cached platform-config fetch (project payload — auth gate
 * topology and `project.channels` — plus the runtime channels/credentials
 * payload), warm them (optional), then run registered hooks.
 *
 * Every call evicts at once, when it arrives, and only then: its push
 * announces a change, and bumping the caches' generations keeps a fetch
 * that started before it from writing, so the next lookup fetches anew.
 * Whatever is cached after that was fetched after the push, and is kept.
 *
 * Passes (warm, hooks) don't overlap. A call that arrives while one runs
 * may announce a change that pass started too early to see (its warm
 * fetch, or its hooks: Telegram `setWebhook` for a channel just added), so
 * one more pass runs when it ends. Every call that arrives during one pass
 * shares that next pass, run with the latest call's options, and its
 * promise settles when that pass is done, whatever comes after. A call a
 * hook makes while it runs settles once that next pass is queued: the pass
 * can only start after the hook returns. Hook and warm failures are
 * swallowed — refresh is an optimization on top of the TTL, it must never
 * take the app down.
 */
export async function refreshPlatformConfig(
  options: RefreshPlatformConfigOptions = {}
): Promise<void> {
  evictPlatformConfig();
  if (!running) return startPass(options);

  if (queued) {
    queued.options = options;
  } else {
    let follow!: (pass: Promise<void>) => void;
    const done = new Promise<void>(resolve => {
      follow = resolve;
    });
    queued = { options, done, follow };
  }
  // From a hook that is still running (the running pass's, since passes
  // await their hooks): waiting for the queued pass would wait for this very
  // hook to return. Work a hook left running after it settled waits.
  if (hookCall.getStore()?.active) return;
  return queued.done;
}
