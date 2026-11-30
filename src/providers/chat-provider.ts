/**
 * ChatProvider — implements `vscode.LanguageModelChatProvider` and is
 * registered under the `minimax` vendor in `src/extension.ts`.
 *
 * T02 wires the catalog adapter:
 *   - `provideLanguageModelChatInformation` reads the live catalog
 *     and maps each `ModelInfo` to a `vscode.LanguageModelChatInformation`.
 *   - `onDidChangeLanguageModelChatInformation` re-fires when the
 *     catalog reports a live-list change, so the picker refreshes.
 *
 * The streaming response (`provideLanguageModelChatResponse`) and
 * tokenizer (`provideTokenCount`) are filled in by T07.
 */

import { createHash } from 'node:crypto';

import * as vscode from 'vscode';

import type { Logger } from '../ports/logger.js';
import type {
  MiniMaxClient,
  MiniMaxClientErrorKind,
  MiniMaxCompletionRequest,
  MiniMaxTokenCountRequest,
  MiniMaxWireMessage,
} from '../ports/minimax-client.js';
import { MiniMaxClientError } from '../ports/minimax-client.js';
import type { ModelCatalog, ModelInfo } from '../ports/model-catalog.js';
import type { KeyProvider, KeyPick, KeySlot } from '../ports/key-provider.js';
import type { FailureKind } from '../lib/domain/key-pool.js';
import type { ChatMessage, ChatMessageContentPart } from '../ports/message-mapping.js';

import { mapRequestToMiniMax, countMessageMappingErrors } from '../lib/domain/messages.js';
import { DEFAULT_HISTORY_MAX_CHARS } from '../lib/domain/history-prune.js';
import {
  buildCallIdToToolNameMap,
  collapseSubAgentToolResultsInDomain,
} from '../lib/domain/subagent-synthesis.js';
import { dialectForModel } from '../lib/domain/dialect.js';
import { resolveRetiredModel, wireModelId } from '../lib/domain/catalog.js';
import {
  filterTools,
  coerceToolFilterStrategy,
  discoverMcpTools,
  selectMcpToolsToInclude,
  DEFAULT_ALWAYS_INCLUDE_TOOLS,
  DEFAULT_MAX_TOOLS,
  DEFAULT_MCP_MAX_TOOLS,
  MANDATORY_ALWAYS_INCLUDE_TOOLS,
  type ToolFilterConfig,
} from '../lib/domain/tool-filter.js';
import {
  MCP_SEARCH_TOOLS_TOOL,
  MCP_LOAD_TOOL,
} from '../lib/domain/mcp-search-tools.js';
import {
  DYNAMIC_MAX_TOKENS_FLOOR,
  capMaxTokensForEffort,
  clampMaxTokensToContext,
  thinkingReserveTokens,
  estimateInputTokens,
} from '../lib/domain/context-budget.js';
import {
  COMPACTION_INSTRUCTIONS,
  CompactionCache,
  prefixKeys,
  renderTranscript,
} from '../lib/domain/compaction.js';
import { createReviewGate, type ReviewGate } from './review-gate.js';
import {
  assessTurnDiscipline,
  type TurnToolCall,
} from '../lib/domain/turn-discipline.js';
import { OutputBudget } from '../lib/domain/output-budget.js';
import { pumpProviderStream, ReplyLoopError } from './stream-pump.js';
import { mapToolsToMiniMax, mapToolModeToChoice } from '../lib/domain/tools.js';
import {
  getMaxTokensForModel,
  getModelSampler,
  getThinkingConfig,
  coerceThinkingEffort,
  DEFAULT_THINKING_EFFORT,
  isM31FlashFamily,
  type M3ThinkingMode,
  type ThinkingEffort,
} from '../lib/domain/anthropic-transform.js';
import {
  mapHostEffortToWire,
  publishedDefaultForEffort,
  PUBLISHED_EFFORT_VALUES,
} from '../lib/domain/host-effort.js';
import { LruMap } from '../lib/domain/lru.js';
import { ReplyLoopGuard } from '../lib/domain/reply-loop-guard.js';
import type { RecentTurnUsageStore } from '../lib/domain/recent-turn-usage.js';
import type { McpToolRecencyTracker } from '../lib/domain/mcp-tool-recency.js';
import type { ChatTool, ChatToolMode } from '../ports/tool-schema.js';
import type { ThinkingStyle } from '../ports/model-catalog.js';

export class ChatProvider implements vscode.LanguageModelChatProvider {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private disposables: vscode.Disposable[] = [];
  /**
   * Shadow cache of thinking blocks with signatures, keyed by a
   * stable hash of the assistant message that preceded them. This
   * cache bridges the gap until LanguageModelThinkingPart lands
   * in @types/vscode and VS Code can persist thinking blocks in
   * its own history. The cache is bounded (LRU, 128 entries) so a
   * long-running session cannot grow it without limit. The cache
   * lifetime is the provider's lifetime (cleared on dispose).
   *
   * Key: sha256 of (model id + text content + canonicalized tool
   * call list). Value: {thinking, signature?}.
   */
  private readonly thinkingCache = new LruMap<string, { thinking: string; signature?: string }>(
    128,
  );
  /**
   * Native M3 token-count results are short-lived because VS Code may ask
   * repeatedly while preparing a single prompt. The cache avoids turning
   * those probes into duplicate API calls; it stores only a request hash
   * and count, never message text or an API key.
   */
  private readonly nativeTokenCountCache = new LruMap<string, { count: number; expiresAt: number }>(
    128,
  );
  private readonly nativeTokenCountInFlight = new Map<string, Promise<number>>();
  private readonly compactionCache = new CompactionCache();
  private readonly outputBudget = new OutputBudget();
  private static readonly NATIVE_TOKEN_COUNT_TTL_MS = 30_000;
  /**
   * Floor between real `countTokens` network attempts, independent of the
   * content-hash cache above. VS Code calls `provideTokenCount` very
   * frequently while the user is still composing (see the design note on
   * `provideTokenCount` itself); the content-hash cache does nothing for
   * that traffic because the text changes on every keystroke. Without this
   * floor each keystroke was issuing its own live request to MiniMax,
   * competing with the real completion request for the same per-key rate
   * budget and producing genuine 429s (observed 2026-08-22).
   */
  private static readonly NATIVE_TOKEN_COUNT_MIN_INTERVAL_MS = 2_000;
  private nativeTokenCountLastNetworkAttemptMs = 0;
  /**
   * Tool usage tracking for smart filtering. Maps tool names to call counts.
   * Used to prioritize frequently-used tools when filtering is enabled.
   */
  private readonly toolUsageStats = new Map<string, number>();

  /**
   * Default system prompt sent on every M3 request. M3 plans more
   * carefully than M2.x when given a system preamble; the
   * sentence is tuned for a coding-agent context (use the
   * available tools, prefer minimal tool calls, summarize
   * changes). The user can override it via the
   * `mightyMax.systemPrompt` configuration setting.
   *
   * T44 — the "act, don't narrate" rules are load-bearing, not
   * decoration. Upstream MiniMax Code added the same guidance to its
   * TUI system prompt (`SYSTEM.md.hbs`): "Never end a turn by
   * announcing the next step (such as 'Writing the report now.');
   * take that step, then reply with the result." The captured
   * Mighty Max session had 100 of 165 rounds with zero visible text
   * and 275 `read_file` calls in a run of 39 — a model narrating
   * intent and re-reading the same files instead of editing them.
   * These lines are the plugin-side equivalent of the upstream
   * prompt, and they are what the model reads when VS Code delivers
   * no agent instructions of its own.
   */
  private static readonly DEFAULT_SYSTEM_PROMPT =
    'You are a helpful coding assistant. Use the available tools to complete the task. ' +
    'Prefer minimal tool calls and return a short summary of any changes you made. ' +
    'Act on the task in this turn: make the tool calls that do the work, then reply with the result. ' +
    'Never end a turn by announcing the next step (such as "I will now edit the file."); ' +
    'take that step, then reply with what you did. ' +
    'Do not re-read a file you have already read in this session unless it may have changed ' +
    'or you need a different part of it. ' +
    'Stop when a step adds nothing new, and give the user your answer rather than another plan.';

  constructor(
    private readonly logger: Logger,
    private readonly keyProvider: KeyProvider,
    private readonly client: MiniMaxClient,
    private readonly catalog: ModelCatalog,
    /** Optional: override the config reader. Defaults to reading
     *  `mightyMax.enableAutoKeyRotation` from `vscode.workspace`.
     *  Tests inject a stable callback so they don't have to monkey-patch
     *  the host's `vscode.workspace` getter. */
    private readonly configReader?: (key: string) => unknown,
    /** In-memory per-turn usage bridge for the flight-deck status bar. */
    private readonly recentTurnUsage?: RecentTurnUsageStore,
    /**
     * In-memory per-MCP-tool recency tracker for the rolling LRU
     * that bounds the wire payload size regardless of how many
     * MCP servers the user has installed. Optional so the
     * `ChatProvider` can be constructed in tests without bringing
     * the tracker along. See `src/lib/domain/mcp-tool-recency.ts`
     * for the LRU semantics.
     */
    private readonly mcpRecency?: McpToolRecencyTracker,
  ) {
    // Forward catalog change events to the chat-provider change emitter
    // so the VS Code model picker refreshes when a new model lands in
    // the live list (e.g. a brand-new MiniMax model shows up in
    // `/v1/models`).
    this.disposables.push(
      this.catalog.onDidChange(() => {
        this.logger.debug('ChatProvider: catalog change forwarded to picker');
        this.changeEmitter.fire();
      }),
    );
  }

  readonly onDidChangeLanguageModelChatInformation: vscode.Event<void> = this.changeEmitter.event;

  /**
   * Public hook used by the composition root (extension.ts) to
   * re-fire the change event after the API key or base URL is
   * mutated through the manage command. Mirrors
   * `vscode.EventEmitter.fire` so callers don't need to reach into
   * the private emitter.
   *
   * Implementation: T06.
   */
  fireChange(): void {
    this.changeEmitter.fire();
  }

