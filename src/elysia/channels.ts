import { Elysia } from 'elysia';
import { Timbal } from '../lib/timbal';
import { DedupeCache } from '../channels/dedupe';
import { StreamingReply } from '../channels/reply';
import {
  agentReadableUpload,
  isAudioContentType,
  looksLikeText,
  toUtf8,
  unavailableAttachmentNote,
  unsupportedAttachmentNote,
} from '../channels/attachments';
import { parseEmail, type EmailAttachment } from '../channels/email';
import { WorkforceTextCollector } from '../channels/collect';
import { whatsappPhoneNumberIds } from '../channels/adapters/whatsapp';
import { channelBindingsFromEnv } from '../channels/env';
import { resolvePublicOrigin } from '../channels/origin';
import {
  channelSpecKey,
  channelSpecsFromProject,
  filterChannelSpecs,
  materializeChannelBindings,
  type SkippedChannelSpec,
} from '../channels/config';
import { getCachedRuntimeChannels } from '../channels/runtime';
import { getCachedProject } from '../auth/config';
import { registerConfigRefreshHook } from '../config/refresh';
import type { ProjectChannelSpec } from '../types';
import type {
  ChannelAttachment,
  ChannelBinding,
  ChannelEvent,
  WebhookRequest,
} from '../channels/types';

function unsupportedAttachment(fileName: string, contentType: string): Error {
  return new Error(`Agents can't read this attachment type: ${fileName} (${contentType})`);
}

/**
 * Emails inside emails (forwards) whose files are followed. Deeper emails
 * are still sent as their text, which names the files left out.
 */
const MAX_EMAIL_DEPTH = 5;
/** Files taken from the emails of one message, all depths together. */
const MAX_EMAIL_FILES = 20;

/** A file found inside an email, as an attachment of the message. */
function emailAttachment(file: EmailAttachment): ChannelAttachment {
  return {
    kind: file.contentType.startsWith('image/') ? 'image' : 'document',
    fileName: file.fileName,
    contentType: file.contentType,
    sizeBytes: file.data.byteLength,
    download: async () => ({ ...file }),
  };
}

/**
 * Path prefixes that must bypass `timbalAuth` ingress. Webhooks authenticate
 * via provider signatures (Slack HMAC / Telegram secret), not user tokens.
 *
 * ```ts
 * import { timbalAuth, CHANNELS_PUBLIC_PATHS } from "@timbal-ai/timbal-sdk/elysia";
 *
 * .use(timbalAuth({ publicPaths: [...CHANNELS_PUBLIC_PATHS] }))
 * ```
 */
export const CHANNELS_PUBLIC_PATHS = ['/channels/'] as const;

export interface TimbalChannelsOptions {
  /**
   * Hand-written channel → workforce bindings (static mode: fixed routes,
   * supports custom `path`s and multiple bindings per provider). When
   * omitted, the plugin runs in **dynamic mode**: bindings are resolved
   * per-request from the platform's runtime channel config (topology +
   * platform-held credentials, TTL cached — the "add a channel in the
   * dropdown, no env vars, no redeploy" path), falling back to
   * `project.channels` topology + env creds on older platforms, and to env
   * conventions ({@link channelBindingsFromEnv}) when the platform has no
   * channel data at all or the process isn't platform-linked.
   */
  bindings?: ChannelBinding[];
  /**
   * Platform channel specs override (tests / local dev) — skips the platform
   * fetch in dynamic mode, mirroring `timbalAuth`'s `authConfig` override.
   * Disabled and malformed entries are dropped, as in the runtime config.
   */
  channelSpecs?: ProjectChannelSpec[];
  /** TTL for the cached platform-config fetches, ms. @default 60000 */
  configCacheTtlMs?: number;
  /** Environment source for credentials/fallbacks (injectable for tests). */
  env?: Record<string, string | undefined>;
  /**
   * Observer for platform specs that couldn't be materialized (no credentials
   * platform-side or in env, provider unknown to this SDK version). Fires on
   * resolution, once per binding (provider, workforce and, for platform
   * WhatsApp, number) and reason, so it doesn't spam per request.
   */
  onSkippedSpec?(skipped: SkippedChannelSpec): void;
  /** Path prefix for every webhook route. @default '/channels' */
  prefix?: string;
  /**
   * Timbal client used to invoke workforce components. Defaults to a fresh
   * service-credentials client (same as `timbalAuth`). Injectable for tests.
   */
  timbal?: Timbal;
  /**
   * Stream the reply into the channel as the agent generates, via
   * progressive message edits (**experimental** — edit APIs carry
   * per-conversation rate limits and channel-specific quirks). Off by
   * default: the reply is posted once, complete. Per-binding `streaming`
   * overrides this. @default false
   */
  streaming?: boolean;
  /** Min interval between streaming edits, ms. See `StreamingReply`. @default 1000 */
  editIntervalMs?: number;
  /** Idempotency window for webhook redelivery, ms. @default 900000 (15 min) */
  dedupeTtlMs?: number;
  /**
   * Message posted to the conversation when the workforce run or the final
   * delivery fails. `false` disables the user-facing notice (errors still
   * reach {@link onError}).
   * @default 'Something went wrong processing your message.'
   */
  errorMessage?: string | false;
  /** Observer for processing failures (logging/metrics). Errors never throw past the pipeline. */
  onError?(error: unknown, event: ChannelEvent): void;
  /**
   * Thread multi-turn conversations: remember the last run id per
   * conversation — workforce, provider, {@link ChannelEvent.scope} (the
   * WhatsApp business number) and `conversationId` — and pass it as
   * `context.parent_id` on the next message, so the agent keeps its memory
   * across messages (same mechanism the platform chat UI uses). In-memory —
   * restarting the server starts conversations fresh. @default true
   */
  sessionContinuity?: boolean;
}

