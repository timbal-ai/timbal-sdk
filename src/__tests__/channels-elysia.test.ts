import { describe, test, expect, afterEach, beforeEach } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Elysia } from 'elysia';
import {
  timbalChannels,
  registerChannelWebhooks,
  resolveBindingPath,
  resolveChannelBindings,
  type TimbalChannelsOptions,
} from '../elysia/channels';
import { clearProjectAuthConfigCache } from '../auth/config';
import { clearRuntimeChannelsCache } from '../channels/runtime';
import { unavailableAttachmentNote, unsupportedAttachmentNote } from '../channels/attachments';
import { deriveTelegramSecretToken } from '../channels/adapters/telegram';
import { whatsapp } from '../channels/adapters/whatsapp';
import { clearConfigRefreshHooks, refreshPlatformConfig } from '../config/refresh';
import { TimbalApiError } from '../lib/api';
import type { Timbal } from '../lib/timbal';
import type { ProjectChannelSpec } from '../types';
import type {
  ChannelAdapter,
  ChannelBinding,
  ChannelEvent,
  WebhookRequest,
} from '../channels/types';

/** Let detached (void-ed) processing settle. */
const settle = () => new Promise((r) => setTimeout(r, 10));

/** Default webhook path: /channels/{workforce}/{provider}. */
const channelPath = (workforce: string, provider = 'fake') =>
  `/channels/${workforce}/${provider}`;

/**
 * Fake adapter: authenticates with an `x-test-auth` header, treats the body
 * as `{ id, text }`, and records everything sent back.
 */
function makeAdapter(provider = 'fake') {
  const sent: string[] = [];
  const edits: string[] = [];
  const registered: string[] = [];
  const adapter: ChannelAdapter = {
    provider,
    verify(req: WebhookRequest) {
      return req.headers.get('x-test-auth') === 'yes'
        ? 'ok'
        : new Response('nope', { status: 401 });
    },
    parse(req: WebhookRequest) {
      const body = JSON.parse(req.rawBody) as { id?: string; text?: string };
      if (!body.text) return [];
      const event: ChannelEvent = {
        provider,
        conversationId: 'conv-1',
        text: body.text,
        dedupeKey: body.id ? `${provider}:${body.id}` : undefined,
        raw: body,
      };
      return [event];
    },
    delivery() {
      return {
        async send(text: string) {
          sent.push(text);
          return 'ref-1';
        },
        async edit(_ref: unknown, text: string) {
          edits.push(text);
        },
      };
    },
    async registerWebhook(url: string) {
      registered.push(url);
    },
  };
  return { adapter, sent, edits, registered };
}

/** Fake Timbal whose workforce components yield scripted SSE events. */
function makeTimbal(
  script: (input: Record<string, unknown>) => Record<string, unknown>[],
) {
  const invocations: {
    identifier: string;
    input: Record<string, unknown>;
    ctx?: { parentId?: string };
  }[] = [];
  const timbal = {
    workforce: {
      get(identifier: string) {
        return {
          async *events(
            input: Record<string, unknown>,
            ctx?: { parentId?: string },
          ) {
            invocations.push({ identifier, input, ctx });
            for (const ev of script(input)) yield ev;
          },
        };
      },
    },
  } as unknown as Timbal;
  return { timbal, invocations };
}

function post(app: Elysia, path: string, body: unknown, auth = true) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: auth ? { 'x-test-auth': 'yes' } : {},
      body: JSON.stringify(body),
    }),
  );
}

describe('resolveBindingPath', () => {
  test('defaults to /{workforce}/{provider}', () => {
    const { adapter } = makeAdapter('telegram');
    expect(resolveBindingPath({ adapter, workforce: 'joi' })).toBe(
      '/channels/joi/telegram',
    );
  });

  test('explicit path overrides the default', () => {
    const { adapter } = makeAdapter('telegram');
    expect(
      resolveBindingPath({ adapter, workforce: 'joi', path: '/custom' }, '/hooks'),
    ).toBe('/hooks/custom');
  });
});

