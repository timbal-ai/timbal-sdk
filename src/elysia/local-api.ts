import type { Timbal } from '../lib/timbal';
import { isPublicPath, type ResolvedAuth } from '../auth/core';

// Only the original Request can be consumed, once, by this SDK instance.
// No header, URL, source address or environment value carries this authority.
const pending = new WeakSet<Request>();

/**
 * Dispatch a trusted server job directly to a handler in this Elysia process.
 * Never pass through a visitor-controlled destination, method or request.
 */
export async function callLocalApi(
  app: { handle(request: Request): Promise<Response> },
  path: string,
  init: RequestInit = {}
): Promise<Response> {
  const origin = 'http://localhost';
  const url = new URL(path, origin);
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    !url.pathname.startsWith('/api/') ||
    /^\/api\/(auth|__timbal)(\/|$)/i.test(url.pathname)
  ) {
    throw new Error('Expected a local application /api/ path');
  }
  if (!process.env.TIMBAL_PROJECT_ID || !process.env.TIMBAL_PROJECT_SECRET) {
    throw new Error('Missing local project credentials');
  }

  const request = new Request(url.href, init);
  if (request.headers.has('authorization') || request.headers.has('cookie')) {
    throw new Error('Local service calls cannot forward user credentials');
  }
  pending.add(request);
  try {
    return await app.handle(request);
  } finally {
    pending.delete(request);
  }
}

/** Undefined means ordinary ingress. Null means a rejected local call. */
export function resolveLocalApi(
  timbal: Timbal,
  request: Request,
  publicPaths?: string[]
): Promise<ResolvedAuth | null> | undefined {
  if (!pending.delete(request) || isPublicPath(new URL(request.url).pathname, publicPaths)) return;
  return verifyLocalService(timbal);
}

async function verifyLocalService(timbal: Timbal): Promise<ResolvedAuth | null> {
  const { TIMBAL_PROJECT_ID: projectId, TIMBAL_PROJECT_SECRET: token } = process.env;
  if (!projectId || !token) return null;
  try {
    const { session, project } = await timbal.as(token).getSession({ projectId });
    const cap = 'credential_scope' in session ? session.credential_scope : null;
    if (
      project.id !== projectId ||
      session.user_email !== `svc+proj-${projectId}@service.timbal.internal` ||
      ('principal_kind' in session && session.principal_kind !== 'service') ||
      !cap ||
      typeof cap !== 'object' ||
      !('scope' in cap) ||
      cap.scope !== `projects:${projectId}`
    )
      return null;
    return { token, session, project };
  } catch {
    // Includes revoked keys and an unavailable identity service.
    return null;
  }
}
