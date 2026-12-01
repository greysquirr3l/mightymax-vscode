/**
 * T07 — ChatProvider tests.
 *
 * Unit-level tests for the `LanguageModelChatProvider` glue:
 *   - `provideLanguageModelChatInformation` with `silent: true` returns
 *     `[]` when no API key is present and never asks the user for one.
 *     A `silent: false` call returns whatever the catalog adapter
 *     produced.
 *   - `provideLanguageModelChatResponse` drives the message + tool
 *     mapping, calls the `MiniMaxClient`, and reports each mapped
 *     response part (text, tool call, usage) through `progress.report`.
 *   - A follow-up call carrying a tool-result message maps back to
 *     a `role: 'tool'` MiniMax wire message with the matching call
 *     id so the agent loop can continue across rounds.
 *   - `provideTokenCount` returns a positive integer for both `string`
 *     and `LanguageModelChatRequestMessage` inputs and the
 *     family-aware heuristic produces a different number for M3
 *     (Anthropic-flavored) than for M2.5 (OpenAI-flavored).
 *   - `toolMode` on the per-request options maps to `tool_choice` on
 *     the wire request.
 *   - M3 is routed through the Anthropic dialect by default; the
 *     other M-series go through OpenAI.
 *
 * The chat-provider imports `vscode` directly (it's the host-side
 * adapter glue). This file (like `stream-pump.test.ts`) is not run by
 * the `unit` @vscode/test-cli profile — see the comment on that
 * profile in `.vscode-test.mjs` for why. It runs instead via
 * `npm run test:unit`, which invokes
 * `scripts/run-vscode-stub-tests.cjs`: a hand-rolled `vscode`
 * namespace stub (`scripts/vscode-stub.cjs`) injected via a
 * `Module._resolveFilename` hook, requiring this compiled test file
 * directly under plain Node — no VS Code host needed for these
 * host-glue-but-otherwise-pure tests.
 */