describe('timbalChannels plugin', () => {
  test('happy path: acks 200, invokes the workforce, posts the reply once', async () => {
    const { adapter, sent, edits } = makeAdapter();
    const { timbal, invocations } = makeTimbal(() => [
      { type: 'delta', delta: 'Hello ' },
      { type: 'delta', delta: 'world' },
    ]);
    const app = new Elysia().use(
      timbalChannels({
        timbal,
        bindings: [{ adapter, workforce: 'my-agent' }],
      }),
    );

    const res = await post(app, channelPath('my-agent'), { id: 'e1', text: 'hi agent' });
    expect(res.status).toBe(200);
    await settle();

    expect(invocations).toEqual([
      { identifier: 'my-agent', input: { prompt: 'hi agent' } },
    ]);
    // Streaming defaults OFF: one complete message at finalize, no edits.
    expect(sent).toEqual(['Hello world']);
    expect(edits).toHaveLength(0);
  });

  test('streaming: true streams via send + edits', async () => {
    const { adapter, sent, edits } = makeAdapter();
    const { timbal } = makeTimbal(() => [
      { type: 'delta', delta: 'Hello ' },
      { type: 'delta', delta: 'world' },
    ]);
    const app = new Elysia().use(
      timbalChannels({
        timbal,
        streaming: true,
        editIntervalMs: 0,
        bindings: [{ adapter, workforce: 'my-agent' }],
      }),
    );

    await post(app, channelPath('my-agent'), { id: 'e1', text: 'hi agent' });
    await settle();

    // First delta sends, final state lands via finalize (send or edit).
    expect(sent[0]).toBe('Hello ');
    expect([...sent, ...edits]).toContain('Hello world');
  });

  test('verify short-circuit is returned as-is (401)', async () => {
    const { adapter } = makeAdapter();
    const { timbal, invocations } = makeTimbal(() => []);
    const app = new Elysia().use(
      timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
    );

    const res = await post(app, channelPath('a'), { text: 'x' }, false);
    expect(res.status).toBe(401);
    await settle();
    expect(invocations).toHaveLength(0);
  });

  test('whatsapp hub challenge is answered on GET', async () => {
    const { timbal } = makeTimbal(() => []);
    const adapter = whatsapp({
      accessToken: 'tok',
      phoneNumberId: 'pn',
      appSecret: 'sec',
      verifyToken: 'ver',
    });
    const app = new Elysia().use(
      timbalChannels({ timbal, bindings: [{ adapter, workforce: 'joi' }] }),
    );
    const res = await app.handle(
      new Request(
        'http://localhost/channels/joi/whatsapp?hub.mode=subscribe&hub.verify_token=ver&hub.challenge=abc123',
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('abc123');
  });

  test('redelivered events are deduped by dedupeKey', async () => {
    const { adapter } = makeAdapter();
    const { timbal, invocations } = makeTimbal(() => [{ type: 'delta', delta: 'ok' }]);
    const app = new Elysia().use(
      timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
    );

    await post(app, channelPath('a'), { id: 'same', text: 'first' });
    await post(app, channelPath('a'), { id: 'same', text: 'retry' });
    await post(app, channelPath('a'), { id: 'other', text: 'new' });
    await settle();

    expect(invocations.map((i) => i.input.prompt)).toEqual(['first', 'new']);
  });

  test('failed processing releases dedupe so provider redelivery can retry', async () => {
    const { adapter, sent } = makeAdapter();
    let attempts = 0;
    const invocations: string[] = [];
    const timbal = {
      workforce: {
        get() {
          return {
            // eslint-disable-next-line require-yield
            async *events(
              input: Record<string, unknown>,
            ): AsyncGenerator<Record<string, unknown>> {
              attempts += 1;
              invocations.push(String(input.prompt));
              if (attempts === 1) throw new Error('boom');
              yield { type: 'delta', delta: 'recovered' };
            },
          };
        },
      },
    } as unknown as Timbal;
    const app = new Elysia().use(
      timbalChannels({
        timbal,
        bindings: [{ adapter, workforce: 'a' }],
        errorMessage: 'temporary failure',
      }),
    );

    await post(app, channelPath('a'), { id: 'same', text: 'hi' });
    await settle();
    expect(sent).toEqual(['temporary failure']);

    // Same dedupeKey — must not be dropped; claim was released on failure.
    await post(app, channelPath('a'), { id: 'same', text: 'hi' });
    await settle();

    expect(invocations).toEqual(['hi', 'hi']);
    expect(sent).toContain('recovered');
  });

  test('partial delivery keeps the dedupe claim (no duplicate on retry)', async () => {
    const { adapter, sent } = makeAdapter();
    let attempts = 0;
    const timbal = {
      workforce: {
        get() {
          return {
            async *events(): AsyncGenerator<Record<string, unknown>> {
              attempts += 1;
              yield { type: 'delta', delta: 'partial answer' };
              throw new Error('stream died after first token');
            },
          };
        },
      },
    } as unknown as Timbal;
    const app = new Elysia().use(
      timbalChannels({
        timbal,
        streaming: true,
        editIntervalMs: 0,
        bindings: [{ adapter, workforce: 'a' }],
        errorMessage: 'failed mid-stream',
      }),
    );

    await post(app, channelPath('a'), { id: 'same', text: 'hi' });
    await settle();
    expect(sent).toContain('partial answer');
    expect(sent).toContain('failed mid-stream');
    expect(attempts).toBe(1);

    // Redelivery must NOT re-invoke — something already reached the user.
    await post(app, channelPath('a'), { id: 'same', text: 'hi' });
    await settle();
    expect(attempts).toBe(1);
  });

  test('empty workforce reply does not advance session continuity', async () => {
    const { adapter } = makeAdapter();
    const parentIds: Array<string | undefined> = [];
    const timbal = {
      workforce: {
        get() {
          return {
            async *events(
              _input: Record<string, unknown>,
              ctx?: { parentId?: string },
            ): AsyncGenerator<Record<string, unknown>> {
              parentIds.push(ctx?.parentId);
              yield { type: 'START', run_id: `run-${parentIds.length}` };
              // No textual output — finalize delivers nothing.
            },
          };
        },
      },
    } as unknown as Timbal;
    const app = new Elysia().use(
      timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
    );

    await post(app, channelPath('a'), { id: 'e1', text: 'first' });
    await settle();
    await post(app, channelPath('a'), { id: 'e2', text: 'second' });
    await settle();

    // Second message must not chain onto the silent first run.
    expect(parentIds).toEqual([undefined, undefined]);
  });

  test('buildInput overrides the default workforce input', async () => {
    const { adapter } = makeAdapter();
    const { timbal, invocations } = makeTimbal(() => []);
    const binding: ChannelBinding = {
      adapter,
      workforce: 'a',
      buildInput: (ev) => ({ message: ev.text, session: ev.conversationId }),
    };
    const app = new Elysia().use(timbalChannels({ timbal, bindings: [binding] }));

    await post(app, channelPath('a'), { id: 'e1', text: 'yo' });
    await settle();

    expect(invocations[0]!.input).toEqual({ message: 'yo', session: 'conv-1' });
  });

  describe('attachments', () => {
    /**
     * Media-aware fake adapter: body is `{ id, text, files: [{name, type,
     * fail?, content?}] }`; each file becomes an attachment whose download()
     * yields `content` (one char per byte), else the name's bytes (or throws
     * when `fail`).
     */
    function makeMediaAdapter() {
      const base = makeAdapter('media');
      const adapter: ChannelAdapter = {
        ...base.adapter,
        parse(req: WebhookRequest) {
          const body = JSON.parse(req.rawBody) as {
            id?: string;
            text?: string;
            files?: {
              name: string;
              type: string;
              fail?: boolean;
              content?: string;
              kind?: 'image' | 'document' | 'audio';
              unavailable?: string;
              /** Declared without name or type; `describe()` resolves them. */
              described?: { unavailable?: string };
            }[];
          };
          const attachments = (body.files ?? []).map((f) => ({
            kind: f.kind ?? ('document' as const),
            ...(f.described
              ? {
                  async describe() {
                    return { fileName: f.name, contentType: f.type, ...f.described };
                  },
                }
              : { fileName: f.name, contentType: f.type }),
            ...(f.unavailable ? { unavailable: f.unavailable } : {}),
            async download() {
              if (f.fail) throw new Error(`download failed: ${f.name}`);
              return {
                data: new Uint8Array(Buffer.from(f.content ?? f.name, 'latin1')),
                contentType: f.type,
                fileName: f.name,
              };
            },
          }));
          const event: ChannelEvent = {
            provider: 'media',
            conversationId: 'conv-1',
            text: body.text ?? '',
            attachments: attachments.length > 0 ? attachments : undefined,
            dedupeKey: body.id ? `media:${body.id}` : undefined,
            raw: body,
          };
          return [event];
        },
      };
      return { ...base, adapter };
    }

    /** makeTimbal + a recording uploadTempFileFromBuffer and transcribeAudio. */
    function makeUploadingTimbal(transcript = 'the spoken words') {
      const { timbal, invocations } = makeTimbal(() => [
        { type: 'delta', delta: 'seen it' },
      ]);
      const uploads: { filename: string; contentType?: string; bytes: number }[] = [];
      const uploaded = new Map<string, string>();
      const uploadedTexts: string[] = [];
      const transcriptions: { filename: string; contentType: string }[] = [];
      (timbal as unknown as Record<string, unknown>).uploadTempFileFromBuffer =
        async (data: Uint8Array, filename: string, contentType?: string) => {
          uploads.push({ filename, contentType, bytes: data.byteLength });
          uploaded.set(filename, new TextDecoder().decode(data));
          uploadedTexts.push(new TextDecoder().decode(data));
          return { url: `https://cdn.test/tmp/${filename}` };
        };
      (timbal as unknown as Record<string, unknown>).transcribeAudio = async (
        _data: Uint8Array,
        filename: string,
        contentType: string,
      ) => {
        transcriptions.push({ filename, contentType });
        return { text: transcript };
      };
      return { timbal, invocations, uploads, uploaded, uploadedTexts, transcriptions };
    }

    test('a voice note is transcribed and sent as a plain text prompt', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations, uploads, transcriptions } = makeUploadingTimbal(
        '  can you call me back?  ',
      );
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'voice_1.ogg', type: 'audio/ogg', kind: 'audio' }],
      });
      await settle();

      expect(transcriptions).toEqual([{ filename: 'voice_1.ogg', contentType: 'audio/ogg' }]);
      expect(uploads).toEqual([]);
      expect(invocations[0]!.input).toEqual({ prompt: 'can you call me back?' });
    });

    test('a transcript next to a file goes as content parts', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations, uploads } = makeUploadingTimbal('look at this');
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [
          { name: 'voice_1.ogg', type: 'audio/ogg', kind: 'audio' },
          { name: 'pic.jpg', type: 'image/jpeg', kind: 'image' },
        ],
      });
      await settle();

      expect(uploads.map((u) => u.filename)).toEqual(['pic.jpg']);
      expect(invocations[0]!.input).toEqual({
        prompt: [
          { type: 'text', text: 'look at this' },
          { type: 'file', file: 'https://cdn.test/tmp/pic.jpg' },
        ],
      });
    });

    test('a voice note with no recognizable speech hits the error path', async () => {
      const { adapter, sent } = makeMediaAdapter();
      const { timbal, invocations } = makeUploadingTimbal('   ');
      const errors: unknown[] = [];
      const app = new Elysia().use(
        timbalChannels({
          timbal,
          bindings: [{ adapter, workforce: 'a' }],
          errorMessage: 'could not understand the audio',
          onError: (err) => errors.push(err),
        }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'voice_1.ogg', type: 'audio/ogg', kind: 'audio' }],
      });
      await settle();

      expect(invocations).toHaveLength(0);
      expect(errors).toHaveLength(1);
      expect(sent).toEqual(['could not understand the audio']);
    });

    test('uploads attachments and sends prompt content parts', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations, uploads } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        text: 'what does this say?',
        files: [{ name: 'scan.pdf', type: 'application/pdf' }],
      });
      await settle();

      expect(uploads).toEqual([
        { filename: 'scan.pdf', contentType: 'application/pdf', bytes: 8 },
      ]);
      expect(invocations[0]!.input).toEqual({
        prompt: [
          { type: 'text', text: 'what does this say?' },
          { type: 'file', file: 'https://cdn.test/tmp/scan.pdf' },
        ],
      });
    });

    test('an email is sent as its text, and its attachments follow it', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations, uploads, uploaded } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );
      const email = [
        'From: ana@example.com',
        'Subject: Invoice',
        'Content-Type: multipart/mixed; boundary="b"',
        '',
        '--b',
        'Content-Type: text/plain',
        '',
        'Invoice and deck attached.',
        '--b',
        'Content-Type: application/pdf',
        'Content-Disposition: attachment; filename="invoice.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('%PDF-1.4 invoice').toString('base64'),
        '--b',
        'Content-Type: application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'Content-Disposition: attachment; filename="deck.pptx"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('PK deck').toString('base64'),
        '--b--',
      ].join('\r\n');

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        text: 'fwd',
        files: [{ name: 'Mail.eml', type: 'message/rfc822', content: email }],
      });
      await settle();

      expect(uploads.map(({ filename, contentType }) => ({ filename, contentType }))).toEqual([
        { filename: 'Mail.eml.txt', contentType: 'text/plain' },
        { filename: 'invoice.pdf', contentType: 'application/pdf' },
      ]);
      expect(uploaded.get('Mail.eml.txt')).toBe(
        'From: ana@example.com\nSubject: Invoice\nAttachments: invoice.pdf, deck.pptx\n\n' +
          'Invoice and deck attached.',
      );
      expect(uploaded.get('invoice.pdf')).toBe('%PDF-1.4 invoice');
      expect(invocations[0]!.input).toEqual({
        prompt: [
          { type: 'text', text: 'fwd' },
          { type: 'file', file: 'https://cdn.test/tmp/Mail.eml.txt' },
          { type: 'file', file: 'https://cdn.test/tmp/invoice.pdf' },
          { type: 'text', text: unsupportedAttachmentNote('deck.pptx') },
        ],
      });
    });

    /** An email with a PDF, forwarded as an attachment `depth` times. */
    function forwardedEmail(depth: number): string {
      let email = [
        'Subject: original',
        'Content-Type: multipart/mixed; boundary="b0"',
        '',
        '--b0',
        'Content-Type: text/plain',
        '',
        'the invoice',
        '--b0',
        'Content-Type: application/pdf',
        'Content-Disposition: attachment; filename="invoice.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('%PDF-1.4 invoice').toString('base64'),
        '--b0--',
      ].join('\r\n');
      for (let d = 1; d <= depth; d++) {
        email = [
          `Subject: Fwd ${d}`,
          `Content-Type: multipart/mixed; boundary="b${d}"`,
          '',
          `--b${d}`,
          'Content-Type: text/plain',
          '',
          `forward ${d}`,
          `--b${d}`,
          'Content-Type: message/rfc822',
          '',
          email,
          `--b${d}--`,
        ].join('\r\n');
      }
      return email;
    }

    test('files in forwarded emails are followed, several levels deep', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, uploads, uploadedTexts } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'Mail.eml', type: 'message/rfc822', content: forwardedEmail(4) }],
      });
      await settle();

      expect(uploads.map((u) => u.filename)).toEqual([
        'Mail.eml.txt',
        'forwarded-1.eml.txt',
        'forwarded-1.eml.txt',
        'forwarded-1.eml.txt',
        'forwarded-1.eml.txt',
        'invoice.pdf',
      ]);
      expect(uploadedTexts.at(-1)).toBe('%PDF-1.4 invoice');
      for (const text of uploadedTexts) expect(text).not.toContain('JVBER'); // no base64
    });

    test('an email nested too deep is still sent as text, naming the files left out', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, uploads, uploadedTexts } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'Mail.eml', type: 'message/rfc822', content: forwardedEmail(5) }],
      });
      await settle();

      expect(uploads.map((u) => u.filename)).not.toContain('invoice.pdf');
      const innermost = uploadedTexts.at(-1) ?? '';
      expect(innermost).toContain('the invoice');
      expect(innermost).toContain(
        '[Not included (nested too deep, or too many files): invoice.pdf]',
      );
      for (const text of uploadedTexts) expect(text).not.toContain('JVBER');
    });

    test('a digest entry without Content-Type is read as an email, with its files', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, uploads, uploaded, uploadedTexts } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );
      const pdf = Buffer.from('%PDF-1.4 report').toString('base64');
      const digest = [
        'Subject: Digest',
        'Content-Type: multipart/digest; boundary=d',
        '',
        '--d',
        '',
        'Subject: inner',
        'Content-Type: multipart/mixed; boundary=m',
        '',
        '--m',
        'Content-Type: text/plain',
        '',
        'inner body',
        '--m',
        'Content-Type: application/pdf',
        'Content-Disposition: attachment; filename="report.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        pdf,
        '--m--',
        '--d--',
      ].join('\r\n');

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'Digest.eml', type: 'message/rfc822', content: digest }],
      });
      await settle();

      expect(uploads.map((u) => u.filename)).toEqual([
        'Digest.eml.txt',
        'forwarded-1.eml.txt',
        'report.pdf',
      ]);
      expect(uploaded.get('forwarded-1.eml.txt')).toContain('inner body');
      expect(uploaded.get('report.pdf')).toBe('%PDF-1.4 report');
      for (const text of uploadedTexts.slice(0, 2)) expect(text).not.toContain(pdf);
    });

    test('UTF-16 text is uploaded as UTF-8, in both byte orders', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, uploads, uploadedTexts } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );
      const text = 'Name\tCity\nAna\tBarcelona\n';
      const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
      const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le.subarray(2)).swap16()]);

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [
          { name: 'people.tsv', type: 'text/tab-separated-values', content: le.toString('latin1') },
          { name: 'people-be.tsv', type: 'text/tab-separated-values', content: be.toString('latin1') },
        ],
      });
      await settle();

      expect(uploads.map((u) => u.filename)).toEqual(['people.tsv', 'people-be.tsv']);
      expect(uploadedTexts).toEqual([text, text]);
    });

    test('a text file whose bytes are compressed is refused after download', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations, uploads } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );
      const gzipped = Buffer.from(Bun.gzipSync(new TextEncoder().encode('a,b\n1,2\n'))).toString(
        'latin1',
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'data.csv', type: 'text/csv', content: gzipped }],
      });
      await settle();

      expect(uploads).toEqual([]);
      expect(invocations[0]!.input).toEqual({
        prompt: [{ type: 'text', text: unsupportedAttachmentNote('data.csv') }],
      });
    });

    test('an audio file sent as a document is transcribed', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations, uploads, transcriptions } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      // Telegram gives a WAV sent as a file the `document` kind.
      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'memo.wav', type: 'audio/wav', kind: 'document' }],
      });
      await settle();

      expect(uploads).toEqual([]);
      expect(transcriptions).toEqual([{ filename: 'memo.wav', contentType: 'audio/wav' }]);
      expect(invocations[0]!.input).toEqual({ prompt: 'the spoken words' });
    });

    test('a file the adapter marks unavailable gets a note saying why, without a download', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations, uploads } = makeUploadingTimbal();
      const errors: unknown[] = [];
      const app = new Elysia().use(
        timbalChannels({
          timbal,
          bindings: [{ adapter, workforce: 'a' }],
          onError: (err) => errors.push(err),
        }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        // `fail` would throw on download: the note must come first.
        files: [
          {
            name: 'Q3 plan',
            type: 'application/pdf',
            fail: true,
            unavailable: 'it is hosted outside Slack',
          },
        ],
      });
      await settle();

      expect(uploads).toEqual([]);
      expect(invocations[0]!.input).toEqual({
        prompt: [
          { type: 'text', text: unavailableAttachmentNote('Q3 plan', 'it is hosted outside Slack') },
        ],
      });
      expect(String(errors[0])).toContain('Attachment not available: Q3 plan');
    });

    test('a file whose metadata needs a lookup is described before it is downloaded', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations, uploads } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [
          // Unreadable once described: refused without a download.
          { name: 'deck.pptx', type: 'application/vnd.ms-powerpoint', fail: true, described: {} },
          // Readable: downloaded and uploaded.
          { name: 'invoice.pdf', type: 'application/pdf', described: {} },
          // Described as unavailable: a note.
          {
            name: 'gone.pdf',
            type: 'application/pdf',
            fail: true,
            described: { unavailable: 'it is hidden by the plan limit' },
          },
        ],
      });
      await settle();

      expect(uploads.map((u) => u.filename)).toEqual(['invoice.pdf']);
      expect(invocations[0]!.input).toEqual({
        prompt: [
          { type: 'text', text: unsupportedAttachmentNote('deck.pptx') },
          { type: 'file', file: 'https://cdn.test/tmp/invoice.pdf' },
          { type: 'text', text: unavailableAttachmentNote('gone.pdf', 'it is hidden by the plan limit') },
        ],
      });
    });

    // A Slack Connect voice clip: declared as a document, typed only by `describe()`.
    test('a file described as audio is transcribed, whatever its kind', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations, uploads, transcriptions } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'audio_message.m4a', type: 'audio/mp4', kind: 'document', described: {} }],
      });
      await settle();

      expect(uploads).toEqual([]);
      expect(transcriptions).toEqual([{ filename: 'audio_message.m4a', contentType: 'audio/mp4' }]);
      expect(invocations[0]!.input).toEqual({ prompt: 'the spoken words' });
    });

    test('a file agents cannot read is not downloaded; the agent gets a note instead', async () => {
      const { adapter, sent } = makeMediaAdapter();
      const { timbal, invocations, uploads } = makeUploadingTimbal();
      const errors: unknown[] = [];
      const app = new Elysia().use(
        timbalChannels({
          timbal,
          bindings: [{ adapter, workforce: 'a' }],
          errorMessage: 'cannot read that file',
          onError: (err) => errors.push(err),
        }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        // `fail` would throw on download: the refusal must come first.
        files: [{ name: 'deck.pptx', type: 'application/vnd.ms-powerpoint', fail: true }],
      });
      await settle();

      expect(uploads).toEqual([]);
      expect(invocations[0]!.input).toEqual({
        prompt: [{ type: 'text', text: unsupportedAttachmentNote('deck.pptx') }],
      });
      expect(String(errors[0])).toContain("Agents can't read this attachment type: deck.pptx");
      // The agent answers (it can ask for another format); no error notice.
      expect(sent).toEqual(['seen it']);
    });

    test('a file agents cannot read sits next to the caption as a note', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations, uploads } = makeUploadingTimbal();
      const errors: unknown[] = [];
      const app = new Elysia().use(
        timbalChannels({
          timbal,
          bindings: [{ adapter, workforce: 'a' }],
          onError: (err) => errors.push(err),
        }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        text: 'see attached',
        files: [
          { name: 'archive.zip', type: 'application/zip' },
          { name: 'scan.pdf', type: 'application/pdf' },
        ],
      });
      await settle();

      expect(uploads.map((u) => u.filename)).toEqual(['scan.pdf']);
      expect(errors).toHaveLength(1);
      expect(invocations[0]!.input).toEqual({
        prompt: [
          { type: 'text', text: 'see attached' },
          { type: 'text', text: unsupportedAttachmentNote('archive.zip') },
          { type: 'file', file: 'https://cdn.test/tmp/scan.pdf' },
        ],
      });
    });

    test('a file refused after download (no declared type) also leaves a note', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations, uploads } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'blob', type: '' }],
      });
      await settle();

      expect(uploads).toEqual([]);
      expect(invocations[0]!.input).toEqual({
        prompt: [{ type: 'text', text: unsupportedAttachmentNote('blob') }],
      });
    });

    test('a supported file without an extension is uploaded with one', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, uploads } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'document_42', type: 'application/pdf' }],
      });
      await settle();

      expect(uploads.map((u) => u.filename)).toEqual(['document_42.pdf']);
    });

    test('files are uploaded under a name and type the framework recognizes', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, uploads } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [
          {
            name: 'Report.DOCX',
            type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          },
          { name: 'photo.jpg', type: 'image/jpg' },
        ],
      });
      await settle();

      expect(uploads.map(({ filename, contentType }) => ({ filename, contentType }))).toEqual([
        {
          filename: 'Report.docx',
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        },
        { filename: 'photo.jpg', contentType: 'image/jpeg' },
      ]);
    });

    test('bare attachment (no caption) sends a file-only prompt', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'pic.jpg', type: 'image/jpeg' }],
      });
      await settle();

      expect(invocations[0]!.input).toEqual({
        prompt: [{ type: 'file', file: 'https://cdn.test/tmp/pic.jpg' }],
      });
    });

    test('text-only events keep the legacy { prompt: text } shape', async () => {
      const { adapter } = makeMediaAdapter();
      const { timbal, invocations } = makeUploadingTimbal();
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a', 'media'), { id: 'e1', text: 'plain' });
      await settle();

      expect(invocations[0]!.input).toEqual({ prompt: 'plain' });
    });

    test('a failed attachment is dropped, the rest still runs', async () => {
      const { adapter, sent } = makeMediaAdapter();
      const { timbal, invocations, uploads } = makeUploadingTimbal();
      const errors: unknown[] = [];
      const app = new Elysia().use(
        timbalChannels({
          timbal,
          bindings: [{ adapter, workforce: 'a' }],
          onError: (err) => errors.push(err),
        }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        text: 'two files',
        files: [
          // Readable type, so it fails on download (not refused before).
          { name: 'huge.jpg', type: 'image/jpeg', fail: true },
          { name: 'ok.pdf', type: 'application/pdf' },
        ],
      });
      await settle();

      expect(uploads.map((u) => u.filename)).toEqual(['ok.pdf']);
      expect(invocations[0]!.input).toEqual({
        prompt: [
          { type: 'text', text: 'two files' },
          { type: 'file', file: 'https://cdn.test/tmp/ok.pdf' },
        ],
      });
      // Drop is surfaced to the observer but the reply still lands.
      expect(errors).toHaveLength(1);
      expect(sent).toContain('seen it');
    });

    test('all attachments failing with no text hits the error path', async () => {
      const { adapter, sent } = makeMediaAdapter();
      const { timbal, invocations } = makeUploadingTimbal();
      const errors: unknown[] = [];
      const app = new Elysia().use(
        timbalChannels({
          timbal,
          bindings: [{ adapter, workforce: 'a' }],
          errorMessage: 'could not read your file',
          onError: (err) => errors.push(err),
        }),
      );

      await post(app, channelPath('a', 'media'), {
        id: 'e1',
        files: [{ name: 'broken.pdf', type: 'application/pdf', fail: true }],
      });
      await settle();

      expect(invocations).toHaveLength(0);
      expect(errors).toHaveLength(1);
      expect(sent).toEqual(['could not read your file']);
    });
  });

  describe('outbound files', () => {
    /** makeAdapter + recording sendFile/delete on the delivery. */
    function makeFileAdapter() {
      const base = makeAdapter('fake');
      const sentFiles: { file: string; fileName?: string }[] = [];
      const deleted: unknown[] = [];
      const adapter: ChannelAdapter = {
        ...base.adapter,
        delivery(event) {
          const d = base.adapter.delivery(event);
          return {
            ...d,
            async sendFile(file: string, opts?: { fileName?: string }) {
              sentFiles.push({ file, fileName: opts?.fileName });
              return 'file-ref';
            },
            async delete(ref: unknown) {
              deleted.push(ref);
            },
          };
        },
      };
      return { ...base, adapter, sentFiles, deleted };
    }

    const outputWithFiles = (
      text: string | null,
      files: { file: string; name?: string }[],
    ) => [
      { type: 'START', run_id: 'r1' },
      {
        type: 'OUTPUT',
        run_id: 'r1',
        path: 'agent',
        output: {
          role: 'assistant',
          content: [
            ...(text ? [{ type: 'text', text }] : []),
            ...files.map((f) => ({ type: 'file', ...f })),
          ],
        },
      },
    ];

    test('reply files are sent after the text, in order', async () => {
      const { adapter, sent, sentFiles } = makeFileAdapter();
      const { timbal } = makeTimbal(() =>
        outputWithFiles('here you go', [
          { file: 'https://cdn.test/a.png', name: 'a.png' },
          { file: 'https://cdn.test/b.pdf', name: 'b.pdf' },
        ]),
      );
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a'), { id: 'e1', text: 'make me a chart' });
      await settle();

      expect(sent).toEqual(['here you go']);
      expect(sentFiles).toEqual([
        { file: 'https://cdn.test/a.png', fileName: 'a.png' },
        { file: 'https://cdn.test/b.pdf', fileName: 'b.pdf' },
      ]);
    });

    test('a file-only reply still counts as delivered (session advances)', async () => {
      const { adapter, sent, sentFiles } = makeFileAdapter();
      const { timbal, invocations } = makeTimbal(() =>
        outputWithFiles(null, [{ file: 'https://cdn.test/a.png' }]),
      );
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a'), { id: 'e1', text: 'chart please' });
      await settle();
      await post(app, channelPath('a'), { id: 'e2', text: 'another' });
      await settle();

      expect(sent).toHaveLength(0);
      expect(sentFiles).toHaveLength(2);
      // The silent-but-file-carrying first run must chain the second message.
      expect(invocations[1]!.ctx?.parentId).toBe('r1');
    });

    test('file-only reply after streamed deltas sends the file, not stale text', async () => {
      const { adapter, sent, sentFiles } = makeFileAdapter();
      const { timbal } = makeTimbal(() => [
        { type: 'START', run_id: 'r1' },
        { type: 'DELTA', run_id: 'r1', item: { type: 'text_delta', text_delta: 'pre-tool chatter' } },
        {
          type: 'OUTPUT',
          run_id: 'r1',
          path: 'agent',
          output: {
            role: 'assistant',
            content: [{ type: 'file', file: 'https://cdn.test/a.png', name: 'a.png' }],
          },
        },
      ]);
      const app = new Elysia().use(
        timbalChannels({ timbal, bindings: [{ adapter, workforce: 'a' }] }),
      );

      await post(app, channelPath('a'), { id: 'e1', text: 'chart please' });
      await settle();

      expect(sent).toHaveLength(0);
      expect(sentFiles).toEqual([{ file: 'https://cdn.test/a.png', fileName: 'a.png' }]);
    });

    test('streaming: interim text is retracted when the reply turns out file-only', async () => {
      const { adapter, sent, sentFiles, deleted } = makeFileAdapter();
      const { timbal } = makeTimbal(() => [
        { type: 'START', run_id: 'r1' },
        { type: 'DELTA', run_id: 'r1', item: { type: 'text_delta', text_delta: 'pre-tool chatter' } },
        {
          type: 'OUTPUT',
          run_id: 'r1',
          path: 'agent',
          output: {
            role: 'assistant',
            content: [{ type: 'file', file: 'https://cdn.test/a.png', name: 'a.png' }],
          },
        },
      ]);
      const app = new Elysia().use(
        timbalChannels({
          timbal,
          streaming: true,
          editIntervalMs: 0,
          bindings: [{ adapter, workforce: 'a' }],
        }),
      );

      await post(app, channelPath('a'), { id: 'e1', text: 'chart please' });
      await settle();

      // The delta was streamed out...
      expect(sent).toEqual(['pre-tool chatter']);
      // ...but retracted at finalize (the definitive reply has no text),
      // leaving only the file.
      expect(deleted).toEqual(['ref-1']);
      expect(sentFiles).toEqual([{ file: 'https://cdn.test/a.png', fileName: 'a.png' }]);
    });

    test('a run where every file is dropped releases the dedupe claim', async () => {
      const { adapter, sent } = makeAdapter(); // no sendFile
      const { timbal, invocations } = makeTimbal(() =>
        outputWithFiles(null, [{ file: 'data:image/png;base64,AAAA', name: 'gen.png' }]),
      );
      const errors: unknown[] = [];
      const app = new Elysia().use(
        timbalChannels({
          timbal,
          bindings: [{ adapter, workforce: 'a' }],
          onError: (err) => errors.push(err),
        }),
      );

      // Nothing reaches the user: no text, and the only file is a data URL
      // on a channel without sendFile.
      await post(app, channelPath('a'), { id: 'same', text: 'hi' });
      await settle();
      expect(sent).toHaveLength(0);
      expect(errors).toHaveLength(1);

      // The claim must be released — redelivery re-runs instead of being
      // swallowed by a run that produced nothing.
      await post(app, channelPath('a'), { id: 'same', text: 'hi' });
      await settle();
      expect(invocations).toHaveLength(2);
    });

    test('no sendFile: URL files degrade to a link message, data URLs are dropped', async () => {
      const { adapter, sent } = makeAdapter(); // no sendFile
      const { timbal } = makeTimbal(() =>
        outputWithFiles('done', [
          { file: 'https://cdn.test/a.png', name: 'a.png' },
          { file: 'data:image/png;base64,AAAA', name: 'gen.png' },
        ]),
      );
      const errors: unknown[] = [];
      const app = new Elysia().use(
        timbalChannels({
          timbal,
          bindings: [{ adapter, workforce: 'a' }],
          onError: (err) => errors.push(err),
        }),
      );

      await post(app, channelPath('a'), { id: 'e1', text: 'hi' });
      await settle();

      expect(sent).toEqual(['done', 'a.png: https://cdn.test/a.png']);
      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toContain('data URL');
    });

    test('sendFile failure after text lands posts the error notice and keeps dedupe', async () => {
      const base = makeAdapter();
      let attempts = 0;
      const parentIds: Array<string | undefined> = [];
      const adapter: ChannelAdapter = {
        ...base.adapter,
        delivery(event) {
          return {
            ...base.adapter.delivery(event),
            async sendFile() {
              throw new Error('file send exploded');
            },
          };
        },
      };
      const timbal = {
        workforce: {
          get() {
            return {
              async *events(
                _input: Record<string, unknown>,
                ctx?: { parentId?: string },
              ): AsyncGenerator<Record<string, unknown>> {
                attempts += 1;
                parentIds.push(ctx?.parentId);
                yield* outputWithFiles('text part', [{ file: 'https://cdn.test/a.png' }]);
              },
            };
          },
        },
      } as unknown as Timbal;
      const app = new Elysia().use(
        timbalChannels({
          timbal,
          bindings: [{ adapter, workforce: 'a' }],
          errorMessage: 'file failed',
        }),
      );

      await post(app, channelPath('a'), { id: 'same', text: 'hi' });
      await settle();
      expect(base.sent).toEqual(['text part', 'file failed']);

      // Text already reached the user — redelivery must not re-run.
      await post(app, channelPath('a'), { id: 'same', text: 'hi' });
      await settle();
      expect(attempts).toBe(1);

      // ...and the delivered text must have advanced session continuity,
      // even though the file send blew up afterwards.
      await post(app, channelPath('a'), { id: 'next', text: 'follow-up' });
      await settle();
      expect(parentIds).toEqual([undefined, 'r1']);
    });
  });

  test('handles the Timbal runtime vocabulary (DELTA/OUTPUT)', async () => {
    const { adapter, sent, edits } = makeAdapter();
    const { timbal } = makeTimbal(() => [
      { type: 'START', run_id: 'r1', path: 'agent' },
      { type: 'DELTA', run_id: 'r1', item: { type: 'text_delta', text_delta: 'The time ' } },
      { type: 'DELTA', run_id: 'r1', item: { type: 'text_delta', text_delta: 'is 13:37.' } },
      {
        type: 'OUTPUT',
        run_id: 'r1',
        path: 'agent',
        output: { role: 'assistant', content: [{ type: 'text', text: 'The time is 13:37.' }] },
      },
    ]);
    const app = new Elysia().use(
      timbalChannels({
        timbal,
        editIntervalMs: 0,
        bindings: [{ adapter, workforce: 'joi' }],
      }),
    );

    await post(app, channelPath('joi'), { id: 'e1', text: 'what time is it?' });
    await settle();

    expect([...sent, ...edits]).toContain('The time is 13:37.');
  });

  test('session continuity threads parent_id across messages in a conversation', async () => {
    const { adapter } = makeAdapter();
    let run = 0;
    const { timbal, invocations } = makeTimbal(() => [
      { type: 'START', run_id: `run-${++run}`, path: 'agent' },
      { type: 'OUTPUT', run_id: `run-${run}`, path: 'agent', output: 'ok' },
    ]);
    const app = new Elysia().use(
      timbalChannels({ timbal, bindings: [{ adapter, workforce: 'joi' }] }),
    );

    await post(app, channelPath('joi'), { id: 'm1', text: 'first' });
    await settle();
    await post(app, channelPath('joi'), { id: 'm2', text: 'second' });
    await settle();

    expect(invocations[0]!.ctx).toBeUndefined(); // fresh conversation
    expect(invocations[1]!.ctx).toEqual({ parentId: 'run-1' }); // threaded
  });

  test('sessionContinuity: false never passes parentId', async () => {
    const { adapter } = makeAdapter();
    const { timbal, invocations } = makeTimbal(() => [
      { type: 'OUTPUT', run_id: 'r1', path: 'agent', output: 'ok' },
    ]);
    const app = new Elysia().use(
      timbalChannels({
        timbal,
        sessionContinuity: false,
        bindings: [{ adapter, workforce: 'joi' }],
      }),
    );

    await post(app, channelPath('joi'), { id: 'm1', text: 'first' });
    await settle();
    await post(app, channelPath('joi'), { id: 'm2', text: 'second' });
    await settle();

    expect(invocations[1]!.ctx).toBeUndefined();
  });

  test('a string `output` event supersedes accumulated deltas', async () => {
    const { adapter, sent, edits } = makeAdapter();
    const { timbal } = makeTimbal(() => [
      { type: 'delta', delta: 'partial' },
      { type: 'output', output: 'the real final answer' },
    ]);
    const app = new Elysia().use(
      timbalChannels({
        timbal,
        editIntervalMs: 0,
        bindings: [{ adapter, workforce: 'a' }],
      }),
    );

    await post(app, channelPath('a'), { id: 'e1', text: 'q' });
    await settle();

    expect([...sent, ...edits]).toContain('the real final answer');
  });

  test('workforce failure posts the error message and calls onError', async () => {
    const { adapter, sent } = makeAdapter();
    const errors: unknown[] = [];
    const timbal = {
      workforce: {
        get() {
          return {
            // eslint-disable-next-line require-yield
            async *events(): AsyncGenerator<Record<string, unknown>> {
              throw new Error('deployment unreachable');
            },
          };
        },
      },
    } as unknown as Timbal;
    const app = new Elysia().use(
      timbalChannels({
        timbal,
        bindings: [{ adapter, workforce: 'a' }],
        errorMessage: 'agent is down, sorry',
        onError: (err) => errors.push(err),
      }),
    );

    const res = await post(app, channelPath('a'), { id: 'e1', text: 'q' });
    expect(res.status).toBe(200); // webhook still acks — errors are out-of-band
    await settle();

    expect(errors).toHaveLength(1);
    expect(sent).toEqual(['agent is down, sorry']);
  });

  test('custom prefix and binding path shape the route', async () => {
    const { adapter } = makeAdapter();
    const { timbal, invocations } = makeTimbal(() => []);
    const binding: ChannelBinding = { adapter, workforce: 'a', path: '/fake/support' };
    const app = new Elysia().use(
      timbalChannels({ timbal, prefix: '/hooks', bindings: [binding] }),
    );

    expect(resolveBindingPath(binding, '/hooks')).toBe('/hooks/fake/support');
    const res = await post(app, '/hooks/fake/support', { id: 'e1', text: 'x' });
    expect(res.status).toBe(200);
    await settle();
    expect(invocations).toHaveLength(1);
  });

  test('registerChannelWebhooks provisions programmatic adapters, reports manual ones', async () => {
    const withHook = makeAdapter('telegramish');
    const withoutHook = makeAdapter('slackish');
    delete (withoutHook.adapter as { registerWebhook?: unknown }).registerWebhook;

    const result = await registerChannelWebhooks(
      {
        bindings: [
          { adapter: withHook.adapter, workforce: 'a' },
          { adapter: withoutHook.adapter, workforce: 'b' },
        ],
      },
      'https://app.example.com/',
    );

    expect(withHook.registered).toEqual([
      'https://app.example.com/channels/a/telegramish',
    ]);
    expect(withoutHook.registered).toHaveLength(0);

    expect(result.origin).toBe('https://app.example.com');
    expect(result.registrations).toEqual([
      {
        provider: 'telegramish',
        workforce: 'a',
        url: 'https://app.example.com/channels/a/telegramish',
        registered: true,
      },
      {
        provider: 'slackish',
        workforce: 'b',
        url: 'https://app.example.com/channels/b/slackish',
        registered: false,
        reason: 'manual-registration',
      },
    ]);
  });

  test('registerChannelWebhooks falls back to PUBLIC_ORIGIN env', async () => {
    const { adapter, registered } = makeAdapter('tg');
    const result = await registerChannelWebhooks({
      bindings: [{ adapter, workforce: 'a' }],
      env: { PUBLIC_ORIGIN: 'https://from-env.example.com' },
    });

    expect(registered).toEqual(['https://from-env.example.com/channels/a/tg']);
    expect(result.origin).toBe('https://from-env.example.com');
  });

  test('registerChannelWebhooks with no resolvable origin registers nothing', async () => {
    const { adapter, registered } = makeAdapter('tg');
    const failingFetch = (async () => {
      throw new Error('no tunnel');
    }) as unknown as typeof fetch;

    const result = await registerChannelWebhooks({
      bindings: [{ adapter, workforce: 'a' }],
      env: {},
      fetchImpl: failingFetch,
    });

    expect(registered).toHaveLength(0);
    expect(result.origin).toBeNull();
    expect(result.registrations[0]).toEqual({
      provider: 'tg',
      workforce: 'a',
      url: null,
      registered: false,
      reason: 'no-origin',
    });
  });

  test('registerChannelWebhooks surfaces skipped platform specs', async () => {
    const result = await registerChannelWebhooks(
      {
        channelSpecs: [
          { provider: 'slack', workforce: 'joi' }, // no creds in env below
          { provider: 'discord', workforce: 'joi' }, // unknown provider
        ],
        env: {},
        fetchImpl: (async () => {
          throw new Error('no tunnel');
        }) as unknown as typeof fetch,
      },
      'https://app.example.com',
    );

    expect(result.registrations).toEqual([]);
    expect(result.skipped.map((s) => [s.spec.provider, s.reason])).toEqual([
      ['slack', 'missing-credentials'],
      ['discord', 'unknown-provider'],
    ]);
  });

  test('registerChannelWebhooks never probes tunnels on platform-linked deployments', async () => {
    const { adapter, registered } = makeAdapter('tg');
    let probed = false;
    const trackingFetch = (async () => {
      probed = true;
      throw new Error('should not be called');
    }) as unknown as typeof fetch;

    const result = await registerChannelWebhooks({
      bindings: [{ adapter, workforce: 'a' }],
      env: { TIMBAL_PROJECT_ID: '248' },
      fetchImpl: trackingFetch,
    });

    expect(probed).toBe(false);
    expect(registered).toHaveLength(0);
    expect(result.origin).toBeNull();
  });

  test('registerChannelWebhooks derives platform origin from TIMBAL_PROJECT_ENV_ID', async () => {
    const { adapter, registered } = makeAdapter('tg');
    const result = await registerChannelWebhooks({
      bindings: [{ adapter, workforce: 'joi' }],
      env: {
        TIMBAL_PROJECT_ID: '248',
        TIMBAL_PROJECT_ENV_ID: '1755',
      },
      fetchImpl: (async () => {
        throw new Error('must not probe ngrok');
      }) as unknown as typeof fetch,
    });

    expect(result.origin).toBe('https://e1755.deployments.timbal.ai/api');
    expect(registered).toEqual([
      'https://e1755.deployments.timbal.ai/api/channels/joi/tg',
    ]);
  });
});