  async provideLanguageModelChatInformation(
    options: vscode.PrepareLanguageModelChatModelOptions,
    token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelChatInformation[]> {
    if (token.isCancellationRequested) return [];

    // In silent mode, only return models if we have an API key
    if (options.silent) {
      const hasKey = await this.keyProvider.hasAnyKey();
      if (!hasKey) {
        this.logger.debug('ChatProvider: silent resolve with no API key - returning []');
        return [];
      }
    }

    try {
      const entries = await this.catalog.listModels();
      if (token.isCancellationRequested) return [];
      const mapped = entries.map((entry) =>
        toLanguageModelChatInformation(entry, {
          defaultEffort: this.readM31ThinkingEffort(),
        }),
      );
      this.logger.debug('ChatProvider: returning catalog', {
        count: mapped.length,
        silent: options.silent,
      });
      return mapped;
    } catch (err) {
      this.logger.error('ChatProvider: catalog read failed', err);
      throw err;
    }
  }

  async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    messages: ReadonlyArray<vscode.LanguageModelChatRequestMessage>,
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    // Pick an API key. The key-provider honors the user's active-slot
    // preference, transparently falls back to the next healthy slot if
    // the active slot is empty or in cooldown, and returns undefined
    // when every stored key is unusable.
    const initialPick = await this.keyProvider.pickKey();
    if (initialPick === undefined) {
      // Distinguish "no keys stored" from "all keys in cooldown" so
      // the user gets the right actionable hint. The first case
      // means they need to set a key; the second means they need to
      // either wait for the cooldown or change the active slot.
      const hasAny = await this.keyProvider.hasAnyKey();
      if (!hasAny) {
        throw new Error('MiniMax API key not configured. Run "Mighty Max: Manage" and set a key.');
      }
      throw new Error(
        'All stored MiniMax API keys are in cooldown after recent failures. ' +
          'Wait for the cooldown (auth: 60s, rate-limit: 30s) or run "Mighty Max: Manage" ' +
          '→ "Manage API keys" → "Active slot" to switch to a healthy slot.',
      );
    }

    // Convert vscode messages to domain format
    const domainMessages = messages.map(vscodeToDomainMessage);

    // T35: collapse multi-part sub-agent tool results into a single
    // `<task>` text block so the model's input is one clean string
    // instead of N parts (some of which may have leaked JSON-
    // stringified thinking parts from the `vscodeToDomainMessage`
    // `JSON.stringify` fallback path). The chat widget's display of
    // historical tool results is unaffected by this — VS Code
    // renders its own stored state — but the model's context is
    // cleaner for every future turn that re-includes the result.
    const callIdToToolName = buildCallIdToToolNameMap(domainMessages);
    const collapsedMessages = collapseSubAgentToolResultsInDomain(
      domainMessages,
      callIdToToolName,
      {
        maxChars: this.readToolResultMaxChars(),
      },
    );

    // Inject cached thinking blocks into assistant messages
    const enrichedMessages = this.enrichWithThinking(collapsedMessages, model.id);

    // Get model info from catalog to determine thinking style + dialect
    const modelInfo = await this.catalog.getModel(model.id);
    const thinkingStyle: ThinkingStyle = modelInfo?.thinkingStyle ?? 'openai';
    const dialect = dialectForModel(modelInfo ?? { thinkingStyle });

    // The id MiniMax should see on the wire. Usually the same as the
    // catalog id, but a deprecated alias (e.g. the M3.1 Flash preview
    // id) sends the model it stands in for.
    const replacement = resolveRetiredModel(modelInfo, this.catalog.servedModelIds?.());
    if (replacement !== undefined) {
      this.logger.warn('ChatProvider: MiniMax no longer serves this model — using its replacement', {
        model: model.id,
        replacement,
      });
    }
    const wireId = replacement ?? wireModelId(modelInfo) ?? model.id;

    if (modelInfo?.deprecated === true) {
      this.logger.warn(
        'ChatProvider: request on a deprecated model — MiniMax is winding this family down; ' +
          'set `mightyMax.showDeprecatedModels` to keep it in the picker, or pick M3',
        { model: model.id, wireModel: wireId },
      );
    }

    // Map messages to MiniMax wire format (model first, then messages)
    const mapHistory = (compactionSummary?: string): ReturnType<typeof mapRequestToMiniMax> =>
      mapRequestToMiniMax(
        {
          id: model.id,
          thinkingStyle,
          videoInput: modelInfo?.capabilities.videoInput,
        },
        enrichedMessages,
        {
          toolResultMaxChars: this.readToolResultMaxChars(),
          historyMaxChars: this.readHistoryMaxChars(),
          ...(compactionSummary !== undefined ? { compactionSummary } : {}),
        },
      );
    let mappingResult = mapHistory();
    // Compaction: rather than losing the exchanges the pruner dropped,
    // fold them into a model-written summary and re-map with it.
    if (mappingResult.prunedMessages.length > 0 && this.readCompactionEnabled()) {
      const summary = await this.summarizeDropped(
        wireId,
        thinkingStyle,
        dialect,
        mappingResult.prunedMessages,
        token,
      );
      if (summary !== undefined) mappingResult = mapHistory(summary);
    }

    // Log any mapping warnings, deduplicated. A long history
    // re-maps in full every request, so one structural quirk can
    // repeat per historical message (observed: ~100 identical
    // "empty assistant text part dropped" lines per request);
    // collapse identical warnings into a single line with a count.
    for (const { error, count } of countMessageMappingErrors(mappingResult.warnings)) {
      this.logger.warn('Message mapping warning', { kind: error.kind, count, warning: error });
    }

    // Map tools to MiniMax format with smart filtering
    const allTools = options.tools?.map(vscodeToDomainTool) ?? [];

    // Apply smart filtering if configured (T21). The pure
    // decision lives in `src/lib/domain/tool-filter.ts`; the
    // provider feeds it: (1) the resolved config, (2) the names
    // of tools already referenced by this request's tool_use /
    // tool_result history (so the model's in-flight tool calls
    // cannot be silently dropped by the cap), and (3) a
    // rolling LRU of MCP tools, bounded by
    // `mightyMax.mcpMaxTools` (default 60), so a user with 10+
    // MCP servers installed doesn't push the wire payload past
    // what M3 can usefully consume. The LRU is a session-local
    // per-tool recency tracker: tools the model has called
    // join the always-include set permanently for the session,
    // new tools displace unused ones on a recency-ordered
    // first-in basis, and a tool a user uninstalls is pruned
    // from the tracker at the start of the next turn.
    // The response tells us which tools to keep; the dropped
    // list is logged with names only — never schemas — per
    // AGENTS.md redaction rules.
    const filterConfig = readToolFilterConfig();
    const historyToolNames = collectHistoryReferencedToolNames(messages);
    const mcpMaxTools = this.readMightyMaxSetting('mcpMaxTools');
    const mcpMaxToolsN =
      typeof mcpMaxTools === 'number' && Number.isFinite(mcpMaxTools)
        ? Math.min(500, Math.max(0, Math.floor(mcpMaxTools)))
        : DEFAULT_MCP_MAX_TOOLS;
    // User's explicit always-on MCP tools (set via
    // `mightyMax.reservedMcpTools`). These reduce the LRU
    // budget by one slot each. The chat-provider warns the
    // user when the reserved list alone exceeds the cap.
    const reservedRaw = this.readMightyMaxSetting('reservedMcpTools');
    const reservedMcpToolNames: ReadonlyArray<string> = Array.isArray(reservedRaw)
      ? reservedRaw.filter((s): s is string => typeof s === 'string')
      : [];
    const liveMcpToolNames = discoverMcpTools(allTools);
    let mcpSelection: ReturnType<typeof selectMcpToolsToInclude> = {
      included: liveMcpToolNames,
      dropped: [],
      historyPinned: [],
      reserved: [],
      unmatchedReserved: [],
      reservedOverflow: false,
      evicted: [],
    };
    if (this.mcpRecency !== undefined) {
      // Prune any tracker entries for tools that are no longer
      // in the live set (the user uninstalled the server, or
      // the server dropped a tool between turns).
      const liveSet = new Set(liveMcpToolNames);
      const pruned = this.mcpRecency.prune(liveSet);
      if (pruned.length > 0) {
        this.logger.debug('MCP recency tracker pruned absent tools', { pruned });
      }
      // Bump recency for every history-referenced tool BEFORE
      // the selection pass, so a tool the model just used
      // sorts to the top of the LRU on this very turn.
      this.mcpRecency.recordMany(historyToolNames);
      mcpSelection = selectMcpToolsToInclude(
        liveMcpToolNames,
        historyToolNames,
        this.mcpRecency.snapshot(),
        mcpMaxToolsN,
        reservedMcpToolNames,
      );
      if (mcpSelection.evicted.length > 0) {
        this.logger.info('MCP tool LRU evicted', {
          evictedCount: mcpSelection.evicted.length,
          evicted: mcpSelection.evicted,
        });
      }
      if (mcpSelection.reservedOverflow) {
        this.logger.warn(
          '`mightyMax.reservedMcpTools` resolves to more tools than `mightyMax.mcpMaxTools` allows; the LRU gets no slots this turn. Add fewer reserved entries or raise the cap.',
          {
            // The RESOLVED count, not the entry count: one prefix
            // entry can expand to hundreds of live tools.
            reservedCount: mcpSelection.reserved.length,
            mcpMaxTools: mcpMaxToolsN,
          },
        );
      }
      // Issue #88 — a reserved entry that matches nothing is doing
      // nothing. Previously that was silent, which is how a prefix
      // entry could be configured, shown as "Matches N loaded
      // tools" in the UI, and reserve zero tools with no signal.
      if (mcpSelection.unmatchedReserved.length > 0) {
        this.logger.warn(
          '`mightyMax.reservedMcpTools` entries match no loaded MCP tool this turn; they reserve nothing. Check for a typo, or that the MCP server is running.',
          {
            unmatchedEntries: mcpSelection.unmatchedReserved,
          },
        );
      }
    }
    // T35 — the three MCP discovery invokers always go in the wire.
    // They're tiny (no schemas, no description body), so they
    // don't pressure the cap, and they're the only way the model
    // can find/load an MCP tool that the LRU has dropped. Without
    // them the model has no path to MCP tools beyond the small
    // always-included subset.
    const mcpSearchTools: ReadonlyArray<string> = [
      MCP_SEARCH_TOOLS_TOOL,
      MCP_LOAD_TOOL,
    ];

    const effectiveConfig: ToolFilterConfig = {
      ...filterConfig,
      alwaysIncludeTools: [
        ...mcpSearchTools,
        // T37: sub-agent delegation is reserved unconditionally —
        // a user who trimmed `mightyMax.alwaysIncludeTools` must
        // not lose it. Ordered FIRST so `filterTools` emits the
        // sub-agent tools before the rest of the pinned set when
        // the budget is exhausted.
        ...MANDATORY_ALWAYS_INCLUDE_TOOLS,
        ...filterConfig.alwaysIncludeTools,
        ...mcpSelection.included,
      ],
    };
    const filterDecision = filterTools(allTools, historyToolNames, effectiveConfig, {
      prompt: latestUserPromptText(messages),
      usage: this.toolUsageStats,
      strategy: coerceToolFilterStrategy(this.readMightyMaxSetting('toolFilterStrategy')),
    });
    const keptTools = filterDecision.kept
      .map((name) => allTools.find((t) => t.name === name))
      .filter((t): t is ChatTool => t !== undefined);
    if (filterDecision.dropped.length > 0) {
      const scores = filterDecision.scores ?? {};
      this.logger.warn('Smart tool filtering dropped tools', {
        droppedCount: filterDecision.dropped.length,
        droppedNames: filterDecision.dropped,
        topScoredTools: filterDecision.kept
          .filter((name) => scores[name] !== undefined)
          .slice(0, 5)
          .map((name) => ({ name, score: (scores[name] ?? 0).toFixed(3) })),
      });
    }
    const tools = keptTools;
    const miniMaxTools = tools.length > 0 ? mapToolsToMiniMax(tools) : undefined;

    // Convert vscode.LanguageModelChatToolMode to ChatToolMode
    let toolMode: ChatToolMode | undefined;
    if (options.toolMode === vscode.LanguageModelChatToolMode.Auto) {
      toolMode = 'auto';
    } else if (options.toolMode === vscode.LanguageModelChatToolMode.Required) {
      toolMode = 'required';
    }

    const toolChoice = toolMode !== undefined ? mapToolModeToChoice(toolMode) : undefined;

    // Per-model sampling parameters (opencode `transform.ts:286-334`).
    // The M-series is tuned at temp=1.0, topP=0.95, topK=20-40; sending
    // the upstream default produces noticeably different outputs.
    const sampler = getModelSampler(model.id);
    // `mightyMax.maxOutputTokens` bounds an agent turn so it cannot
    // burn the whole context window; the catalog budget is the ceiling.
    const ceiling = getMaxTokensForModel(
      model.id,
      this.readMaxOutputTokens(),
      modelInfo?.maxOutputTokens,
    );
    // M3 native thinking: opt the model in to its reasoning block
    // (Anthropic interface defaults thinking OFF, unlike Chat
    // Completions). Without this, M3 rushes the first tool call.
    //
    // For M3.1-Flash this ALSO carries the `output_config.effort`
    // depth knob (the spec: M3.1-Flash always thinks and rejects
    // `thinking: { type: 'disabled' }` with 400, so `getThinkingConfig`
    // clamps the mode and surfaces the depth here instead).
    const modelConfiguration = (
      options as { modelConfiguration?: Readonly<Record<string, unknown>> }
    ).modelConfiguration;
    const thinkingMode = modelConfiguration?.['thinkingMode'] === 'disabled' ||
      modelConfiguration?.['thinkingMode'] === 'adaptive'
      ? modelConfiguration['thinkingMode']
      : this.readM3ThinkingMode();
    const plannedThinking = getThinkingConfig(
      model.id,
      thinkingStyle,
      ceiling,
      thinkingMode,
      this.resolveRequestedEffort(modelConfiguration),
    );
    // MiniMax 400s when input + max_tokens overflows the context window,
    // so shrink the ceiling as the conversation grows, pre-deducting
    // the reasoning the turn is expected to spend.
    //
    // Emergency path: if sizing the request throws (an unserializable
    // tool schema, say), send it with reasoning off and the floor
    // budget rather than failing the turn.
    let emergency = false;
    let contextClamped = ceiling;
    try {
      if (modelInfo !== undefined) {
        const contextWindow = modelInfo.maxInputTokens + modelInfo.maxOutputTokens;
        contextClamped = clampMaxTokensToContext(
          ceiling,
          contextWindow,
          await this.resolveInputTokens(model.id, mappingResult, miniMaxTools, contextWindow, token),
          thinkingReserveTokens(plannedThinking?.thinking.type, plannedThinking?.outputConfig?.effort),
        );
      }
    } catch (err) {
      if (token.isCancellationRequested) throw err;
      emergency = true;
      contextClamped = Math.min(ceiling, DYNAMIC_MAX_TOKENS_FLOOR);
      this.logger.warn('Request sizing failed; sending with reasoning off and the floor budget', {
        error: err instanceof Error ? err.message : String(err),
        maxTokens: contextClamped,
      });
    }
    const thinkingConfig = emergency ? undefined : plannedThinking;
    if (contextClamped < ceiling) {
      this.logger.info('max_tokens reduced to fit the context window', {
        ceiling,
        maxTokens: contextClamped,
      });
    }
    // Host-owned output cap by thinking depth: reasoning tokens count
    // against max_tokens, so a shallow effort bounds how long the
    // server can think regardless of what it decides adaptively.
    const effortCapped = capMaxTokensForEffort(contextClamped, thinkingConfig?.outputConfig?.effort);
    // Hard stop: a rolling output-token allowance that bounds total
    // spend across turns whatever the model decides to think.
    const budgetRemaining = this.outputBudgetRemaining();
    if (budgetRemaining === 0) {
      throw new Error(
        'Mighty Max output-token budget exhausted (mightyMax.outputTokenBudget). ' +
          'It refills as turns age out of the window; raise or set it to 0 to lift the limit.',
      );
    }
    const maxTokens = Math.min(effortCapped, budgetRemaining ?? effortCapped);
    if (maxTokens < contextClamped) {
      this.logger.info('max_tokens capped by effort or output budget', {
        effort: thinkingConfig?.outputConfig?.effort,
        maxTokens,
      });
    }
    if (isM31FlashFamily(model.id) && thinkingMode === 'disabled') {
      // A user with `m3ThinkingMode: 'disabled'` on M3.1-Flash
      // would otherwise get an unexplained HTTP 400 on every turn.
      this.logger.info('M3.1-Flash always thinks — ignoring m3ThinkingMode=disabled', {
        model: model.id,
      });
    }
    const cacheTtl = this.readCacheTtl();
    // User-overridable system prompt.
    let systemPrompt = this.readSystemPromptOverride();

    // Turn discipline: when the turn has made nothing but reads, or has
    // made the same call over and over, tell the model to stop and act.
    // The directive rides on the system prompt because that is the one
    // place a standing instruction survives every turn of the loop.
    const discipline = assessTurnDiscipline(collectCurrentTurnToolCalls(messages));
    if (discipline.stalled && discipline.directive !== undefined) {
      systemPrompt = `${systemPrompt}\n\n${discipline.directive}`;
      this.logger.info('Turn discipline guard fired', {
        readRun: discipline.readRun,
        repeatedCall: discipline.repeatedCall,
      });
    }

    // Build the request (conditionally include tools/toolChoice/sampling)
    const request: MiniMaxCompletionRequest = {
      model: wireId,
      messages: mappingResult.messages.filter((m) => m.role !== undefined),
      ...(miniMaxTools !== undefined ? { tools: miniMaxTools } : {}),
      ...(toolChoice !== undefined ? { toolChoice } : {}),
      temperature: sampler.temperature,
      topP: sampler.topP,
      topK: sampler.topK,
      maxTokens,
      ...(cacheTtl !== undefined ? { cacheTtl } : {}),
      stream: true,
      dialect,
      ...(thinkingConfig !== undefined ? { thinking: thinkingConfig.thinking } : {}),
      ...(thinkingConfig?.outputConfig !== undefined
        ? { outputConfig: thinkingConfig.outputConfig }
        : {}),
      ...(systemPrompt.length > 0 ? { systemPrompt } : {}),
      ...(mappingResult.cacheMarkers.length > 0
        ? { cacheMarkers: mappingResult.cacheMarkers }
        : {}),
    };

    this.logger.info('Starting streaming request', {
      model: model.id,
      dialect,
      messageCount: request.messages.length,
      toolCount: tools.length,
      toolMode,
      tools: tools.map((t) => t.name),
      temperature: sampler.temperature,
      topP: sampler.topP,
      topK: sampler.topK,
      maxTokens,
      thinkingEnabled: thinkingConfig !== undefined,
      cacheMarkers: mappingResult.cacheMarkers.length,
    });

    // Content-review gating: hold output until the stream's verdict
    // when `streamUnreviewedOutput` is off.
    const gate: ReviewGate = createReviewGate(
      progress,
      this.readMightyMaxSetting('streamUnreviewedOutput') === false,
    );
    let finalFinishReason: string | undefined;
    try {
      // Convert CancellationToken to AbortSignal. Each attempt
      // gets its own AbortController so that an auth failure on
      // attempt N cleanly tears down that attempt's stream before
      // attempt N+1 opens a new connection.
      let pumpResult: Awaited<ReturnType<typeof pumpProviderStream>> | undefined;
      const attemptedSlots: KeySlot[] = [];

      // T25 multi-key rotation: try the active key first; on
      // `kind:'auth'` (401/403) the transport signals a credential
      // problem, so mark that slot unhealthy and transparently
      // retry with the next healthy slot. We never fall through
      // on rate-limit/network/etc. — those are not credential
      // problems and the transport's own retry budget already
      // exhausted itself.
      // The `let pick: KeyPick | undefined` annotation is necessary
      // because TS narrows the type from `initialPick` (a let-bound
      // union) to `KeyPick` after the first non-undefined assignment.
      let pick: KeyPick | undefined = initialPick;
      let lastError: MiniMaxClientError | undefined;
      // T44 — a reasoning loop that produced nothing the user or the
      // tool loop can use is retried once, exactly as upstream's
      // `loopRetries: 1` does. A loop in the VISIBLE text is not
      // retried: the user has already seen those words, and
      // replaying them would duplicate output.
      let loopRetried = false;
      while (pick !== undefined) {
        const attemptController = new AbortController();
        const onCancel = token.onCancellationRequested(() => attemptController.abort());
        attemptedSlots.push(pick.slot);
        // T44 — a reasoning-loop retry re-enters this loop with the
        // SAME slot (the credential was never at fault). Pushing the
        // slot again would make `attemptedSlots` hold it twice, and
        // the fallback bookkeeping below reads the penultimate entry
        // as "the slot we fell back FROM" — it would report a
        // fallback from a slot to itself. Keep one entry per slot.
        if (attemptedSlots.length > 1 && attemptedSlots[attemptedSlots.length - 2] === pick.slot) {
          attemptedSlots.pop();
        }
        // T44 — the guard for this attempt. Kept in a variable so the
        // catch below can ask whether the reply had already spoken
        // when it looped.
        const loopGuard = new ReplyLoopGuard();
        try {
          // T19 stream-pump extraction: every terminal-path flush,
          // thinking-vs-text routing, and usage-not-as-text invariant
          // lives in `src/providers/stream-pump.ts`. The pump is
          // the single place these rules are enforced.
          pumpResult = await pumpProviderStream({
            events: this.client.streamCompletion(
              request,
              pick.key,
              attemptController.signal,
              this.logger,
            ),
            progress: gate.progress,
            thinkingStyle,
            logger: this.logger,
            recordToolUsage: (name) => this.recordToolUsage(name),
            // T44 — cut the reply when its reasoning or text loops.
            loopGuard,
          });
          // Success: clear any pending cooldown for this slot.
          this.keyProvider.markSucceeded(pick.slot);
          if (pick.fellBack) {
            // T27 sticky fallback: promote the winner so the next
            // turn hits it instead of reverting to the failed slot.
            await this.keyProvider.setActiveSlot(pick.slot);
            // T32 — record the most-recent successful fallback so the
            // status-bar dashboard can surface "Last fallback: slot X
            // · Ym ago" in its tooltip. `attemptedSlots` already
            // contains the failed slot(s) we tried before this one
            // succeeded; the most-recent failed slot is its penultimate
            // entry. If only one slot was tried (the active one
            // succeeded with `fellBack:false` we wouldn't be here) the
            // invariant is `attemptedSlots.length >= 2`.
            const fellBackFrom = attemptedSlots[attemptedSlots.length - 2];
            if (fellBackFrom !== undefined) {
              this.keyProvider.recordFallback(pick.slot, fellBackFrom, Date.now());
            }
            this.logger.info('Key fallback succeeded', {
              triedSlots: attemptedSlots,
              winningSlot: pick.slot,
              newActiveSlot: pick.slot,
            });
          }
          lastError = undefined;
          finalFinishReason = pumpResult.finishReason;
          break;
        } catch (err) {
          // Cancellation: never mark or rotate, just propagate.
          if (attemptController.signal.aborted) {
            throw err;
          }
          // T44 — the reply looped. When the loop was in the
          // REASONING and the reply had not yet said anything the
          // user or the tool loop could use, the request is asked
          // again once (upstream's `loopRetries: 1`). A loop in the
          // visible text is not retried — those words have already
          // been shown, and replaying them would duplicate output.
          if (err instanceof ReplyLoopError) {
            if (err.trip.reasoning && !loopGuard.spoke && !loopRetried) {
              loopRetried = true;
              this.logger.warn('Reasoning looped before saying anything — retrying once', {
                model: model.id,
                reasoning: err.trip.reasoning,
                units: err.trip.units.length,
              });
              continue;
            }
            this.logger.warn('Reply looped — ending the turn', {
              model: model.id,
              reasoning: err.trip.reasoning,
              runOn: err.trip.runOn,
              units: err.trip.units.length,
            });
            throw new Error(err.message);
          }
          // Non-MiniMax errors: re-throw (caller-visible programming
          // error, not a transport-class issue).
          if (!(err instanceof MiniMaxClientError)) {
            throw err;
          }
          if (!this.isAutoRotationEnabled()) {
            // Auto-rotation is off (T25 setting). Surface the failure
            // directly to the user. Auth failures get an actionable
            // hint that points at the manage command; other kinds
            // surface with their raw envelope so the user can see
            // the 429 / network / 5xx message verbatim.
            if (err.kind === 'auth') {
              this.logger.warn('Auth failure with auto-rotation disabled — surfacing to user', {
                failedSlot: pick.slot,
                status: err.status,
              });
              throw new Error(
                'MiniMax rejected the active API key (auth). Auto-rotation is disabled ' +
                  '(mightyMax.enableAutoKeyRotation = false); run "Mighty Max: Manage" ' +
                  'and either pick a different slot under "Manage API keys > Active slot" ' +
                  'or set a new key, then retry.',
              );
            }
            this.logger.warn(
              `MiniMax ${err.kind} with auto-rotation disabled — surfacing to user`,
              {
                failedSlot: pick.slot,
                kind: err.kind,
                status: err.status,
              },
            );
            throw err;
          }
          // T27 — auto-rotation on: markFailed for ANY MiniMax failure
          // kind (auth / rate-limit / network / http / other), then
          // try the next healthy slot. The cooldown durations in
          // `key-pool.ts` are kind-specific, so a 429 gets the
          // rate-limit cooldown and a network blip gets the
          // short network cooldown. MiniMax kinds without a direct
          // FailureKind counterpart (`parse` / `abandoned`) collapse
          // to `'other'` for cooldown accounting.
          if (err.kind === 'abort') {
            // Cancellation is intentional — never penalize the slot.
            throw err;
          }
          if (err.kind === 'http') {
            // T44 — an HTTP error is a property of the REQUEST, not of
            // the credential. The transport already spent its retry
            // budget on 5xx / 429 (see `src/adapters/transport.ts`), so
            // by the time the failure reaches here the same payload
            // was refused repeatedly. Rotating to another key would
            // repeat the identical request against another account
            // and burn the whole pool.
            //
            // Observed 2026-10-01: a 269k-character history was
            // refused with `unknown error, 510 (1000)` 30 times in a
            // row, and each refusal rotated the key pool — 7 "API key
            // failed (http), falling back" lines for a single logical
            // request. The keys were fine; the payload was too big.
            this.logger.warn('HTTP error — not rotating keys (request-level failure)', {
              failedSlot: pick.slot,
              kind: err.kind,
              status: err.status,
            });
            throw new Error(
              `MiniMax rejected the request with HTTP ${err.status ?? 'error'}: ${err.message}. ` +
                'This is a request-level failure, not an API-key problem, so the other keys ' +
                'were left alone. Retrying the same request will not help — try a smaller ' +
                'task, or raise the history budget (mightyMax.historyMaxChars) if the ' +
                'conversation has grown very long.',
            );
          }
          this.keyProvider.markFailed(pick.slot, mapErrorKindToFailureKind(err.kind));
          this.logger.warn(`API key failed (${err.kind}), falling back`, {
            failedSlot: pick.slot,
            kind: err.kind,
            status: err.status,
          });
          lastError = err;
          const nextPick = await this.keyProvider.pickKey();
          if (nextPick === undefined) {
            // No more healthy slots — mark the loop as "exhausted"
            // so the post-loop surface block runs with `lastError`
            // set to the most recent failure.
            pick = undefined;
            break;
          }
          pick = nextPick;
          continue;
        } finally {
          onCancel.dispose();
        }
      }

      if (pumpResult === undefined) {
        if (lastError !== undefined) {
          throw lastError;
        }
        throw new Error(
          'All stored MiniMax API keys are in cooldown. ' +
            'Use "Manage Mighty Max" to inspect key health or add a new key.',
        );
      }

      if (pumpResult.usage !== undefined) {
        this.recentTurnUsage?.record(pumpResult.usage);
        this.outputBudget.record(pumpResult.usage.completionTokens ?? 0, Date.now());
      }

      // Overthinking guard: the turn spent its whole output budget on
      // reasoning and produced nothing the user or the tool loop can
      // use. Thinking is never rendered as an answer, so retrying once
      // with reasoning turned off (M3) or at its shallowest (M3.1-Flash,
      // which rejects `disabled`) cannot duplicate visible output.
      const retryRequest =
        pick !== undefined &&
        pumpResult.finishReason === 'length' &&
        pumpResult.text.length === 0 &&
        pumpResult.toolCallIds.length === 0 &&
        pumpResult.thinking !== undefined
          ? this.buildNoThinkingRetry(
              request,
              model.id,
              Math.min(contextClamped, this.outputBudgetRemaining() ?? contextClamped),
            )
          : undefined;
      if (pick !== undefined && retryRequest !== undefined) {
        this.logger.warn('Turn exhausted max_tokens on reasoning alone; retrying with reduced thinking', {
          model: model.id,
          maxTokens: request.maxTokens,
        });
        const retryController = new AbortController();
        const onRetryCancel = token.onCancellationRequested(() => retryController.abort());
        try {
          pumpResult = await pumpProviderStream({
            events: this.client.streamCompletion(
              retryRequest,
              pick.key,
              retryController.signal,
              this.logger,
            ),
            progress: gate.progress,
            thinkingStyle,
            logger: this.logger,
            recordToolUsage: (name) => this.recordToolUsage(name),
            // T44 — the retry is a fresh reply; it gets its own guard.
            loopGuard: new ReplyLoopGuard(),
          });
          if (pumpResult.usage !== undefined) {
            this.recentTurnUsage?.record(pumpResult.usage);
            this.outputBudget.record(pumpResult.usage.completionTokens ?? 0, Date.now());
          }
          finalFinishReason = pumpResult.finishReason;
        } finally {
          onRetryCancel.dispose();
        }
      }

      // Cache the thinking block if we captured one, keyed by message content hash.
      if (pumpResult.thinking && (pumpResult.text || pumpResult.toolCallIds.length > 0)) {
        const cacheKey = this.generateMessageHash(
          pumpResult.text,
          [...pumpResult.toolCallIds],
          model.id,
        );
        this.thinkingCache.set(cacheKey, pumpResult.thinking);
        this.logger.debug('Cached thinking block', {
          cacheKey,
          thinkingLength: pumpResult.thinking.thinking.length,
          hasSignature: !!pumpResult.thinking.signature,
        });
      }

      this.logger.debug('Streaming request completed', { model: model.id });
    } catch (err) {
      if (err instanceof MiniMaxClientError) {
        this.logger.error('MiniMax client error', err, { kind: err.kind, status: err.status });
        // Abandoned requests get a distinct, user-facing message:
        // the model returned a "I'll build X now" / planning turn
        // but the tool loop never executed. Telling the user to
        // retry is more useful than the generic `MiniMax API
        // error (abandoned): ...` envelope.
        if (err.kind === 'abandoned') {
          throw new Error(
            'The model started a response but its tool loop was interrupted ' +
              'before any tool calls could run. Try again — if the issue persists, ' +
              'the model may be hitting a context-window or rate-limit ceiling.',
          );
        }
        // Stalls get the same treatment: the watchdog cut a
        // connection the server left hanging (no response headers,
        // or an open stream that went silent). Silent-before-first-
        // event stalls were already retried by the transport, so by
        // the time one reaches here the server is genuinely
        // unresponsive — telling the user that beats the generic
        // envelope.
        if (err.kind === 'stall') {
          throw new Error(
            'The MiniMax server stopped responding, so the request was cut off ' +
              'instead of hanging. Try again — if this keeps happening, the ' +
              'MiniMax API is likely degraded right now.',
          );
        }
        // Network errors reaching here already spent the transport's
        // retry budget (or delivered partial content, where a retry
        // would duplicate it). The raw undici message ("terminated",
        // "fetch failed") is too cryptic to stand alone.
        if (err.kind === 'network') {
          throw new Error(
            `The connection to MiniMax dropped before the response completed (${err.message}). ` +
              'Safe retries were already attempted. Try again — if this keeps ' +
              'happening, the MiniMax API is likely degraded right now.',
          );
        }
        throw new Error(`MiniMax API error (${err.kind}): ${err.message}`);
      }
      throw err;
    } finally {
      gate.release(finalFinishReason);
    }
  }