import { deepStrictEqual, match, ok, rejects, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

import * as vscode from 'vscode';

import {
  ChatProvider,
  toLanguageModelChatInformation,
  vscodeToDomainMessage,
} from './chat-provider.js';
import {
  MiniMaxClientError,
  type MiniMaxClient,
  type MiniMaxCompletionRequest,
  type MiniMaxStreamEvent,
} from '../ports/minimax-client.js';
import type { Logger } from '../ports/logger.js';
import type { ModelCatalog, ModelInfo } from '../ports/model-catalog.js';
import type { SecretStore } from '../ports/secret-store.js';
import { makeTestKeyProvider } from '../test-helpers/key-provider-test-double.js';

// ─────────────────────────────────────────────────────────────────────────────
// Test fixtures
// ─────────────────────────────────────────────────────────────────────────────

// (Helpers previously used for stubbing `vscode.workspace` were
// removed: the chat-provider now accepts a `configReader` callback
// in its constructor, so the auto-rotation tests inject the
// setting directly rather than monkey-patching the host.)

const API_KEY = 'sk-test-mighty-max-1234567890';

function makeRecordingLogger(): Logger & {
  readonly calls: ReadonlyArray<{
    level: 'debug' | 'info' | 'warn' | 'error';
    message: string;
    context?: Record<string, unknown>;
    error?: unknown;
  }>;
} {
  const calls: Array<{
    level: 'debug' | 'info' | 'warn' | 'error';
    message: string;
    context?: Record<string, unknown>;
    error?: unknown;
  }> = [];
  const rec: Logger & { calls: typeof calls } = {
    debug: (message, context) => {
      calls.push({ level: 'debug', message, ...(context !== undefined ? { context } : {}) });
    },
    info: (message, context) => {
      calls.push({ level: 'info', message, ...(context !== undefined ? { context } : {}) });
    },
    warn: (message, context) => {
      calls.push({ level: 'warn', message, ...(context !== undefined ? { context } : {}) });
    },
    error: (message, error, context) => {
      const entry: (typeof calls)[number] = { level: 'error', message };
      if (error !== undefined) entry.error = error;
      if (context !== undefined) entry.context = context;
      calls.push(entry);
    },
    calls,
  };
  return rec;
}

function makeSecretStore(initial?: { has: boolean; value?: string }): SecretStore {
  // Per-name storage so multiple keys (apiKey, apiKey2, apiKey3)
  // can coexist in the same fake. The original single-value shape
  // worked when only one key existed in the system; the multi-key
  // T25 feature needs per-name entries. Backwards compat: when the
  // caller passes `initial.has: true, initial.value: '...'`, the
  // helper seeds the legacy 'apiKey' slot with that value, so
  // pre-T25 tests behave identically.
  const data = new Map<string, string>();
  if (initial?.has && initial.value !== undefined) {
    data.set('mightyMax.apiKey', initial.value);
  }
  return {
    getSecret: async (name) => data.get(`mightyMax.${name}`),
    storeSecret: async (name, value) => {
      data.set(`mightyMax.${name}`, value);
    },
    deleteSecret: async (name) => {
      data.delete(`mightyMax.${name}`);
    },
    hasSecret: async (name) => data.has(`mightyMax.${name}`),
  };
}

/**
 * Build a `KeyProvider` test double backed by a single stored key.
 * Preserves the legacy `makeSecretStore({has, value})` shape so
 * call-site changes are minimal — every test that previously did
 * `makeSecretStore({...})` can now do `makeProvider({...})`.
 */
function makeProvider(initial?: { has: boolean; value?: string }) {
  const secretStore = makeSecretStore(initial);
  const kp = makeTestKeyProvider(secretStore, { activeSlot: 1 });
  if (initial?.has && initial.value !== undefined) {
    void kp.setKey(1, initial.value);
  }
  return kp;
}

function makeCatalog(entries: ReadonlyArray<ModelInfo>): ModelCatalog {
  const emitter = new vscode.EventEmitter<void>();
  return {
    listModels: async () => entries,
    getModel: async (id) => entries.find((e) => e.id === id),
    onDidChange: emitter.event,
  };
}

const M3: ModelInfo = {
  id: 'MiniMax-M3',
  displayName: 'M3',
  vendor: 'minimax',
  family: 'minimax',
  maxInputTokens: 1_048_576,
  maxOutputTokens: 16_384,
  capabilities: { toolCalling: true, imageInput: true, thinking: true, videoInput: true },
  thinkingStyle: 'anthropic',
  detail: '1M ctx, 16K out',
};

const M2_5: ModelInfo = {
  id: 'MiniMax-M2.5',
  displayName: 'M2.5',
  vendor: 'minimax',
  family: 'minimax',
  maxInputTokens: 200_000,
  maxOutputTokens: 8_192,
  capabilities: { toolCalling: true, imageInput: false, thinking: true, videoInput: false },
  thinkingStyle: 'openai',
  detail: '200K ctx, 8K out',
};

/**
 * The deprecated alias for the GA `MiniMax-M3.1-Flash`. It carries a
 * `wireId` so a session pinned to the preview id still sends the
 * model MiniMax currently serves.
 */
const M3_1_FLASH_PREVIEW: ModelInfo = {
  id: 'MiniMax-M3.1-Flash-Preview',
  displayName: 'M3.1 Flash Preview',
  vendor: 'minimax',
  family: 'minimax',
  maxInputTokens: 1_000_000,
  maxOutputTokens: 128_000,
  capabilities: { toolCalling: 128, imageInput: true, thinking: true, videoInput: true },
  thinkingStyle: 'anthropic',
  detail: '1M ctx, 128K out',
  wireId: 'MiniMax-M3.1-Flash',
  deprecated: true,
};

interface RecordedCall {
  request: MiniMaxCompletionRequest;
  apiKey: string;
}

/** Fake MiniMaxClient that captures the request + replays scripted events. */
function makeFakeClient(
  events: ReadonlyArray<ReadonlyArray<MiniMaxStreamEvent>>,
): MiniMaxClient & { readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  let attempt = 0;
  return {
    calls,
    streamCompletion: (request, apiKey, _signal, _logger) => {
      calls.push({ request, apiKey });
      const index = Math.min(attempt, events.length - 1);
      const batch = events[index] ?? events[0] ?? [];
      attempt += 1;
      // Replay the scripted events asynchronously so callers can
      // `for await` over the returned iterable.
      return (async function* () {
        for (const ev of batch) {
          yield ev;
        }
      })();
    },
  };
}

function makeModelInfo(id: string): vscode.LanguageModelChatInformation {
  const entry = id === 'MiniMax-M3' ? M3 : M2_5;
  return toLanguageModelChatInformation(entry);
}

interface ProgressCapture {
  readonly progress: vscode.Progress<vscode.LanguageModelResponsePart>;
  readonly parts: vscode.LanguageModelResponsePart[];
}

function makeProgress(): ProgressCapture {
  const parts: vscode.LanguageModelResponsePart[] = [];
  return {
    parts,
    progress: {
      report: (part: vscode.LanguageModelResponsePart) => {
        parts.push(part);
      },
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// provideLanguageModelChatInformation
// ─────────────────────────────────────────────────────────────────────────────

describe('ChatProvider.provideLanguageModelChatInformation', () => {
  it('returns the mapped catalog entries (silent=false)', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3, M2_5]);
    const provider = new ChatProvider(logger, makeProvider(), makeFakeClient([]), catalog);
    const result = await provider.provideLanguageModelChatInformation(
      { silent: false },
      new vscode.CancellationTokenSource().token,
    );
    strictEqual(result.length, 2);
    strictEqual(result[0]?.id, 'MiniMax-M3');
    strictEqual(result[1]?.id, 'MiniMax-M2.5');
    ok(result[0]?.capabilities.toolCalling === true, 'M3 must advertise toolCalling=true');
  });

  it('forwards a numeric tool cap to the host as a number', () => {
    // Regression: the publish site collapsed `toolCalling` to
    // `? true : false`, so a per-request cap never reached the Agent
    // Host even though the model picker advertised it.
    const capped: ModelInfo = {
      ...M3,
      capabilities: { ...M3.capabilities, toolCalling: 128 },
      detail: '1M ctx, 16K out, tools (<=128)',
    };
    const info = toLanguageModelChatInformation(capped);
    strictEqual(info.capabilities.toolCalling, 128);
  });

  it('forwards toolCalling=false for a model that cannot call tools', () => {
    const noTools: ModelInfo = {
      ...M3,
      capabilities: { ...M3.capabilities, toolCalling: false },
    };
    strictEqual(toLanguageModelChatInformation(noTools).capabilities.toolCalling, false);
  });

  it('forwards boolean toolCalling unchanged', () => {
    strictEqual(toLanguageModelChatInformation(M3).capabilities.toolCalling, true);
    strictEqual(toLanguageModelChatInformation(M2_5).capabilities.toolCalling, true);
  });

  it('publishes the catalog caps as numbers end to end', async () => {
    const capped: ModelInfo = {
      ...M3,
      capabilities: { ...M3.capabilities, toolCalling: 60 },
    };
    const provider = new ChatProvider(
      makeRecordingLogger(),
      makeProvider(),
      makeFakeClient([]),
      makeCatalog([capped]),
    );
    const result = await provider.provideLanguageModelChatInformation(
      { silent: false },
      new vscode.CancellationTokenSource().token,
    );
    strictEqual(result[0]?.capabilities.toolCalling, 60);
  });

  it('returns [] with silent=true when no API key is stored (no prompt)', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const provider = new ChatProvider(logger, makeProvider(), makeFakeClient([]), catalog);
    const result = await provider.provideLanguageModelChatInformation(
      { silent: true },
      new vscode.CancellationTokenSource().token,
    );
    deepStrictEqual(result, []);
  });

  it('returns the catalog with silent=true when an API key IS stored', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3, M2_5]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      makeFakeClient([]),
      catalog,
    );
    const result = await provider.provideLanguageModelChatInformation(
      { silent: true },
      new vscode.CancellationTokenSource().token,
    );
    strictEqual(result.length, 2);
  });

  it('returns [] when the cancellation token is already cancelled', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const provider = new ChatProvider(logger, makeProvider(), makeFakeClient([]), catalog);
    const source = new vscode.CancellationTokenSource();
    source.cancel();
    const result = await provider.provideLanguageModelChatInformation(
      { silent: false },
      source.token,
    );
    deepStrictEqual(result, []);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// provideLanguageModelChatResponse
// ─────────────────────────────────────────────────────────────────────────────

describe('ChatProvider — deprecated model warning', () => {
  const DEPRECATED_M2_7: ModelInfo = {
    id: 'MiniMax-M2.7',
    displayName: 'M2.7',
    vendor: 'minimax',
    family: 'minimax',
    maxInputTokens: 196_608,
    maxOutputTokens: 8_192,
    capabilities: {
      toolCalling: 60,
      imageInput: true,
      thinking: true,
      videoInput: false,
    },
    thinkingStyle: 'openai',
    detail: '200K ctx, 8K out',
    deprecated: true,
  };

  const runOnce = async (entry: ModelInfo): Promise<ReturnType<typeof makeRecordingLogger>> => {
    const logger = makeRecordingLogger();
    const client = makeFakeClient([[{ textDelta: 'ok' }, { finishReason: 'stop' }]]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      client,
      makeCatalog([entry]),
    );
    const { progress } = makeProgress();
    await provider.provideLanguageModelChatResponse(
      toLanguageModelChatInformation(entry),
      [new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi')],
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );
    return logger;
  };

  it('warns and names the setting when a request runs on a deprecated model', async () => {
    const logger = await runOnce(DEPRECATED_M2_7);
    const warning = logger.calls.find(
      (c) => c.level === 'warn' && c.message.includes('deprecated model'),
    );
    ok(warning, 'expected a deprecation warning');
    match(warning?.message ?? '', /mightyMax\.showDeprecatedModels/);
    strictEqual(warning?.context?.model, 'MiniMax-M2.7');
  });

  it('stays silent for a current model', async () => {
    const logger = await runOnce(M3);
    const warning = logger.calls.find((c) => c.message.includes('deprecated model'));
    strictEqual(warning, undefined);
  });
});

describe('ChatProvider — wire model id', () => {
  const runOnce = async (
    entry: ModelInfo,
  ): Promise<MiniMaxCompletionRequest> => {
    const client = makeFakeClient([[{ textDelta: 'ok' }, { finishReason: 'stop' }]]);
    const provider = new ChatProvider(
      makeRecordingLogger(),
      makeProvider({ has: true, value: API_KEY }),
      client,
      makeCatalog([entry]),
    );
    const { progress } = makeProgress();
    await provider.provideLanguageModelChatResponse(
      toLanguageModelChatInformation(entry),
      [new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi')],
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );
    const sent = client.calls[0]?.request;
    ok(sent, 'expected the provider to send a request');
    return sent;
  };

  it('sends the model id for a normal entry', async () => {
    const sent = await runOnce(M3);
    strictEqual(sent.model, 'MiniMax-M3');
  });

  it('sends the GA id for the deprecated M3.1 Flash preview alias', async () => {
    // The preview id is no longer in MiniMax's docs, so a session
    // pinned to it must still send a model MiniMax currently serves.
    const sent = await runOnce(M3_1_FLASH_PREVIEW);
    strictEqual(sent.model, 'MiniMax-M3.1-Flash');
  });
});

describe('ChatProvider.provideLanguageModelChatResponse', () => {
  it('reports text → tool call → usage in order via progress.report', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const client = makeFakeClient([
      [
        { textDelta: 'Hello, ' },
        { textDelta: 'world!' },
        {
          toolCallDelta: { index: 0, id: 'call_1', name: 'read_file' },
        },
        {
          toolCallDelta: { index: 0, argumentsDelta: '{"path":"/etc/hosts"}' },
        },
        { usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } },
        { finishReason: 'tool_calls' },
      ],
    ]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      client,
      catalog,
    );
    const { parts, progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(
        vscode.LanguageModelChatMessageRole.User,
        'Read the hosts file',
      ),
    ];
    const tools: vscode.LanguageModelChatTool[] = [
      {
        name: 'read_file',
        description: 'Reads a file from disk.',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    ];

    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      messages,
      { tools, toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );

    // T19: usage is no longer emitted as a visible chat text part.
    // T26: usage IS emitted as a `LanguageModelDataPart` with the
    // `'usage'` MIME type so any consumer of the response stream
    // (future host decoders, third-party agent loops, etc.) can
    // see the token counts. So we expect 4 parts here:
    // 2 text parts ('Hello, ' + 'world!'), 1 tool-call part,
    // and 1 usage data part.
    strictEqual(parts.length, 4);

    const textParts = parts.filter(
      (p): p is vscode.LanguageModelTextPart => p instanceof vscode.LanguageModelTextPart,
    );
    strictEqual(textParts.length, 2);
    strictEqual(textParts[0]?.value, 'Hello, ');
    strictEqual(textParts[1]?.value, 'world!');
    // Belt-and-braces: the T19 fix deleted the
    // `__minimax_usage__:` text emission — no string starting with
    // that prefix may appear in the visible-text lane.
    for (const tp of textParts) {
      ok(!tp.value.includes('__minimax_usage__'), `usage leaked into visible text: ${tp.value}`);
    }

    const toolCallPart = parts.find((p) => p instanceof vscode.LanguageModelToolCallPart);
    ok(toolCallPart, 'expected a tool-call part to be reported');
    if (toolCallPart instanceof vscode.LanguageModelToolCallPart) {
      strictEqual(toolCallPart.callId, 'call_1');
      strictEqual(toolCallPart.name, 'read_file');
      deepStrictEqual(toolCallPart.input, { path: '/etc/hosts' });
    }

    // The client was called with the right request shape.
    strictEqual(client.calls.length, 1);
    const sent = client.calls[0]?.request;
    ok(sent, 'request should be captured');
    if (!sent) return;
    strictEqual(sent.model, 'MiniMax-M3');
    strictEqual(sent.dialect, 'anthropic');
    strictEqual(sent.messages.length, 1);
    strictEqual(sent.messages[0]?.role, 'user');
    strictEqual(sent.messages[0]?.content, 'Read the hosts file');
    strictEqual(sent.tools?.length, 1);
    strictEqual(sent.tools?.[0]?.function.name, 'read_file');
    strictEqual(client.calls[0]?.apiKey, API_KEY);

    // Per-model sampling parameters (opencode defaults): the M-series
    // is tuned at temp=1.0, topP=0.95, topK=20.
    strictEqual(sent.temperature, 1.0);
    strictEqual(sent.topP, 0.95);
    strictEqual(sent.topK, 20);
    // Output tokens are bounded by the catalog entry's budget.
    strictEqual(sent.maxTokens, 16_384);
    // M3 native thinking is opted in with `adaptive` (opencode
    // transform.ts:680-688, 1147-1150). M3's Anthropic interface
    // defaults thinking off; the chat-provider must opt in.
    // `adaptive` lets the model decide its own per-request budget
    // instead of locking it at a fraction of max_tokens.
    ok(sent.thinking, 'expected thinking to be set for M3 on anthropic dialect');
    if (sent.thinking) {
      strictEqual(sent.thinking.type, 'adaptive');
      strictEqual(
        sent.thinking.budgetTokens,
        undefined,
        'adaptive thinking must not carry an explicit budgetTokens',
      );
    }
    // Default M3 system prompt is sent on every M3 request.
    ok(sent.systemPrompt, 'expected a default system prompt on M3 requests');
    if (sent.systemPrompt) {
      ok(
        sent.systemPrompt.includes('coding assistant'),
        `expected the default preamble, got: ${sent.systemPrompt}`,
      );
    }
    // Cache markers: the last message in the (single-message) user
    // history gets a cache_control stamp on the wire.
    deepStrictEqual(sent.cacheMarkers, [1]);
  });

  it('maps a follow-up tool-result message into a role:tool wire message with the call id', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const client = makeFakeClient([[{ textDelta: 'Done.' }]]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      client,
      catalog,
    );
    const { progress } = makeProgress();

    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(
        vscode.LanguageModelChatMessageRole.User,
        'Read the hosts file',
      ),
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, [
        new vscode.LanguageModelToolCallPart('call_1', 'read_file', { path: '/etc/hosts' }),
      ]),
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [
        new vscode.LanguageModelToolResultPart('call_1', [
          new vscode.LanguageModelTextPart('127.0.0.1 localhost'),
        ]),
      ]),
    ];

    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      messages,
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );

    strictEqual(client.calls.length, 1);
    const sent = client.calls[0]?.request;
    ok(sent);
    if (!sent) return;

    // The wire history is: user, assistant (tool call), tool (result).
    strictEqual(sent.messages.length, 3);
    strictEqual(sent.messages[0]?.role, 'user');
    strictEqual(sent.messages[1]?.role, 'assistant');
    strictEqual(sent.messages[2]?.role, 'tool');
    const toolWire = sent.messages[2];
    strictEqual(toolWire?.toolCallId, 'call_1');
    strictEqual(toolWire?.content, '127.0.0.1 localhost');
  });

  it('routes M3 through the Anthropic dialect and M2.5 through OpenAI (T17)', async () => {
    // T17 corrected the divergent 0.1.x behavior: M3 (Anthropic-style
    // thinking blocks) routes through the Anthropic dialect; M2.x
    // and M1 (OpenAI-style reasoning_content, no native thinking)
    // route through the OpenAI-compatible endpoint. This test was
    // previously titled `routes all models through Anthropic`.
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3, M2_5]);
    const client = makeFakeClient([[{ textDelta: 'ok' }], [{ textDelta: 'ok' }]]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      client,
      catalog,
    );
    const { progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi'),
    ];

    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      messages,
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );
    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M2.5'),
      messages,
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );

    strictEqual(client.calls[0]?.request.dialect, 'anthropic');
    strictEqual(client.calls[1]?.request.dialect, 'openai');
  });

  it('maps toolMode=Required to tool_choice=required on the wire', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M2_5]);
    const client = makeFakeClient([[{ textDelta: 'ok' }]]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      client,
      catalog,
    );
    const { progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi'),
    ];

    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M2.5'),
      messages,
      {
        tools: [
          { name: 'a', description: 'A', inputSchema: {} },
          { name: 'b', description: 'B', inputSchema: {} },
        ],
        toolMode: vscode.LanguageModelChatToolMode.Required,
      },
      progress,
      new vscode.CancellationTokenSource().token,
    );

    const sent = client.calls[0]?.request;
    ok(sent, 'request should be captured');
    if (!sent) return;
    strictEqual(sent.toolChoice, 'required');
    // M2.x is NOT in the M3 thinking opt-in list — the
    // chat-provider must NOT enable native thinking for it.
    strictEqual(sent.thinking, undefined);
    // M2.x still gets the per-model sampler (temp=1.0, topP=0.95,
    // topK=40 for the M2.5 variant family per opencode defaults).
    strictEqual(sent.temperature, 1.0);
    strictEqual(sent.topP, 0.95);
    strictEqual(sent.topK, 40);
  });

  it('throws a typed error if the API key is missing on a non-silent request', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const client = makeFakeClient([[{ textDelta: 'ok' }]]);
    const provider = new ChatProvider(logger, makeProvider(), client, catalog);
    const { progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi'),
    ];

    let caughtError: Error | undefined;
    try {
      await provider.provideLanguageModelChatResponse(
        makeModelInfo('MiniMax-M3'),
        messages,
        { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
        progress,
        new vscode.CancellationTokenSource().token,
      );
    } catch (err) {
      caughtError = err as Error;
    }
    ok(caughtError !== undefined, 'expected an error to surface');
    // Should not be a MiniMaxClientError — this is a credential
    // failure on the chat-provider side, not a transport error.
    ok(!(caughtError instanceof MiniMaxClientError), 'should not surface as a transport error');
    ok(
      caughtError?.message.includes('not configured') &&
        caughtError?.message.includes('Mighty Max: Manage'),
      `expected an actionable "no key configured" message; got: ${caughtError?.message}`,
    );
    strictEqual(client.calls.length, 0, 'transport should not be called without a key');
  });

  it('throws a distinct cooldown message when keys exist but every slot is in cooldown', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const client = makeFakeClient([[{ textDelta: 'ok' }]]);
    const secretStore = makeSecretStore({ has: false });
    const kp = makeTestKeyProvider(secretStore, { activeSlot: 1 });
    await kp.setKey(1, 'sk-key-1');
    await kp.setKey(2, 'sk-key-2');
    // Put every stored slot in cooldown.
    kp.markFailed(1, 'auth');
    kp.markFailed(2, 'auth');

    // Sanity: pickKey really does return undefined in this state.
    const precheck = await kp.pickKey();
    strictEqual(
      precheck,
      undefined,
      `precheck: pickKey should return undefined when every slot is in cooldown; got ${JSON.stringify(precheck)}`,
    );

    const provider = new ChatProvider(logger, kp, client, catalog);
    const { progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi'),
    ];

    let caughtError: Error | undefined;
    try {
      await provider.provideLanguageModelChatResponse(
        makeModelInfo('MiniMax-M3'),
        messages,
        { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
        progress,
        new vscode.CancellationTokenSource().token,
      );
    } catch (err) {
      caughtError = err as Error;
    }
    ok(
      caughtError !== undefined,
      `expected an error to surface; got: ${JSON.stringify(caughtError)}`,
    );
    ok(
      caughtError?.message.includes('in cooldown'),
      `expected a cooldown-specific message; got: ${caughtError?.message}`,
    );
    ok(
      caughtError?.message.includes('Manage'),
      `expected the message to point at the manage command; got: ${caughtError?.message}`,
    );
    ok(
      caughtError?.message.includes('Active slot'),
      `expected the message to mention the active-slot picker; got: ${caughtError?.message}`,
    );
    strictEqual(client.calls.length, 0, 'transport should not be called when no slot is pickable');
  });

  it('surfaces transport errors as user-visible chat errors without crashing the host', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);

    // Create a client that throws a MiniMaxClientError (simulating a transport failure)
    const errorClient: MiniMaxClient = {
      streamCompletion(_request, _apiKey, _signal, _logger): AsyncIterable<MiniMaxStreamEvent> {
        const error = new MiniMaxClientError('rate-limit', 'Rate limit exceeded', {
          status: 429,
          retriable: true,
        });
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                throw error;
              },
            };
          },
        };
      },
    };

    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      errorClient,
      catalog,
    );
    const { progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi'),
    ];

    let threw = false;
    let caughtError: unknown;
    try {
      await provider.provideLanguageModelChatResponse(
        makeModelInfo('MiniMax-M3'),
        messages,
        { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
        progress,
        new vscode.CancellationTokenSource().token,
      );
    } catch (err) {
      threw = true;
      caughtError = err;
    }

    ok(threw, 'expected transport error to be caught and re-thrown');
    ok(caughtError instanceof Error, 'expected a plain Error (not MiniMaxClientError)');
    ok(!(caughtError instanceof MiniMaxClientError), 'transport error should be wrapped');
    if (caughtError instanceof Error) {
      ok(caughtError.message.includes('rate-limit'), 'error message should include the kind');
    }

    // Verify the error was logged
    const errorLogs = logger.calls.filter((c) => c.level === 'error');
    ok(errorLogs.length > 0, 'transport error should be logged');
  });

  // ───────────────────────────────────────────────────────────────────────────
  // T25 — auto-rotation toggle (mightyMax.enableAutoKeyRotation)
  // ───────────────────────────────────────────────────────────────────────────

  it('falls back to the next stored key on auth failure when auto-rotation is enabled (default)', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);

    // First call (with key 1) throws an auth error; second call (with
    // key 2) succeeds. The provider must rotate transparently.
    let attempt = 0;
    let secondAttemptApiKey: string | undefined;
    const rotatingClient: MiniMaxClient = {
      streamCompletion(_request, apiKey, _signal, _logger): AsyncIterable<MiniMaxStreamEvent> {
        attempt += 1;
        if (attempt === 1) {
          throw new MiniMaxClientError('auth', 'invalid api key', {
            status: 401,
            retriable: false,
          });
        }
        if (attempt === 2) {
          // Sanity: the second attempt used a DIFFERENT key.
          secondAttemptApiKey = apiKey;
          return (async function* () {
            yield { textDelta: 'second-slot-worked' };
            yield { stopReason: 'stop' } as MiniMaxStreamEvent;
          })();
        }
        throw new Error(`unexpected attempt ${attempt}`);
      },
    };

    // Multi-key provider: slot 1 has key-1, slot 2 has key-2.
    const secretStore = makeSecretStore({ has: false });
    const kp = makeTestKeyProvider(secretStore, { activeSlot: 1 });
    await kp.setKey(1, 'sk-first-key');
    await kp.setKey(2, 'sk-second-key');

    const provider = new ChatProvider(logger, kp, rotatingClient, catalog);
    const { progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi'),
    ];

    // Default test harness has no `mightyMax.enableAutoKeyRotation`
    // value — the helper defaults to true (auto-rotation on). We
    // don't need to stub anything here.
    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      messages,
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );

    strictEqual(attempt, 2, 'should have made exactly two attempts');
    strictEqual(
      secondAttemptApiKey,
      'sk-second-key',
      'second attempt must use the next healthy slot, not the same slot',
    );
    const warnLogs = logger.calls.filter((c) => c.level === 'warn');
    ok(
      warnLogs.some((c) => c.message.includes('falling back')),
      'expected a warn log about the auth failure + fallback',
    );
  });

  it('surfaces an auth error directly when auto-rotation is disabled (toggle off)', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);

    let attempt = 0;
    const failingClient: MiniMaxClient = {
      streamCompletion(_request, _apiKey, _signal, _logger): AsyncIterable<MiniMaxStreamEvent> {
        attempt += 1;
        throw new MiniMaxClientError('auth', 'invalid api key', { status: 401, retriable: false });
      },
    };

    const secretStore = makeSecretStore({ has: false });
    const kp = makeTestKeyProvider(secretStore, { activeSlot: 1 });
    await kp.setKey(1, 'sk-key-1');
    await kp.setKey(2, 'sk-key-2');

    const provider = new ChatProvider(logger, kp, failingClient, catalog, (key) =>
      key === 'enableAutoKeyRotation' ? false : undefined,
    );
    const { progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi'),
    ];

    let caughtError: Error | undefined;
    try {
      await provider.provideLanguageModelChatResponse(
        makeModelInfo('MiniMax-M3'),
        messages,
        { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
        progress,
        new vscode.CancellationTokenSource().token,
      );
    } catch (err) {
      caughtError = err as Error;
    }

    strictEqual(attempt, 1, 'should have made exactly ONE attempt (no fallback)');
    ok(caughtError !== undefined, 'expected an auth error to surface');
    ok(
      caughtError?.message.includes('Auto-rotation is disabled'),
      `expected user-facing message about disabled rotation; got: ${caughtError?.message}`,
    );
    ok(
      caughtError?.message.includes('Manage'),
      `expected message to point at the manage command; got: ${caughtError?.message}`,
    );

    const failedSlots = Object.entries(kp.__state.failures).filter(([, v]) => v !== undefined);
    strictEqual(
      failedSlots.length,
      0,
      'no slot should have been markFailed under disabled rotation',
    );
  });

  it('does NOT call markFailed even when auth fails under disabled rotation', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const failingClient: MiniMaxClient = {
      streamCompletion() {
        throw new MiniMaxClientError('auth', 'rejected', { status: 401, retriable: false });
      },
    };

    const secretStore = makeSecretStore({ has: false });
    const kp = makeTestKeyProvider(secretStore, { activeSlot: 1 });
    await kp.setKey(1, 'sk-key-1');

    const provider = new ChatProvider(logger, kp, failingClient, catalog, (key) =>
      key === 'enableAutoKeyRotation' ? false : undefined,
    );
    try {
      await provider.provideLanguageModelChatResponse(
        makeModelInfo('MiniMax-M3'),
        [new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi')],
        { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
        { report: () => undefined },
        new vscode.CancellationTokenSource().token,
      );
    } catch {
      // expected
    }
    strictEqual(
      kp.__state.failures[1],
      undefined,
      'slot 1 must NOT have a recorded failure under disabled rotation',
    );
  });

  // ───────────────────────────────────────────────────────────────────────────
  // T27 — rotation wiring fidelity: markFailed for non-auth failure kinds
  // (rate-limit, network, http, other) and sticky fallback via setActiveSlot.
  // ───────────────────────────────────────────────────────────────────────────

  it('falls back to the next stored key on rate-limit when auto-rotation is enabled', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);

    let attempt = 0;
    let secondAttemptApiKey: string | undefined;
    const rateLimitedClient: MiniMaxClient = {
      streamCompletion(_request, apiKey, _signal, _logger): AsyncIterable<MiniMaxStreamEvent> {
        attempt += 1;
        if (attempt === 1) {
          throw new MiniMaxClientError('rate-limit', '429 too many requests', {
            status: 429,
            retriable: true,
          });
        }
        if (attempt === 2) {
          secondAttemptApiKey = apiKey;
          return (async function* () {
            yield { textDelta: 'recovered-on-slot-2' };
            yield { stopReason: 'stop' } as MiniMaxStreamEvent;
          })();
        }
        throw new Error(`unexpected attempt ${attempt}`);
      },
    };

    const secretStore = makeSecretStore({ has: false });
    const kp = makeTestKeyProvider(secretStore, { activeSlot: 1 });
    await kp.setKey(1, 'sk-first-key');
    await kp.setKey(2, 'sk-second-key');

    const provider = new ChatProvider(logger, kp, rateLimitedClient, catalog);
    const { progress } = makeProgress();
    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      [new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi')],
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );

    strictEqual(attempt, 2, 'rate-limit must trigger fallback, not surface');
    strictEqual(
      secondAttemptApiKey,
      'sk-second-key',
      'second attempt must use slot 2, not the rate-limited slot 1',
    );
    strictEqual(
      kp.__state.failures[1],
      'rate-limit',
      'slot 1 must be marked failed with the rate-limit kind (not auth, not undefined)',
    );
  });

  it('falls back to the next stored key on network error when auto-rotation is enabled', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);

    let attempt = 0;
    let secondAttemptApiKey: string | undefined;
    const networkDownClient: MiniMaxClient = {
      streamCompletion(_request, apiKey, _signal, _logger): AsyncIterable<MiniMaxStreamEvent> {
        attempt += 1;
        if (attempt === 1) {
          throw new MiniMaxClientError('network', 'fetch failed (ENOTFOUND)', {
            retriable: true,
          });
        }
        if (attempt === 2) {
          secondAttemptApiKey = apiKey;
          return (async function* () {
            yield { textDelta: 'recovered-on-slot-2' };
            yield { stopReason: 'stop' } as MiniMaxStreamEvent;
          })();
        }
        throw new Error(`unexpected attempt ${attempt}`);
      },
    };

    const secretStore = makeSecretStore({ has: false });
    const kp = makeTestKeyProvider(secretStore, { activeSlot: 1 });
    await kp.setKey(1, 'sk-first-key');
    await kp.setKey(2, 'sk-second-key');

    const provider = new ChatProvider(logger, kp, networkDownClient, catalog);
    const { progress } = makeProgress();
    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      [new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi')],
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );

    strictEqual(attempt, 2, 'network error must trigger fallback, not surface');
    strictEqual(
      secondAttemptApiKey,
      'sk-second-key',
      'second attempt must use slot 2, not the network-failed slot 1',
    );
    strictEqual(
      kp.__state.failures[1],
      'network',
      'slot 1 must be marked failed with the network kind',
    );
  });

  it('promotes the fallback winner to active slot after a successful auth fallback (sticky rotation)', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);

    let attempt = 0;
    const authThenOkClient: MiniMaxClient = {
      streamCompletion(_request, _apiKey, _signal, _logger): AsyncIterable<MiniMaxStreamEvent> {
        attempt += 1;
        if (attempt === 1) {
          throw new MiniMaxClientError('auth', 'invalid api key', {
            status: 401,
            retriable: false,
          });
        }
        return (async function* () {
          yield { textDelta: 'slot 2 worked' };
          yield { stopReason: 'stop' } as MiniMaxStreamEvent;
        })();
      },
    };

    const secretStore = makeSecretStore({ has: false });
    const kp = makeTestKeyProvider(secretStore, { activeSlot: 1 });
    await kp.setKey(1, 'sk-first-key');
    await kp.setKey(2, 'sk-second-key');

    const provider = new ChatProvider(logger, kp, authThenOkClient, catalog);
    const { progress } = makeProgress();
    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      [new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi')],
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );

    strictEqual(
      await kp.getActiveSlot(),
      2,
      'after a successful fallback to slot 2, slot 2 must be promoted to active so the next turn hits it',
    );

    const fallbackLog = logger.calls.find(
      (c) => c.level === 'info' && c.message.includes('Key fallback succeeded'),
    );
    ok(fallbackLog, 'expected an info log line about the successful fallback');
    if (fallbackLog && fallbackLog.context) {
      strictEqual(
        fallbackLog.context['newActiveSlot'],
        2,
        'fallback-success log must include newActiveSlot: 2 so operators can see the promotion',
      );
    }
  });

  // ─── T33 — gaps in the T27 rotation-wiring matrix ────────────────────────

  it('does NOT rotate keys on http 5xx — an http error is a request-level failure', async () => {
    // T44: the transport already spent its retry budget on 5xx
    // (see `src/adapters/transport.ts`), so by the time the failure
    // reaches the provider the same payload was refused repeatedly.
    // Rotating to another key would replay the identical doomed
    // request against another account and burn the whole pool.
    //
    // Observed 2026-10-01: a 269k-character history was refused with
    // `unknown error, 510 (1000)` 30 times in a row, and each refusal
    // rotated the key pool — 7 "API key failed (http), falling back"
    // lines for a single logical request. The keys were fine; the
    // payload was too big.
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);

    let attempt = 0;
    const httpDownClient: MiniMaxClient = {
      streamCompletion(_request, _apiKey, _signal, _logger): AsyncIterable<MiniMaxStreamEvent> {
        attempt += 1;
        throw new MiniMaxClientError('http', '502 bad gateway', { status: 502, retriable: true });
      },
    };

    const secretStore = makeSecretStore({ has: false });
    const kp = makeTestKeyProvider(secretStore, { activeSlot: 1 });
    await kp.setKey(1, 'sk-first-key');
    await kp.setKey(2, 'sk-second-key');

    const provider = new ChatProvider(logger, kp, httpDownClient, catalog);
    const { progress } = makeProgress();
    let caught: unknown;
    try {
      await provider.provideLanguageModelChatResponse(
        makeModelInfo('MiniMax-M3'),
        [new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi')],
        { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
        progress,
        new vscode.CancellationTokenSource().token,
      );
    } catch (err) {
      caught = err;
    }

    strictEqual(attempt, 1, 'http 5xx must NOT trigger a key fallback');
    ok(caught instanceof Error, 'the http failure must surface to the user');
    ok(
      caught instanceof Error && caught.message.includes('request-level failure'),
      'the surfaced error must explain that the request — not the key — failed',
    );
    strictEqual(
      kp.__state.failures[1],
      undefined,
      'an http failure must not penalize the key slot',
    );
  });

  it('does NOT promote the fallback winner when auto-rotation is disabled (no sticky fallback under manual control)', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);

    let attempt = 0;
    const failThenRecoverClient: MiniMaxClient = {
      streamCompletion(_request, _apiKey, _signal, _logger): AsyncIterable<MiniMaxStreamEvent> {
        attempt += 1;
        if (attempt === 1) {
          throw new MiniMaxClientError('rate-limit', '429', { status: 429, retriable: true });
        }
        // Second attempt with auto-rotation disabled should never fire —
        // the failure must surface on attempt 1.
        return (async function* () {
          yield { textDelta: 'should-not-be-reached' };
          yield { stopReason: 'stop' } as MiniMaxStreamEvent;
        })();
      },
    };

    const secretStore = makeSecretStore({ has: false });
    const kp = makeTestKeyProvider(secretStore, { activeSlot: 1 });
    await kp.setKey(1, 'sk-key-1');
    await kp.setKey(2, 'sk-key-2');

    const provider = new ChatProvider(logger, kp, failThenRecoverClient, catalog, (key) =>
      key === 'enableAutoKeyRotation' ? false : undefined,
    );
    const { progress } = makeProgress();
    let caughtError: Error | undefined;
    try {
      await provider.provideLanguageModelChatResponse(
        makeModelInfo('MiniMax-M3'),
        [new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi')],
        { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
        progress,
        new vscode.CancellationTokenSource().token,
      );
    } catch (err) {
      caughtError = err as Error;
    }

    strictEqual(attempt, 1, 'should have made exactly ONE attempt under disabled rotation');
    ok(caughtError !== undefined, 'rate-limit error must surface when rotation is off');
    strictEqual(
      await kp.getActiveSlot(),
      1,
      'active slot must remain on slot 1 — no sticky promotion under disabled rotation',
    );
  });

  it('does NOT call markFailed for rate-limit, network, or http when auto-rotation is disabled', async () => {
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);

    for (const kind of ['rate-limit', 'network', 'http'] as const) {
      const kp = makeTestKeyProvider(makeSecretStore({ has: false }), { activeSlot: 1 });
      await kp.setKey(1, 'sk-key-1');
      await kp.setKey(2, 'sk-key-2');

      const failingClient: MiniMaxClient = {
        streamCompletion() {
          throw new MiniMaxClientError(kind, `${kind} failure`, {
            status: kind === 'rate-limit' ? 429 : 500,
            retriable: true,
          });
        },
      };

      const provider = new ChatProvider(logger, kp, failingClient, catalog, (key) =>
        key === 'enableAutoKeyRotation' ? false : undefined,
      );
      try {
        await provider.provideLanguageModelChatResponse(
          makeModelInfo('MiniMax-M3'),
          [new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi')],
          { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
          { report: () => undefined },
          new vscode.CancellationTokenSource().token,
        );
      } catch {
        // expected — the error must surface to the user
      }

      const failedSlots = Object.entries(kp.__state.failures).filter(([, v]) => v !== undefined);
      strictEqual(
        failedSlots.length,
        0,
        `kind=${kind}: no slot should be marked failed under disabled rotation`,
      );
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// provideTokenCount — T26 (issue #46) hardening
// ─────────────────────────────────────────────────────────────────────────────

describe('ChatProvider.provideTokenCount', () => {
  it('returns a positive integer for a string', async () => {
    const logger = makeRecordingLogger();
    const provider = new ChatProvider(
      logger,
      makeProvider(),
      makeFakeClient([]),
      makeCatalog([M3]),
    );
    const count = await provider.provideTokenCount(
      makeModelInfo('MiniMax-M3'),
      'Hello, world!',
      new vscode.CancellationTokenSource().token,
    );
    ok(Number.isInteger(count), 'count must be an integer');
    ok(count > 0, 'count must be positive');
  });

  it('returns a positive integer for a LanguageModelChatRequestMessage', async () => {
    const logger = makeRecordingLogger();
    const provider = new ChatProvider(
      logger,
      makeProvider(),
      makeFakeClient([]),
      makeCatalog([M3]),
    );
    const msg = new vscode.LanguageModelChatMessage(
      vscode.LanguageModelChatMessageRole.User,
      'Count me.',
    );
    const count = await provider.provideTokenCount(
      makeModelInfo('MiniMax-M3'),
      msg,
      new vscode.CancellationTokenSource().token,
    );
    ok(Number.isInteger(count), 'count must be an integer');
    ok(count > 0, 'count must be positive');
  });

  it('uses a different estimate for M3 than for M2.5 (family-aware heuristic)', async () => {
    const logger = makeRecordingLogger();
    const provider = new ChatProvider(
      logger,
      makeProvider(),
      makeFakeClient([]),
      makeCatalog([M3, M2_5]),
    );
    const longText = 'word '.repeat(10_000);
    const m3Count = await provider.provideTokenCount(
      makeModelInfo('MiniMax-M3'),
      longText,
      new vscode.CancellationTokenSource().token,
    );
    const m25Count = await provider.provideTokenCount(
      makeModelInfo('MiniMax-M2.5'),
      longText,
      new vscode.CancellationTokenSource().token,
    );
    ok(m3Count > 0 && m25Count > 0, 'both counts must be positive');
    // The family-aware heuristic must not produce the same number
    // for the two families — they have different tokenizer
    // characteristics and the M3 path is more conservative.
    ok(
      m3Count !== m25Count,
      `expected family-aware token counts to differ; got M3=${m3Count} M2.5=${m25Count}`,
    );
  });

  it('returns 0 for empty string input (T26 invariant)', async () => {
    const logger = makeRecordingLogger();
    const provider = new ChatProvider(
      logger,
      makeProvider(),
      makeFakeClient([]),
      makeCatalog([M3]),
    );
    const count = await provider.provideTokenCount(
      makeModelInfo('MiniMax-M3'),
      '',
      new vscode.CancellationTokenSource().token,
    );
    strictEqual(count, 0, 'empty input must return exactly 0');
  });

  it('returns 0 for an empty LanguageModelChatRequestMessage (T26 invariant)', async () => {
    const logger = makeRecordingLogger();
    const provider = new ChatProvider(
      logger,
      makeProvider(),
      makeFakeClient([]),
      makeCatalog([M3]),
    );
    const msg = new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, '');
    const count = await provider.provideTokenCount(
      makeModelInfo('MiniMax-M3'),
      msg,
      new vscode.CancellationTokenSource().token,
    );
    strictEqual(count, 0, 'empty message must return exactly 0');
  });

  it('falls back to 1 instead of throwing when the catalog lookup throws (T26 invariant)', async () => {
    const logger = makeRecordingLogger();
    const explodingCatalog = {
      getModel: () => {
        throw new Error('catalog offline');
      },
      getAllModels: () => [],
      onDidChange: () => ({ dispose: () => undefined }),
    };
    const provider = new ChatProvider(
      logger,
      makeProvider(),
      makeFakeClient([]),
      explodingCatalog as unknown as ModelCatalog,
    );
    const count = await provider.provideTokenCount(
      makeModelInfo('MiniMax-M3'),
      'hello world',
      new vscode.CancellationTokenSource().token,
    );
    ok(Number.isInteger(count), 'fallback count must be an integer');
    ok(count >= 1, 'fallback count must be >= 1 so consumers never see 0');
    const sawWarn = logger.calls.some(
      (c) => c.level === 'warn' && c.message.includes('provideTokenCount failed'),
    );
    ok(sawWarn, 'expected a structured warn log on fallback');
  });

  it('does not throw when an unknown part type is mixed with text (T26 invariant)', async () => {
    const logger = makeRecordingLogger();
    const provider = new ChatProvider(
      logger,
      makeProvider(),
      makeFakeClient([]),
      makeCatalog([M3]),
    );
    // A realistic multimodal message: text + an image data part.
    // VS Code's `LanguageModelDataPart` for images has its own
    // `mimeType`/`data` fields (not `kind`/`data`); the host
    // passes it through unchanged. Our `extractMessageText` must
    // skip the image part (we can't tokenize bytes without a
    // real tokenizer) and count only the text.
    const msg = {
      role: vscode.LanguageModelChatMessageRole.User,
      content: [
        {
          mimeType: 'image/png',
          data: new Uint8Array([1, 2, 3]),
        } as unknown as vscode.LanguageModelTextPart,
        new vscode.LanguageModelTextPart('describe this image please'),
      ],
    } as unknown as vscode.LanguageModelChatRequestMessage;
    const count = await provider.provideTokenCount(
      makeModelInfo('MiniMax-M3'),
      msg,
      new vscode.CancellationTokenSource().token,
    );
    ok(Number.isInteger(count), 'multimodal count must be an integer');
    ok(count > 0, 'multimodal count must be > 0 because the text part has length');
  });

  it('uses and caches MiniMax native M3 token counts when the transport supports them', async () => {
    const logger = makeRecordingLogger();
    let countCalls = 0;
    const nativeCountingClient: MiniMaxClient = {
      streamCompletion: () =>
        (async function* (): AsyncIterable<MiniMaxStreamEvent> {
          yield { finishReason: 'stop' };
        })(),
      countTokens: async () => {
        countCalls += 1;
        return 777;
      },
    };
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: 'token-count-test-key' }),
      nativeCountingClient,
      makeCatalog([M3]),
      (key) => (key === 'enableNativeTokenCounting' ? true : undefined),
    );
    const model = makeModelInfo('MiniMax-M3');
    const source = new vscode.CancellationTokenSource();
    strictEqual(await provider.provideTokenCount(model, 'cache this prompt', source.token), 777);
    strictEqual(await provider.provideTokenCount(model, 'cache this prompt', source.token), 777);
    strictEqual(countCalls, 1, 'identical host probes should share the native count cache');
  });

  it('throttles native token-count network attempts across distinct probes (0.7.1 regression)', async () => {
    // VS Code calls provideTokenCount very frequently while the user is
    // still composing, and each keystroke produces different text — so
    // the content-hash cache above never hits for that traffic. Without
    // a floor on real network attempts, every keystroke fired its own
    // live request to MiniMax, competing with the real completion
    // request for the same per-key rate budget (observed as 429s on
    // real completions in the field, 2026-08-22).
    const logger = makeRecordingLogger();
    let countCalls = 0;
    const nativeCountingClient: MiniMaxClient = {
      streamCompletion: () =>
        (async function* (): AsyncIterable<MiniMaxStreamEvent> {
          yield { finishReason: 'stop' };
        })(),
      countTokens: async () => {
        countCalls += 1;
        return 777;
      },
    };
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: 'token-count-test-key' }),
      nativeCountingClient,
      makeCatalog([M3]),
      (key) => (key === 'enableNativeTokenCounting' ? true : undefined),
    );
    const model = makeModelInfo('MiniMax-M3');
    const source = new vscode.CancellationTokenSource();

    const first = await provider.provideTokenCount(model, 'first keystroke', source.token);
    strictEqual(first, 777, 'the first probe should still get a real network count');

    const second = await provider.provideTokenCount(
      model,
      'first keystroke and more',
      source.token,
    );
    strictEqual(
      countCalls,
      1,
      'a distinct probe inside the throttle window must not hit the network',
    );
    ok(second !== 777, 'a throttled probe should fall back to the heuristic, not the stale count');
  });

  it('tokenizes a tool-call message without throwing on circular input (T26 invariant)', async () => {
    const logger = makeRecordingLogger();
    const provider = new ChatProvider(
      logger,
      makeProvider(),
      makeFakeClient([]),
      makeCatalog([M3]),
    );
    // Build a circular tool-call input that would crash JSON.stringify.
    const circular: Record<string, unknown> = { name: 'search' };
    circular.self = circular;
    const msg = new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, [
      new vscode.LanguageModelToolCallPart('call-1', 'search', circular),
    ]);
    const count = await provider.provideTokenCount(
      makeModelInfo('MiniMax-M3'),
      msg,
      new vscode.CancellationTokenSource().token,
    );
    ok(Number.isInteger(count), 'circular-input count must be an integer');
    ok(count >= 1, 'circular-input count must be >= 1');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// change emitter
// ─────────────────────────────────────────────────────────────────────────────

describe('ChatProvider change emitter', () => {
  it('fires onDidChangeLanguageModelChatInformation when fireChange() is called', () => {
    const logger = makeRecordingLogger();
    const provider = new ChatProvider(
      logger,
      makeProvider(),
      makeFakeClient([]),
      makeCatalog([M3]),
    );
    let fired = 0;
    const sub = provider.onDidChangeLanguageModelChatInformation(() => {
      fired += 1;
    });
    provider.fireChange();
    provider.fireChange();
    strictEqual(fired, 2);
    sub.dispose();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// vscodeToDomainMessage — tool-result content normalization
//
// Regression for the `[object Object]` rendering bug. A non-text
// tool-result content part with no recognizable shape must land in
// the domain message as a JSON-encoded string, NOT the literal
// `[object Object]` that `String(payload)` produces. Mirrors the
// defensive `JSON.stringify` in the message mapper at
// `src/lib/domain/messages.ts:mapRequestToMiniMax`.
//
// `LanguageModelDataPart`-shaped pieces are handled BEFORE that
// fallback: Copilot stamps prompt-cache breakpoints into tool-result
// content as data parts with mime `cache_control`, and stringifying
// those leaks `{"mimeType":"cache_control","data":{...}}` byte-map
// garbage into the model-visible tool output (models read it as an
// injection attempt). Metadata mimes are dropped, textual payloads
// are decoded, binary payloads collapse to a short marker.
// ─────────────────────────────────────────────────────────────────────────────

describe('vscodeToDomainMessage — tool-result content normalization', () => {
  it('JSON-encodes a structured object in tool-result content (not [object Object])', () => {
    // Build a tool-result content list that holds a structured
    // object — analogous to what `LanguageModelDataPart` would
    // look like to the converter.
    const structuredPayload = { errors: ['one', 'two'], path: 'src/foo.ts' };
    const msg: vscode.LanguageModelChatRequestMessage = {
      role: vscode.LanguageModelChatMessageRole.User,
      // `name` is a required field on `LanguageModelChatRequestMessage`
      // even though our domain `ChatMessage` makes it optional.
      // Pass undefined to satisfy the vscode type without changing
      // observable behavior in the chat-provider.
      name: undefined,
      content: [
        new vscode.LanguageModelToolResultPart('call_e1', [
          // A non-LanguageModelTextPart content item. The chat-provider
          // branch we just fixed is the fallback path for these.
          structuredPayload,
        ]),
      ],
    };
    const domain = vscodeToDomainMessage(msg);
    strictEqual(domain.role, 'user');
    strictEqual(domain.content.length, 1);
    const part = domain.content[0]!;
    strictEqual(part.type, 'tool-result');
    if (part.type !== 'tool-result') return;
    strictEqual(part.toolResult.callId, 'call_e1');
    const resultContent = part.toolResult.content;
    strictEqual(resultContent.length, 1);
    const serialized = resultContent[0];
    // The serialized form must be a string — never the
    // `[object Object]` produced by `String(obj)`.
    strictEqual(typeof serialized, 'string');
    if (typeof serialized !== 'string') return;
    ok(
      !serialized.includes('[object Object]'),
      `tool-result content must not be the literal '[object Object]'; got: ${serialized}`,
    );
    // And it must be parseable back to the original payload —
    // i.e. `JSON.stringify` was the encode path.
    const parsed = JSON.parse(serialized) as { errors: string[]; path: string };
    deepStrictEqual(parsed.errors, ['one', 'two']);
    strictEqual(parsed.path, 'src/foo.ts');
  });

  it('emits a marker string when JSON.stringify throws on circular content', () => {
    // Build a circular object. `JSON.stringify` will throw with
    // "Converting circular structure to JSON". The chat-provider
    // must catch the error and fall back to a typed marker that
    // the model can see. The helper is a pure function (not a
    // class method) so it does not log — the marker string is
    // itself the diagnostic, both on the wire and in any
    // downstream chat transcript.
    const circular: Record<string, unknown> = { name: 'cycle' };
    circular['self'] = circular;
    const msg: vscode.LanguageModelChatRequestMessage = {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [new vscode.LanguageModelToolResultPart('call_circ', [circular])],
    };
    const domain = vscodeToDomainMessage(msg);
    const part = domain.content[0]!;
    if (part.type !== 'tool-result') {
      ok(false, 'expected a tool-result part');
      return;
    }
    const serialized = part.toolResult.content[0];
    strictEqual(typeof serialized, 'string');
    if (typeof serialized !== 'string') return;
    // The marker string is what's emitted on the fallback path.
    // It must contain the constructor name (here `Object`) so the
    // model and the wire payload both have a hint about what
    // failed.
    ok(
      serialized.startsWith('[unserializable tool result content:'),
      `expected the unserializable marker; got: ${serialized}`,
    );
    ok(
      serialized.includes('Object'),
      `marker should include the constructor name 'Object'; got: ${serialized}`,
    );
  });

  // Build a `LanguageModelDataPart`-shaped piece. The real value
  // class exists on VS Code 1.99+ hosts; the converter also
  // duck-types on `{mimeType, data}` so stubs and cross-realm
  // instances behave identically — the plain-object form is what
  // these tests exercise.
  const makeDataPart = (mimeType: string, payload?: string, bytes?: Uint8Array) => ({
    mimeType,
    data: bytes ?? new TextEncoder().encode(payload ?? ''),
  });

  it('drops cache_control (and other metadata-mime) data parts from tool-result content', () => {
    const msg: vscode.LanguageModelChatRequestMessage = {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelToolResultPart('call_cc', [
          new vscode.LanguageModelTextPart('127.0.0.1 localhost'),
          // Copilot's cache breakpoint, exactly as the built-in
          // extension constructs it: encode("ephemeral") under
          // mime "cache_control".
          makeDataPart('cache_control', 'ephemeral'),
          makeDataPart('stateful_marker', 'x'),
        ]),
      ],
    };
    const domain = vscodeToDomainMessage(msg);
    const part = domain.content[0]!;
    strictEqual(part.type, 'tool-result');
    if (part.type !== 'tool-result') return;
    deepStrictEqual(part.toolResult.content, ['127.0.0.1 localhost']);
    ok(
      !JSON.stringify(part.toolResult.content).includes('cache_control'),
      'cache_control must never appear in model-visible tool result content',
    );
  });

  it('decodes textual data parts (application/json, text/*) instead of byte-mapping them', () => {
    const msg: vscode.LanguageModelChatRequestMessage = {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelToolResultPart('call_json', [
          makeDataPart('application/json', '{"rows":3}'),
          makeDataPart('text/plain', 'plain text'),
        ]),
      ],
    };
    const domain = vscodeToDomainMessage(msg);
    const part = domain.content[0]!;
    if (part.type !== 'tool-result') {
      ok(false, 'expected a tool-result part');
      return;
    }
    deepStrictEqual(part.toolResult.content, ['{"rows":3}', 'plain text']);
  });

  it('emits an image sibling part for image/* tool results instead of a marker', () => {
    // T38 regression — the real `view_image` shape. Observed live on
    // 0.9.2: a 9.3 MB PNG came back to the model as the literal
    // string `[tool result data omitted: image/png, 9328978 bytes]`,
    // so the agent could never see an image it had looked at.
    //
    // The marker was defensible for opaque binary blobs, but an
    // image is model-visible content and the domain content array
    // already has an `image` variant. The image rides the SAME user
    // turn as the tool result so ordering is preserved.
    const png = new Uint8Array([137, 80, 78, 71]);
    const msg: vscode.LanguageModelChatRequestMessage = {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelToolResultPart('call_img', [
          makeDataPart('image/png', undefined, png),
          new vscode.LanguageModelTextPart('logo rendered at 2x'),
        ]),
      ],
    };
    const domain = vscodeToDomainMessage(msg);
    // Two parts: the tool result (text only) and the image sibling.
    strictEqual(domain.content.length, 2);
    const result = domain.content[0]!;
    if (result.type !== 'tool-result') {
      ok(false, 'expected tool-result first');
      return;
    }
    // The text survives; the image is NOT in the string list.
    deepStrictEqual(result.toolResult.content, ['logo rendered at 2x']);
    const image = domain.content[1]!;
    strictEqual(image.type, 'image');
    if (image.type !== 'image') return;
    strictEqual(image.mimeType, 'image/png');
    deepStrictEqual(image.data, png);
  });

  it('emits a video sibling part for video/* tool results', () => {
    const mp4 = new Uint8Array([0, 0, 0, 24]);
    const msg: vscode.LanguageModelChatRequestMessage = {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelToolResultPart('call_vid', [
          makeDataPart('video/mp4', undefined, mp4),
        ]),
      ],
    };
    const domain = vscodeToDomainMessage(msg);
    const image = domain.content[1];
    strictEqual(image?.type, 'video');
    if (image?.type !== 'video') return;
    deepStrictEqual(image.data, mp4);
  });

  it('collapses non-image binary blobs to a short marker (unchanged)', () => {
    // The marker path stays for payloads the model genuinely
    // cannot consume — an opaque application/octet-stream blob
    // has no domain content part to ride along with.
    const msg: vscode.LanguageModelChatRequestMessage = {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelToolResultPart('call_blob', [
          makeDataPart('application/octet-stream', undefined, new Uint8Array([1, 2, 3, 4])),
        ]),
      ],
    };
    const domain = vscodeToDomainMessage(msg);
    const part = domain.content[0]!;
    if (part.type !== 'tool-result') {
      ok(false, 'expected a tool-result part');
      return;
    }
    // Opaque binary stays a marker — there is no domain content
    // part that can carry it to the model.
    deepStrictEqual(part.toolResult.content, [
      '[tool result data omitted: application/octet-stream, 4 bytes]',
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// vscodeToDomainMessage — pasted-image pass-through
//
// A pasted/attached image arrives at the top level of user message
// content as a `LanguageModelDataPart` (structurally `{mimeType,
// data}`), not as a `LanguageModelTextPart`. Before this fix, the
// content loop only recognized text/tool-call/tool-result parts, so
// the image was silently dropped and never reached the domain
// `image` content part (and therefore never reached MiniMax).
// ─────────────────────────────────────────────────────────────────────────────

describe('vscodeToDomainMessage — pasted-image pass-through', () => {
  it('converts a top-level image data part to a domain image content part', () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    const msg: vscode.LanguageModelChatRequestMessage = {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        { mimeType: 'image/png', data: pngBytes },
        new vscode.LanguageModelTextPart('describe this image please'),
      ],
    };
    const domain = vscodeToDomainMessage(msg);
    strictEqual(domain.content.length, 2);
    const imagePart = domain.content[0]!;
    strictEqual(imagePart.type, 'image');
    if (imagePart.type !== 'image') return;
    strictEqual(imagePart.mimeType, 'image/png');
    deepStrictEqual(imagePart.data, pngBytes);
    strictEqual(domain.content[1]!.type, 'text');
  });

  it('does not forward provider metadata data parts (cache_control) as images', () => {
    const msg: vscode.LanguageModelChatRequestMessage = {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        {
          mimeType: 'cache_control',
          data: new TextEncoder().encode('ephemeral'),
        },
        new vscode.LanguageModelTextPart('hello'),
      ],
    };
    const domain = vscodeToDomainMessage(msg);
    strictEqual(domain.content.length, 1);
    strictEqual(domain.content[0]!.type, 'text');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// T19 — Response-part correctness: thinking parts, usage leak, tool-call
// finalization on every terminal path.
// ─────────────────────────────────────────────────────────────────────────────

describe('ChatProvider T19 — response-part correctness', () => {
  it('reports thinking parts via progress.report, NEVER as LanguageModelTextPart', async () => {
    // T19 invariant 1: thinking content must NEVER appear as a
    // LanguageModelTextPart value. The provider surfaces the
    // thinking through progress.report as a
    // `LanguageModelThinkingPart` so the chat widget renders it
    // as a collapsible "click to show" section (the same
    // affordance Claude and ChatGPT users see).
    //
    // The test stubs in the unit runner do not yet export
    // `LanguageModelThinkingPart`, so the chat-provider falls
    // back to the cached LRU replay path (thinking is preserved
    // into the next request's Anthropic wire signature field).
    // The NEGATIVE assertion on the visible-text lane is the
    // load-bearing invariant we assert here.
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const client = makeFakeClient([
      [
        { thinkingDelta: 'planning the next step' },
        { thinkingSignature: 'sig_xyz' },
        { textDelta: 'On it.' },
        { finishReason: 'stop' },
      ],
    ]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      client,
      catalog,
    );
    const { parts, progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'do a thing'),
    ];
    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      messages,
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );

    // The visible-text lane must NOT contain the thinking text.
    const textParts = parts.filter(
      (p): p is vscode.LanguageModelTextPart => p instanceof vscode.LanguageModelTextPart,
    );
    for (const tp of textParts) {
      ok(
        !tp.value.includes('planning the next step'),
        `thinking content leaked into a LanguageModelTextPart value: ${tp.value}`,
      );
    }
  });

  it('surfaces thinking as LanguageModelThinkingPart when the runtime supports it (T27)', async () => {
    // T27: VS Code's chat widget renders `LanguageModelThinkingPart`
    // as a collapsible "click to show" section (the Claude /
    // ChatGPT affordance). The runtime constructor is present on
    // VS Code 1.128+ even though it's not yet stable in
    // `@types/vscode 1.125.0` — see
    // `vscode.proposed.languageModelThinkingPart.d.ts`. The
    // vscode-stub exposes a stub `LanguageModelThinkingPart`
    // class so this code path can be exercised without a real
    // host.
    //
    // The signature travels in `.metadata.signature` — the same
    // pattern Copilot's Anthropic BYOK provider uses
    // (`extensions/copilot/src/extension/byok/vscode-node/anthropicProvider.ts`
    // lines 762-769) so downstream consumers can capture the
    // full thinking+signature pair for replay.
    const ThinkingCtor = (
      vscode as unknown as {
        LanguageModelThinkingPart: new (
          value: string | string[],
          id?: string,
          metadata?: { signature?: string },
        ) => { readonly value: string | string[]; readonly metadata?: { signature?: string } };
      }
    ).LanguageModelThinkingPart;

    ok(
      typeof ThinkingCtor === 'function',
      'vscode.LanguageModelThinkingPart must be present in the stub for this test',
    );

    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const client = makeFakeClient([
      [
        { thinkingDelta: 'planning the next step' },
        { thinkingSignature: 'sig_xyz' },
        { textDelta: 'On it.' },
        { finishReason: 'stop' },
      ],
    ]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      client,
      catalog,
    );
    const { parts, progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'do a thing'),
    ];
    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      messages,
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );

    const thinkingParts = parts.filter((p) => p instanceof ThinkingCtor);
    // One `LanguageModelThinkingPart` for the thinking delta; the
    // standalone signature_delta is absorbed into the LRU replay
    // accumulator (currentThinking in the pump scope) and is NOT
    // forwarded to the chat widget as a second thinking part.
    // VS Code 1.128+ renders every thinking part as its own
    // collapsible thought bubble; an empty-value one with only
    // metadata.signature showed up as a zero-height "empty box"
    // stacked on top of the real reasoning — observed regression
    // on M3 once tool calls started spanning many rounds and the
    // standalone-signature path triggered per round. The signature
    // still rides into the next request via `thinkingCache`.
    strictEqual(
      thinkingParts.length,
      1,
      'expected exactly one thinking part (delta only); standalone signature must not emit a second empty part to the chat widget',
    );
    const [deltaPart] = thinkingParts as unknown as Array<{
      value: string | string[];
      metadata: { signature?: string } | undefined;
    }>;
    ok(deltaPart, 'expected a delta thinking part');
    strictEqual(deltaPart.value, 'planning the next step');
    deepStrictEqual(deltaPart.metadata, {});
  });

  it('never emits `__minimax_usage__:` as a LanguageModelTextPart value', async () => {
    // T19 invariant 3: the previous behavior emitted usage JSON
    // as a text part with a `__minimax_usage__:` prefix; users
    // saw this in their chat transcripts. The T19 fix drops the
    // text emission entirely (or routes it via LanguageModelDataPart).
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const client = makeFakeClient([
      [
        { textDelta: 'done.' },
        {
          usage: {
            promptTokens: 100,
            completionTokens: 5,
            cacheReadTokens: 95,
          },
        },
        { finishReason: 'stop' },
      ],
    ]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      client,
      catalog,
    );
    const { parts, progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'go'),
    ];
    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      messages,
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );

    const textParts = parts.filter(
      (p): p is vscode.LanguageModelTextPart => p instanceof vscode.LanguageModelTextPart,
    );
    for (const tp of textParts) {
      ok(
        !tp.value.includes('__minimax_usage__'),
        `usage leaked into LanguageModelTextPart: ${tp.value}`,
      );
    }
  });

  it('emits a tool call when the stream ends with finishReason=stop after a tool-call delta', async () => {
    // T19 invariant 4a: when the model emits a tool_call and
    // then finishes with `stop` instead of `tool_calls` (some
    // M2.x behavior), the partial tool call must still be
    // flushed to progress.
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const client = makeFakeClient([
      [
        {
          toolCallDelta: { index: 0, id: 'call_partial', name: 'noop' },
        },
        {
          toolCallDelta: { index: 0, argumentsDelta: '{}' },
        },
        { finishReason: 'stop' },
      ],
    ]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      client,
      catalog,
    );
    const { parts, progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'go'),
    ];
    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      messages,
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );
    const toolCalls = parts.filter((p) => p instanceof vscode.LanguageModelToolCallPart);
    ok(toolCalls.length >= 1, 'expected tool call to be flushed on stop');
  });

  it('emits accumulated tool calls when the stream ends without a finish marker', async () => {
    // T19 invariant 4b: when the stream ends with no finish
    // event (abandonment path), the partial tool calls must
    // still be flushed to progress before the surface returns.
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const client = makeFakeClient([
      [
        {
          toolCallDelta: { index: 0, id: 'call_stranded', name: 'noop' },
        },
        {
          toolCallDelta: { index: 0, argumentsDelta: '{}' },
        },
        // No finishReason, no usage — the stream just ends.
      ],
    ]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      client,
      catalog,
    );
    const { parts, progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'go'),
    ];
    await provider.provideLanguageModelChatResponse(
      makeModelInfo('MiniMax-M3'),
      messages,
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );
    const toolCalls = parts.filter((p) => p instanceof vscode.LanguageModelToolCallPart);
    ok(toolCalls.length >= 1, 'expected stranded tool call flushed on stream end');
  });

  it('emits accumulated tool calls before surfacing a mid-stream transport error', async () => {
    // T19 invariant 4c: a mid-stream transport error after a
    // complete tool call must NOT swallow the tool call. The
    // provider reports it first, then surfaces the error to the
    // host.
    const logger = makeRecordingLogger();
    const catalog = makeCatalog([M3]);
    const client = makeFakeClient([
      [
        {
          toolCallDelta: { index: 0, id: 'call_pre_error', name: 'noop' },
        },
        {
          toolCallDelta: { index: 0, argumentsDelta: '{}' },
        },
        { error: { message: 'transport stalled', retriable: false } },
      ],
    ]);
    const provider = new ChatProvider(
      logger,
      makeProvider({ has: true, value: API_KEY }),
      client,
      catalog,
    );
    const { parts, progress } = makeProgress();
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'go'),
    ];
    let threw = false;
    try {
      await provider.provideLanguageModelChatResponse(
        makeModelInfo('MiniMax-M3'),
        messages,
        { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
        progress,
        new vscode.CancellationTokenSource().token,
      );
    } catch {
      threw = true;
    }
    ok(threw, 'expected the provider to throw on a mid-stream error');
    const toolCalls = parts.filter((p) => p instanceof vscode.LanguageModelToolCallPart);
    ok(
      toolCalls.length >= 1,
      'expected the in-flight tool call to be flushed before the error is surfaced',
    );
  });
});

