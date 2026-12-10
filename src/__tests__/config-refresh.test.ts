import { describe, test, expect, afterEach } from 'bun:test';
import { Elysia } from 'elysia';
import { getCachedRuntimeChannels, clearRuntimeChannelsCache } from '../channels/runtime';
import {
  refreshPlatformConfig,
  registerConfigRefreshHook,
  clearConfigRefreshHooks,
} from '../config/refresh';
import { timbalConfigRefresh } from '../elysia/config-refresh';
import { timbalAuth } from '../elysia';
import { resolveChannelBindings, timbalChannels } from '../elysia/channels';
import { clearProjectAuthConfigCache, getCachedProject } from '../auth/config';
import { TimbalApiError } from '../lib/api';
import type { Timbal } from '../lib/timbal';
import type { ProjectChannelSpec } from '../types';

/** Let detached (void-ed) refresh work settle. */
const settle = () => new Promise(r => setTimeout(r, 10));

/**
 * Fake platform-linked Timbal holding the service token `svc-secret`.
 * `runtime()` supplies the `GET .../channels/runtime` payload per call —
 * return an array, throw a TimbalApiError(404) for older platforms, or
 * throw anything else for a platform blip.
 */
let counter = 0;
function makeTimbal(
  runtime: () => ProjectChannelSpec[],
  /**
   * Holds every fetch's answer until it resolves, or fails the fetch when it
   * rejects (the config is read when the fetch starts).
   */
  hold?: () => Promise<void> | undefined
) {
  const projectId = `refresh-proj-${++counter}`;
  let runtimeFetches = 0;
  let projectFetches = 0;
  const timbal = {
    apiClient: {
      getConfig: () => ({ orgId: 'test-org', projectId, token: 'svc-secret' }),
      async get() {
        runtimeFetches += 1;
        const channels = runtime();
        await hold?.();
        return { data: { channels }, success: true, statusCode: 200 };
      },
    },
    async getProject() {
      projectFetches += 1;
      await hold?.();
      return { id: projectId, name: 'p' };
    },
  } as unknown as Timbal;
  return {
    timbal,
    runtimeFetchCount: () => runtimeFetches,
    projectFetchCount: () => projectFetches,
  };
}

/** Releases for whatever a test holds open: a test that fails early must not leave a refresh running. */
const releases: Array<() => void> = [];

afterEach(async () => {
  clearConfigRefreshHooks();
  for (const release of releases.splice(0)) release();
  await settle();
  clearRuntimeChannelsCache();
  clearProjectAuthConfigCache();
});

describe('getCachedRuntimeChannels', () => {
  test('caches within TTL and single-flights concurrent callers', async () => {
    const { timbal, runtimeFetchCount } = makeTimbal(() => [
      { provider: 'telegram', workforce: 'a', credentials: { token: '1:x' } },
    ]);
    const [r1, r2] = await Promise.all([
      getCachedRuntimeChannels(timbal),
      getCachedRuntimeChannels(timbal),
    ]);
    await getCachedRuntimeChannels(timbal);
    expect(r1).toEqual(r2!);
    expect(r1!.map(s => s.workforce)).toEqual(['a']);
    expect(runtimeFetchCount()).toBe(1);
  });

  test('revalidates after TTL, serves stale on error', async () => {
    let fail = false;
    const specs = [{ provider: 'telegram', workforce: 'a', credentials: { token: '1:x' } }];
    const { timbal } = makeTimbal(() => {
      if (fail) throw new TimbalApiError('down', 503);
      return specs;
    });
    let clock = 1000;
    const now = () => clock;

    expect(await getCachedRuntimeChannels(timbal, { now, ttlMs: 60_000 })).toHaveLength(1);
    clock += 61_000;
    fail = true;
    // TTL expired + fetch failing → stale value, not a throw.
    expect(await getCachedRuntimeChannels(timbal, { now, ttlMs: 60_000 })).toHaveLength(1);
  });

  test('404 (older platform) is cached as null', async () => {
    const { timbal, runtimeFetchCount } = makeTimbal(() => {
      throw new TimbalApiError('Not Found', 404);
    });
    expect(await getCachedRuntimeChannels(timbal)).toBeNull();
    expect(await getCachedRuntimeChannels(timbal)).toBeNull();
    expect(runtimeFetchCount()).toBe(1);
  });

  test('disabled and malformed specs are filtered out', async () => {
    const { timbal } = makeTimbal(
      () =>
        [
          { provider: 'telegram', workforce: 'a', enabled: false },
          { provider: '', workforce: 'a' },
          { provider: 'slack', workforce: 'b' },
        ] as ProjectChannelSpec[]
    );
    const specs = await getCachedRuntimeChannels(timbal);
    expect(specs!.map(s => s.provider)).toEqual(['slack']);
  });
});