/**
 * Fake platform-linked Timbal: `getProject` returns the given project (or
 * rejects), with a unique org/project cache key per instance so the shared
 * auth-config cache never leaks across tests.
 *
 * `runtime` models `GET .../channels/runtime`:
 * - omitted → 404 (older platform, falls back to the project payload)
 * - array → the runtime channel specs (may carry `credentials`)
 * - Error → endpoint failure (5xx/network)
 * The returned array is read live, so tests can mutate it between calls.
 */
let fakeProjectCounter = 0;
function makePlatformTimbal(
  project: Record<string, unknown> | Error,
  runtime?: ProjectChannelSpec[] | Error,
) {
  const projectId = `test-proj-${++fakeProjectCounter}`;
  let fetches = 0;
  let runtimeFetches = 0;
  const timbal = {
    apiClient: {
      getConfig: () => ({ orgId: 'test-org', projectId, token: 'svc-secret' }),
      async get() {
        runtimeFetches += 1;
        if (runtime === undefined) throw new TimbalApiError('Not Found', 404);
        if (runtime instanceof Error) throw runtime;
        return { data: { channels: runtime }, success: true, statusCode: 200 };
      },
    },
    async getProject() {
      fetches += 1;
      if (project instanceof Error) throw project;
      return project;
    },
  } as unknown as Timbal;
  return {
    timbal,
    fetchCount: () => fetches,
    runtimeFetchCount: () => runtimeFetches,
  };
}