describe('ChatProvider — overthinking guards', () => {
  const user = (text: string) =>
    new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, text);
  const run = async (
    entry: ModelInfo,
    client: MiniMaxClient,
    config: Record<string, unknown> = {},
    messages: vscode.LanguageModelChatMessage[] = [user('hi')],
  ): Promise<void> => {
    const provider = new ChatProvider(
      makeRecordingLogger(),
      makeProvider({ has: true, value: API_KEY }),
      client,
      makeCatalog([entry]),
      (key) => config[key],
    );
    await provider.provideLanguageModelChatResponse(
      toLanguageModelChatInformation(entry),
      messages,
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      makeProgress().progress,
      new vscode.CancellationTokenSource().token,
    );
  };
  const reasoningOnly: MiniMaxStreamEvent[] = [
    { thinkingDelta: 'hmm' },
    { usage: { completionTokens: 100 } },
    { finishReason: 'length' },
  ];

  it('retries an M3 reasoning-only length stop once with thinking disabled', async () => {
    const client = makeFakeClient([reasoningOnly, [{ textDelta: 'ok' }, { finishReason: 'stop' }]]);
    await run(M3, client);
    strictEqual(client.calls.length, 2);
    strictEqual(client.calls[0]?.request.thinking?.type, 'adaptive');
    strictEqual(client.calls[1]?.request.thinking?.type, 'disabled');
  });

  it('retries M3.1 Flash at low effort, never disabled', async () => {
    const client = makeFakeClient([reasoningOnly, [{ textDelta: 'ok' }, { finishReason: 'stop' }]]);
    await run(M3_1_FLASH_PREVIEW, client, { m31ThinkingEffort: 'high' });
    strictEqual(client.calls.length, 2);
    strictEqual(client.calls[1]?.request.thinking?.type, 'adaptive');
    strictEqual(client.calls[1]?.request.outputConfig?.effort, 'low');
  });

  it('does not retry when the turn produced text', async () => {
    const client = makeFakeClient([
      [{ thinkingDelta: 'hmm' }, { textDelta: 'partial' }, { finishReason: 'length' }],
    ]);
    await run(M3, client);
    strictEqual(client.calls.length, 1);
  });

  it('caps max_tokens by effort on M3.1 Flash', async () => {
    const client = makeFakeClient([[{ textDelta: 'ok' }, { finishReason: 'stop' }]]);
    await run(M3_1_FLASH_PREVIEW, client, { m31ThinkingEffort: 'low' });
    strictEqual(client.calls[0]?.request.maxTokens, 16_384);
  });

  it('refuses a request once the output-token budget is spent', async () => {
    const client = makeFakeClient([
      [{ textDelta: 'ok' }, { usage: { completionTokens: 5_000 } }, { finishReason: 'stop' }],
    ]);
    const config = { outputTokenBudget: 5_000 };
    const provider = new ChatProvider(
      makeRecordingLogger(),
      makeProvider({ has: true, value: API_KEY }),
      client,
      makeCatalog([M3]),
      (key) => config[key as keyof typeof config],
    );
    const call = () =>
      provider.provideLanguageModelChatResponse(
        toLanguageModelChatInformation(M3),
        [user('hi')],
        { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
        makeProgress().progress,
        new vscode.CancellationTokenSource().token,
      );
    await call();
    strictEqual(client.calls[0]?.request.maxTokens, 5_000);
    await rejects(call, /budget exhausted/);
    strictEqual(client.calls.length, 1);
  });

  it('summarizes pruned history and injects it into the first user message', async () => {
    const big = 'x'.repeat(5_000);
    const history = [
      user('original task'),
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, big),
      user(big),
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, big),
      user('latest question'),
    ];
    const client = makeFakeClient([
      [{ textDelta: 'SUMMARY-TEXT' }, { finishReason: 'stop' }],
      [{ textDelta: 'ok' }, { finishReason: 'stop' }],
    ]);
    await run(M3, client, { historyMaxChars: 8_000 }, history);
    strictEqual(client.calls.length, 2);
    const first = client.calls[1]?.request.messages[0];
    const text = typeof first?.content === 'string' ? first.content : JSON.stringify(first?.content);
    match(text, /SUMMARY-TEXT/);
  });

  it('falls back to plain pruning when the summary call fails', async () => {
    const big = 'x'.repeat(5_000);
    const history = [
      user('original task'),
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, big),
      user(big),
      user('latest question'),
    ];
    const client = makeFakeClient([
      [{ error: { message: 'boom', retriable: false } }],
      [{ textDelta: 'ok' }, { finishReason: 'stop' }],
    ]);
    await run(M3, client, { historyMaxChars: 8_000 }, history);
    strictEqual(client.calls.length, 2);
    ok(!JSON.stringify(client.calls[1]?.request.messages[0]).includes('earlier_conversation_summary'));
  });
});