  // Issue #46 (T26): The public `LanguageModelChatProvider` API does
  // not currently give third-party providers a direct path to the
  // chat-widget's context-usage gauge (that gauge reads
  // `response.usage`, populated only by the `vscode.chat`
  // participant API's `stream.usage()`). VS Code can still invoke
  // `provideTokenCount` very frequently while preparing and updating
  // chat UI state — see the llama.vscode reference impl for the
  // warning: "Do not make network round-trips here." So we keep this
  // pure: a `chars / 4` heuristic that matches the convention used
  // by opencode, llama.vscode, and most BYOK providers.
  //
  // The whole body is wrapped in `try`/`catch` because a thrown
  // error here is silently swallowed by the chat host and shows up
  // as `0` in every UI surface that depends on it (inline token
  // counters, etc.). A typo, a missing part-type branch, or a
  // model id the catalog doesn't know must never produce 0.
  async provideTokenCount(
    model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    token: vscode.CancellationToken,
  ): Promise<number> {
    try {
      const content = typeof text === 'string' ? text : extractMessageText(text);
      if (typeof text === 'string' && content.length === 0) {
        return 0;
      }

      const modelInfo = await this.catalog.getModel(model.id);
      const fallback = estimateTokenCount(content, modelInfo?.thinkingStyle === 'anthropic');
      if (!this.canUseNativeTokenCount(model.id)) {
        return fallback;
      }

      const domainMessage =
        typeof text === 'string'
          ? ({ role: 'user', content: [{ type: 'text', value: text }] } satisfies ChatMessage)
          : vscodeToDomainMessage(text);
      const mapped = mapRequestToMiniMax(
        {
          id: model.id,
          thinkingStyle: modelInfo?.thinkingStyle ?? 'anthropic',
          videoInput: modelInfo?.capabilities.videoInput,
        },
        [domainMessage],
        {
          toolResultMaxChars: this.readToolResultMaxChars(),
          // A single message is well under any sane budget, but
          // pass the value so the mapper call shape stays
          // identical to the streaming path.
          historyMaxChars: this.readHistoryMaxChars(),
        },
      );
      if (mapped.messages.length === 0) {
        return fallback;
      }
      const request: MiniMaxTokenCountRequest = {
        model: model.id,
        messages: mapped.messages,
        systemPrompt: this.readSystemPromptOverride(),
        ...(mapped.cacheMarkers.length > 0 ? { cacheMarkers: mapped.cacheMarkers } : {}),
      };
      const cacheKey = this.nativeTokenCountCacheKey(request);
      return await this.getNativeTokenCount(cacheKey, request, token, fallback);
    } catch (err) {
      // Defensive: VS Code's chat host swallows errors from
      // `provideTokenCount` and surfaces 0 to every consumer. A
      // catch here means we degrade to a non-zero estimate instead
      // of disappearing entirely.
      this.logger.warn('provideTokenCount failed; falling back to 1', {
        error: String(err),
        modelId: model.id,
      });
      return 1;
    }
  }