describe('timbalConfigRefresh endpoint', () => {
  const post = (app: Elysia, token?: string) =>
    app.handle(
      new Request('https://x.test/__timbal/config/refresh', {
        method: 'POST',
        headers: token ? { authorization: `Bearer ${token}` } : {},
      })
    );

  test('missing or wrong bearer → 401, caches untouched', async () => {
    let specs: ProjectChannelSpec[] = [
      { provider: 'telegram', workforce: 'old', credentials: { token: '1:x' } },
    ];
    const { timbal } = makeTimbal(() => specs);
    const env = { TIMBAL_PROJECT_ID: '248' };
    const app = new Elysia().use(timbalConfigRefresh({ timbal }));

    expect((await resolveChannelBindings(timbal, { env })).map(b => b.workforce)).toEqual(['old']);
    specs = [{ provider: 'telegram', workforce: 'new', credentials: { token: '1:x' } }];

    expect((await post(app)).status).toBe(401);
    expect((await post(app, 'wrong-token')).status).toBe(401);
    await settle();
    // Still the cached value — a bad call must not evict.
    expect((await resolveChannelBindings(timbal, { env })).map(b => b.workforce)).toEqual(['old']);
  });

  test('valid service credential → 202, caches evicted, next resolve is fresh', async () => {
    let specs: ProjectChannelSpec[] = [
      { provider: 'telegram', workforce: 'old', credentials: { token: '1:x' } },
    ];
    const { timbal } = makeTimbal(() => specs);
    const env = { TIMBAL_PROJECT_ID: '248' };
    const app = new Elysia().use(timbalConfigRefresh({ timbal }));

    expect((await resolveChannelBindings(timbal, { env })).map(b => b.workforce)).toEqual(['old']);
    specs = [{ provider: 'telegram', workforce: 'new', credentials: { token: '1:x' } }];

    const res = await post(app, 'svc-secret');
    expect(res.status).toBe(202);
    await settle();
    expect((await resolveChannelBindings(timbal, { env })).map(b => b.workforce)).toEqual(['new']);
  });

  test('valid refresh warms the caches and runs registered hooks', async () => {
    const { timbal, runtimeFetchCount, projectFetchCount } = makeTimbal(() => []);
    const app = new Elysia().use(timbalConfigRefresh({ timbal }));

    let hookRuns = 0;
    registerConfigRefreshHook('test-hook', () => {
      hookRuns += 1;
    });
    // A throwing hook must not break the refresh.
    registerConfigRefreshHook('bad-hook', () => {
      throw new Error('boom');
    });

    expect((await post(app, 'svc-secret')).status).toBe(202);
    await settle();
    expect(hookRuns).toBe(1);
    expect(runtimeFetchCount()).toBe(1); // warmed
    expect(projectFetchCount()).toBe(1); // warmed
  });

  test('concurrent calls share one refresh, plus one more pass for those that joined', async () => {
    const { timbal, runtimeFetchCount, projectFetchCount } = makeTimbal(() => []);
    let hookRuns = 0;
    registerConfigRefreshHook('test-hook', () => {
      hookRuns += 1;
    });

    await Promise.all([
      refreshPlatformConfig({ timbal }),
      refreshPlatformConfig({ timbal }),
      refreshPlatformConfig({ timbal }),
    ]);
    // The second and third calls joined the first, and share one extra pass.
    expect(hookRuns).toBe(2);
    // The first pass's warm started after all three calls evicted, so the
    // extra pass keeps what it fetched.
    expect(runtimeFetchCount()).toBe(1);
    expect(projectFetchCount()).toBe(1);

    // A later call starts a refresh of its own.
    await refreshPlatformConfig({ timbal });
    expect(hookRuns).toBe(3);
  });

  test('a refresh that joins one in flight evicts at once: the next lookup re-fetches', async () => {
    let specs: ProjectChannelSpec[] = [
      { provider: 'telegram', workforce: 'old', credentials: { token: '1:x' } },
    ];
    let holding = true;
    let open!: () => void;
    const gate = new Promise<void>(resolve => (open = resolve));
    releases.push(open);
    const { timbal, runtimeFetchCount, projectFetchCount } = makeTimbal(
      () => specs,
      () => (holding ? gate : undefined)
    );
    const env = { TIMBAL_PROJECT_ID: '248' };
    const app = new Elysia().use(timbalConfigRefresh({ timbal }));
    const seen: string[][] = [];
    registerConfigRefreshHook('test-hook', async () => {
      seen.push((await resolveChannelBindings(timbal, { env })).map(b => b.workforce));
    });

    // A refresh starts; its warm fetch reads the config before the change,
    // and its answer is held.
    expect((await post(app, 'svc-secret')).status).toBe(202);
    expect(runtimeFetchCount()).toBe(1);
    // The change lands, and its push joins the running refresh: answered at once.
    specs = [{ provider: 'telegram', workforce: 'new', credentials: { token: '1:x' } }];
    holding = false;
    expect((await post(app, 'svc-secret')).status).toBe(202);

    // The old warm fetch is still held, yet a lookup now fetches the new config.
    expect((await resolveChannelBindings(timbal, { env })).map(b => b.workforce)).toEqual(['new']);
    expect(runtimeFetchCount()).toBe(2);
    // Same for the project payload.
    await getCachedProject(timbal);
    expect(projectFetchCount()).toBe(2);
    expect(seen).toEqual([]);

    // Released, the old fetch writes nothing: both passes' hooks see the
    // new config, and the extra pass keeps what was fetched after the push.
    open();
    await settle();
    expect(seen).toEqual([['new'], ['new']]);
    expect(runtimeFetchCount()).toBe(2);
    expect(projectFetchCount()).toBe(2);
  });

  test('the extra pass keeps config fetched after the push, even if the platform then fails', async () => {
    let specs: ProjectChannelSpec[] = [
      { provider: 'telegram', workforce: 'old', credentials: { token: '1:x' } },
    ];
    let down = false;
    const { timbal } = makeTimbal(
      () => specs,
      () => (down ? Promise.reject(new TimbalApiError('platform down', 503)) : undefined)
    );
    const env = { TIMBAL_PROJECT_ID: '248' };
    const app = new Elysia().use(timbalConfigRefresh({ timbal }));
    let releaseHook!: () => void;
    const hookGate = new Promise<void>(resolve => (releaseHook = resolve));
    releases.push(releaseHook);
    const seen: string[][] = [];
    registerConfigRefreshHook('provision', async () => {
      seen.push((await resolveChannelBindings(timbal, { env })).map(b => b.workforce));
      if (seen.length === 1) await hookGate;
    });

    // A refresh runs; its hook is still busy when the change and its push land.
    expect((await post(app, 'svc-secret')).status).toBe(202);
    await settle();
    specs = [{ provider: 'telegram', workforce: 'new', credentials: { token: '1:x' } }];
    expect((await post(app, 'svc-secret')).status).toBe(202);
    // A request fetches the new config, then the platform becomes unreachable.
    expect((await resolveChannelBindings(timbal, { env })).map(b => b.workforce)).toEqual(['new']);
    await getCachedProject(timbal);
    down = true;

    // The extra pass doesn't evict again: what was fetched after the push stays.
    releaseHook();
    await settle();
    expect(seen).toEqual([['old'], ['new']]);
    expect((await resolveChannelBindings(timbal, { env })).map(b => b.workforce)).toEqual(['new']);
    await expect(getCachedProject(timbal)).resolves.toMatchObject({ name: 'p' });
  });

  test('a call settles when the pass that covers it is done, not later ones', async () => {
    const gates: Array<() => void> = [];
    registerConfigRefreshHook(
      'test-hook',
      () =>
        new Promise<void>(resolve => {
          gates.push(resolve);
          releases.push(resolve);
        })
    );
    const settled: string[] = [];
    const call = (name: string) => {
      void refreshPlatformConfig().then(() => {
        settled.push(name);
      });
    };

    call('first'); // pass 1
    await settle();
    call('during pass 1'); // covered by pass 2
    gates[0]!();
    await settle();
    expect(gates).toHaveLength(2); // pass 2 is running
    expect(settled).toEqual(['first']);

    call('during pass 2'); // covered by pass 3
    gates[1]!();
    await settle();
    expect(gates).toHaveLength(3); // pass 3 is running, and stays open
    expect(settled).toEqual(['first', 'during pass 1']);

    gates[2]!();
    await settle();
    expect(settled).toEqual(['first', 'during pass 1', 'during pass 2']);
  });

  test('a hook that calls refresh before its first await queues a pass, never overlaps one', async () => {
    // No warm: the first hook of a pass is reached without any await before it.
    const events: string[] = [];
    const ends: Array<() => void> = [];
    let passes = 0;
    registerConfigRefreshHook('reentrant', () => {
      const n = ++passes;
      events.push(`start ${n}`);
      // Passes 1 and 2 (pass 2 is started by pass 1's hand-over) call back
      // synchronously, like a hook whose work triggers another refresh.
      if (n <= 2) void refreshPlatformConfig();
      return new Promise<void>(resolve => {
        const end = () => {
          events.push(`end ${n}`);
          resolve();
        };
        ends.push(end);
        releases.push(end);
      });
    });

    void refreshPlatformConfig();
    await settle();
    expect(events).toEqual(['start 1']);

    ends[0]!();
    await settle();
    expect(events).toEqual(['start 1', 'end 1', 'start 2']);

    ends[1]!();
    await settle();
    expect(events).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3']);

    ends[2]!();
    await settle();
    expect(passes).toBe(3);
  });

  test('a push that lands while the hooks run gets one more pass: the hooks see the change', async () => {
    let specs: ProjectChannelSpec[] = [
      { provider: 'telegram', workforce: 'old', credentials: { token: '1:x' } },
    ];
    const { timbal } = makeTimbal(() => specs);
    const env = { TIMBAL_PROJECT_ID: '248' };
    const app = new Elysia().use(timbalConfigRefresh({ timbal }));
    let releaseHook!: () => void;
    const hookGate = new Promise<void>(resolve => (releaseHook = resolve));
    releases.push(releaseHook);
    // Like the channels hook that provisions webhooks: reads the bindings.
    const seen: string[][] = [];
    registerConfigRefreshHook('provision', async () => {
      seen.push((await resolveChannelBindings(timbal, { env })).map(b => b.workforce));
      if (seen.length === 1) await hookGate;
    });

    expect((await post(app, 'svc-secret')).status).toBe(202);
    await settle();
    expect(seen).toEqual([['old']]); // the first pass's hook is still running

    specs = [{ provider: 'telegram', workforce: 'new', credentials: { token: '1:x' } }];
    expect((await post(app, 'svc-secret')).status).toBe(202);
    releaseHook();
    await settle();
    expect(seen).toEqual([['old'], ['new']]);
  });

  test('timbalAuth + explicit timbalConfigRefresh does not double-run hooks', async () => {
    // Migration hazard: blueprint still has .use(timbalConfigRefresh()) after
    // auth started mounting it. Must be one route, one hook run per POST.
    const prevKey = process.env.TIMBAL_API_KEY;
    process.env.TIMBAL_API_KEY = 'svc-secret';
    try {
      let hookRuns = 0;
      registerConfigRefreshHook('test-hook', () => {
        hookRuns += 1;
      });

      const app = new Elysia().use(timbalAuth()).use(timbalConfigRefresh());
      expect(app.routes.filter(r => r.path === '/__timbal/config/refresh').length).toBe(1);

      expect((await post(app, 'svc-secret')).status).toBe(202);
      await settle();
      expect(hookRuns).toBe(1);
    } finally {
      if (prevKey === undefined) delete process.env.TIMBAL_API_KEY;
      else process.env.TIMBAL_API_KEY = prevKey;
    }
  });
});