describe('resolveChannelBindings', () => {
  afterEach(() => {
    clearProjectAuthConfigCache();
    clearRuntimeChannelsCache();
  });

  const TG_ENV = {
    TIMBAL_PROJECT_ID: '248',
    TELEGRAM_BOT_TOKEN: '123:abc',
    CHANNELS_WORKFORCE: 'env-target',
  };

  test('explicit bindings short-circuit everything', async () => {
    const { adapter } = makeAdapter('custom');
    const { timbal, fetchCount } = makePlatformTimbal(new Error('unreachable'));
    const bindings = await resolveChannelBindings(timbal, {
      bindings: [{ adapter, workforce: 'static' }],
      env: TG_ENV,
    });
    expect(bindings.map((b) => b.workforce)).toEqual(['static']);
    expect(fetchCount()).toBe(0);
  });

  test('runtime endpoint drives bindings with platform-held creds — zero channel env vars', async () => {
    const { timbal, fetchCount } = makePlatformTimbal(
      new Error('project payload must not be needed'),
      [
        {
          provider: 'telegram',
          workforce: 'platform-target',
          credentials: { token: '999:platform-token' },
        },
      ],
    );
    const bindings = await resolveChannelBindings(timbal, {
      env: { TIMBAL_PROJECT_ID: '248' }, // no TELEGRAM_*, no CHANNELS_WORKFORCE
    });
    expect(bindings.map((b) => [b.adapter.provider, b.workforce])).toEqual([
      ['telegram', 'platform-target'],
    ]);
    expect(fetchCount()).toBe(0);
  });

  test('per-spec platform creds beat env convention vars', async () => {
    const { timbal } = makePlatformTimbal({}, [
      {
        provider: 'telegram',
        workforce: 'joi',
        credentials: { token: '999:platform-token' },
      },
    ]);
    const [binding] = await resolveChannelBindings(timbal, { env: TG_ENV });
    // The adapter's webhook secret is derived from its bot token, so verify()
    // tells us which token won.
    const verifyWith = (token: string) =>
      binding!.adapter.verify({
        headers: new Headers({
          'x-telegram-bot-api-secret-token': deriveTelegramSecretToken(token),
        }),
        rawBody: '{}',
        url: 'https://x.test/channels/joi/telegram',
      });
    expect(verifyWith('999:platform-token')).toBe('ok');
    expect(verifyWith(TG_ENV.TELEGRAM_BOT_TOKEN)).not.toBe('ok');
  });

  test('runtime spec without creds falls back to env vars per-spec', async () => {
    const { timbal } = makePlatformTimbal({}, [
      { provider: 'telegram', workforce: 'joi', credentials: null },
    ]);
    const bindings = await resolveChannelBindings(timbal, { env: TG_ENV });
    expect(bindings.map((b) => [b.adapter.provider, b.workforce])).toEqual([
      ['telegram', 'joi'],
    ]);
  });

  test('a channelSpecs override drops disabled and malformed entries, like the runtime config', async () => {
    const { timbal, fetchCount, runtimeFetchCount } = makePlatformTimbal(
      new Error('must not be fetched'),
    );
    const bindings = await resolveChannelBindings(timbal, {
      channelSpecs: [
        { provider: 'telegram', workforce: 'joi', credentials: { token: '1:a' } },
        { provider: 'telegram', workforce: 'ada', enabled: false, credentials: { token: '2:b' } },
        { provider: '', workforce: 'x' },
      ],
      env: { TIMBAL_PROJECT_ID: '248' },
    });
    expect(bindings.map((b) => b.workforce)).toEqual(['joi']);
    expect([fetchCount(), runtimeFetchCount()]).toEqual([0, 0]);

    // All disabled is still an authoritative "none", not a fallback.
    const none = await resolveChannelBindings(timbal, {
      channelSpecs: [{ provider: 'telegram', workforce: 'joi', enabled: false }],
      env: { TIMBAL_PROJECT_ID: '248', TELEGRAM_BOT_TOKEN: '1:a', CHANNELS_WORKFORCE: 'joi' },
    });
    expect(none).toEqual([]);
  });

  test('runtime empty array is authoritative: all off, even with env creds present', async () => {
    const { timbal } = makePlatformTimbal({}, []);
    const bindings = await resolveChannelBindings(timbal, { env: TG_ENV });
    expect(bindings).toEqual([]);
  });

  test('two telegram bindings route to different workforces with per-binding tokens', async () => {
    const { timbal } = makePlatformTimbal(new Error('unused'), [
      { provider: 'telegram', workforce: 'joi', credentials: { token: '111:bot-a' } },
      { provider: 'telegram', workforce: 'ada', credentials: { token: '222:bot-b' } },
    ]);
    const bindings = await resolveChannelBindings(timbal, {
      env: { TIMBAL_PROJECT_ID: '248' },
    });
    expect(bindings.map((b) => b.workforce)).toEqual(['joi', 'ada']);
    const verifies = (b: ChannelBinding, token: string) =>
      b.adapter.verify({
        headers: new Headers({
          'x-telegram-bot-api-secret-token': deriveTelegramSecretToken(token),
        }),
        rawBody: '{}',
        url: 'https://x.test/',
      }) === 'ok';
    expect(verifies(bindings[0]!, '111:bot-a')).toBe(true);
    expect(verifies(bindings[1]!, '222:bot-b')).toBe(true);
    expect(verifies(bindings[0]!, '222:bot-b')).toBe(false);
  });

  test('runtime endpoint failure falls back to project payload topology + env creds', async () => {
    const { timbal } = makePlatformTimbal(
      { channels: [{ provider: 'telegram', workforce: 'platform-target' }] },
      new TimbalApiError('boom', 500),
    );
    const bindings = await resolveChannelBindings(timbal, { env: TG_ENV });
    expect(bindings.map((b) => b.workforce)).toEqual(['platform-target']);
  });

  test('OLDER platform (runtime 404): project.channels topology + env creds', async () => {
    const { timbal } = makePlatformTimbal({
      channels: [{ provider: 'telegram', workforce: 'platform-target' }],
    });
    const bindings = await resolveChannelBindings(timbal, { env: TG_ENV });
    expect(bindings.map((b) => [b.adapter.provider, b.workforce])).toEqual([
      ['telegram', 'platform-target'],
    ]);
  });

  test('platform empty channels list means all channels off (no env fallback)', async () => {
    const { timbal } = makePlatformTimbal({ channels: [] });
    const bindings = await resolveChannelBindings(timbal, { env: TG_ENV });
    expect(bindings).toEqual([]);
  });

  test("TODAY'S platform (no channels field) → env conventions, exactly as before", async () => {
    const { timbal } = makePlatformTimbal({ name: 'current-platform-project' });
    const bindings = await resolveChannelBindings(timbal, { env: TG_ENV });
    expect(bindings.map((b) => [b.adapter.provider, b.workforce])).toEqual([
      ['telegram', 'env-target'],
    ]);
  });

  test('platform fetch failure fails soft to env conventions', async () => {
    const { timbal } = makePlatformTimbal(new Error('platform down'));
    const bindings = await resolveChannelBindings(timbal, { env: TG_ENV });
    expect(bindings.map((b) => b.workforce)).toEqual(['env-target']);
  });

  test('not platform-linked → env conventions, no fetch', async () => {
    const { timbal, fetchCount } = makePlatformTimbal({});
    const bindings = await resolveChannelBindings(timbal, {
      env: { TELEGRAM_BOT_TOKEN: '123:abc', CHANNELS_WORKFORCE: 'env-target' },
    });
    expect(bindings.map((b) => b.workforce)).toEqual(['env-target']);
    expect(fetchCount()).toBe(0);
  });

  test('skipped specs are reported (missing creds / unknown provider)', async () => {
    const { timbal } = makePlatformTimbal({
      channels: [
        { provider: 'slack', workforce: 'joi' },
        { provider: 'discord', workforce: 'joi' },
        { provider: 'telegram', workforce: 'joi', enabled: false },
      ],
    });
    const skipped: [string, string][] = [];
    const bindings = await resolveChannelBindings(timbal, {
      env: TG_ENV,
      onSkippedSpec: (s) => skipped.push([s.spec.provider, s.reason]),
    });
    expect(bindings).toEqual([]);
    expect(skipped).toEqual([
      ['slack', 'missing-credentials'],
      ['discord', 'unknown-provider'],
    ]);
  });
});