  dispose(): void {
    for (const d of this.disposables.splice(0)) d.dispose();
    this.changeEmitter.dispose();
    this.thinkingCache.clear();
    this.nativeTokenCountCache.clear();
    this.nativeTokenCountInFlight.clear();
    this.compactionCache.clear();
    this.outputBudget.clear();
    this.recentTurnUsage?.clear();
    this.toolUsageStats.clear();
    this.mcpRecency?.clear();
  }

  /**
   * Request for the one-shot retry after a reasoning-only `length`
   * stop: thinking off for M3, `low` effort for M3.1-Flash (which
   * 400s on `disabled`), with the full context-clamped output budget.
   * Returns undefined when the request has no further thinking to shed.
   */
  private buildNoThinkingRetry(
    request: MiniMaxCompletionRequest,
    modelId: string,
    maxTokens: number,
  ): MiniMaxCompletionRequest | undefined {
    if (request.thinking === undefined || maxTokens <= 0) return undefined;
    if (isM31FlashFamily(modelId)) {
      if (request.outputConfig?.effort === 'low' && maxTokens <= (request.maxTokens ?? 0)) return undefined;
      return { ...request, maxTokens, outputConfig: { effort: 'low' } };
    }
    if (request.thinking.type === 'disabled') return undefined;
    const { outputConfig: _drop, ...rest } = request;
    void _drop;
    return { ...rest, maxTokens, thinking: { type: 'disabled' } };
  }