describe('ChatProvider — emergency sizing and review gating', () => {
  it('sends reasoning off at the floor budget when sizing the request throws', async () => {
    const circular: Record<string, unknown> = { type: 'object' };
    circular['self'] = circular;
    const client = makeFakeClient([[{ textDelta: 'ok' }, { finishReason: 'stop' }]]);
    const provider = new ChatProvider(
      makeRecordingLogger(),
      makeProvider({ has: true, value: API_KEY }),
      client,
      makeCatalog([M3]),
    );
    await provider.provideLanguageModelChatResponse(
      toLanguageModelChatInformation(M3),
      [new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi')],
      {
        tools: [{ name: 'loop', description: 'd', inputSchema: circular }],
        toolMode: vscode.LanguageModelChatToolMode.Auto,
      },
      makeProgress().progress,
      new vscode.CancellationTokenSource().token,
    );
    const sent = client.calls[0]?.request;
    strictEqual(sent?.thinking, undefined);
    strictEqual(sent?.maxTokens, 16_384);
  });

  it('shows the notice for a filtered turn and holds output when streamUnreviewedOutput is off', async () => {
    const client = makeFakeClient([[{ textDelta: 'leaky' }, { finishReason: 'content_filter' }]]);
    const provider = new ChatProvider(
      makeRecordingLogger(),
      makeProvider({ has: true, value: API_KEY }),
      client,
      makeCatalog([M3]),
      (key) => (key === 'streamUnreviewedOutput' ? false : undefined),
    );
    const { parts, progress } = makeProgress();
    await provider.provideLanguageModelChatResponse(
      toLanguageModelChatInformation(M3),
      [new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'hi')],
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress,
      new vscode.CancellationTokenSource().token,
    );
    const shown = parts.map((p) => (p instanceof vscode.LanguageModelTextPart ? p.value : ''));
    ok(!shown.includes('leaky'));
    ok(shown.some((v) => v.includes('content filter')));
  });
});

