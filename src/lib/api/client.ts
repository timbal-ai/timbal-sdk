import type { TimbalConfig, ApiResponse, ApiError } from '../../types';
import { DEFAULT_CONFIG, ERROR_CODES } from '../../constants';
import { sleep, buildQueryString } from '../utils';

// ── Node.js helpers (browser-safe) ──

// Uses `require` directly for Node.js/Bun environments.
// The build step keeps `node:*` as externals (`--target node`).
// Browser consumers should use the `"browser"` export condition in
// package.json, which points to a build that tree-shakes these away.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate, see above
function nodeRequire(id: string): any { try { return require(id); } catch { return null; } }

// ── Profile config loader ──

interface FileConfig {
  baseUrl?: string;
  token?: string;
  orgId?: string;
}

function loadFileConfig(): FileConfig {
  const fs = nodeRequire('node:fs');
  const os = nodeRequire('node:os');
  const path = nodeRequire('node:path');
  if (!fs || !os || !path) return {};

  const profile = process.env.TIMBAL_PROFILE ?? 'default';
  const section = profile === 'default' ? 'default' : `profile ${profile}`;
  const dir = process.env.TIMBAL_CONFIG_DIR ?? path.join(os.homedir(), '.timbal');

  function parseIni(filePath: string): Map<string, Map<string, string>> {
    const sections = new Map<string, Map<string, string>>();
    let current: Map<string, string> | null = null;
    try {
      const lines = fs.readFileSync(filePath, 'utf8').split('\n');
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || line.startsWith(';')) continue;
        if (line.startsWith('[') && line.endsWith(']')) {
          const name = line.slice(1, -1).trim();
          current = new Map();
          sections.set(name, current);
        } else if (current) {
          const eq = line.indexOf('=');
          if (eq !== -1) current.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
        }
      }
    } catch { /* file absent or unreadable — skip */ }
    return sections;
  }

  const config = parseIni(path.join(dir, 'config')).get(section);
  const credentials = parseIni(path.join(dir, 'credentials')).get(section);

  const baseUrl = config?.get('base_url');
  const orgId = config?.get('org');
  const apiKey = credentials?.get('api_key');

  return {
    ...(baseUrl && { baseUrl }),
    ...(apiKey && { token: apiKey }),
    ...(orgId && { orgId }),
  };
}

export class TimbalApiError extends Error {
  public statusCode: number;
  public code?: string;
  public details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode: number,
    code?: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'TimbalApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }

  // ── Status-based helpers (server-emitted) ──

  /** True for any HTTP 4xx (client-side error from the server). */
  public isClientError(): boolean {
    return this.statusCode >= 400 && this.statusCode < 500;
  }

  /** True for any HTTP 5xx (server-side error from the server). */
  public isServerError(): boolean {
    return this.statusCode >= 500 && this.statusCode < 600;
  }

  /** True for HTTP 401 (auth required, missing or expired token). */
  public isUnauthorized(): boolean {
    return this.statusCode === 401;
  }

  /** True for HTTP 403 (token valid but the action is denied). */
  public isForbidden(): boolean {
    return this.statusCode === 403;
  }

  /** True for HTTP 404. */
  public isNotFound(): boolean {
    return this.statusCode === 404;
  }

  /** True for HTTP 409 (conflict). */
  public isConflict(): boolean {
    return this.statusCode === 409;
  }

  /** True for HTTP 429 (rate limited). */
  public isRateLimited(): boolean {
    return this.statusCode === 429;
  }

  // ── Code-based helpers (SDK-internal preconditions, statusCode is 0) ──

  /** True if the SDK aborted the request because it exceeded `timeout`. */
  public isTimeout(): boolean {
    return this.code === ERROR_CODES.TIMEOUT_ERROR;
  }

  /** True if the SDK couldn't reach the server (DNS/connection/network failure). */
  public isNetworkError(): boolean {
    return this.code === ERROR_CODES.NETWORK_ERROR;
  }

  /** True if the SDK was used without a configured token (precondition failure, never reached the wire). */
  public isMissingAuth(): boolean {
    return this.code === ERROR_CODES.AUTH_ERROR;
  }
}

/** Per-request replacements for the client's timeout / retry settings. */
export interface RequestOverrides {
  /** Milliseconds before the request is aborted. */
  timeout?: number;
  /** Retries on timeout, network error or 5xx. `0` sends the request once. */
  retryAttempts?: number;
}

export class ApiClient {
  private config: Required<TimbalConfig>;