  /**
   * Input-token count for the max_tokens clamp. The chars/3 heuristic
   * is pessimistic and only matters near the window limit, so the
   * native `count_tokens` call (cached, throttled) is spent only once
   * the estimate passes half the window; any failure keeps the estimate.
   */
  private async resolveInputTokens(
    modelId: string,
    mapped: { messages: MiniMaxCompletionRequest['messages']; cacheMarkers: ReadonlyArray<number> },
    tools: MiniMaxCompletionRequest['tools'],
    contextWindow: number,
    token: vscode.CancellationToken,
  ): Promise<number> {
    const systemPrompt = this.readSystemPromptOverride();
    const estimate = estimateInputTokens(mapped.messages, tools, systemPrompt);
    if (estimate < contextWindow / 2 || !this.canUseNativeTokenCount(modelId)) return estimate;
    const request: MiniMaxTokenCountRequest = {
      model: modelId,
      messages: mapped.messages.filter((m) => m.role !== undefined),
      ...(tools !== undefined ? { tools } : {}),
      systemPrompt,
      ...(mapped.cacheMarkers.length > 0 ? { cacheMarkers: mapped.cacheMarkers } : {}),
    };
    return this.getNativeTokenCount(this.nativeTokenCountCacheKey(request), request, token, estimate);
  }

  /** `mightyMax.enableContextCompaction`: summarize pruned history (default on). */
  private readCompactionEnabled(): boolean {
    return this.readMightyMaxSetting('enableContextCompaction') !== false;
  }

  /** Tokens left in the rolling output budget, or undefined when it is off. */
  private outputBudgetRemaining(): number | undefined {
    const tokens = this.readMightyMaxSetting('outputTokenBudget');
    const minutes = this.readMightyMaxSetting('outputBudgetWindowMinutes');
    return this.outputBudget.remaining(
      {
        tokens: typeof tokens === 'number' && Number.isFinite(tokens) ? Math.floor(tokens) : 0,
        windowMs:
          (typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? minutes : 60) *
          60_000,
      },
      Date.now(),
    );
  }

  /**
   * Summarize the exchanges the history pruner dropped. Cached by
   * dropped-prefix hash, so a growing conversation only pays to fold
   * its newly dropped tail into the previous summary. Fails open: any
   * error returns the best cached summary, or undefined (plain pruning).
   */
  private async summarizeDropped(
    wireId: string,
    thinkingStyle: ThinkingStyle,
    dialect: ReturnType<typeof dialectForModel>,
    dropped: ReadonlyArray<MiniMaxWireMessage>,
    token: vscode.CancellationToken,
  ): Promise<string | undefined> {
    const keys = prefixKeys(wireId, dropped);
    const hit = this.compactionCache.find(keys);
    if (hit !== undefined && hit.covered === dropped.length) return hit.summary;
    const controller = new AbortController();
    const onCancel = token.onCancellationRequested(() => controller.abort());
    try {
      const pick = await this.keyProvider.pickKey();
      if (pick === undefined) return hit?.summary;
      const budget = this.outputBudgetRemaining();
      if (budget !== undefined && budget < 1_024) return hit?.summary;
      const prompt =
        COMPACTION_INSTRUCTIONS +
        (hit === undefined
          ? '\n\nConversation to summarize:\n'
          : `\n\nExisting summary:\n${hit.summary}\n\nNew turns to fold into it:\n`) +
        renderTranscript(dropped.slice(hit?.covered ?? 0));
      const thinking = getThinkingConfig(wireId, thinkingStyle, 4_096, 'disabled', 'low');
      const request: MiniMaxCompletionRequest = {
        model: wireId,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
        maxTokens: Math.min(4_096, budget ?? 4_096),
        stream: true,
        dialect,
        ...(thinking !== undefined ? { thinking: thinking.thinking } : {}),
        ...(thinking?.outputConfig !== undefined ? { outputConfig: thinking.outputConfig } : {}),
      };
      let summary = '';
      for await (const event of this.client.streamCompletion(
        request,
        pick.key,
        controller.signal,
        this.logger,
      )) {
        if (event.textDelta !== undefined) summary += event.textDelta;
        if (event.usage?.completionTokens !== undefined) {
          this.outputBudget.record(event.usage.completionTokens, Date.now());
        }
        if (event.error !== undefined) throw new Error(event.error.message);
      }
      summary = summary.trim().slice(0, 12_000);
      if (summary.length === 0) return hit?.summary;
      const lastKey = keys[keys.length - 1];
      if (lastKey !== undefined) this.compactionCache.set(lastKey, summary);
      this.logger.info('Compacted pruned history into a summary', {
        droppedMessages: dropped.length,
        summaryChars: summary.length,
        incremental: hit !== undefined,
      });
      return summary;
    } catch (err) {
      if (controller.signal.aborted) throw err;
      this.logger.warn('History compaction failed; falling back to plain pruning', {
        error: err instanceof Error ? err.message : String(err),
      });
      return hit?.summary;
    } finally {
      onCancel.dispose();
    }
  }

  private readM3ThinkingMode(): M3ThinkingMode {
    const raw = this.readMightyMaxSetting('m3ThinkingMode');
    return raw === 'disabled' ? 'disabled' : 'adaptive';
  }

  /**
   * Read `mightyMax.m31ThinkingEffort` (M3.1-Flash thinking depth).
   *
   * Falls back to `DEFAULT_THINKING_EFFORT` on an unknown value so
   * a typo or a future MiniMax-only level degrades to the spec's own
   * default (`medium`) rather than 400-ing the request.
   */
  private readM31ThinkingEffort(): ThinkingEffort {
    return (
      coerceThinkingEffort(this.readMightyMaxSetting('m31ThinkingEffort')) ??
      DEFAULT_THINKING_EFFORT
    );
  }

  /**
   * Resolve the thinking depth for one request.
   *
   * The host's reasoning-effort control arrives in
   * `options.modelConfiguration.reasoningEffort` — the ONLY key the
   * workbench reads (`configurationSchema?.properties?.reasoningEffort`)
   * and the only one its own mapper scans for
   * (`["reasoningEffort", "thinkingLevel"]`). The previous
   * `thinkingEffort` key was in neither list, so the host control was
   * inert: raising the thinking level changed nothing and every
   * request fell back to the plugin setting.
   *
   * Two host-side facts shape the resolution:
   *
   *  - The extension host merges the schema `default` into the
   *    stored model configuration (`{...defaults, ...saved}`), so
   *    `modelConfiguration.reasoningEffort` is ALWAYS present. A
   *    value equal to the published default therefore means "the
   *    user has not picked a level", and the plugin setting stays
   *    authoritative — which is what keeps the two in sync. Any
   *    other value is an explicit user choice and wins.
   *  - The host vocabulary is wider than the MiniMax wire
   *    vocabulary (`none`/`minimal`/`ultra` have no direct wire
   *    equivalent), so the value is mapped rather than passed
   *    through. `none` is a hard 400 for M3.1-Flash, which always
   *    thinks, so it falls back to the setting instead of sending a
   *    request the API rejects.
   */
  private resolveRequestedEffort(
    modelConfiguration: Readonly<Record<string, unknown>> | undefined,
  ): ThinkingEffort {
    const settingEffort = this.readM31ThinkingEffort();
    const raw = modelConfiguration?.['reasoningEffort'];
    if (typeof raw !== 'string') return settingEffort;
    // A value equal to the published default means "the user has not
    // overridden it" — the extension host merged the schema `default`
    // into the stored model configuration, so the host always sends
    // SOMETHING. The plugin setting stays authoritative in that case,
    // which is what keeps the two controls in sync.
    if (raw === publishedDefaultForEffort(settingEffort)) return settingEffort;
    return mapHostEffortToWire(raw) ?? settingEffort;
  }

  private readToolResultMaxChars(): number {
    const raw = this.readMightyMaxSetting('toolResultMaxChars');
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return 4096;
    // Keep malformed user configuration from either disabling the safety
    // cap or creating a payload so tiny it consists only of the marker.
    return Math.min(65_536, Math.max(512, Math.floor(raw)));
  }