describe('timbalChannels dynamic mode', () => {
  afterEach(() => {
    clearProjectAuthConfigCache();
    clearRuntimeChannelsCache();
    clearConfigRefreshHooks();
  });

  test('routes per-request from platform config; unknown providers 404', async () => {
    const { timbal: platformTimbal } = makePlatformTimbal({
      channels: [{ provider: 'telegram', workforce: 'joi' }],
    });
    // Graft a fake workforce onto the platform fake so processing works.
    (platformTimbal as unknown as Record<string, unknown>).workforce = {
      get: () => ({
        // eslint-disable-next-line require-yield
        async *events(): AsyncGenerator<Record<string, unknown>> {
          return;
        },
      }),
    };

    const app = new Elysia().use(
      timbalChannels({
        timbal: platformTimbal,
        env: {
          TIMBAL_PROJECT_ID: '248',
          TELEGRAM_BOT_TOKEN: '123:abc',
          TELEGRAM_SECRET_TOKEN: 'shh',
        },
      }),
    );

    // Telegram is bound: bad secret → 401 from the adapter (route exists).
    const unauthorized = await app.handle(
      new Request('http://localhost/channels/joi/telegram', {
        method: 'POST',
        body: '{}',
      }),
    );
    expect(unauthorized.status).toBe(401);

    // Good secret → acked.
    const ok = await app.handle(
      new Request('http://localhost/channels/joi/telegram', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'shh' },
        body: JSON.stringify({ update_id: 1 }),
      }),
    );
    expect(ok.status).toBe(200);

    // Slack is NOT in the platform config → 404.
    const unknown = await app.handle(
      new Request('http://localhost/channels/joi/slack', {
        method: 'POST',
        body: '{}',
      }),
    );
    expect(unknown.status).toBe(404);

    // Wrong workforce for a known provider → 404 (bindings are per agent).
    const wrongWf = await app.handle(
      new Request('http://localhost/channels/other-agent/telegram', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'shh' },
        body: JSON.stringify({ update_id: 3 }),
      }),
    );
    expect(wrongWf.status).toBe(404);
  });

  test('channelSpecs override skips the platform entirely', async () => {
    const app = new Elysia().use(
      timbalChannels({
        timbal: makePlatformTimbal(new Error('must not be fetched')).timbal,
        channelSpecs: [{ provider: 'telegram', workforce: 'joi' }],
        env: {
          // Linked without env-id → origin null; skip ngrok probe on mount provision.
          TIMBAL_PROJECT_ID: '248',
          TELEGRAM_BOT_TOKEN: '123:abc',
          TELEGRAM_SECRET_TOKEN: 'shh',
        },
      }),
    );

    const res = await app.handle(
      new Request('http://localhost/channels/joi/telegram', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'shh' },
        body: JSON.stringify({ update_id: 2 }),
      }),
    );
    expect(res.status).toBe(200);
  });
});