/** conversation key → last run id, insertion-order bounded. */
class SessionStore {
  private readonly entries = new Map<string, string>();
  constructor(private readonly maxEntries = 5000) {}

  get(key: string): string | undefined {
    return this.entries.get(key);
  }

  set(key: string, runId: string): void {
    this.entries.delete(key); // re-insert → refreshes eviction order
    this.entries.set(key, runId);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/**
 * Webhook path for a binding:
 * `{prefix}{binding.path ?? '/' + workforce + '/' + provider}`.
 *
 * The workforce segment (prefer uid) keeps multi-agent Telegram/Slack URLs
 * distinct. Bindings are one per `(workforce, provider)`, except WhatsApp
 * numbers connected through Embedded Signup: an agent can hold several, and
 * dynamic mode also serves each on `{prefix}/{workforce}/whatsapp/{key}`
 * ({@link ChannelBinding.key}). This returns the shared path.
 */
export function resolveBindingPath(binding: ChannelBinding, prefix = '/channels'): string {
  return `${prefix}${binding.path ?? `/${binding.workforce}/${binding.adapter.provider}`}`;
}

export interface ResolveChannelBindingsOptions {
  bindings?: ChannelBinding[];
  channelSpecs?: ProjectChannelSpec[];
  configCacheTtlMs?: number;
  env?: Record<string, string | undefined>;
  onSkippedSpec?(skipped: SkippedChannelSpec): void;
}

/**
 * Resolve the effective channel bindings:
 *
 * 1. explicit `bindings` (static, hand-written)
 * 2. `channelSpecs` override (tests / local)
 * 3. platform-linked (`TIMBAL_PROJECT_ID` set): the **runtime endpoint**
 *    (`GET .../channels/runtime`, TTL-cached) — topology *and* platform-held
 *    credentials, so channels added in the UI work with zero env vars.
 *    Per-spec credential precedence: `spec.credentials` → env convention
 *    vars → skipped as `missing-credentials`.
 * 4. runtime endpoint 404 (older platform): `project.channels` topology
 *    (same TTL-cached project fetch the auth gate uses) + env credentials.
 * 5. platform unreachable / not linked: env conventions
 *    ({@link channelBindingsFromEnv}).
 *
 * An **empty array** from the platform is authoritative — all channels off,
 * no env fallback. Env conventions only apply when the platform has no
 * channel data at all (absent field, 404, unreachable, unlinked): a platform
 * blip degrades to env rather than dropping webhooks, but "zero channels
 * configured" must stay zero.
 */
export async function resolveChannelBindings(
  timbal: Timbal,
  options: ResolveChannelBindingsOptions = {}
): Promise<ChannelBinding[]> {
  if (options.bindings) return options.bindings;
  const env = options.env ?? process.env;

  // The override drops disabled and malformed entries, like the runtime
  // config: a disabled number gets no route and owns no messages.
  let specs = options.channelSpecs ? filterChannelSpecs(options.channelSpecs) : null;
  if (!specs && env.TIMBAL_PROJECT_ID) {
    try {
      specs = await getCachedRuntimeChannels(timbal, {
        ttlMs: options.configCacheTtlMs,
      });
    } catch {
      specs = null; // fail-soft — try the project payload next
    }
    if (specs === null) {
      try {
        const project = await getCachedProject(timbal, {
          ttlMs: options.configCacheTtlMs,
        });
        specs = channelSpecsFromProject(project);
      } catch {
        specs = null; // fail-soft: platform unreachable → env conventions
      }
    }
  }

  // `[]` is deliberately truthy here: platform-says-none ≠ platform-says-
  // nothing. Only `null` (no platform data) reaches the env fallback.
  if (specs) {
    const { bindings, skipped } = materializeChannelBindings(specs, env);
    for (const s of skipped) options.onSkippedSpec?.(s);
    return bindings;
  }
  return channelBindingsFromEnv({ env });
}

/**
 * Elysia plugin that connects messaging channels (Slack, Telegram, ...) to
 * workforce components.
 *
 * Mounts one `POST` webhook route per binding and runs the channel-agnostic
 * pipeline: **verify → ack → dedupe → parse → workforce → reply**. The
 * webhook is acked immediately (Slack's 3-second deadline) and the workforce
 * run + reply happen detached, streaming progressive edits where the channel
 * supports them.
 *
 * **Auth:** webhook routes must bypass `timbalAuth` ingress — they authenticate
 * via provider signatures, not user tokens. Spread {@link CHANNELS_PUBLIC_PATHS}
 * into `timbalAuth({ publicPaths })` (or pass `["/channels/"]` directly).
 *
 * **Provisioning (dynamic mode):** on mount, fire-and-forget
 * {@link registerChannelWebhooks} so Telegram `setWebhook` runs without a
 * manual startup call. A config-refresh hook re-runs provisioning when the
 * platform pushes channel changes. Static mode (`bindings` set) skips both —
 * the app owns those URLs.
 *
 * ```ts
 * import {
 *   timbalAuth,
 *   timbalChannels,
 *   CHANNELS_PUBLIC_PATHS,
 * } from "@timbal-ai/timbal-sdk/elysia";
 *
 * const app = new Elysia()
 *   .use(timbalAuth({ publicPaths: [...CHANNELS_PUBLIC_PATHS] })) // mounts config refresh
 *   .use(timbalChannels())
 *   .listen(3000);
 *
 * // ...or hand-written bindings (URLs: /channels/{workforce}/{provider}):
 * timbalChannels({
 *   bindings: [
 *     { adapter: telegram({ botToken }), workforce: "support-agent" },
 *     { adapter: slack({ signingSecret, botToken }), workforce: "sales-agent" },
 *   ],
 * })
 * ```
 *
 * The default workforce input is `{ prompt: event.text }`. Events carrying
 * attachments (Telegram photos/documents, WhatsApp images/documents, Slack
 * files, Teams files and inline images) are re-uploaded to Timbal temp
 * storage and sent as prompt content parts; audio (WhatsApp voice notes,
 * audio files) is transcribed and sent as text
 * (`{ prompt: [{type:'text',...}, {type:'file', file: url}] }`) — the same
 * shape the platform chat UI produces. Use `binding.buildInput` to thread
 * conversation/user context into components with richer input schemas (e.g.
 * session continuity keyed on `event.conversationId`); an override takes
 * full control, including attachment handling via `event.attachments`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function timbalChannels(options: TimbalChannelsOptions = {}): any {
  const timbal = options.timbal ?? new Timbal();
  const prefix = options.prefix ?? '/channels';
  const dedupe = new DedupeCache(options.dedupeTtlMs);
  const sessions = options.sessionContinuity !== false ? new SessionStore() : null;
  const errorMessage = options.errorMessage ?? 'Something went wrong processing your message.';

  // Dedupe skipped-spec reports per binding and reason — dynamic mode
  // resolves on every webhook, and a misconfigured channel shouldn't spam the
  // observer. Each binding is reported once (two numbers of one agent are
  // two bindings).
  const reportedSkips = new Set<string>();
  const onSkippedSpec = (skipped: SkippedChannelSpec): void => {
    const { spec, reason } = skipped;
    const key = JSON.stringify([spec.provider, spec.workforce, channelSpecKey(spec) ?? '', reason]);
    if (reportedSkips.has(key)) return;
    reportedSkips.add(key);
    try {
      options.onSkippedSpec?.(skipped);
    } catch {
      /* observer must not take down the pipeline */
    }
  };

  /**
   * Default workforce input. Text-only events keep the legacy shape
   * (`{ prompt: text }`). Events with attachments download each file from
   * the provider (adapter-authenticated) and re-upload it to Timbal temp
   * storage (`POST /files`) via the pipeline's own client — on deployed
   * projects that authenticates as the project service principal
   * (`TIMBAL_PROJECT_SECRET`) — then send prompt content parts, the same
   * shape the platform chat UI uses.
   *
   * Audio attachments (WhatsApp voice notes, and any file with an audio
   * type, such as a WAV sent as a Telegram document) are transcribed with the
   * platform's transcription service and sent as text instead of a file:
   * agents accept few audio formats (voice notes are Ogg/Opus) and most chat
   * models take no audio at all. When a transcript is all there is (with
   * the caption, if any), the plain `{ prompt: text }` shape is used.
   *
   * Other files are sent only when agents can read them (images, PDF, Word,
   * Excel, text — see {@link agentReadableUpload}). Anything else is not
   * uploaded (nor downloaded, when the adapter declares its name and type):
   * a text note naming the file takes its place, so the agent can ask for a
   * format it reads, and `onError` gets the refusal. A file the adapter
   * marks `unavailable` (hosted elsewhere, no access) gets a note saying why,
   * and a file whose metadata needs a lookup is `describe`d first. A file meant to be read
   * as text whose bytes look binary (a gzip declared `text/csv`) is refused
   * the same way.
   *
   * An email (`.eml`) is uploaded as its readable text (main headers and
   * body, see {@link parseEmail}); each file attached to it follows the
   * email through the same checks, up to a nesting depth and a file count.
   * Text is uploaded as UTF-8 (BOM-marked UTF-16 is converted).
   */
  async function buildDefaultInput(event: ChannelEvent): Promise<Record<string, unknown>> {
    const attachments = event.attachments ?? [];
    if (attachments.length === 0) return { prompt: event.text };

    const parts: Array<Record<string, unknown>> = [];
    if (event.text) parts.push({ type: 'text', text: event.text });
    const failures: unknown[] = [];
    // A file agents can't read leaves a note in the prompt instead.
    const refuse = (fileName: string, contentType: string): void => {
      parts.push({ type: 'text', text: unsupportedAttachmentNote(fileName) });
      failures.push(unsupportedAttachment(fileName, contentType));
    };
    let transcribed = false;
    // Files found inside an email join the queue right after it (array
    // iterators are live, so they are visited in turn).
    const queue = attachments.map((attachment) => ({ attachment, emailDepth: 0 }));
    let emailFilesLeft = MAX_EMAIL_FILES;
    for (const [i, { attachment, emailDepth }] of queue.entries()) {
      try {
        // Metadata the provider only gives on request (Slack Connect files).
        let { fileName: declaredName, contentType: declaredType, unavailable } = attachment;
        if (attachment.describe && !unavailable && (!declaredName || !declaredType)) {
          const described = await attachment.describe();
          declaredName ??= described.fileName;
          declaredType ??= described.contentType;
          unavailable = described.unavailable;
        }
        // A file the adapter can't fetch: tell the agent, don't download.
        if (unavailable) {
          const name = declaredName ?? 'file';
          parts.push({ type: 'text', text: unavailableAttachmentNote(name, unavailable) });
          failures.push(new Error(`Attachment not available: ${name} (${unavailable})`));
          continue;
        }
        const declaredAudio = attachment.kind === 'audio' || isAudioContentType(declaredType);
        // Skip the download when the declared name and type already rule it out.
        if (
          !declaredAudio &&
          declaredName &&
          declaredType &&
          !agentReadableUpload(declaredName, declaredType)
        ) {
          refuse(declaredName, declaredType);
          continue;
        }
        const { data, contentType, fileName } = await attachment.download();
        if (declaredAudio || isAudioContentType(contentType)) {
          const { text } = await timbal.transcribeAudio(data, fileName, contentType);
          if (!text.trim()) throw new Error(`No speech recognized in ${fileName}`);
          parts.push({ type: 'text', text: text.trim() });
          transcribed = true;
          continue;
        }
        // Uploaded under a name and type the framework recognizes
        // (`Report.DOCX` → `Report.docx`, `image/jpg` → `image/jpeg`).
        const upload = agentReadableUpload(fileName, contentType);
        if (!upload) {
          refuse(fileName, contentType);
          continue;
        }
        // Text is uploaded as UTF-8: the framework reads UTF-16 as Windows-1252.
        let body = upload.kind === 'binary' ? data : toUtf8(data);
        if (upload.kind === 'email') {
          const email = parseEmail(body);
          const files =
            emailDepth < MAX_EMAIL_DEPTH ? email.attachments.slice(0, emailFilesLeft) : [];
          emailFilesLeft -= files.length;
          const left = email.attachments.slice(files.length).map((file) => file.fileName);
          const note = left.length > 0 ? `\n\n[Not included (nested too deep, or too many files): ${left.join(', ')}]` : '';
          body = new TextEncoder().encode(email.text + note);
          queue.splice(
            i + 1,
            0,
            ...files.map((file) => ({
              attachment: emailAttachment(file),
              emailDepth: emailDepth + 1,
            })),
          );
        }
        if (upload.kind !== 'binary' && !looksLikeText(body)) {
          refuse(fileName, contentType);
          continue;
        }
        const tmp = await timbal.uploadTempFileFromBuffer(body, upload.fileName, upload.contentType);
        parts.push({ type: 'file', file: tmp.url });
      } catch (err) {
        // Per-attachment fail-soft: a 20MB-cap photo shouldn't sink the
        // caption + other files. Collected, not thrown — unless nothing at
        // all survives.
        failures.push(err);
      }
    }
    if (parts.length === 0) {
      // Bare attachment(s), all failed — nothing to run the workforce on.
      // Throw into the pipeline's error path so the user gets the notice.
      throw failures[0] ?? new Error('No usable message content');
    }
    for (const err of failures) {
      try {
        options.onError?.(err, event);
      } catch {
        /* observer must not take down the pipeline */
      }
    }
    // A voice note alone (or with a caption) reads like a typed message.
    if (transcribed && parts.every((p) => p.type === 'text')) {
      return { prompt: parts.map((p) => p.text as string).join('\n\n') };
    }
    return { prompt: parts };
  }

  async function process(binding: ChannelBinding, event: ChannelEvent): Promise<void> {
    const delivery = binding.adapter.delivery(event);
    const reply = new StreamingReply(delivery, {
      // Product default is OFF while streaming is experimental; the
      // low-level StreamingReply class itself defaults on.
      streaming: binding.streaming ?? options.streaming ?? false,
      editIntervalMs: options.editIntervalMs,
    });
    // Tracked outside `try` so the catch can tell "file already reached the
    // user" apart from "nothing delivered" — StreamingReply only knows about
    // text.
    let fileDelivered = false;
    try {
      const wf = timbal.workforce.get(binding.workforce);
      const input = binding.buildInput?.(event) ?? (await buildDefaultInput(event));

      // One conversation per agent, channel, business number (WhatsApp
      // `scope`) and end user: the same person writing to two numbers, or
      // to two agents, gets separate threads. A message that names no
      // number belongs to the one its binding answers from. A JSON tuple,
      // so no field's own `:` can make two keys collide.
      const sessionKey = JSON.stringify([
        binding.workforce,
        event.provider,
        event.scope ?? binding.adapter.scope ?? '',
        event.conversationId,
      ]);
      const parentId = sessions?.get(sessionKey);

      // Collector understands the Timbal runtime vocabulary (DELTA/OUTPUT)
      // plus the simplified lowercase shapes. See WorkforceTextCollector.
      const collector = new WorkforceTextCollector();
      let runId: string | undefined;
      for await (const ev of wf.events(input, parentId ? { parentId } : undefined)) {
        if (!runId && typeof ev.run_id === 'string') runId = ev.run_id;
        const updated = collector.push(ev);
        if (updated !== null) reply.update(updated);
      }
      // Only advance the thread when the user actually got a reply — chaining
      // onto a silent/empty run would make the next message inherit a parent
      // the user never saw. Called at every delivery milestone (idempotent)
      // rather than once at the end: a file send failing later must not
      // undo continuity for text the user already received — dedupe keeps
      // the claim in that case, so the run would otherwise be orphaned.
      const advanceSession = (): void => {
        if (sessions && runId) sessions.set(sessionKey, runId);
      };

      const textDelivered = await reply.finalize(collector.text);
      if (textDelivered) advanceSession();

      // Files the agent attached to its reply — sent after the text, in
      // order. Channels with `sendFile` get the native treatment (Telegram
      // sendPhoto/sendDocument); without it, URL files degrade to a plain
      // link message and data-URL files are dropped (reported, not posted —
      // megabytes of base64 as chat text helps nobody).
      for (const file of collector.files) {
        if (delivery.sendFile) {
          await delivery.sendFile(file.file, { fileName: file.fileName });
          fileDelivered = true;
          advanceSession();
        } else if (!file.file.startsWith('data:')) {
          await delivery.send(file.fileName ? `${file.fileName}: ${file.file}` : file.file);
          fileDelivered = true;
          advanceSession();
        } else {
          try {
            options.onError?.(
              new Error('Reply file dropped: channel has no sendFile and file is a data URL'),
              event
            );
          } catch {
            /* observer must not take down the pipeline */
          }
        }
      }

      // A run that completed with nothing reaching the user (silent
      // workforce, or every reply file dropped) releases the idempotency
      // claim — mirroring the error path below: a claim that produced no
      // user-visible output must not swallow provider redelivery.
      if (event.dedupeKey && !reply.didDeliver && !fileDelivered) {
        dedupe.forget(event.dedupeKey);
      }
    } catch (err) {
      // Drain in-flight stream sends before inspecting didDeliver — update()
      // enqueues asynchronously, so a throw right after the first delta can
      // race the postMessage.
      await reply.settle();
      // Release the dedupe claim only when nothing reached the channel yet —
      // otherwise Slack/Telegram redelivery would re-run the workforce and
      // post a duplicate on top of a partial reply. User can resend.
      if (event.dedupeKey && !reply.didDeliver && !fileDelivered) {
        dedupe.forget(event.dedupeKey);
      }
      try {
        options.onError?.(err, event);
      } catch {
        /* observer must not take down the pipeline */
      }
      if (errorMessage !== false) {
        try {
          await binding.adapter.delivery(event).send(errorMessage);
        } catch {
          /* channel unreachable — nothing left to do */
        }
      }
    }
  }

  /**
   * Run one webhook delivery against the bindings its URL serves: exactly
   * one in static mode and for every channel but one, several when an agent
   * holds several platform-routed WhatsApp numbers (they share the base
   * URL, and the project secret the platform signs forwards with).
   *
   * Every candidate verifies the delivery; only those that accept it parse
   * it, and each event is processed with the binding whose adapter produced
   * it — its own number and token. Each WhatsApp adapter keeps only its own
   * number's messages (`expectedPhoneNumberId`), and the `whatsapp:<wamid>`
   * dedupe stops doubles. With one candidate this is the plain
   * verify → parse → process.
   *
   * `dynamic` is set on dynamic-mode routes, where a binding's `key` is the
   * `phone_number_id` of a platform-routed WhatsApp number. Its
   * `platformNumbers` is how many platform-routed numbers the project has
   * for this provider, across all its agents, live or skipped: a message
   * that names no number is answered only when it can be for one number
   * alone. A platform forward naming a number that no accepting binding
   * holds is answered 404 (see below).
   */
  async function handleWebhook(
    candidates: ChannelBinding[],
    request: Request,
    dynamic?: { platformNumbers: number },
  ): Promise<Response> {
    // Read the body once, as text — signature verification (Slack HMAC /
    // WhatsApp X-Hub-Signature-256) needs the exact raw bytes, and a Request
    // body is single-read. GET hub challenges (WhatsApp) have an empty body.
    const req: WebhookRequest = {
      rawBody: request.method === 'GET' ? '' : await request.text(),
      headers: request.headers,
      url: request.url,
      method: request.method,
    };

    const accepted: ChannelBinding[] = [];
    let answer: Response | undefined;
    for (const binding of candidates) {
      const verdict = await binding.adapter.verify(req);
      if (verdict === 'ok') {
        accepted.push(binding);
      } else if (!answer || (answer.status >= 400 && verdict.status < 400)) {
        // A handshake answer (hub challenge echo) wins over another
        // candidate's refusal; otherwise the first refusal is returned.
        answer = verdict;
      }
    }
    const first = accepted[0];
    if (!first) return answer ?? new Response('Unknown channel', { status: 404 });

    // Hub / URL verification handshakes short-circuit above. GETs never carry
    // inbound messages — don't parse an empty body.
    if (request.method === 'GET') {
      return new Response(null, { status: 200 });
    }

    // The platform forwards a number's messages to the agent it has the
    // number on. When only platform numbers accepted the delivery and a
    // change names a number none of them holds, this process's bindings are
    // behind the platform's (a number replaced, or disconnected and another
    // connected, within the cache TTL): the adapters would drop the
    // message, and a 200 would tell the platform it was delivered. A 404
    // has the platform release it, and Meta retries until the binding is
    // here. Checked on the numbers the body names, never on "no events":
    // message types the adapter doesn't handle parse to none, and a retry
    // would not change that. Bindings Meta calls directly (set up by hand,
    // env) and other providers are acked as before.
    if (
      dynamic &&
      accepted.every((b) => b.adapter.provider === 'whatsapp' && b.key !== undefined)
    ) {
      const held = new Set(accepted.map((b) => b.key));
      if (whatsappPhoneNumberIds(req.rawBody).some((id) => !held.has(id))) {
        return new Response('Unknown WhatsApp number', { status: 404 });
      }
    }

    // A message that could be for more than one number must say which
    // (`scope`, the WhatsApp `metadata.phone_number_id`); one that doesn't
    // is dropped, never answered from an arbitrary number. Platform
    // forwards are signed with the project secret, which every platform
    // number of the project shares, and the signature doesn't cover the URL:
    // on any route, a platform delivery could be for any of the project's
    // platform numbers, whichever agent holds it, including one skipped for
    // a missing token.
    const platformAccepted = accepted.some((b) => b.key !== undefined);
    const owners = Math.max(
      accepted.length,
      platformAccepted ? (dynamic?.platformNumbers ?? 0) : 0,
    );
    for (const binding of accepted) {
      const events = await binding.adapter.parse(req);
      for (const event of events) {
        if (owners > 1 && !event.scope) {
          // Every accepted binding parses the same unscoped event: report it once.
          if (binding === first) {
            try {
              options.onError?.(
                new Error(
                  `Message dropped on workforce "${binding.workforce}": the project has ` +
                    `${owners} ${event.provider} bindings this delivery could be for, and it ` +
                    `does not say which (WhatsApp: no metadata.phone_number_id)`,
                ),
                event,
              );
            } catch {
              /* observer must not take down the pipeline */
            }
          }
          continue;
        }
        if (event.dedupeKey && dedupe.seen(event.dedupeKey)) continue;
        // Detached on purpose: the webhook must ack now (Slack retries after
        // 3s), the agent replies out-of-band via the channel's send API.
        void process(binding, event);
      }
    }

    return first.adapter.ack?.(req) ?? new Response(null, { status: 200 });
  }

  const app = new Elysia({ name: 'timbal-channels' });

  if (options.bindings) {
    // STATIC mode: fixed routes known at mount time. Supports custom `path`s.
    for (const binding of options.bindings) {
      const path = resolveBindingPath(binding, prefix);
      const route = { detail: { hide: true } };
      app.post(path, ({ request }: { request: Request }) => handleWebhook([binding], request), route);
      // WhatsApp (and similar) hub challenges arrive as GET on the same URL.
      app.get(path, ({ request }: { request: Request }) => handleWebhook([binding], request), route);
    }
    return app;
  }

  // DYNAMIC mode: one wildcard route keyed by workforce + provider
  // (`/channels/{uid}/telegram`). Binding set is resolved per request from
  // platform config (runtime endpoint with platform-held credentials,
  // TTL-cached), so channels added in the platform UI go live without env
  // changes or redeploys. Bindings are one per (workforce, provider), except
  // platform-routed WhatsApp numbers: an agent can hold several, served
  // together on the shared route and each on
  // `/channels/{uid}/whatsapp/{phone_number_id}`; the platform picks which
  // URL it forwards a number's messages to. Custom `path`s require static
  // mode.

  const provisionOpts: RegisterChannelWebhooksOptions = {
    timbal,
    channelSpecs: options.channelSpecs,
    configCacheTtlMs: options.configCacheTtlMs,
    prefix,
    env: options.env,
  };

  // Startup provisioning — fire-and-forget so apps don't need a manual
  // `registerChannelWebhooks()` after `.listen()`. Failures are best-effort;
  // the refresh hook + TTL retry cover them. Never take down mount.
  void registerChannelWebhooks(provisionOpts).catch(() => {
    /* best-effort — refresh + TTL retry */
  });

  // On platform-config refresh, re-run programmatic webhook provisioning so
  // a binding that appeared (or gained credentials) gets its Telegram
  // `setWebhook` — startup-only registration misses channels added later.
  registerConfigRefreshHook('channels:webhook-provisioning', async () => {
    await registerChannelWebhooks(provisionOpts).catch(() => {
      /* best-effort — TTL + next refresh retry cover it */
    });
  });
  /** What a dynamic route serves: see {@link handleWebhook}. */
  interface DynamicTargets {
    candidates: ChannelBinding[];
    platformNumbers: number;
  }

  /**
   * Every binding of `(workforce, provider)`, and how many distinct
   * platform-routed numbers the project has for the provider, across all its
   * agents, live or skipped (a number whose token is missing still owns its
   * messages); or a 404 / 503.
   */
  async function resolveDynamicTargets(
    workforce: string,
    provider: string,
  ): Promise<DynamicTargets | Response> {
    let bindings: ChannelBinding[];
    const skipped: SkippedChannelSpec[] = [];
    try {
      bindings = await resolveChannelBindings(timbal, {
        channelSpecs: options.channelSpecs,
        configCacheTtlMs: options.configCacheTtlMs,
        env: options.env,
        onSkippedSpec: (s) => {
          skipped.push(s);
          onSkippedSpec(s);
        },
      });
    } catch {
      // Env conventions throw when credentials exist without
      // CHANNELS_WORKFORCE — loud at startup, but a per-request resolve
      // must not 500 Slack/Telegram/WhatsApp (they'd retry forever).
      return new Response('Channel configuration error', { status: 503 });
    }
    const candidates = bindings.filter(
      (b) => b.workforce === workforce && b.adapter.provider === provider,
    );
    if (candidates.length === 0) return new Response('Unknown channel', { status: 404 });
    // Every platform number of the project for this provider, whichever
    // agent holds it: they all share the forward secret.
    const numbers = new Set<string>();
    for (const b of bindings) {
      if (b.adapter.provider === provider && b.key !== undefined) numbers.add(b.key);
    }
    for (const { spec } of skipped) {
      if (spec.provider !== provider) continue;
      const key = channelSpecKey(spec);
      if (key !== undefined) numbers.add(key);
    }
    return { candidates, platformNumbers: numbers.size };
  }

  /** The one binding of `(workforce, provider)` whose `key` is `key`, or a 404 / 503. */
  async function resolveDynamicKeyed(
    workforce: string,
    provider: string,
    key: string,
  ): Promise<DynamicTargets | Response> {
    const targets = await resolveDynamicTargets(workforce, provider);
    if (targets instanceof Response) return targets;
    const binding = targets.candidates.find((b) => b.key !== undefined && b.key === key);
    return binding
      ? { ...targets, candidates: [binding] }
      : new Response('Unknown channel', { status: 404 });
  }

  // Path must be an inline template so Elysia can infer `:workforce` /
  // `:provider` into the handler context (a string variable collapses params
  // to `{}` and fails `tsc`).
  app.post(
    `${prefix}/:workforce/:provider`,
    async ({ request, params }) => {
      const targets = await resolveDynamicTargets(params.workforce, params.provider);
      if (targets instanceof Response) return targets;
      return handleWebhook(targets.candidates, request, targets);
    },
    { detail: { hide: true } },
  );

  // WhatsApp hub challenge (and any future GET handshakes) on the same URL.
  app.get(
    `${prefix}/:workforce/:provider`,
    async ({ request, params }) => {
      const targets = await resolveDynamicTargets(params.workforce, params.provider);
      if (targets instanceof Response) return targets;
      return handleWebhook(targets.candidates, request, targets);
    },
    { detail: { hide: true } },
  );

  // One binding by its key: `/channels/{uid}/whatsapp/{phone_number_id}`,
  // for numbers the platform forwards there rather than to the shared route.
  // A key this process doesn't know (yet) is a 404: the platform answers
  // Meta with a 503, and Meta retries. The URL alone never picks the number
  // for a message that names none (see handleWebhook).
  app.post(
    `${prefix}/:workforce/:provider/:binding`,
    async ({ request, params }) => {
      const targets = await resolveDynamicKeyed(
        params.workforce,
        params.provider,
        params.binding,
      );
      if (targets instanceof Response) return targets;
      return handleWebhook(targets.candidates, request, targets);
    },
    { detail: { hide: true } },
  );

  app.get(
    `${prefix}/:workforce/:provider/:binding`,
    async ({ request, params }) => {
      const targets = await resolveDynamicKeyed(
        params.workforce,
        params.provider,
        params.binding,
      );
      if (targets instanceof Response) return targets;
      return handleWebhook(targets.candidates, request, targets);
    },
    { detail: { hide: true } },
  );

  return app;
}