describe('channels webhook re-provisioning on refresh', () => {
  test('dynamic-mode plugin re-runs setWebhook when config refreshes', async () => {
    const { timbal } = makeTimbal(() => [
      { provider: 'telegram', workforce: 'joi', credentials: { token: '7:abc' } },
    ]);

    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | Request) => {
      calls.push(typeof input === 'string' ? input : input.url);
      return new Response(JSON.stringify({ ok: true, result: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      // Mounting registers the 'channels:webhook-provisioning' hook.
      new Elysia().use(
        timbalChannels({
          timbal,
          env: {
            TIMBAL_PROJECT_ID: '248',
            PUBLIC_ORIGIN: 'https://app.example.com',
          },
        })
      );
      await refreshPlatformConfig();
      expect(calls.some(u => u.includes('/bot7:abc/setWebhook'))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// Last in the file: on code that deadlocks here, the stuck pass would hold
// every later refresh.
describe('hooks that ask for a refresh', () => {
  /** `promise`'s outcome, or 'still pending' once other work has had time to run. */
  const within = (promise: Promise<unknown>) =>
    Promise.race([promise.then(() => 'settled'), settle().then(() => 'still pending')]);

  test('a hook that awaits a nested refresh is not blocked, and the queued pass runs', async () => {
    const { timbal } = makeTimbal(() => []);
    // Without warm the hooks are reached with no await before them; with warm, after one.
    for (const options of [{}, { timbal }]) {
      const events: string[] = [];
      let runs = 0;
      registerConfigRefreshHook('nested', async () => {
        const n = ++runs;
        events.push(`start ${n}`);
        if (n === 1) {
          // Settles once the next pass is queued: it can only start after this hook returns.
          await refreshPlatformConfig();
          events.push('nested call returned');
        }
        events.push(`end ${n}`);
      });

      expect(await within(refreshPlatformConfig(options))).toBe('settled');
      await settle();
      // The queued pass ran to the end.
      expect(events).toEqual(['start 1', 'nested call returned', 'end 1', 'start 2', 'end 2']);

      // Later pushes still run their hooks.
      expect(await within(refreshPlatformConfig(options))).toBe('settled');
      expect(events.slice(-2)).toEqual(['start 3', 'end 3']);
      clearConfigRefreshHooks();
    }
  });

  test('a hook that awaits work it started, which asks for a refresh, is not blocked', async () => {
    let runs = 0;
    registerConfigRefreshHook('awaits-task', async () => {
      runs += 1;
      if (runs === 1) {
        // The hook is still running while the task asks: the task must not wait for the hook.
        await (async () => {
          await Promise.resolve();
          await refreshPlatformConfig();
        })();
      }
    });

    expect(await within(refreshPlatformConfig())).toBe('settled');
    await settle();
    expect(runs).toBe(2);
  });

  test('work a hook leaves running waits for the pass it asks for, like any caller', async () => {
    const events: string[] = [];
    let fireTask!: () => void;
    const taskTrigger = new Promise<void>(resolve => (fireTask = resolve));
    releases.push(fireTask);
    let releaseB!: () => void;
    const bGate = new Promise<void>(resolve => (releaseB = resolve));
    releases.push(releaseB);
    let task: Promise<void> | undefined;
    let runsA = 0;
    let runsB = 0;
    registerConfigRefreshHook('a', () => {
      runsA += 1;
      events.push(`a ${runsA}`);
      // Started by the hook, left running after it returns.
      if (runsA === 1) {
        task = (async () => {
          await taskTrigger;
          events.push('task asks for a refresh');
          await refreshPlatformConfig();
          events.push('task resumed');
        })();
      }
    });
    registerConfigRefreshHook('b', async () => {
      runsB += 1;
      events.push(`b ${runsB} start`);
      if (runsB === 1) await bGate;
      events.push(`b ${runsB} end`);
    });

    void refreshPlatformConfig();
    await settle();
    expect(events).toEqual(['a 1', 'b 1 start']); // hook A returned; hook B is held

    fireTask();
    await settle();
    // Hook A has settled: the task waits for the pass it queued.
    expect(events).toEqual(['a 1', 'b 1 start', 'task asks for a refresh']);

    releaseB();
    await settle();
    expect(events).toEqual([
      'a 1',
      'b 1 start',
      'task asks for a refresh',
      'b 1 end',
      'a 2',
      'b 2 start',
      'b 2 end',
      'task resumed',
    ]);
    await task;
  });

  test('a callback a synchronous hook queues waits for the pass it asks for', async () => {
    const events: string[] = [];
    let releaseB!: () => void;
    const bGate = new Promise<void>(resolve => (releaseB = resolve));
    releases.push(releaseB);
    let callback: Promise<void> | undefined;
    let runsA = 0;
    let runsB = 0;
    // Returns nothing: it has finished when it returns.
    registerConfigRefreshHook('a', () => {
      runsA += 1;
      events.push(`a ${runsA}`);
      if (runsA === 1) {
        queueMicrotask(() => {
          callback = (async () => {
            events.push('callback asks for a refresh');
            await refreshPlatformConfig();
            events.push('callback resumed');
          })();
        });
      }
    });
    registerConfigRefreshHook('b', async () => {
      runsB += 1;
      events.push(`b ${runsB} start`);
      if (runsB === 1) await bGate;
      events.push(`b ${runsB} end`);
    });

    void refreshPlatformConfig();
    await settle();
    // Hook B is held; the callback has asked for a refresh, and waits.
    expect(events).toContain('b 1 start');
    expect(events).toContain('callback asks for a refresh');
    expect(events).not.toContain('callback resumed');

    releaseB();
    await settle();
    // It resumes only once the pass it queued has run to the end.
    expect(events.slice(-5)).toEqual(['b 1 end', 'a 2', 'b 2 start', 'b 2 end', 'callback resumed']);
    await callback;
  });
});