describe('ChatProvider — turn discipline', () => {
  /**
   * Build a history that looks like an agent loop mid-turn: a user
   * request, then assistant turns carrying tool calls, then the tool
   * results the host fed back.
   */
  function stalledHistory(readCalls: number): vscode.LanguageModelChatRequestMessage[] {
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'fix the bug'),
    ];
    for (let i = 0; i < readCalls; i += 1) {
      messages.push(
        new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, [
          new vscode.LanguageModelToolCallPart(`call-${String(i)}`, 'view', {
            path: `src/file-${String(i)}.ts`,
          }),
        ]),
      );
      messages.push(
        new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [
          new vscode.LanguageModelToolResultPart(`call-${String(i)}`, [
            new vscode.LanguageModelTextPart(`contents of file ${String(i)}`),
          ]),
        ]),
      );
    }
    return messages;
  }

  it('tells the model to stop when the turn has only read files', async () => {
    const client = makeFakeClient([[{ textDelta: 'ok' }, { finishReason: 'stop' }]]);
    const provider = new ChatProvider(
      makeRecordingLogger(),
      makeProvider({ has: true, value: API_KEY }),
      client,
      makeCatalog([M3]),
    );
    await provider.provideLanguageModelChatResponse(
      toLanguageModelChatInformation(M3),
      stalledHistory(10),
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      makeProgress().progress,
      new vscode.CancellationTokenSource().token,
    );
    const sent = client.calls[0]?.request;
    ok(sent, 'expected the provider to send a request');
    match(sent?.systemPrompt ?? '', /Stop exploring/i);
  });

  it('leaves the prompt alone when the turn has read only a little', async () => {
    const client = makeFakeClient([[{ textDelta: 'ok' }, { finishReason: 'stop' }]]);
    const provider = new ChatProvider(
      makeRecordingLogger(),
      makeProvider({ has: true, value: API_KEY }),
      client,
      makeCatalog([M3]),
    );
    await provider.provideLanguageModelChatResponse(
      toLanguageModelChatInformation(M3),
      stalledHistory(2),
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      makeProgress().progress,
      new vscode.CancellationTokenSource().token,
    );
    const sent = client.calls[0]?.request;
    ok(sent, 'expected the provider to send a request');
    ok(!(sent?.systemPrompt ?? '').includes('Stop exploring'));
  });

  it('tells the model to stop when the same call repeats', async () => {
    const client = makeFakeClient([[{ textDelta: 'ok' }, { finishReason: 'stop' }]]);
    const provider = new ChatProvider(
      makeRecordingLogger(),
      makeProvider({ has: true, value: API_KEY }),
      client,
      makeCatalog([M3]),
    );
    const messages: vscode.LanguageModelChatRequestMessage[] = [
      new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, 'run the check'),
    ];
    for (let i = 0; i < 4; i += 1) {
      messages.push(
        new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, [
          new vscode.LanguageModelToolCallPart(`call-${String(i)}`, 'bash', { command: 'ls' }),
        ]),
      );
      messages.push(
        new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [
          new vscode.LanguageModelToolResultPart(`call-${String(i)}`, [
            new vscode.LanguageModelTextPart('same output'),
          ]),
        ]),
      );
    }
    await provider.provideLanguageModelChatResponse(
      toLanguageModelChatInformation(M3),
      messages,
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      makeProgress().progress,
      new vscode.CancellationTokenSource().token,
    );
    const sent = client.calls[0]?.request;
    ok(sent, 'expected the provider to send a request');
    match(sent?.systemPrompt ?? '', /same .*call/i);
  });

  it('does not count reads from an earlier turn against the current one', async () => {
    const client = makeFakeClient([[{ textDelta: 'ok' }, { finishReason: 'stop' }]]);
    const provider = new ChatProvider(
      makeRecordingLogger(),
      makeProvider({ has: true, value: API_KEY }),
      client,
      makeCatalog([M3]),
    );
    const earlier = stalledHistory(10);
    const now = new vscode.LanguageModelChatMessage(
      vscode.LanguageModelChatMessageRole.User,
      'now do the edit',
    );
    await provider.provideLanguageModelChatResponse(
      toLanguageModelChatInformation(M3),
      [...earlier, now],
      { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
      makeProgress().progress,
      new vscode.CancellationTokenSource().token,
    );
    const sent = client.calls[0]?.request;
    ok(sent, 'expected the provider to send a request');
    ok(!(sent?.systemPrompt ?? '').includes('Stop exploring'));
  });
});