  /**
   * T40 — total history budget in characters. Bounds the WHOLE
   * request, complementing the per-tool-result cap. A captured
   * 0.9.2 session reached 186 messages / ~269k chars and a hard
   * 500, which the key pool then misread as an auth failure.
   */
  private readHistoryMaxChars(): number {
    const raw = this.readMightyMaxSetting('historyMaxChars');
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_HISTORY_MAX_CHARS;
    // Floor keeps the pruner meaningful; ceiling stays well under
    // the M3 family's 1M-token context so a user cannot configure
    // their way back into the 500 this setting exists to prevent.
    return Math.min(4_000_000, Math.max(8_000, Math.floor(raw)));
  }

  /** `mightyMax.cacheTtl`: `5m` / `1h`, or undefined for the server default. */
  private readCacheTtl(): '5m' | '1h' | undefined {
    const raw = this.readMightyMaxSetting('cacheTtl');
    return raw === '5m' || raw === '1h' ? raw : undefined;
  }

  /** `mightyMax.maxOutputTokens`; undefined falls back to the domain default. */
  private readMaxOutputTokens(): number | undefined {
    const raw = this.readMightyMaxSetting('maxOutputTokens');
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
    return Math.min(128_000, Math.max(4_096, Math.floor(raw)));
  }

  private readMightyMaxSetting(key: string): unknown {
    if (this.configReader !== undefined) return this.configReader(key);
    const ws = (vscode as { workspace?: { getConfiguration?: (s: string) => unknown } }).workspace;
    const config = ws?.getConfiguration?.('mightyMax') as
      { get?: (k: string) => unknown } | undefined;
    return config?.get?.(key);
  }

  /** True only when the native M3 counter is configured and available. */
  private canUseNativeTokenCount(modelId: string): boolean {
    if (this.client.countTokens === undefined || !modelId.toLowerCase().includes('minimax-m3')) {
      return false;
    }
    return this.readMightyMaxSetting('enableNativeTokenCounting') !== false;
  }

  private nativeTokenCountCacheKey(request: MiniMaxTokenCountRequest): string {
    const hasher = createHash('sha256');
    hasher.update(request.model);
    hasher.update('\u0000');
    // Wire messages contain plain JSON data after the provider mapping;
    // JSON.stringify can therefore be used without retaining the prompt.
    hasher.update(JSON.stringify(request));
    return hasher.digest('hex');
  }

  private async getNativeTokenCount(
    cacheKey: string,
    request: MiniMaxTokenCountRequest,
    token: vscode.CancellationToken,
    fallback: number,
  ): Promise<number> {
    const cached = this.nativeTokenCountCache.get(cacheKey);
    if (cached !== undefined) {
      if (cached.expiresAt > Date.now()) {
        this.nativeTokenCountCache.touch(cacheKey);
        return cached.count;
      }
      this.nativeTokenCountCache.delete(cacheKey);
    }

    const existing = this.nativeTokenCountInFlight.get(cacheKey);
    if (existing !== undefined) {
      try {
        return await existing;
      } catch {
        return fallback;
      }
    }

    const now = Date.now();
    if (
      now - this.nativeTokenCountLastNetworkAttemptMs <
      ChatProvider.NATIVE_TOKEN_COUNT_MIN_INTERVAL_MS
    ) {
      return fallback;
    }
    this.nativeTokenCountLastNetworkAttemptMs = now;

    const operation = this.fetchNativeTokenCount(cacheKey, request, token);
    this.nativeTokenCountInFlight.set(cacheKey, operation);
    try {
      return await operation;
    } catch (err) {
      this.logger.debug('Native MiniMax token count unavailable; using heuristic', {
        model: request.model,
        error: err instanceof Error ? err.message : String(err),
      });
      return fallback;
    } finally {
      this.nativeTokenCountInFlight.delete(cacheKey);
    }
  }

  private async fetchNativeTokenCount(
    cacheKey: string,
    request: MiniMaxTokenCountRequest,
    token: vscode.CancellationToken,
  ): Promise<number> {
    const pick = await this.keyProvider.pickKey();
    if (pick === undefined || this.client.countTokens === undefined) {
      throw new Error('No healthy MiniMax API key is available for token counting');
    }
    const controller = new AbortController();
    const onCancel = token.onCancellationRequested(() => controller.abort());
    try {
      const count = await this.client.countTokens(
        request,
        pick.key,
        controller.signal,
        this.logger,
      );
      if (!Number.isFinite(count) || count < 0) {
        throw new Error('MiniMax returned an invalid token count');
      }
      this.nativeTokenCountCache.set(cacheKey, {
        count: Math.floor(count),
        expiresAt: Date.now() + ChatProvider.NATIVE_TOKEN_COUNT_TTL_MS,
      });
      return Math.floor(count);
    } finally {
      onCancel.dispose();
    }
  }

  /**
   * Read the optional `mightyMax.systemPrompt` setting. When the
   * setting is missing or empty, the default M3 preamble is used.
   * The setting accepts a string; whitespace-only values are
   * treated as "not set" and fall back to the default.
   *
   * Defensive: when `vscode.workspace` is unavailable (e.g. in
   * the host-free test harness), falls back to the default rather
   * than throwing — the chat-provider must be safe to construct
   * and exercise in test environments.
   */
  private readSystemPromptOverride(): string {
    const ws = (vscode as { workspace?: { getConfiguration?: (s: string) => unknown } }).workspace;
    if (ws?.getConfiguration === undefined) {
      return ChatProvider.DEFAULT_SYSTEM_PROMPT;
    }
    const config = ws.getConfiguration('mightyMax') as { get?: (k: string) => unknown };
    const raw = config.get?.('systemPrompt');
    if (typeof raw !== 'string') return ChatProvider.DEFAULT_SYSTEM_PROMPT;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return ChatProvider.DEFAULT_SYSTEM_PROMPT;
    return raw;
  }

  /**
   * T25 — read the `mightyMax.enableAutoKeyRotation` setting.
   * Defaults to `true` when the setting is missing or unreadable
   * (host-free test harness, schema drift, etc.) so the
   * transparent-fallback behavior of PR #45 stays the default.
   *
   * Read fresh on every call so flipping the toggle mid-session
   * takes effect on the next request, not after a restart.
   *
   * Tests inject `configReader` via the constructor so they can
   * drive both states without monkey-patching the host's
   * `vscode.workspace` getter.
   */
  private isAutoRotationEnabled(): boolean {
    let raw: unknown;
    if (this.configReader !== undefined) {
      raw = this.configReader('enableAutoKeyRotation');
    } else {
      const ws = (vscode as { workspace?: { getConfiguration?: (s: string) => unknown } })
        .workspace;
      if (ws?.getConfiguration === undefined) return true;
      const config = ws.getConfiguration('mightyMax') as { get?: (k: string) => unknown };
      raw = config.get?.('enableAutoKeyRotation');
    }
    return raw !== false; // default true; explicitly `false` is the only opt-out
  }

  /**
   * Generate a stable sha256 hash for an assistant message. The
   * VS Code chat host does not persist assistant text across
   * rounds (only the tool calls survive in the history), so the
   * cache key is keyed on (model id + tool-call id set) only.
   * The text is intentionally NOT part of the key so a round 2
   * lookup with the same tool calls (and empty text) hits the
   * round 1 entry. The previous implementation joined tool-call
   * ids with a comma; the same call set with different id ordering
   * (a `toString()` artifact) would collide. sha256 makes the key
   * stable across id-order permutations and resistant to the
   * `[object Object]` class of collision in the previous key.
   */
  private generateMessageHash(_text: string, toolCallIds: string[], modelId: string): string {
    const hasher = createHash('sha256');
    hasher.update(modelId);
    hasher.update('\u0000');
    for (const id of toolCallIds) {
      hasher.update(id);
      hasher.update('\u0001');
    }
    return hasher.digest('hex');
  }

  /**
   * Track successful tool calls per name for the session. Read by
   * `filterTools` as the usage half of the relevance/usage score.
   */
  private recordToolUsage(toolName: string): void {
    const current = this.toolUsageStats.get(toolName) ?? 0;
    this.toolUsageStats.set(toolName, current + 1);
  }

  /**
   * Retrieve cached thinking block for an assistant message. Returns
   * undefined if no thinking was cached for this message.
   */
  private getCachedThinking(
    text: string,
    toolCallIds: string[],
    modelId: string,
  ): { thinking: string; signature?: string } | undefined {
    const key = this.generateMessageHash(text, toolCallIds, modelId);
    const value = this.thinkingCache.get(key);
    if (value !== undefined) {
      // Promote to most-recently-used on a hit so a hot
      // thinking block survives long agent loops.
      this.thinkingCache.touch(key);
    }
    return value;
  }

  /**
   * Enrich assistant messages with their cached thinking blocks.
   * This bridges the gap until VS Code can persist thinking blocks
   * in its own history via LanguageModelThinkingPart.
   */
  private enrichWithThinking(
    messages: ReadonlyArray<ChatMessage>,
    modelId: string,
  ): ReadonlyArray<ChatMessage> {
    return messages.map((msg) => {
      if (msg.role !== 'assistant') return msg;

      // Extract text and tool call IDs from this message
      const textParts: string[] = [];
      const toolCallIds: string[] = [];
      for (const part of msg.content) {
        if (part.type === 'text') textParts.push(part.value);
        if (part.type === 'tool-call') toolCallIds.push(part.toolCall.callId);
      }

      // Look up cached thinking
      const cached = this.getCachedThinking(textParts.join('\n'), toolCallIds, modelId);
      if (!cached) return msg;

      // Prepend thinking part to the message content
      const thinkingPart: ChatMessageContentPart = {
        type: 'thinking',
        value: cached.thinking,
      };
      if (cached.signature) {
        (thinkingPart as { type: 'thinking'; value: string; signature?: string }).signature =
          cached.signature;
      }
      const enriched: ChatMessage = {
        ...msg,
        content: [thinkingPart, ...msg.content],
      };
      return enriched;
    });
  }
}

// -----------------------------------------------------------------------------
// Mapping: ModelInfo -> vscode.LanguageModelChatInformation
// -----------------------------------------------------------------------------

/**
 * Map a domain `ModelInfo` to the VS Code `LanguageModelChatInformation`
 * shape. Pure function — no I/O, no side effects — so it can be unit
 * tested independently of the chat provider.
 *
 * Per AGENTS.md: `capabilities.toolCalling` on every agent-capable
 * model is the gate that keeps the model in the agent model picker.
 * We forward `imageInput` from the domain capability.
 *
 * `toolCalling` is forwarded verbatim, which may be a NUMBER: VS Code
 * reads a number as "the model can call tools, and at most this many
 * per request", and uses it to truncate the tool list it hands us.
 * Collapsing it to a boolean here silently discarded that cap while
 * the model picker still advertised it.
 *
 * No version gate is needed. `@types/vscode` 1.125.0 — the version
 * this extension floors at (`engines.vscode: ^1.125.0`) — already
 * declares `LanguageModelChatCapabilities.toolCalling?: boolean |
 * number` and documents the numeric form, so every host we are
 * allowed to run on accepts it. A host that ignores the number and
 * reads it truthily degrades to plain "tools supported", which is the
 * pre-0.11 behaviour, so the failure mode is graceful.
 */