export interface RegisterChannelWebhooksOptions {
  /** Bindings to provision. Defaults to the same resolution as the plugin's dynamic mode. */
  bindings?: ChannelBinding[];
  /** Platform channel specs override (tests / local dev). */
  channelSpecs?: ProjectChannelSpec[];
  /** Timbal client for the platform config fetch. Defaults to a fresh service client. */
  timbal?: Timbal;
  /** TTL for the cached platform project fetch, ms. @default 60000 */
  configCacheTtlMs?: number;
  /** Path prefix, matching the plugin's. @default '/channels' */
  prefix?: string;
  /** Environment source for credentials + origin resolution (injectable for tests). */
  env?: Record<string, string | undefined>;
  /** Fetch used for the dev-tunnel probe (injectable for tests). */
  fetchImpl?: typeof fetch;
}

/** One binding's provisioning outcome. */
export interface WebhookRegistration {
  provider: string;
  workforce: string;
  /** Full webhook URL, when an origin was resolved. */
  url: string | null;
  /** True when the adapter's programmatic registration ran successfully. */
  registered: boolean;
  /** Why registration didn't run. */
  reason?: 'manual-registration' | 'no-origin';
}

export interface ChannelProvisionResult {
  /** The origin webhooks were registered against, or `null` if unresolvable. */
  origin: string | null;
  registrations: WebhookRegistration[];
  /**
   * Platform specs that couldn't become live bindings (missing env
   * credentials, unknown provider). Startup is where a silently-dead
   * channel should surface, so they're reported here for the app to log.
   */
  skipped: SkippedChannelSpec[];
}

