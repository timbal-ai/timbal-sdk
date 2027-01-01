import { takeCallback, markAuthenticatedCallback } from './callback';
import type { Timbal } from '../lib/timbal';
import type { Session, Project } from '../types';

// `/__timbal/` is SDK infrastructure (e.g. the platform-config refresh
// endpoint) — those routes authenticate themselves with the project service
// credential, a stronger check than the user-token gate. Exempting them by
// default removes the silent failure where a forgotten `publicPaths` entry
// bounces the platform's refresh call and everything degrades to TTL
// staleness with no visible error.
const DEFAULT_PUBLIC_PATHS = ['/auth/', '/healthcheck', '/__timbal/'];

/**
 * Check if the environment is local development (no TIMBAL_PROJECT_ID set).
 */
export function isLocalDev(): boolean {
  return !process.env.TIMBAL_PROJECT_ID;
}

/**
 * Check if a path should skip authentication.
 */
export function isPublicPath(
  path: string,
  extraPublicPaths?: string[],
): boolean {
  // Normalize: strip /api prefix for matching
  const normalized = path.startsWith('/api/')
    ? path.slice(4)
    : path === '/api'
      ? '/'
      : path;

  if (normalized === '/') return true;

  const allPaths = [...DEFAULT_PUBLIC_PATHS, ...(extraPublicPaths ?? [])];
  return allPaths.some((p) => normalized.startsWith(p));
}

export interface ResolvedAuth {
  token: string;
  session: Session;
  /** Null when validated without a project scope (no project id available). */
  project: Project | null;
}

export interface ResolveTokenOptions {
  /**
   * Skip the `isLocalDev()` (no `TIMBAL_PROJECT_ID`) early-return. The platform
   * gate sets this for authenticated projects: the platform config is
   * authoritative, so tokens MUST be validated even when `TIMBAL_PROJECT_ID`
   * isn't set (e.g. an `authConfig` override). The legacy gate leaves it off so
   * local dev keeps bypassing auth.
   */
  skipLocalDevBypass?: boolean;
}

/** Project credentials belong to server clients and machine-only routes. */
export function isProjectCredential(token: string): boolean {
  return /^t\d+_proj_/.test(token.trim()) || token.trim() === process.env.TIMBAL_PROJECT_SECRET;
}

/**
 * Only interactive ingress uses this check. Direct SDK clients and the
 * separately authenticated /__timbal/ endpoints still use service credentials.
 */
export async function resolveInteractiveSession(
  timbal: Timbal,
  token: string,
  projectId?: string,
): Promise<ResolvedAuth> {
  if (typeof token !== 'string' || !token.trim() || isProjectCredential(token)) {
    throw new Error('Invalid user credential');
  }

  const client = timbal.as(token);
  const { session, project } = projectId
    ? await client.getSession({ projectId })
    : { session: await client.getSession(), project: null };

  // Exchanged tokens need not carry the project key prefix. The current
  // /me response omits principal_kind, but service accounts have a reserved
  // domain. Use the platform-verified identity, never client token claims.
  const email = session.user_email;
  if (
    typeof email !== 'string' ||
    !email.trim() ||
    email.trim().toLowerCase().endsWith('@service.timbal.internal') ||
    ('principal_kind' in session && session.principal_kind !== 'human')
  ) {
    throw new Error('Invalid user identity');
  }

  return { token, session, project };
}

/**
 * Resolve an access token from a request.
 * Checks Bearer header first (API calls), falls back to cookie when Bearer is
 * missing or rejected (for browser sessions with a refreshed httpOnly cookie).
 * Validates the token via GET /me?project_id=... (single round trip, no orgId needed).
 * Returns the token, session, and project together so callers pay zero extra round trips.
 */
export async function resolveTokenFromRequest(
  timbal: Timbal,
  request: Request,
  cookieValue?: string | null,
  options?: ResolveTokenOptions,
): Promise<ResolvedAuth | null> {
  // Legacy local-dev bypass — overridden by platform-authenticated mode, where
  // the platform config (not env-var presence) decides that auth is required.
  if (!options?.skipLocalDevBypass && isLocalDev()) return null;

  const projectId = process.env.TIMBAL_PROJECT_ID || '';
  const { method } = request;
  const path = new URL(request.url).pathname;

  // Bearer header takes priority (API calls, fetch requests)
  const authHeader = request.headers.get('authorization');
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    try {
      if (projectId && takeCallback(request, token)) {
        // A signed callback still needs a current, platform-verified credential.
        const { session, project } = await timbal.as(token).getSession({ projectId });
        const cap = 'credential_scope' in session ? session.credential_scope : null;
        if (project.id !== projectId || session.user_email !== `svc+proj-${projectId}@service.timbal.internal` ||
            ('principal_kind' in session && session.principal_kind !== 'service') ||
            !cap || typeof cap !== 'object' || !('scope' in cap) || cap.scope !== `projects:${projectId}`) {
          throw new Error('Invalid callback identity');
        }
        markAuthenticatedCallback(request, token);
        return { token, session, project };
      }
      return await resolveInteractiveSession(timbal, token, projectId);
    } catch (err) {
      console.warn(
        `[auth] ${method} ${path} — bearer token rejected:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  // Fall back to cookie (browser navigations, or stale Bearer + fresh cookie).
  if (cookieValue) {
    try {
      return await resolveInteractiveSession(timbal, cookieValue, projectId);
    } catch (err) {
      console.warn(
        `[auth] ${method} ${path} — cookie token rejected:`,
        err instanceof Error ? err.message : err,
      );
      return null;
    }
  }

  console.warn(`[auth] ${method} ${path} — no token found`);
  return null;
}