  constructor(config: TimbalConfig) {
    const file = loadFileConfig();
    this.config = {
      baseUrl:
        config.baseUrl ??
        process.env.TIMBAL_BASE_URL ??
        (process.env.TIMBAL_API_HOST ? `https://${process.env.TIMBAL_API_HOST}` : undefined) ??
        (file.baseUrl ? file.baseUrl : undefined) ??
        DEFAULT_CONFIG.baseUrl,
      timeout: config.timeout ?? DEFAULT_CONFIG.timeout,
      retryAttempts: config.retryAttempts ?? DEFAULT_CONFIG.retryAttempts,
      retryDelay: config.retryDelay ?? DEFAULT_CONFIG.retryDelay,
      // Credential precedence: explicit config > TIMBAL_PROJECT_SECRET >
      // TIMBAL_API_KEY > profile file. TIMBAL_PROJECT_SECRET is the platform-
      // minted, project-scoped service identity auto-injected into deployed
      // open projects; preferring it means deployments no longer need a manual
      // TIMBAL_API_KEY. It's absent locally and for closed projects, so this is
      // purely additive — existing setups fall through to TIMBAL_API_KEY/file.
      token:
        config.token ??
        process.env.TIMBAL_PROJECT_SECRET ??
        process.env.TIMBAL_API_KEY ??
        file.token ??
        '',
      orgId: config.orgId ?? process.env.TIMBAL_ORG_ID ?? file.orgId ?? '',
      projectId: config.projectId ?? process.env.TIMBAL_PROJECT_ID ?? '',
      rev: config.rev ?? process.env.TIMBAL_PROJECT_REV ?? 'main',
      kbId: config.kbId ?? process.env.TIMBAL_KB_ID ?? '',
    };
  }

  /**
   * Builds an authenticated request (URL + init) without executing it.
   * Shared by `makeRequest` (typed JSON path) and `fetch` (raw escape hatch).
   */
  private prepareRequest(
    endpoint: string,
    options: RequestInit = {}
  ): { url: string; init: RequestInit } {
    // Validate auth at request time (allows factory pattern)
    if (!this.config.token) {
      throw new TimbalApiError(
        'Authentication required: provide a token',
        0,
        ERROR_CODES.AUTH_ERROR
      );
    }

    // Ensure proper URL construction with single slash
    const baseUrl = this.config.baseUrl.endsWith('/')
      ? this.config.baseUrl.slice(0, -1)
      : this.config.baseUrl;
    const path = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
    const url = `${baseUrl}${path}`;

    // Build headers - don't set Content-Type by default, let the browser/runtime handle it for FormData
    const headers = new Headers();

    headers.set('Authorization', `Bearer ${this.config.token}`);

    // Add custom headers from options
    if (options.headers) {
      const optHeaders =
        options.headers instanceof Headers
          ? options.headers
          : new Headers(options.headers as Record<string, string>);

      optHeaders.forEach((value, key) => {
        headers.set(key, value);
      });
    }

    // Set default Content-Type for JSON if body is present and no Content-Type is set
    if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    return { url, init: { ...options, headers } };
  }

  /** Redacts auth headers for debug logging. */
  private redactHeaders(headers: Headers): Record<string, string> {
    const redacted: Record<string, string> = {};
    headers.forEach((v, k) => {
      redacted[k] =
        k.toLowerCase() === 'authorization' || k.toLowerCase() === 'x-auth-token'
          ? `${v.slice(0, 12)}...`
          : v;
    });
    return redacted;
  }

  private async makeRequest<T>(
    endpoint: string,
    options: RequestInit = {},
    retryCount = 0,
    overrides: RequestOverrides = {}
  ): Promise<ApiResponse<T>> {
    const { url, init } = this.prepareRequest(endpoint, options);
    const timeout = overrides.timeout ?? this.config.timeout;
    const retryAttempts = overrides.retryAttempts ?? this.config.retryAttempts;

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);

      if (process.env.TIMBAL_DEBUG) {
        console.debug(
          `[timbal-sdk] ${options.method ?? 'GET'} ${url}`,
          JSON.stringify(this.redactHeaders(init.headers as Headers))
        );
      }