describe('timbalChannels: several WhatsApp numbers on one agent', () => {
  const PROJECT_SECRET = 'tps_multi_number_secret';
  const META_APP_SECRET = 'meta-app-secret';
  /** Linked without env id: no origin, so mount provisioning never probes. */
  const ENV = { TIMBAL_PROJECT_ID: '248', TIMBAL_PROJECT_SECRET: PROJECT_SECRET };
  const USER = '34600000001';
  const SHARED = '/channels/joi/whatsapp';

  /** A number connected through Embedded Signup. */
  const platformSpec = (workforce: string, phoneNumberId: string): ProjectChannelSpec => ({
    provider: 'whatsapp',
    workforce,
    enabled: true,
    config: { mode: 'platform', waba_id: '900', phone_number_id: phoneNumberId },
    credentials: { access_token: `token-${phoneNumberId}` },
  });

  /** A number set up by hand: Meta calls the app directly. */
  const manualSpec = (workforce: string, phoneNumberId: string): ProjectChannelSpec => ({
    provider: 'whatsapp',
    workforce,
    credentials: {
      access_token: `token-${phoneNumberId}`,
      phone_number_id: phoneNumberId,
      app_secret: META_APP_SECRET,
      verify_token: 'verify-me',
    },
  });

  /** One `messages` change; `phoneNumberId: null` leaves out `metadata`. */
  function change(phoneNumberId: string | null, id: string, text = 'hola', from = USER) {
    return {
      field: 'messages',
      value: {
        messaging_product: 'whatsapp',
        ...(phoneNumberId === null
          ? {}
          : { metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId } }),
        contacts: [{ wa_id: from, profile: { name: 'Dani' } }],
        messages: [{ from, id, timestamp: '1700000000', type: 'text', text: { body: text } }],
      },
    };
  }

  function envelope(...changes: ReturnType<typeof change>[]) {
    return { object: 'whatsapp_business_account', entry: [{ id: '900', changes }] };
  }

  /** POST a delivery as the platform forwards it (signed with the project secret). */
  function forward(app: Elysia, path: string, body: unknown, secret = PROJECT_SECRET) {
    const rawBody = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const key = createHmac('sha256', secret).update('whatsapp-forward-v1').digest();
    const signature = `sha256=${createHmac('sha256', key).update(`${ts}.${rawBody}`).digest('hex')}`;
    return app.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          'x-timbal-channel-timestamp': String(ts),
          'x-timbal-channel-signature': signature,
        },
        body: rawBody,
      }),
    );
  }

  /** POST a delivery as Meta sends it to a number set up by hand. */
  function fromMeta(app: Elysia, path: string, body: unknown) {
    const rawBody = JSON.stringify(body);
    const signature = `sha256=${createHmac('sha256', META_APP_SECRET).update(rawBody).digest('hex')}`;
    return app.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': signature },
        body: rawBody,
      }),
    );
  }

  /** Graph API sends: which number sent, with which token, to whom. */
  interface GraphSend {
    from: string;
    token: string | null;
    to: string;
    text: string;
  }
  const realFetch = globalThis.fetch;
  let sends: GraphSend[] = [];
  let unexpectedFetches: string[] = [];

  beforeEach(() => {
    sends = [];
    unexpectedFetches = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const match = /^https:\/\/graph\.facebook\.com\/v21\.0\/([^/]+)\/messages$/.exec(url);
      if (!match) {
        unexpectedFetches.push(url);
        return new Response('unexpected', { status: 500 });
      }
      const body = JSON.parse(String(init?.body)) as { to: string; text: { body: string } };
      sends.push({
        from: match[1]!,
        token: new Headers(init?.headers).get('authorization'),
        to: body.to,
        text: body.text.body,
      });
      return Response.json({ messages: [{ id: `wamid.out.${sends.length}` }] });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    expect(unexpectedFetches).toEqual([]);
    clearConfigRefreshHooks();
  });

  /** Dynamic mode on the given specs; the agent answers `re: <prompt>`. */
  function mount(
    specs: ProjectChannelSpec[],
    extra: Partial<TimbalChannelsOptions> = {},
  ) {
    let run = 0;
    const { timbal, invocations } = makeTimbal((input) => {
      const runId = `run-${++run}`;
      return [
        { type: 'START', run_id: runId, path: 'agent' },
        { type: 'OUTPUT', run_id: runId, path: 'agent', output: `re: ${String(input.prompt)}` },
      ];
    });
    const errors: unknown[] = [];
    const app = new Elysia().use(
      timbalChannels({
        timbal,
        channelSpecs: specs,
        env: ENV,
        onError: (err) => errors.push(err),
        ...extra,
      }),
    );
    return { app, invocations, errors };
  }

  const byNumber = (a: GraphSend, b: GraphSend) => a.from.localeCompare(b.from);

  test('each number is answered from itself, with its own token', async () => {
    const { app, invocations, errors } = mount([
      platformSpec('joi', '100'),
      platformSpec('joi', '200'),
    ]);

    const a = await forward(app, SHARED, envelope(change('100', 'wamid.A', 'to A')));
    const b = await forward(app, SHARED, envelope(change('200', 'wamid.B', 'to B')));
    expect([a.status, b.status]).toEqual([200, 200]);
    await settle();

    expect(invocations.map((i) => [i.identifier, i.input.prompt]).sort()).toEqual([
      ['joi', 'to A'],
      ['joi', 'to B'],
    ]);
    expect(sends.sort(byNumber)).toEqual([
      { from: '100', token: 'Bearer token-100', to: USER, text: 're: to A' },
      { from: '200', token: 'Bearer token-200', to: USER, text: 're: to B' },
    ]);
    expect(errors).toEqual([]);
  });

  test('one delivery carrying both numbers answers each from its own number', async () => {
    const { app, invocations } = mount([platformSpec('joi', '100'), platformSpec('joi', '200')]);

    const res = await forward(
      app,
      SHARED,
      envelope(change('100', 'wamid.A', 'to A'), change('200', 'wamid.B', 'to B')),
    );
    expect(res.status).toBe(200);
    await settle();

    expect(invocations).toHaveLength(2);
    expect(sends.sort(byNumber).map((s) => [s.from, s.token, s.text])).toEqual([
      ['100', 'Bearer token-100', 're: to A'],
      ['200', 'Bearer token-200', 're: to B'],
    ]);
  });

  test('the per-number route serves only the number it names', async () => {
    const { app, invocations } = mount([
      platformSpec('joi', '100'),
      platformSpec('joi', '200'),
      { provider: 'telegram', workforce: 'joi', credentials: { token: '1:abc' } },
    ]);

    const ok = await forward(app, `${SHARED}/200`, envelope(change('200', 'wamid.B')));
    expect(ok.status).toBe(200);

    // A number this process doesn't know (yet): 404, so the platform
    // answers Meta 503 and Meta retries.
    expect((await forward(app, `${SHARED}/999`, envelope(change('999', 'wamid.C')))).status).toBe(
      404,
    );
    // Another agent, and a provider whose bindings have no key.
    expect(
      (await forward(app, '/channels/ada/whatsapp/200', envelope(change('200', 'wamid.D')))).status,
    ).toBe(404);
    expect((await forward(app, '/channels/joi/telegram/1', { update_id: 1 })).status).toBe(404);
    // A bad signature is refused by the named binding.
    expect(
      (await forward(app, `${SHARED}/200`, envelope(change('200', 'wamid.E')), 'other-secret'))
        .status,
    ).toBe(401);
    // Hub challenges: platform numbers never answer them.
    const hub = await app.handle(
      new Request(
        `http://localhost${SHARED}/200?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1`,
      ),
    );
    expect(hub.status).toBe(405);

    // Number 100's message on 200's URL: 200's binding would drop it, so it
    // is refused rather than acked as delivered.
    const crossed = await forward(app, `${SHARED}/200`, envelope(change('100', 'wamid.F')));
    expect(crossed.status).toBe(404);

    // Number 100's own URL answers it.
    await forward(app, `${SHARED}/100`, envelope(change('100', 'wamid.G')));
    await settle();

    expect(invocations).toHaveLength(2);
    expect(sends.sort(byNumber).map((s) => [s.from, s.token])).toEqual([
      ['100', 'Bearer token-100'],
      ['200', 'Bearer token-200'],
    ]);
  });

  test('a message forwarded to both URLs is answered once', async () => {
    const { app, invocations } = mount([platformSpec('joi', '100'), platformSpec('joi', '200')]);
    const body = envelope(change('200', 'wamid.D'));

    await forward(app, SHARED, body);
    await forward(app, `${SHARED}/200`, body);
    await settle();

    expect(invocations).toHaveLength(1);
    expect(sends.map((s) => s.from)).toEqual(['200']);
  });

  test('the same user on two numbers has two conversations', async () => {
    const { app, invocations } = mount([platformSpec('joi', '100'), platformSpec('joi', '200')]);

    for (const [number, id] of [
      ['100', 'm1'],
      ['200', 'm2'],
      ['100', 'm3'],
      ['200', 'm4'],
    ] as const) {
      await forward(app, SHARED, envelope(change(number, id)));
      await settle();
    }

    expect(invocations.map((i) => i.ctx)).toEqual([
      undefined,
      undefined,
      { parentId: 'run-1' }, // number 100 continues its own thread
      { parentId: 'run-2' }, // number 200 too
    ]);
  });

  test('the same user on two agents has two conversations', async () => {
    // The fake adapter gives every message the same conversationId.
    const { adapter } = makeAdapter();
    let run = 0;
    const { timbal, invocations } = makeTimbal(() => {
      const runId = `run-${++run}`;
      return [
        { type: 'START', run_id: runId, path: 'agent' },
        { type: 'OUTPUT', run_id: runId, path: 'agent', output: 'ok' },
      ];
    });
    const app = new Elysia().use(
      timbalChannels({
        timbal,
        bindings: [
          { adapter, workforce: 'joi' },
          { adapter, workforce: 'ada' },
        ],
      }),
    );

    await post(app, channelPath('joi'), { id: 'm1', text: 'hi' });
    await settle();
    await post(app, channelPath('ada'), { id: 'm2', text: 'hi' });
    await settle();
    await post(app, channelPath('joi'), { id: 'm3', text: 'again' });
    await settle();

    expect(invocations.map((i) => [i.identifier, i.ctx])).toEqual([
      ['joi', undefined],
      ['ada', undefined], // not joi's run
      ['joi', { parentId: 'run-1' }],
    ]);
  });

  test('with several numbers, a delivery that names no number is dropped and reported', async () => {
    const { app, invocations, errors } = mount([
      platformSpec('joi', '100'),
      platformSpec('joi', '200'),
    ]);

    const res = await forward(app, SHARED, envelope(change(null, 'wamid.N')));
    expect(res.status).toBe(200);
    await settle();

    expect(invocations).toEqual([]);
    expect(sends).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('Message dropped');
    expect(String(errors[0])).toContain('metadata.phone_number_id');

    // Dropped, not claimed: the message is answered once it names its number.
    await forward(app, SHARED, envelope(change('200', 'wamid.N')));
    await settle();
    expect(sends.map((s) => s.from)).toEqual(['200']);
  });

  test('one number: a delivery without metadata is still answered, as before', async () => {
    const { app, errors } = mount([platformSpec('joi', '100')]);

    await forward(app, SHARED, envelope(change(null, 'wamid.S')));
    // Its per-number URL works too.
    await forward(app, `${SHARED}/100`, envelope(change('100', 'wamid.T')));
    await settle();

    expect(sends.map((s) => [s.from, s.token])).toEqual([
      ['100', 'Bearer token-100'],
      ['100', 'Bearer token-100'],
    ]);
    expect(errors).toEqual([]);
  });

  test('one number: a delivery without metadata continues its conversation', async () => {
    // On the shared URL and on the number's own.
    for (const path of [SHARED, `${SHARED}/100`]) {
      const { app, invocations } = mount([platformSpec('joi', '100')]);

      await forward(app, path, envelope(change(null, 'm1')));
      await settle();
      await forward(app, SHARED, envelope(change('100', 'm2')));
      await settle();
      await forward(app, path, envelope(change(null, 'm3')));
      await settle();

      expect(invocations.map((i) => i.ctx)).toEqual([
        undefined,
        { parentId: 'run-1' },
        { parentId: 'run-2' },
      ]);
      clearConfigRefreshHooks();
    }
  });

  test('with several numbers, the per-number URL drops a delivery that names no number', async () => {
    const { app, invocations, errors } = mount([
      platformSpec('joi', '100'),
      platformSpec('joi', '200'),
    ]);

    // The forward signature doesn't cover the URL: number 100's URL must not
    // answer (nor claim) a message that may be number 200's.
    const res = await forward(app, `${SHARED}/100`, envelope(change(null, 'wamid.U')));
    expect(res.status).toBe(200);
    await settle();

    expect(invocations).toEqual([]);
    expect(sends).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('Message dropped');

    // Not claimed: the delivery that names its number is answered.
    await forward(app, `${SHARED}/200`, envelope(change('200', 'wamid.U')));
    await settle();
    expect(sends.map((s) => [s.from, s.token])).toEqual([['200', 'Bearer token-200']]);
  });

  test('a number whose token is missing still counts: a delivery naming no number is dropped', async () => {
    const withoutToken = { ...platformSpec('joi', '200'), credentials: null };
    const { app, invocations, errors } = mount([platformSpec('joi', '100'), withoutToken]);

    // On the shared URL and on the live number's own.
    expect((await forward(app, SHARED, envelope(change(null, 'wamid.X1')))).status).toBe(200);
    expect(
      (await forward(app, `${SHARED}/100`, envelope(change(null, 'wamid.X2')))).status,
    ).toBe(200);
    await settle();

    expect(invocations).toEqual([]);
    expect(sends).toEqual([]);
    expect(errors).toHaveLength(2);
    for (const err of errors) expect(String(err)).toContain('Message dropped');

    // Messages naming the live number are still answered.
    await forward(app, SHARED, envelope(change('100', 'wamid.X3')));
    await settle();
    expect(sends.map((s) => s.from)).toEqual(['100']);
  });

  test("numbers on the project's other agents count too: a delivery naming no number is dropped", async () => {
    // Sales and Support each hold one number; the forward secret is the
    // project's. Sales' number live, then skipped for a missing token.
    for (const sales of [
      platformSpec('sales', '100'),
      { ...platformSpec('sales', '100'), credentials: null },
    ]) {
      sends = [];
      const { app, invocations, errors } = mount([sales, platformSpec('support', '200')]);

      for (const [path, id] of [
        ['/channels/support/whatsapp', 'wamid.S1'],
        ['/channels/support/whatsapp/200', 'wamid.S2'],
      ] as const) {
        expect((await forward(app, path, envelope(change(null, id)))).status).toBe(200);
      }
      await settle();

      expect(invocations).toEqual([]);
      expect(sends).toEqual([]);
      expect(errors).toHaveLength(2);
      for (const err of errors) expect(String(err)).toContain('Message dropped');

      // A message naming Support's number is answered by Support.
      await forward(app, '/channels/support/whatsapp', envelope(change('200', 'wamid.S3')));
      await settle();
      expect(invocations.map((i) => i.identifier)).toEqual(['support']);
      expect(sends.map((s) => [s.from, s.token])).toEqual([['200', 'Bearer token-200']]);
      clearConfigRefreshHooks();
    }
  });

  test('disabled numbers in a channelSpecs override get no route and own no messages', async () => {
    const { app, errors } = mount([
      platformSpec('joi', '100'),
      { ...platformSpec('joi', '200'), enabled: false },
      { ...platformSpec('joi', '300'), enabled: false, credentials: null },
    ]);

    expect((await forward(app, `${SHARED}/200`, envelope(change('200', 'wamid.D1')))).status).toBe(
      404,
    );
    // The only enabled number answers a delivery that names none.
    await forward(app, SHARED, envelope(change(null, 'wamid.D2')));
    await settle();

    expect(sends.map((s) => [s.from, s.token])).toEqual([['100', 'Bearer token-100']]);
    expect(errors).toEqual([]);
  });

  test('a number set up by hand keeps one conversation with or without metadata', async () => {
    let run = 0;
    const { timbal, invocations } = makeTimbal(() => {
      const runId = `run-${++run}`;
      return [
        { type: 'START', run_id: runId, path: 'agent' },
        { type: 'OUTPUT', run_id: runId, path: 'agent', output: 'ok' },
      ];
    });
    const adapter = whatsapp({
      accessToken: 'token-600',
      phoneNumberId: '600',
      appSecret: META_APP_SECRET,
      verifyToken: 'verify-me',
    });
    const app = new Elysia().use(
      timbalChannels({ timbal, bindings: [{ adapter, workforce: 'joi' }] }),
    );

    await fromMeta(app, SHARED, envelope(change('600', 'm1')));
    await settle();
    await fromMeta(app, SHARED, envelope(change(null, 'm2')));
    await settle();

    expect(invocations.map((i) => i.ctx)).toEqual([undefined, { parentId: 'run-1' }]);
    expect(sends.map((s) => [s.from, s.token])).toEqual([
      ['600', 'Bearer token-600'],
      ['600', 'Bearer token-600'],
    ]);
  });

  test('a number set up by hand next to a platform one keeps working as before', async () => {
    const { app } = mount([platformSpec('joi', '100'), manualSpec('joi', '500')]);

    // Meta's hub challenge is answered by the manual number, whatever the order.
    const hub = await app.handle(
      new Request(
        `http://localhost${SHARED}?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=abc`,
      ),
    );
    expect(hub.status).toBe(200);
    expect(await hub.text()).toBe('abc');

    // Meta-signed → the manual number; platform-signed → the platform one.
    expect((await fromMeta(app, SHARED, envelope(change('500', 'wamid.M')))).status).toBe(200);
    expect((await forward(app, SHARED, envelope(change('100', 'wamid.P')))).status).toBe(200);
    // Signed by neither → refused.
    expect((await forward(app, SHARED, envelope(change('100', 'wamid.Q')), 'nope')).status).toBe(
      401,
    );
    // A number set up by hand has no per-number URL.
    expect((await fromMeta(app, `${SHARED}/500`, envelope(change('500', 'wamid.R')))).status).toBe(
      404,
    );
    await settle();

    expect(sends.sort(byNumber).map((s) => [s.from, s.token])).toEqual([
      ['100', 'Bearer token-100'],
      ['500', 'Bearer token-500'],
    ]);
  });

  test('env WhatsApp stays one binding on the shared URL', async () => {
    const { timbal, invocations } = makeTimbal(() => [{ type: 'OUTPUT', output: 'ok' }]);
    const app = new Elysia().use(
      timbalChannels({
        timbal,
        env: {
          // Not platform-linked → env conventions. PUBLIC_ORIGIN: no tunnel probe.
          PUBLIC_ORIGIN: 'https://app.example.com',
          CHANNELS_WORKFORCE: 'joi',
          WHATSAPP_ACCESS_TOKEN: 'token-700',
          WHATSAPP_PHONE_NUMBER_ID: '700',
          WHATSAPP_APP_SECRET: META_APP_SECRET,
          WHATSAPP_VERIFY_TOKEN: 'verify-me',
        },
      }),
    );

    expect((await fromMeta(app, SHARED, envelope(change('700', 'wamid.E1')))).status).toBe(200);
    expect((await fromMeta(app, `${SHARED}/700`, envelope(change('700', 'wamid.E2')))).status).toBe(
      404,
    );
    await settle();

    expect(invocations).toHaveLength(1);
    expect(sends.map((s) => [s.from, s.token])).toEqual([['700', 'Bearer token-700']]);
  });

  test('static mode ignores `key`: the binding keeps its one route', async () => {
    const { adapter } = makeAdapter('whatsapp');
    const { timbal, invocations } = makeTimbal(() => []);
    const app = new Elysia().use(
      timbalChannels({ timbal, bindings: [{ adapter, workforce: 'joi', key: '100' }] }),
    );

    expect((await post(app, `${SHARED}/100`, { id: 'e1', text: 'x' })).status).toBe(404);
    expect((await post(app, SHARED, { id: 'e2', text: 'x' })).status).toBe(200);
    await settle();
    expect(invocations).toHaveLength(1);
  });

  test('skipped numbers are reported once each', async () => {
    const withoutToken = (n: string) => ({ ...platformSpec('joi', n), credentials: null });
    const skipped: string[] = [];
    const { app } = mount([withoutToken('100'), withoutToken('200'), platformSpec('joi', '300')], {
      onSkippedSpec: (s) => skipped.push(`${String(s.spec.config?.phone_number_id)}:${s.reason}`),
    });

    await forward(app, SHARED, envelope(change('300', 'wamid.1')));
    await forward(app, SHARED, envelope(change('300', 'wamid.2')));
    await settle();

    expect(skipped).toEqual(['100:missing-credentials', '200:missing-credentials']);
    expect(sends.map((s) => s.from)).toEqual(['300', '300']);
  });

  describe('a forward naming a number this process does not hold', () => {
    /** A `messages` change of number `phoneNumberId` carrying `value` instead of a text message. */
    function rawChange(phoneNumberId: string, value: Record<string, unknown>) {
      return {
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
          ...value,
        },
      };
    }

    const rawEnvelope = (...changes: unknown[]) => ({
      object: 'whatsapp_business_account',
      entry: [{ id: '900', changes }],
    });

    test('is answered 404 on the shared and the per-number route, and nothing is claimed', async () => {
      // The platform has the agent on number 200; this process still has 100.
      const { app, invocations, errors } = mount([platformSpec('joi', '100')]);

      const toNew = envelope(change('200', 'wamid.N1', 'to the new number'));
      expect((await forward(app, SHARED, toNew)).status).toBe(404);
      expect((await forward(app, `${SHARED}/100`, toNew)).status).toBe(404);
      // A delivery that also carries a known number's message is refused whole.
      const toOld = change('100', 'wamid.N2', 'to the old number');
      expect((await forward(app, SHARED, envelope(toOld, change('200', 'wamid.N3')))).status).toBe(
        404,
      );
      await settle();

      expect(invocations).toEqual([]);
      expect(sends).toEqual([]);
      expect(errors).toEqual([]);

      // Nothing was claimed: the known number's message is answered when it comes again.
      expect((await forward(app, SHARED, envelope(toOld))).status).toBe(200);
      await settle();
      expect(sends.map((s) => [s.from, s.token, s.text])).toEqual([
        ['100', 'Bearer token-100', 're: to the old number'],
      ]);
    });

    test('a known number is answered as before; a number skipped for its token is not held', async () => {
      const withoutToken = { ...platformSpec('joi', '200'), credentials: null };
      const { app, invocations } = mount([platformSpec('joi', '100'), withoutToken]);

      const status = async (path: string, number: string, id: string) =>
        (await forward(app, path, envelope(change(number, id)))).status;

      expect(await status(SHARED, '100', 'wamid.K1')).toBe(200);
      expect(await status(`${SHARED}/100`, '100', 'wamid.K2')).toBe(200);
      // Number 200 has no live binding here, on its own route as on the shared one.
      expect(await status(SHARED, '200', 'wamid.K3')).toBe(404);
      expect(await status(`${SHARED}/200`, '200', 'wamid.K4')).toBe(404);
      await settle();

      expect(invocations).toHaveLength(2);
      expect(sends.map((s) => [s.from, s.token])).toEqual([
        ['100', 'Bearer token-100'],
        ['100', 'Bearer token-100'],
      ]);
    });

    test('is answered once the refresh brings the number in', async () => {
      // Platform-linked: bindings come from the runtime config, cached.
      const runtime = [platformSpec('joi', '100')];
      const { timbal } = makePlatformTimbal(new Error('not used'), runtime);
      const { timbal: agent, invocations } = makeTimbal((input) => [
        { type: 'OUTPUT', output: `re: ${String(input.prompt)}` },
      ]);
      (timbal as unknown as Record<string, unknown>).workforce = agent.workforce;
      const { app } = mount([], { timbal, channelSpecs: undefined });

      expect((await forward(app, SHARED, envelope(change('100', 'wamid.R1')))).status).toBe(200);

      // The number is replaced platform-side; the deployment's cache is still warm.
      runtime.splice(0, 1, platformSpec('joi', '200'));
      const toNew = envelope(change('200', 'wamid.R2', 'to the new number'));
      expect((await forward(app, SHARED, toNew)).status).toBe(404);

      // The platform's push evicts; Meta's retry of the same message is answered.
      await refreshPlatformConfig();
      expect((await forward(app, SHARED, toNew)).status).toBe(200);
      await settle();

      expect(invocations).toHaveLength(2);
      expect(sends.sort(byNumber).map((s) => [s.from, s.token, s.text])).toEqual([
        ['100', 'Bearer token-100', 're: hola'],
        ['200', 'Bearer token-200', 're: to the new number'],
      ]);
    });

    test('message types the adapter does not handle, and statuses, are acked 200 for a known number', async () => {
      const { app, invocations, errors } = mount([
        platformSpec('joi', '100'),
        platformSpec('joi', '200'),
      ]);
      const sticker = rawChange('100', {
        contacts: [{ wa_id: USER, profile: { name: 'Dani' } }],
        messages: [
          {
            from: USER,
            id: 'wamid.ST',
            timestamp: '1700000000',
            type: 'sticker',
            sticker: { id: 'media-1' },
          },
        ],
      });
      const delivered = rawChange('200', {
        statuses: [{ id: 'wamid.out.1', status: 'delivered', recipient_id: USER }],
      });

      for (const path of [SHARED, `${SHARED}/100`]) {
        expect((await forward(app, path, rawEnvelope(sticker))).status).toBe(200);
      }
      for (const path of [SHARED, `${SHARED}/200`]) {
        expect((await forward(app, path, rawEnvelope(delivered))).status).toBe(200);
      }
      await settle();

      expect(invocations).toEqual([]);
      expect(sends).toEqual([]);
      expect(errors).toEqual([]);
    });

    test('bindings Meta calls directly, and static mode, still ack it', async () => {
      const silent = makeTimbal(() => []);
      const toOther = envelope(change('999', 'wamid.O1'));

      // A number set up by hand (dynamic mode).
      const manual = mount([manualSpec('joi', '500')], { timbal: silent.timbal });
      expect((await fromMeta(manual.app, SHARED, toOther)).status).toBe(200);

      // Env conventions.
      const envApp = new Elysia().use(
        timbalChannels({
          timbal: silent.timbal,
          env: {
            PUBLIC_ORIGIN: 'https://app.example.com',
            CHANNELS_WORKFORCE: 'joi',
            WHATSAPP_ACCESS_TOKEN: 'token-700',
            WHATSAPP_PHONE_NUMBER_ID: '700',
            WHATSAPP_APP_SECRET: META_APP_SECRET,
            WHATSAPP_VERIFY_TOKEN: 'verify-me',
          },
        }),
      );
      expect((await fromMeta(envApp, SHARED, toOther)).status).toBe(200);

      // Hand-written bindings, even a platform-routed adapter with a key.
      const adapter = whatsapp({
        accessToken: 'token-100',
        phoneNumberId: '100',
        platformSecret: PROJECT_SECRET,
        expectedPhoneNumberId: '100',
      });
      const staticApp = new Elysia().use(
        timbalChannels({
          timbal: silent.timbal,
          bindings: [{ adapter, workforce: 'joi', key: '100' }],
        }),
      );
      expect((await forward(staticApp, SHARED, toOther)).status).toBe(200);
      await settle();

      expect(silent.invocations).toEqual([]);
      expect(sends).toEqual([]);
    });

    test('Telegram and Slack deliveries are not read for WhatsApp numbers', async () => {
      const silent = makeTimbal(() => []);
      const { app } = mount(
        [
          {
            provider: 'telegram',
            workforce: 'joi',
            credentials: { token: '1:abc', secret_token: 'shh' },
          },
          {
            provider: 'slack',
            workforce: 'joi',
            credentials: { bot_token: 'xoxb-1', signing_secret: 'slack-secret' },
          },
        ],
        { timbal: silent.timbal },
      );
      // WhatsApp-shaped fields naming a number nobody holds.
      const whatsappFields = rawEnvelope(rawChange('999', {}));

      const telegramRes = await app.handle(
        new Request('http://localhost/channels/joi/telegram', {
          method: 'POST',
          headers: { 'x-telegram-bot-api-secret-token': 'shh' },
          body: JSON.stringify({
            ...whatsappFields,
            update_id: 10,
            message: {
              message_id: 1,
              chat: { id: 42 },
              from: { id: 7, first_name: 'Dani' },
              text: 'from telegram',
            },
          }),
        }),
      );
      expect(telegramRes.status).toBe(200);

      const slackBody = JSON.stringify({
        ...whatsappFields,
        type: 'event_callback',
        event_id: 'Ev1',
        event: {
          type: 'message',
          channel: 'D1',
          channel_type: 'im',
          user: 'U1',
          text: 'from slack',
          ts: '1700000000.000100',
        },
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const slackSignature = createHmac('sha256', 'slack-secret')
        .update(`v0:${ts}:${slackBody}`)
        .digest('hex');
      const slackRes = await app.handle(
        new Request('http://localhost/channels/joi/slack', {
          method: 'POST',
          headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': `v0=${slackSignature}` },
          body: slackBody,
        }),
      );
      expect(slackRes.status).toBe(200);
      await settle();

      expect(silent.invocations.map((i) => i.input.prompt).sort()).toEqual([
        'from slack',
        'from telegram',
      ]);
    });
  });
});