export function toLanguageModelChatInformation(
  entry: ModelInfo,
  options?: { readonly defaultEffort?: ThinkingEffort },
): vscode.LanguageModelChatInformation {
  return {
    id: entry.id,
    name: entry.displayName,
    family: entry.family,
    version: entry.thinkingStyle === 'anthropic' ? '1' : '0',
    maxInputTokens: entry.maxInputTokens,
    maxOutputTokens: entry.maxOutputTokens,
    tooltip: buildTooltip(entry),
    detail: entry.detail,
    capabilities: {
      imageInput: entry.capabilities.imageInput,
      toolCalling: entry.capabilities.toolCalling,
    },
    ...buildConfigurationSchema(entry, options?.defaultEffort ?? DEFAULT_THINKING_EFFORT),
  };
}

/**
 * Per-model picker controls (VS Code's `configurationSchema`). The host
 * renders each property in the model's details pane and hands the
 * chosen values back as `options.modelConfiguration`. The field is
 * outside the stable `@types/vscode` surface, so it is attached as an
 * untyped extra; a host that does not know it ignores it and the
 * `mightyMax.*` settings keep applying.
 *
 * The property KEY matters as much as the value. Verified by string
 * xref against the shipped host bundles:
 *
 *  - The workbench's BYOK `listModels` handler reads
 *    `configurationSchema?.properties?.reasoningEffort` and only
 *    that key. Its `.enum` becomes the model's
 *    `supportedReasoningEfforts` and its `.default` becomes
 *    `defaultReasoningEffort`.
 *  - The workbench maps a chosen effort back onto a schema property
 *    with `Bir()`, which scans `["reasoningEffort", "thinkingLevel"]`
 *    in that order and takes the first whose `enum` contains the
 *    value.
 *
 * So the effort MUST be published under `reasoningEffort`. The
 * previous `thinkingEffort` key was never in either list, which
 * meant the host's reasoning-effort control had nothing to bind to:
 * raising the effort level did nothing, because the host never sent
 * a value back and the plugin always fell through to the
 * `mightyMax.m31ThinkingEffort` setting.
 *
 * The published enum is restricted to the host's canonical effort
 * vocabulary (`HOST_EFFORT_MAPPABLE_VALUES`) because the agent host
 * filters a provider-advertised enum against that set and silently
 * drops anything outside it.
 */
function buildConfigurationSchema(
  entry: ModelInfo,
  defaultEffort: ThinkingEffort,
): Record<string, unknown> {
  if (entry.thinkingStyle !== 'anthropic') return {};
  if (isM31FlashFamily(entry.id)) {
    return {
      configurationSchema: {
        properties: {
          reasoningEffort: {
            type: 'string',
            title: 'Thinking effort',
            description:
              'How deeply the model reasons. Higher levels think longer; the effort is clamped to high on the wire.',
            enum: [...PUBLISHED_EFFORT_VALUES],
            default: publishedDefaultForEffort(defaultEffort),
            group: 'navigation',
          },
        },
      },
    };
  }
  return {
    configurationSchema: {
      properties: {
        thinkingMode: {
          type: 'string',
          title: 'Thinking',
          description: 'Adaptive lets the model decide when to think; disabled turns thinking off.',
          enum: ['adaptive', 'disabled'],
          default: 'adaptive',
          group: 'navigation',
        },
      },
    },
  };
}

function buildTooltip(entry: ModelInfo): string {
  const lines = [
    `${entry.displayName} (${entry.id})`,
    `Family: ${entry.family}`,
    `Context: ${entry.maxInputTokens.toLocaleString()} input / ${entry.maxOutputTokens.toLocaleString()} output`,
    `Thinking: ${entry.capabilities.thinking ? `yes (${entry.thinkingStyle})` : 'no'}`,
    `Image input: ${entry.capabilities.imageInput ? 'yes' : 'no'}`,
  ];
  return lines.join('\n');
}

// -----------------------------------------------------------------------------
// Helper: VS Code -> Domain conversions
// -----------------------------------------------------------------------------

/**
 * MIME types Copilot Chat uses on `LanguageModelDataPart` to carry
 * provider-directed metadata rather than model-visible content. The
 * agent stamps prompt-cache breakpoints into message content —
 * including inside `LanguageModelToolResultPart` content arrays —
 * as `LanguageModelDataPart(encode("ephemeral"), "cache_control")`.
 * These must never reach the JSON-encode fallback below: stringifying
 * a data part serializes its `Uint8Array` as a `{"0":101,...}` byte
 * map, which lands in the model-visible tool output as
 * `{"mimeType":"cache_control","data":{...}}` garbage (models read
 * it as an injection attempt). The set mirrors the special-mime enum
 * in the built-in Copilot extension (cacheControl / statefulMarker /
 * thinking / contextManagement / phaseData / usage).
 */
const METADATA_DATA_PART_MIMES = new Set([
  'cache_control',
  'stateful_marker',
  'thinking',
  'context_management',
  'phase_data',
  'usage',
]);

/**
 * Recognize a `LanguageModelDataPart` structurally rather than via
 * `instanceof` — hosts and test stubs that predate the class (it
 * landed in `@types/vscode` 1.99+) and cross-realm instances all
 * still match on the `{mimeType: string, data: Uint8Array}` shape,
 * which is the only part of the contract the converter consumes.
 */
function asDataPart(c: unknown): { mimeType: string; data: Uint8Array } | undefined {
  if (
    typeof c === 'object' &&
    c !== null &&
    typeof (c as { mimeType?: unknown }).mimeType === 'string' &&
    (c as { data?: unknown }).data instanceof Uint8Array
  ) {
    return c as { mimeType: string; data: Uint8Array };
  }
  return undefined;
}

/**
 * Convert a VS Code chat message to the domain `ChatMessage` format.
 * This is a thin struct-by-struct copy that mirrors the shapes.
 */
/**
 * Convert a VS Code chat message to the domain `ChatMessage` format.
 * This is a thin struct-by-struct copy that mirrors the shapes.
 *
 * Exported for unit testing — the `tool-result` content
 * normalization (in particular, the JSON-encode fallback for
 * non-text content) is a security-relevant boundary that
 * benefits from direct regression coverage.
 */
export function vscodeToDomainMessage(msg: vscode.LanguageModelChatRequestMessage): ChatMessage {
  const role = msg.role === vscode.LanguageModelChatMessageRole.User ? 'user' : 'assistant';

  const content: ChatMessageContentPart[] = [];

  // Handle content that can be string or array
  const msgContent =
    typeof msg.content === 'string' ? [new vscode.LanguageModelTextPart(msg.content)] : msg.content;

  for (const part of msgContent) {
    if (part instanceof vscode.LanguageModelTextPart) {
      // Drop empty text parts at the boundary. VS Code sends
      // `LanguageModelTextPart('')` for any assistant turn that
      // emitted only thinking or only tool calls (the visible
      // text slot is empty by design — the model produced no
      // visible text that turn). Routing the empty text part
      // through the mapper triggers an `anthropic: empty
      // assistant text part dropped` warning per historical
      // assistant message on every request, which is pure
      // noise in the Mighty Max output channel — observed in
      // the autonomous-dev session of 2026-09-03, where the
      // history had 23 such assistant turns and each request
      // re-emitted 23 identical warnings. Suppressing the empty
      // text at the conversion boundary keeps the warning
      // surface reserved for genuinely malformed content.
      if (part.value.length === 0) continue;
      content.push({ type: 'text', value: part.value });
    } else if (part instanceof vscode.LanguageModelToolCallPart) {
      content.push({
        type: 'tool-call',
        toolCall: {
          callId: part.callId,
          name: part.name,
          input: part.input as { readonly [key: string]: unknown },
        },
      });
    } else if (part instanceof vscode.LanguageModelToolResultPart) {
      // Convert tool result content to the domain format.
      // This helper is a free function (not a class method), so
      // we keep it pure: no `this.logger`, no `console.warn`.
      // The marker string on the JSON.stringify failure path is
      // itself the diagnostic — it appears in the model's
      // context and on the wire payload if a user wants to find
      // unserializable tool results.
      const resultContent: string[] = [];
      // T38 — image/video parts lifted out of the tool result, in
      // encounter order. Flushed onto the parent turn after the
      // tool-result part so the model sees the result text and the
      // image it describes as one coherent user turn.
      const deferredBinary: ChatMessageContentPart[] = [];
      for (const c of part.content) {
        if (c instanceof vscode.LanguageModelTextPart) {
          resultContent.push(c.value);
          continue;
        }
        const dataPart = asDataPart(c);
        if (dataPart !== undefined) {
          // Provider-directed metadata (cache breakpoints etc.) is
          // consumed here, never forwarded: mightymax computes its
          // own `cacheMarkers` in the domain mapper, so the host's
          // breakpoint hints are redundant on this wire.
          if (METADATA_DATA_PART_MIMES.has(dataPart.mimeType)) continue;
          const mime = dataPart.mimeType.toLowerCase();
          // Textual payloads (text/*, application/json, *+json) are
          // real tool output — decode the bytes instead of
          // stringifying the Uint8Array into a byte map.
          if (mime.startsWith('text/') || mime === 'application/json' || mime.endsWith('+json')) {
            resultContent.push(new TextDecoder().decode(dataPart.data));
            continue;
          }
          // T38 — images and video returned by a tool (the
          // `view_image` shape) are model-visible CONTENT, not
          // opaque blobs. On 0.9.2 they were collapsed to
          // `[tool result data omitted: image/png, 9328978 bytes]`,
          // so an agent could never see an image it had just
          // looked at — verified live against the real tool.
          //
          // The tool-result wire is string-only, so the image
          // cannot live INSIDE `resultContent`. It is pushed as a
          // sibling `image` part on the same user turn instead
          // (the domain content array already has the variant, and
          // the existing image pipeline encodes it downstream).
          if (mime.startsWith('image/')) {
            deferredBinary.push({
              type: 'image',
              mimeType: dataPart.mimeType,
              data: dataPart.data,
            });
            continue;
          }
          if (mime.startsWith('video/')) {
            deferredBinary.push({
              type: 'video',
              mimeType: dataPart.mimeType,
              data: dataPart.data,
            });
            continue;
          }
          // Genuinely opaque binary (application/octet-stream and
          // friends) has no domain content part that can carry it.
          // A short marker keeps the omission visible without
          // dumping a byte map into context.
          resultContent.push(
            `[tool result data omitted: ${dataPart.mimeType}, ${dataPart.data.byteLength} bytes]`,
          );
          continue;
        }
        // Other content types would be handled here. We
        // JSON-encode the payload so the model sees a primitive
        // string on the wire. `String(c)` on a structured object
        // produces the literal `[object Object]`, which leaks
        // into the model's context as garbage and is the most
        // common source of the `[object Object]` strings that
        // appear in chat transcripts when a tool returns a
        // non-text payload. Mirrors the defensive
        // `JSON.stringify` in the message mapper boundary at
        // `src/lib/domain/messages.ts:mapRequestToMiniMax`.
        try {
          resultContent.push(JSON.stringify(c));
        } catch {
          // Circular reference or BigInt or similar
          // unserializable value. Fall back to a marker the
          // model can see so the turn doesn't silently lose the
          // tool result. The marker includes the constructor
          // name (e.g. "Object", "Map") so a user inspecting
          // the wire payload can identify the offending type.
          const ctor = (c as { constructor?: { name?: string } })?.constructor?.name ?? typeof c;
          resultContent.push(`[unserializable tool result content: ${ctor}]`);
        }
      }
      content.push({
        type: 'tool-result',
        toolResult: {
          callId: part.callId,
          content: resultContent,
        },
      });
      // T38 — flush any images/video lifted out of this tool
      // result onto the turn, immediately after the result they
      // belong to. Order matters: the model reads the text first,
      // then the image it refers to.
      content.push(...deferredBinary);
    } else {
      // A pasted/attached image arrives as a `LanguageModelDataPart`,
      // structurally `{mimeType, data}` (same shape recognized by
      // `asDataPart` above). Provider-directed metadata parts
      // (cache_control etc.) never carry an `image/*` mimeType, so
      // the prefix check alone keeps them out without consulting
      // `METADATA_DATA_PART_MIMES`. Mime validation and base64
      // encoding happen downstream in `messages.ts:buildImageContentPart`.
      const dataPart = asDataPart(part);
      if (dataPart !== undefined && dataPart.mimeType.toLowerCase().startsWith('image/')) {
        content.push({ type: 'image', mimeType: dataPart.mimeType, data: dataPart.data });
      } else if (dataPart !== undefined && dataPart.mimeType.toLowerCase().startsWith('video/')) {
        content.push({ type: 'video', mimeType: dataPart.mimeType, data: dataPart.data });
      }
    }
  }

  return { role, content, name: msg.name };
}

