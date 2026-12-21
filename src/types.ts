/**
 * pi-agent-cf — Core type definitions and DI interfaces
 *
 * All public extension points for customizing agent behavior on CF Workers.
 */

import type {
	AgentEvent,
	AgentMessage,
	AgentOptions,
	AgentTool,
	StreamFn,
	ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { Model, Usage } from "@earendil-works/pi-ai";

// ---------------------------------------------------------------------------
// Environment — Base env shape expected by the SDK
// ---------------------------------------------------------------------------

/**
 * Minimum Env bindings the SDK expects. Users extend this with their own.
 */
export interface AgentEnv {
	AGENT_SESSION: DurableObjectNamespace;
	[key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Agent Worker Configuration — the main DI surface
// ---------------------------------------------------------------------------

export interface AgentWorkerConfig<
	Env extends AgentEnv = AgentEnv,
	Ctx = void,
> {
	/**
	 * System prompt for the agent.
	 * Can be a static string or a function that receives the CF env.
	 */
	systemPrompt: string | ((env: Env) => string);

	/**
	 * Factory that returns the tools available to the agent.
	 * Receives the CF env and optional session context.
	 */
	tools?: (env: Env, ctx: Ctx) => AgentTool<any>[];

	/**
	 * Default LLM model. If omitted the pi-ai default is used
	 * (gemini-2.5-flash-lite-preview).
	 */
	model?: Model<any>;

	/**
	 * Resolve an API key for a given provider.
	 * Typically reads from `env` secrets.
	 */
	getApiKey: (
		provider: string,
		env: Env,
	) => string | undefined | Promise<string | undefined>;

	/**
	 * Optional custom stream function. Defaults to pi-ai `streamSimple`.
	 * Swap this to route through Cloudflare AI Gateway, add logging, etc.
	 */
	streamFn?: StreamFn;

	/**
	 * Optional context transformation before sending to LLM.
	 * E.g. summarise old messages, inject RAG context, etc.
	 */
	transformContext?: AgentOptions["transformContext"];

	/**
	 * Optional message format conversion (AgentMessage[] → LLM Message[]).
	 */
	convertToLlm?: AgentOptions["convertToLlm"];

	/**
	 * Default thinking level for the model.
	 */
	thinkingLevel?: ThinkingLevel;

	/**
	 * Global event hook — called for every AgentEvent in every session.
	 * Useful for logging / analytics.
	 */
	onEvent?: (
		sessionId: string,
		event: AgentEvent,
		env: Env,
		ctx: Ctx,
	) => void | Promise<void>;

	/**
	 * Authentication middleware.
	 * Return `true` to allow the request, `false` to reject with 401.
	 * If omitted all requests are allowed.
	 */
	authenticate?: (request: Request, env: Env) => boolean | Promise<boolean>;

	/**
	 * Extract per-session context from an incoming request.
	 * The returned value is stored in DO storage and passed to `tools` and `onEvent`.
	 * Called on each prompt request; the latest value is persisted.
	 */
	extractSessionContext?: (request: Request, env: Env) => Ctx | Promise<Ctx>;

	/**
	 * Opt in keyed text turns to durable retry. Capture only a stable, non-secret
	 * authorization reference (never a bearer token). A null reference disables
	 * recovery for the turn. Reauthorize returns null to permanently deny replay;
	 * throw for a temporary authorization outage. Use the deployed Worker version,
	 * not an isolate ID. No tool execution or ambiguous interruption is replayed.
	 */
	runRecovery?: {
		version: (env: Env) => string;
		capture: (context: Ctx | undefined) => string | null;
		reauthorize: (
			env: Env,
			reference: string,
			requestId: string,
		) => Promise<{ context: Ctx } | null>;
	};

	/**
	 * How long (ms) a Durable Object should stay alive after the last
	 * WebSocket disconnects. After this the DO alarm fires and the agent
	 * in-memory state is cleared (persisted state remains).
	 * Default: 5 minutes.
	 */
	maxSessionIdleMs?: number;

	/**
	 * Maximum number of messages to persist per session.
	 * Older messages are dropped on save. Default: 200.
	 */
	maxPersistedMessages?: number;

	/**
	 * Maximum number of tool calls allowed per prompt.
	 * When reached, the agent is steered to produce a text response
	 * with the data gathered so far. Default: unlimited.
	 */
	maxToolCalls?: number;

	/**
	 * Called after each assistant turn with cumulative usage for the session.
	 * Use this for budget enforcement, cost alerting, or analytics.
	 */
	onUsage?: (
		sessionId: string,
		usage: SessionUsage,
		env: Env,
		ctx: Ctx,
	) => void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Serialisable subset of AgentState (for REST / WS state responses)
// ---------------------------------------------------------------------------

export interface SerializableAgentState {
	systemPrompt: string;
	modelId: string;
	modelProvider: string;
	thinkingLevel: ThinkingLevel;
	toolNames: string[];
	messages: AgentMessage[];
	isStreaming: boolean;
	error?: string;
	usage?: SessionUsage;
}

// ---------------------------------------------------------------------------
// Usage tracking
// ---------------------------------------------------------------------------

/**
 * Cumulative token usage and cost for a session.
 * Aggregated from individual AssistantMessage.usage across all turns.
 */
export interface SessionUsage {
	/** Total input tokens across all turns. */
	totalInput: number;
	/** Total output tokens across all turns. */
	totalOutput: number;
	/** Total cache-read tokens across all turns. */
	totalCacheRead: number;
	/** Total cache-write tokens across all turns. */
	totalCacheWrite: number;
	/** Total tokens (input + output) across all turns. */
	totalTokens: number;
	/** Cumulative cost breakdown. */
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	/** Number of LLM turns that contributed to this usage. */
	turnCount: number;
	/** The usage from the most recent turn, if available. */
	lastTurn?: Usage;
}

// ---------------------------------------------------------------------------
// Session metadata (returned when listing / creating sessions)
// ---------------------------------------------------------------------------

export interface SessionInfo {
	sessionId: string;
	createdAt: number;
}