/**
 * Provision webhooks for every binding that supports programmatic
 * registration (Telegram `setWebhook`; Slack/Teams are manifest/console-driven
 * and are reported as `manual-registration` with their URL, for the app to
 * surface).
 *
 * In dynamic mode, {@link timbalChannels} already calls this on mount and on
 * config refresh — apps usually don't need a manual startup call. Static mode
 * (explicit `bindings`) still needs an explicit call if you want programmatic
 * registration.
 *
 * The origin resolves via {@link resolvePublicOrigin}: explicit argument >
 * `PUBLIC_ORIGIN` env > platform derivation (`TIMBAL_PROJECT_ENV_ID` →
 * `https://e{id}.{domain}/api`) > running ngrok tunnel (local dev only —
 * skipped when `TIMBAL_PROJECT_ID` is set). When nothing resolves, no
 * registration runs and every entry carries `reason: 'no-origin'` —
 * logging/failing on that is the caller's policy, not the SDK's.
 *
 * ```ts
 * const { origin, registrations } = await registerChannelWebhooks({ bindings });
 * ```
 */
export async function registerChannelWebhooks(
  options: RegisterChannelWebhooksOptions = {},
  origin?: string
): Promise<ChannelProvisionResult> {
  const skipped: SkippedChannelSpec[] = [];
  const bindings = await resolveChannelBindings(options.timbal ?? new Timbal(), {
    bindings: options.bindings,
    channelSpecs: options.channelSpecs,
    configCacheTtlMs: options.configCacheTtlMs,
    env: options.env,
    onSkippedSpec: s => skipped.push(s),
  });
  const prefix = options.prefix ?? '/channels';
  const resolved = await resolvePublicOrigin({
    origin,
    env: options.env,
    fetchImpl: options.fetchImpl,
  });
  const base = resolved?.replace(/\/$/, '') ?? null;

  const registrations: WebhookRegistration[] = [];
  for (const binding of bindings) {
    const path = resolveBindingPath(binding, prefix);
    const url = base ? `${base}${path}` : null;

    if (!url) {
      registrations.push({
        provider: binding.adapter.provider,
        workforce: binding.workforce,
        url: null,
        registered: false,
        reason: 'no-origin',
      });
      continue;
    }
    if (!binding.adapter.registerWebhook) {
      registrations.push({
        provider: binding.adapter.provider,
        workforce: binding.workforce,
        url,
        registered: false,
        reason: 'manual-registration',
      });
      continue;
    }
    await binding.adapter.registerWebhook(url);
    registrations.push({
      provider: binding.adapter.provider,
      workforce: binding.workforce,
      url,
      registered: true,
    });
  }

  return { origin: base, registrations, skipped };
}