      const response = await fetch(url, {
        ...init,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorData = await this.parseErrorResponse(response);
        if (process.env.TIMBAL_DEBUG) {
          console.debug(`[timbal-sdk] ${response.status} ${url}`, JSON.stringify(errorData));
        }
        throw new TimbalApiError(
          errorData.message || 'Request failed',
          response.status,
          errorData.code,
          errorData.details
        );
      }

      // 204 and other empty-body 2xx replies have no JSON to parse.
      if (response.status === 204) {
        return { data: null as T, success: true, statusCode: response.status };
      }

      try {
        const data = (await response.json()) as T;
        return { data, success: true, statusCode: response.status };
      } catch (parseErr) {
        if (parseErr instanceof SyntaxError) {
          return { data: null as T, success: true, statusCode: response.status };
        }
        throw parseErr;
      }
    } catch (error) {
      // Handle timeout
      if (error instanceof Error && error.name === 'AbortError') {
        if (retryCount < retryAttempts) {
          await sleep(this.config.retryDelay * (retryCount + 1));
          return this.makeRequest<T>(endpoint, options, retryCount + 1, overrides);
        }
        throw new TimbalApiError('Request timeout', 0, ERROR_CODES.TIMEOUT_ERROR);
      }

      // Handle network errors
      if (error instanceof TypeError) {
        if (retryCount < retryAttempts) {
          await sleep(this.config.retryDelay * (retryCount + 1));
          return this.makeRequest<T>(endpoint, options, retryCount + 1, overrides);
        }
        throw new TimbalApiError(`Network error: ${error.message}`, 0, ERROR_CODES.NETWORK_ERROR);
      }

      // Handle API errors
      if (error instanceof TimbalApiError) {
        // Retry on server errors (5xx)
        if (error.statusCode >= 500 && retryCount < retryAttempts) {
          await sleep(this.config.retryDelay * (retryCount + 1));
          return this.makeRequest<T>(endpoint, options, retryCount + 1, overrides);
        }
        throw error;
      }

      throw new TimbalApiError(`Unknown error occurred: ${error}`, 0, ERROR_CODES.SERVER_ERROR);
    }
  }

  private async parseErrorResponse(response: Response): Promise<ApiError> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const errorData = (await response.json()) as Record<string, any>;
      return {
        message: errorData.message || errorData.error || 'Unknown error',
        statusCode: response.status,
        code: errorData.code,
        details: errorData.details,
      };
    } catch {
      return {
        message: response.statusText || 'Unknown error',
        statusCode: response.status,
      };
    }
  }

  public async get<T>(endpoint: string, params?: Record<string, unknown>): Promise<ApiResponse<T>> {
    const queryString = params ? buildQueryString(params) : '';
    return this.makeRequest<T>(`${endpoint}${queryString}`, {
      method: 'GET',
    });
  }

  public async post<T>(endpoint: string, data?: unknown): Promise<ApiResponse<T>> {
    return this.makeRequest<T>(endpoint, {
      method: 'POST',
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  public async put<T>(endpoint: string, data?: unknown): Promise<ApiResponse<T>> {
    return this.makeRequest<T>(endpoint, {
      method: 'PUT',
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  public async patch<T>(endpoint: string, data?: unknown): Promise<ApiResponse<T>> {
    return this.makeRequest<T>(endpoint, {
      method: 'PATCH',
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  public async delete<T>(endpoint: string, data?: unknown): Promise<ApiResponse<T>> {
    return this.makeRequest<T>(endpoint, {
      method: 'DELETE',
      headers: data
        ? {
            'Content-Type': 'application/json',
          }
        : undefined,
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  /**
   * `overrides` replaces the client's `timeout` / `retryAttempts` for this
   * one request — e.g. a slow, billed call that must not be re-sent.
   */
  public async postFormData<T>(
    endpoint: string,
    formData: FormData,
    headers?: Record<string, string>,
    overrides?: RequestOverrides
  ): Promise<ApiResponse<T>> {
    return this.makeRequest<T>(
      endpoint,
      {
        method: 'POST',
        body: formData,
        ...(headers ? { headers } : {}),
      },
      0,
      overrides
    );
  }

  public async postFile<T>(
    endpoint: string,
    file: File | Blob,
    contentType?: string
  ): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = {};
    if (contentType) {
      headers['Content-Type'] = contentType;
    }

    return this.makeRequest<T>(endpoint, {
      method: 'POST',
      body: file,
      headers,
    });
  }

  public async postText<T>(
    endpoint: string,
    text: string,
    contentType = 'text/plain'
  ): Promise<ApiResponse<T>> {
    return this.makeRequest<T>(endpoint, {
      method: 'POST',
      body: text,
      headers: {
        'Content-Type': contentType,
      },
    });
  }

  public async request<T>(endpoint: string, options: RequestInit): Promise<ApiResponse<T>> {
    return this.makeRequest<T>(endpoint, options);
  }

  /**
   * Raw escape hatch: returns the underlying `Response` so the caller can stream the body,
   * inspect non-JSON content, or drive their own error handling.
   *
   * Differs from `request<T>()`:
   * - returns `Response` (no JSON parse, no `ApiResponse<T>` wrapper)
   * - does not throw on non-2xx — the caller checks `response.ok`
   * - does not auto-retry, and does not apply the configured timeout
   *   (long-lived streams shouldn't get aborted; pass your own `AbortSignal` via `options.signal` if needed)
   *
   * Auth/baseUrl/Content-Type defaults still apply, same as the typed methods.
   *
   * Use for: SSE / chunked streams, binary downloads, content types the SDK doesn't model.
   */
  public async fetch(endpoint: string, options: RequestInit = {}): Promise<Response> {
    const { url, init } = this.prepareRequest(endpoint, options);

    if (process.env.TIMBAL_DEBUG) {
      console.debug(
        `[timbal-sdk] (raw) ${init.method ?? 'GET'} ${url}`,
        JSON.stringify(this.redactHeaders(init.headers as Headers))
      );
    }

    return globalThis.fetch(url, init);
  }

  public getConfig(): Required<TimbalConfig> {
    return { ...this.config };
  }
}