/**
 * Convert a VS Code tool definition to the domain `ChatTool` format.
 */
function vscodeToDomainTool(tool: vscode.LanguageModelChatTool): ChatTool {
  return {
    name: tool.name,
    description: tool.description,
    ...(tool.inputSchema !== undefined
      ? { inputSchema: tool.inputSchema as { readonly [key: string]: unknown } }
      : {}),
  };
}

/**
 * Extract text content from a chat message for token counting.
 *
 * Issue #46 (T26): VS Code's chat host swallows exceptions from
 * `provideTokenCount` and surfaces 0 to every consumer, so this
 * helper must never throw. Unknown part types are skipped (the
 * text length of an image or binary attachment is unknowable
 * without a real tokenizer, and 0 from a throw is strictly worse
 * than a slight underestimate). A circular `JSON.stringify` on
 * a tool-call input collapses to a marker rather than aborting.
 */
/**
 * Pure, non-network fallback for models or environments where MiniMax's
 * M3 token-count endpoint is unavailable. The Anthropic-compatible M3
 * tokenizer tends to use slightly fewer characters per token than the
 * older OpenAI-compatible families.
 */
function estimateTokenCount(content: string, isAnthropic: boolean): number {
  if (content.length === 0) return 0;
  return Math.ceil(content.length / (isAnthropic ? 3.7 : 4.0));
}

function extractMessageText(msg: vscode.LanguageModelChatRequestMessage): string {
  const msgContent =
    typeof msg.content === 'string' ? [new vscode.LanguageModelTextPart(msg.content)] : msg.content;

  const textParts: string[] = [];
  for (const part of msgContent) {
    if (part instanceof vscode.LanguageModelTextPart) {
      textParts.push(part.value);
    } else if (part instanceof vscode.LanguageModelToolCallPart) {
      try {
        textParts.push(JSON.stringify(part.input));
      } catch {
        textParts.push('[unserializable tool call input]');
      }
    } else if (part instanceof vscode.LanguageModelToolResultPart) {
      for (const c of part.content) {
        if (c instanceof vscode.LanguageModelTextPart) {
          textParts.push(c.value);
        }
      }
    }
    // Unknown part types (image data parts, future VS Code additions)
    // are intentionally skipped: the byte length of a binary blob
    // is not a meaningful token estimate, and silently ignoring it
    // keeps `provideTokenCount` from throwing on shapes we haven't
    // seen before.
  }

  return textParts.join('\n');
}

/**
 * T27 — collapse MiniMax transport error kinds that have no direct
 * counterpart in the key-pool's `FailureKind` enum onto `'other'`
 * for cooldown accounting. The auth / rate-limit / http / network
 * kinds pass through verbatim so the kind-specific cooldown durations
 * in `key-pool.ts` (auth 60s / rate-limit 30s / http 15s / network
 * 10s / other 5s) are honored.
 *
 * `abort` is intentionally not handled here — the caller checks for it
 * before calling this mapper so cancellation never marks a slot.
 */
function mapErrorKindToFailureKind(kind: MiniMaxClientErrorKind): FailureKind {
  switch (kind) {
    case 'auth':
    case 'rate-limit':
    case 'http':
    case 'network':
      return kind;
    case 'parse':
    case 'abandoned':
    case 'stall':
    case 'abort':
      // `abort` is handled by the caller before this mapper runs;
      // the case is included here only so the switch stays
      // exhaustive over `MiniMaxClientErrorKind`. `parse`,
      // `abandoned`, and `stall` are transport-level failures with
      // no dedicated cooldown tier; use the shortest `'other'`
      // cooldown so the slot can recover quickly.
      return 'other';
    default: {
      const _exhaustive: never = kind;
      void _exhaustive;
      return 'other';
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// T19 stream-loop helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * T21: read the smart-tool-filtering config from VS Code
 * settings with the new honest defaults.
 */
function readToolFilterConfig(): ToolFilterConfig {
  type ConfigReader = {
    get?: <T>(k: string, d?: T) => T;
  };
  const ws = (vscode as { workspace?: { getConfiguration?: (s: string) => unknown } }).workspace;
  if (ws?.getConfiguration === undefined) {
    return {
      enableSmartToolFiltering: true,
      maxTools: DEFAULT_MAX_TOOLS,
      alwaysIncludeTools: [],
    };
  }
  const config = ws.getConfiguration('mightyMax') as ConfigReader;
  return {
    enableSmartToolFiltering: config.get?.<boolean>('enableSmartToolFiltering', true) ?? true,
    // Read the cap from the domain constant so it cannot drift from
    // the manifest default. The fallback used to be a hand-copied
    // `60` while the manifest and the constant said `64` — the same
    // class of bug as the `alwaysIncludeTools` duplicate below.
    maxTools: config.get?.<number>('maxTools', DEFAULT_MAX_TOOLS) ?? DEFAULT_MAX_TOOLS,
    alwaysIncludeTools:
      config.get?.<string[]>(
        'alwaysIncludeTools',
        // Fallback only fires when the host exposes no settings
        // API at all (unit-test stub). Read from the domain
        // constant so the two cannot drift — this list used to
        // be a hand-copied duplicate that lost `runSubagent`,
        // `minimax_subagent`, and the media tools.
        [...DEFAULT_ALWAYS_INCLUDE_TOOLS],
      ) ?? [],
  };
}

/**
 * T21: collect the names of tools already referenced by the
 * request's history. `LanguageModelToolCallPart` carries the
 * tool name; `LanguageModelToolResultPart` carries the call id
 * but not the name (the name lives on the prior assistant
 * turn's `tool_call`). We walk the history and union every
 * `tool_call` name; tool results are intentionally skipped
 * here because their name is already in the set via the prior
 * tool-call entry. A tool that is in flight on the current
 * turn cannot be silently dropped by the filter — the model
 * expects to see the result on the next turn.
 */
/**
 * Text of the most recent user message that carries any, capped so a
 * large pasted context does not dilute relevance scoring. Tool-result
 * only turns are skipped: they hold no request wording.
 */
function latestUserPromptText(msgs: ReadonlyArray<vscode.LanguageModelChatRequestMessage>): string {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m === undefined || m.role !== vscode.LanguageModelChatMessageRole.User) continue;
    const parts =
      typeof m.content === 'string' ? [new vscode.LanguageModelTextPart(m.content)] : m.content;
    const text = parts
      .filter((p): p is vscode.LanguageModelTextPart => p instanceof vscode.LanguageModelTextPart)
      .map((p) => p.value)
      .join('\n');
    if (text.trim().length > 0) return text.slice(-4000);
  }
  return '';
}

function collectHistoryReferencedToolNames(
  msgs: ReadonlyArray<vscode.LanguageModelChatRequestMessage>,
): ReadonlyArray<string> {
  const names = new Set<string>();
  for (const m of msgs) {
    const parts =
      typeof m.content === 'string' ? [new vscode.LanguageModelTextPart(m.content)] : m.content;
    for (const p of parts) {
      if (p instanceof vscode.LanguageModelToolCallPart) {
        if (p.name.length > 0) names.add(p.name);
      }
    }
  }
  return Array.from(names);
}

/**
 * The tool calls the current turn has already made.
 *
 * The host hands the provider the whole conversation on every round of
 * the agent loop, so the calls made so far in THIS turn are the trailing
 * run of tool calls after the last user message. Earlier turns' calls are
 * excluded: a long conversation that read a lot in a previous turn has
 * not stalled the turn being served now.
 */
function collectCurrentTurnToolCalls(
  msgs: ReadonlyArray<vscode.LanguageModelChatRequestMessage>,
): TurnToolCall[] {
  let start = 0;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m === undefined) continue;
    if (m.role !== vscode.LanguageModelChatMessageRole.User) continue;
    // A user turn that is only tool results is the loop's own feedback,
    // not the human asking again: keep walking back.
    if (isToolResultOnlyMessage(m)) continue;
    start = i + 1;
    break;
  }
  const calls: TurnToolCall[] = [];
  for (const m of msgs.slice(start)) {
    const parts =
      typeof m.content === 'string' ? [new vscode.LanguageModelTextPart(m.content)] : m.content;
    for (const p of parts) {
      if (p instanceof vscode.LanguageModelToolCallPart) {
        calls.push({ name: p.name, input: p.input });
      }
    }
  }
  return calls;
}

/** True when a message carries tool results but no user-authored text. */
function isToolResultOnlyMessage(m: vscode.LanguageModelChatRequestMessage): boolean {
  const parts =
    typeof m.content === 'string' ? [new vscode.LanguageModelTextPart(m.content)] : m.content;
  let sawResult = false;
  for (const p of parts) {
    if (p instanceof vscode.LanguageModelToolResultPart) {
      sawResult = true;
      continue;
    }
    if (p instanceof vscode.LanguageModelTextPart && p.value.trim().length > 0) return false;
  }
  return sawResult;
}
