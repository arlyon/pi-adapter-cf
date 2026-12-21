/**
 * pi-adapter-cf — AgentSession Durable Object
 *
 * Each instance manages ONE agent session:
 * - Holds an in-memory `Agent` from pi-agent-core
 * - Persists conversation as a session tree via DOSessionStorage
 * - Accepts WebSocket connections (Hibernation API)
 * - Broadcasts AgentEvents to all connected clients
 * - Sets an alarm to clean up after idle timeout
 */

import type {
	AgentEvent,
	AgentMessage,
	AgentTool,
} from "@earendil-works/pi-agent-core";
import { Agent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { getModel, streamSimple } from "@earendil-works/pi-ai/compat";
import { DOSessionStorage } from "./do-session-storage.ts";
import type { ClientMessage, ServerMessage } from "./protocol.ts";
import { parseClientMessage, serializeServerMessage } from "./protocol.ts";
import type { Attempt } from "./recovery.ts";
import { LiveRun, RunError, Runs, requestId } from "./runs.ts";
import {
	SessionTree as Session,
	type SessionTreeEntry,
} from "./session-tree.ts";
import type {
	AgentEnv,
	AgentWorkerConfig,
	SerializableAgentState,
	SessionUsage,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Factory — creates a DO class bound to a specific config
// ---------------------------------------------------------------------------

/**
 * Create an AgentSession Durable Object class with the given config baked in.
 * This is called by `createAgentWorker()`.
 */
export function createAgentSessionDOClass<Env extends AgentEnv, Ctx = void>(
	config: AgentWorkerConfig<Env, Ctx>,
) {
	const DEFAULT_IDLE_MS = 5 * 60 * 1000; // 5 min

	return class AgentSessionDO implements DurableObject {
		/** @internal */ _runs: Runs;
		/** @internal */ _ctx: DurableObjectState;
		/** @internal */ _env: Env;
		/** @internal */ _agent: Agent | null = null;
		/** @internal */ _unsubscribe: (() => void) | null = null;
		/** @internal */ _sessionId: string;
		/** @internal */ _sessionContext: Ctx | undefined = undefined;
		/** @internal */ _toolCallCount = 0;
		/** @internal */ _session: Session | null = null;
		/** @internal */ _usage: SessionUsage = {
			totalInput: 0,
			totalOutput: 0,
			totalCacheRead: 0,
			totalCacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			turnCount: 0,
		};

		constructor(ctx: DurableObjectState, env: Env) {
			this._ctx = ctx;
			this._runs = new Runs(ctx);
			this._env = env;
			this._sessionId = ctx.id.toString();

			// Accept WebSocket Hibernation
			this._ctx.setWebSocketAutoResponse(
				new WebSocketRequestResponsePair(
					"ping",
					JSON.stringify({ type: "pong" }),
				),
			);
		}

		// -----------------------------------------------------------------
		// Session tree
		// -----------------------------------------------------------------

		/** @internal */
		async _ensureSession(): Promise<Session> {
			if (this._session) return this._session;
			const storage =
				(await DOSessionStorage.open(this._ctx.storage)) ??
				(await DOSessionStorage.create(this._ctx.storage, this._sessionId));
			this._session = new Session(storage);
			return this._session;
		}

		/** @internal */
		async _persistMessages(messages: AgentMessage[]): Promise<void> {
			const session = await this._ensureSession();
			const existingEntries = await session.getEntries();
			const existingMessageCount = existingEntries.filter(
				(e: SessionTreeEntry) => e.type === "message",
			).length;

			// Only append messages that are new since last persist
			const newMessages = messages
				.filter((m) => m.role !== "system")
				.slice(existingMessageCount);
			for (const msg of newMessages) {
				await session.appendMessage(msg);
			}
		}

		/** @internal */
		async _loadMessagesFromSession(): Promise<AgentMessage[]> {
			const session = await this._ensureSession();
			const ctx = await session.buildContext();
			return ctx.messages;
		}

		// -----------------------------------------------------------------
		// Agent lifecycle
		// -----------------------------------------------------------------

		/** @internal */
		async _loadSessionContext(): Promise<Ctx | undefined> {
			if (this._sessionContext !== undefined) return this._sessionContext;
			const stored = await this._ctx.storage.get<Ctx>("session_context");
			if (stored !== undefined) this._sessionContext = stored;
			return this._sessionContext;
		}

		/** @internal */
		_buildAgentOptions(sessionCtx: Ctx | undefined, messages?: AgentMessage[]) {
			const env = this._env;
			const systemPrompt =
				typeof config.systemPrompt === "function"
					? config.systemPrompt(env)
					: config.systemPrompt;

			const tools: AgentTool<any>[] = config.tools
				? config.tools(env, sessionCtx as Ctx)
				: [];

			return {
				initialState: {
					systemPrompt,
					tools,
					...(messages ? { messages } : {}),
					...(config.model ? { model: config.model } : {}),
					...(config.thinkingLevel
						? { thinkingLevel: config.thinkingLevel }
						: {}),
				},
				streamFn: config.streamFn ?? streamSimple,
				transformContext: config.transformContext,
				convertToLlm: config.convertToLlm,
				getApiKey: (provider: string) => config.getApiKey(provider, env),
				sessionId: this._sessionId,
			};
		}

		/** @internal */
		_ensureAgent(ctx?: Ctx, messages?: AgentMessage[]): Agent {
			if (this._agent) return this._agent;

			const env = this._env;
			const sessionCtx = ctx ?? this._sessionContext;
			this._agent = new Agent(this._buildAgentOptions(sessionCtx, messages));
			this._subscribeAgentEvents(env, sessionCtx);
			return this._agent;
		}

		/** @internal */
		_subscribeAgentEvents(env: Env, sessionCtx: Ctx | undefined): void {
			if (!this._agent) return;

			// Subscribe to events and broadcast to all connected WS clients
			this._unsubscribe = this._agent.subscribe((event) => {
				this._broadcastEvent(event);

				// Reset tool call counter at the start of each prompt
				if (event.type === "agent_start") {
					this._toolCallCount = 0;
				}

				// Enforce max tool calls per prompt
				if (
					event.type === "tool_execution_end" &&
					config.maxToolCalls &&
					this._agent
				) {
					this._toolCallCount++;
					const warningAt = Math.floor((config.maxToolCalls * 2) / 3);
					if (this._toolCallCount === warningAt) {
						this._agent.steer({
							role: "user",
							content: [
								{
									type: "text",
									text: `You have used ${this._toolCallCount} of ${config.maxToolCalls} available tool calls. Start wrapping up and prepare to respond with what you have.`,
								},
							],
							timestamp: Date.now(),
						});
					} else if (this._toolCallCount >= config.maxToolCalls) {
						this._agent.steer({
							role: "user",
							content: [
								{
									type: "text",
									text: "You have reached the maximum number of tool calls for this request. Respond now with the information you have gathered so far.",
								},
							],
							timestamp: Date.now(),
						});
					}
				}

				// Persist on turn_end via session tree
				if (event.type === "turn_end" && this._agent && !this._runs.busy) {
					this._ctx.waitUntil(
						this._persistMessages(this._agent.state.messages),
					);
				}

				// Accumulate usage from assistant messages
				if (event.type === "message_end") {
					const msg = event.message as AssistantMessage;
					if (msg?.role === "assistant" && msg.usage) {
						this._accumulateUsage(msg.usage);
						this._broadcast({
							type: "usage_update",
							usage: this._usage,
						});

						// Fire onUsage hook
						if (config.onUsage) {
							try {
								const result = config.onUsage(
									this._sessionId,
									this._usage,
									env,
									sessionCtx as Ctx,
								);
								if (result instanceof Promise) {
									this._ctx.waitUntil(result);
								}
							} catch {
								// Don't let hook errors crash the agent
							}
						}
					}
				}

				// Fire global hook
				if (config.onEvent) {
					try {
						const result = config.onEvent(
							this._sessionId,
							event,
							env,
							sessionCtx as Ctx,
						);
						if (result instanceof Promise) {
							this._ctx.waitUntil(result);
						}
					} catch {
						// Don't let hook errors crash the agent
					}
				}
			});
		}

		/** @internal */
		_accumulateUsage(usage: Usage): void {
			this._usage.totalInput += usage.input;
			this._usage.totalOutput += usage.output;
			this._usage.totalCacheRead += usage.cacheRead;
			this._usage.totalCacheWrite += usage.cacheWrite;
			this._usage.totalTokens += usage.totalTokens;
			this._usage.cost.input += usage.cost.input;
			this._usage.cost.output += usage.cost.output;
			this._usage.cost.cacheRead += usage.cost.cacheRead;
			this._usage.cost.cacheWrite += usage.cost.cacheWrite;
			this._usage.cost.total += usage.cost.total;
			this._usage.turnCount++;
			this._usage.lastTurn = usage;
		}

		/** @internal */
		_destroyAgent(): void {
			if (this._unsubscribe) {
				this._unsubscribe();
				this._unsubscribe = null;
			}
			if (this._agent) {
				const agent = this._agent;
				this._agent = null;
				agent.abort();
				if (!agent.state.isStreaming) agent.reset();
			}
		}

		// -----------------------------------------------------------------
		// State serialisation
		// -----------------------------------------------------------------

		/** @internal */
		_getSerializableState(): SerializableAgentState {
			const agent = this._ensureAgent(this._sessionContext);
			const s = agent.state;
			return {
				systemPrompt: s.systemPrompt,
				modelId: s.model.id,
				modelProvider: s.model.provider,
				thinkingLevel: s.thinkingLevel,
				toolNames: s.tools.map((t) => t.name),
				messages: s.messages.filter((m) => m.role !== "system"),
				isStreaming: s.isStreaming,
				error: s.errorMessage,
				usage: this._usage.turnCount > 0 ? this._usage : undefined,
			};
		}

		// -----------------------------------------------------------------
		// Hydration
		// -----------------------------------------------------------------

		/**
		 * If the in-memory agent has no messages but storage has history,
		 * recreate the agent seeded with the persisted messages from the
		 * session tree.
		 */
		/** @internal */
		async _hydrateFromStorageIfNeeded(): Promise<void> {
			await this._loadSessionContext();
			const agent = this._ensureAgent(this._sessionContext);
			if (agent.state.messages.some((m) => m.role !== "system")) return;
			const persisted = await this._loadMessagesFromSession();
			if (persisted.length === 0) return;
			// Destroy current (empty) agent and recreate with persisted messages
			this._destroyAgent();
			this._ensureAgent(this._sessionContext, persisted);
		}

		// -----------------------------------------------------------------
		// WebSocket broadcast
		// -----------------------------------------------------------------

		/** @internal */
		_broadcast(msg: ServerMessage): void {
			const data = serializeServerMessage(msg);
			for (const ws of this._ctx.getWebSockets()) {
				try {
					ws.send(data);
				} catch {
					// Client disconnected — will be cleaned up via webSocketClose
				}
			}
		}

		/** @internal */
		_broadcastEvent(event: AgentEvent): void {
			this._broadcast({ type: "event", event });
		}

		/** @internal */
		_sendTo(ws: WebSocket, msg: ServerMessage): void {
			try {
				ws.send(serializeServerMessage(msg));
			} catch {
				// ignore
			}
		}

		// -----------------------------------------------------------------
		// Idle alarm
		// -----------------------------------------------------------------

		/** @internal */
		_scheduleIdleAlarm(): void {
			const idleMs = config.maxSessionIdleMs ?? DEFAULT_IDLE_MS;
			if (config.runRecovery)
				this._ctx.waitUntil(this._runs.wakeBefore(Date.now() + idleMs));
			else this._ctx.storage.setAlarm(Date.now() + idleMs);
		}

		async alarm(): Promise<void> {
			const policy = config.runRecovery;
			if (policy) {
				await this._runs.recover(
					policy.version(this._env),
					() => Boolean(this._agent?.state.isStreaming),
					async (reference, id, text) => {
						const authorized = await policy.reauthorize(
							this._env,
							reference,
							id,
						);
						if (!authorized || policy.capture(authorized.context) !== reference)
							return null;
						return (attempt) =>
							this._executeRun(
								{ type: "prompt", text, requestId: id },
								authorized.context,
								attempt,
								true,
							);
					},
				);
			}
			const sockets = this._ctx.getWebSockets();
			if (sockets.length === 0 && !this._runs.busy) {
				// No clients connected — tear down in-memory agent
				this._destroyAgent();
			} else {
				// Still connected — reschedule
				this._scheduleIdleAlarm();
			}
		}

		// -----------------------------------------------------------------
		// HTTP fetch — handles WS upgrade
		// -----------------------------------------------------------------

		/** @internal */
		async _prepareRunText(text: string, _context?: Ctx): Promise<string> {
			return text;
		}

		/** @internal */
		_submitRun(
			prompt: Extract<ClientMessage, { type: "prompt" }>,
			context?: Ctx,
			live?: LiveRun,
		) {
			const policy = config.runRecovery;
			const owner = context ?? this._sessionContext;
			const reference = policy?.capture(owner);
			const recovery =
				policy &&
				reference !== null &&
				reference !== undefined &&
				!prompt.images?.length
					? { version: policy.version(this._env), reference }
					: undefined;
			return this._runs.submit(
				prompt,
				() => Boolean(this._agent?.state.isStreaming),
				(attempt) =>
					this._executeRun(prompt, context, attempt, !!recovery, live),
				live,
				recovery,
			);
		}

		/** @internal */
		async _executeRun(
			prompt: Extract<ClientMessage, { type: "prompt" }>,
			context: Ctx | undefined,
			attempt: Attempt,
			recoverable: boolean,
			live?: LiveRun,
		) {
			if (context !== undefined) {
				this._sessionContext = context;
				await this._ctx.storage.put("session_context", context);
				this._destroyAgent();
			}
			await this._hydrateFromStorageIfNeeded();
			const agent = this._ensureAgent(this._sessionContext);
			const start = agent.state.messages.length;
			// Enrich only after admission: a retry must compare the original input.
			const text = await this._prepareRunText(prompt.text, context);
			const unsubscribe = agent.subscribe((event) => {
				if (event.type === "tool_execution_start") attempt.toolStarted = true;
				if (!live) return;
				if (
					event.type === "message_update" &&
					event.assistantMessageEvent.type === "text_delta"
				)
					live.delta(event.assistantMessageEvent.delta);
				if (
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.stopReason === "toolUse"
				)
					live.step();
			});
			try {
				await agent.prompt(text, prompt.images);
			} finally {
				unsubscribe?.();
			}
			const messages = agent.state.messages.slice(start);
			const last = messages.at(-1);
			if (
				recoverable &&
				!attempt.toolStarted &&
				last?.role === "assistant" &&
				last.stopReason === "error"
			) {
				// A retry must see the same committed history, not the failed prompt twice.
				this._destroyAgent();
			} else await this._persistMessages(agent.state.messages);
			return this._prepareRunReply(messages, context);
		}

		/** @internal Format a retained reply without altering committed model history. */
		async _prepareRunReply(
			messages: AgentMessage[],
			_context?: Ctx,
		): Promise<AgentMessage[]> {
			return messages;
		}

		/** @internal */
		async _getRun(request: Request): Promise<Response> {
			try {
				const body = await request.json<{
					requestId: string;
					text?: string;
				} | null>();
				return Response.json(
					await this._runs.get(requestId(body?.requestId), body?.text),
				);
			} catch (error) {
				if (error instanceof RunError && error.code === "CONFLICT")
					return Response.json({ error: error.code }, { status: 409 });
				if (error instanceof RunError || error instanceof SyntaxError)
					return Response.json({ error: "INVALID_REQUEST" }, { status: 400 });
				throw error;
			}
		}

		/** @internal */
		async _prompt(request: Request): Promise<Response> {
			try {
				const ctx = await config.extractSessionContext?.(request, this._env);
				const body =
					await request.json<Extract<ClientMessage, { type: "prompt" }>>();
				if (body.requestId !== undefined) {
					const live =
						request.headers.get("accept") === "application/x-ndjson"
							? new LiveRun()
							: undefined;
					const result = await this._submitRun(body, ctx, live);
					return live ? live.response(result) : Response.json(result);
				}
				if (this._runs.busy) throw new RunError("BUSY");
				if (ctx !== undefined) {
					this._sessionContext = ctx;
					await this._ctx.storage.put("session_context", ctx);
					this._destroyAgent();
				}
				await this._hydrateFromStorageIfNeeded();
				const agent = this._ensureAgent(this._sessionContext);
				this._ctx.waitUntil(agent.prompt(body.text, body.images));
				return Response.json({ ok: true, sessionId: this._sessionId });
			} catch (error) {
				if (error instanceof RunError)
					return Response.json(
						{ error: error.code },
						{ status: error.code === "INVALID_REQUEST" ? 400 : 409 },
					);
				return Response.json({ error: "Invalid prompt" }, { status: 400 });
			}
		}

		async fetch(request: Request): Promise<Response> {
			const url = new URL(request.url);

			// WebSocket upgrade
			if (request.headers.get("Upgrade") === "websocket") {
				const pair = new WebSocketPair();
				const [client, server] = Object.values(pair);

				this._ctx.acceptWebSocket(server);

				// Send initial state
				await this._loadSessionContext();
				this._ensureAgent(this._sessionContext);
				this._sendTo(server, {
					type: "session_created",
					sessionId: this._sessionId,
				});

				this._scheduleIdleAlarm();

				return new Response(null, { status: 101, webSocket: client });
			}

			if (request.method === "POST" && url.pathname.endsWith("/get_run"))
				return this._getRun(request);
			if (
				this._runs.busy &&
				(request.method === "DELETE" || url.pathname.endsWith("/navigate"))
			)
				return Response.json({ error: "BUSY" }, { status: 409 });

			// REST: GET /state
			if (request.method === "GET" && url.pathname.endsWith("/state")) {
				await this._hydrateFromStorageIfNeeded();
				const state = this._getSerializableState();
				return Response.json(state);
			}

			// REST: GET /usage — cumulative token usage
			if (request.method === "GET" && url.pathname.endsWith("/usage")) {
				return Response.json(
					this._usage.turnCount > 0
						? this._usage
						: { turnCount: 0, totalTokens: 0 },
				);
			}

			// REST: GET /entries — session tree entries
			if (request.method === "GET" && url.pathname.endsWith("/entries")) {
				const session = await this._ensureSession();
				const entries = await session.getEntries();
				return Response.json(entries);
			}

			// REST: GET /branch — current branch (path to leaf)
			if (request.method === "GET" && url.pathname.endsWith("/branch")) {
				const session = await this._ensureSession();
				const branch = await session.getBranch();
				return Response.json(branch);
			}

			// REST: DELETE /
			if (request.method === "DELETE") {
				this._destroyAgent();
				this._session = null;
				const storage = await DOSessionStorage.open(this._ctx.storage);
				if (storage) await storage.deleteAll();
				else await this._ctx.storage.deleteAll();
				return new Response(null, { status: 204 });
			}

			if (request.method === "POST" && url.pathname.endsWith("/prompt"))
				return this._prompt(request);

			// REST: POST /label — add a label to an entry
			if (request.method === "POST" && url.pathname.endsWith("/label")) {
				try {
					const body = (await request.json()) as {
						targetId: string;
						label?: string;
					};
					const session = await this._ensureSession();
					const entryId = await session.appendLabel(body.targetId, body.label);
					return Response.json({ ok: true, entryId });
				} catch (e: any) {
					return Response.json({ error: e.message }, { status: 400 });
				}
			}

			// REST: POST /navigate — move to a different branch point
			if (request.method === "POST" && url.pathname.endsWith("/navigate")) {
				try {
					const body = (await request.json()) as {
						entryId: string | null;
						summary?: string;
					};
					const session = await this._ensureSession();
					const resultId = await session.moveTo(
						body.entryId,
						body.summary ? { summary: body.summary } : undefined,
					);
					// Reload agent with new branch context
					this._destroyAgent();
					await this._hydrateFromStorageIfNeeded();
					return Response.json({ ok: true, entryId: resultId });
				} catch (e: any) {
					return Response.json({ error: e.message }, { status: 400 });
				}
			}

			return new Response("Not found", { status: 404 });
		}

		// -----------------------------------------------------------------
		// WebSocket Hibernation callbacks
		// -----------------------------------------------------------------

		async webSocketMessage(
			ws: WebSocket,
			raw: string | ArrayBuffer,
		): Promise<void> {
			const text =
				typeof raw === "string" ? raw : new TextDecoder().decode(raw);
			const msg = parseClientMessage(text);
			if (!msg) {
				this._sendTo(ws, {
					type: "error",
					message: "Invalid message format",
					code: "PARSE_ERROR",
				});
				return;
			}

			try {
				await this._handleClientMessage(ws, msg);
			} catch (e: any) {
				this._sendTo(ws, {
					type: "error",
					message: e.message ?? "Internal error",
					code: e instanceof RunError ? e.code : "INTERNAL",
				});
			}
		}

		async webSocketClose(
			ws: WebSocket,
			code: number,
			reason: string,
			_wasClean: boolean,
		): Promise<void> {
			try {
				ws.close(code, reason);
			} catch {
				try {
					ws.close();
				} catch {}
			}
			// If no more sockets, schedule idle cleanup
			if (this._ctx.getWebSockets().length === 0) {
				this._scheduleIdleAlarm();
			}
		}

		async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
			ws.close(1011, "WebSocket error");
		}

		// -----------------------------------------------------------------
		// Message dispatch
		// -----------------------------------------------------------------

		/** @internal */
		_handleSetModel(
			ws: WebSocket,
			agent: Agent,
			msg: ClientMessage & { type: "set_model" },
		): void {
			try {
				const model = getModel(msg.provider as any, msg.modelId as any);
				if (model) {
					agent.state.model = model;
				} else {
					this._sendTo(ws, {
						type: "error",
						message: `Unknown model: ${msg.provider}/${msg.modelId}`,
						code: "UNKNOWN_MODEL",
					});
				}
			} catch {
				this._sendTo(ws, {
					type: "error",
					message: `Unknown model: ${msg.provider}/${msg.modelId}`,
					code: "UNKNOWN_MODEL",
				});
			}
		}

		/** @internal */
		async _handleClearMessages(agent: Agent): Promise<void> {
			agent.state.messages = agent.state.messages
				.filter((m) => m.role === "system")
				.slice(-1);
			this._session = null;
			const storage = await DOSessionStorage.open(this._ctx.storage);
			if (storage) await storage.deleteAll();
			await DOSessionStorage.create(this._ctx.storage, this._sessionId);
		}

		/** @internal */
		async _handleReset(agent: Agent): Promise<void> {
			agent.reset();
			this._session = null;
			const storage = await DOSessionStorage.open(this._ctx.storage);
			if (storage) await storage.deleteAll();
			else await this._ctx.storage.deleteAll();
		}

		/** @internal */
		async _handleRestore(ws: WebSocket, agent: Agent): Promise<void> {
			const messages = await this._loadMessagesFromSession();
			if (messages.length > 0) {
				agent.state.messages = [
					...agent.state.messages.filter((m) => m.role === "system").slice(-1),
					...messages,
				];
			}
			this._sendTo(ws, { type: "restored", messages });
		}

		/** @internal */
		async _handleNavigate(
			ws: WebSocket,
			msg: ClientMessage & { type: "navigate" },
		): Promise<void> {
			const session = await this._ensureSession();
			await session.moveTo(
				msg.entryId,
				msg.summary ? { summary: msg.summary } : undefined,
			);
			this._destroyAgent();
			await this._hydrateFromStorageIfNeeded();
			this._sendTo(ws, { type: "state", state: this._getSerializableState() });
		}

		/** @internal */
		async _handleClientMessage(
			ws: WebSocket,
			msg: ClientMessage,
		): Promise<void> {
			if (
				msg.type === "get_run" ||
				(msg.type === "prompt" && msg.requestId !== undefined)
			) {
				const id = requestId(msg.requestId);
				const result =
					msg.type === "get_run"
						? await this._runs.get(id)
						: await this._submitRun(msg);
				this._sendTo(ws, { type: "run", requestId: id, result });
				return;
			}
			if (
				this._runs.busy &&
				!["abort", "ping", "get_state", "get_entries", "get_branch"].includes(
					msg.type,
				)
			)
				throw new RunError("BUSY");
			const agent = this._ensureAgent(this._sessionContext);

			switch (msg.type) {
				case "prompt":
					await agent.prompt(msg.text, msg.images);
					break;
				case "steer":
					agent.steer(msg.message);
					break;
				case "follow_up":
					agent.followUp(msg.message);
					break;
				case "abort":
					agent.abort();
					break;
				case "get_state":
					this._sendTo(ws, {
						type: "state",
						state: this._getSerializableState(),
					});
					break;
				case "set_model":
					this._handleSetModel(ws, agent, msg);
					break;
				case "set_thinking_level":
					agent.state.thinkingLevel = msg.level;
					break;
				case "clear_messages":
					await this._handleClearMessages(agent);
					break;
				case "reset":
					await this._handleReset(agent);
					break;
				case "restore":
					await this._handleRestore(ws, agent);
					break;
				case "get_entries": {
					const session = await this._ensureSession();
					this._sendTo(ws, {
						type: "entries",
						entries: await session.getEntries(),
					});
					break;
				}
				case "get_branch": {
					const session = await this._ensureSession();
					this._sendTo(ws, {
						type: "branch",
						entries: await session.getBranch(),
					});
					break;
				}
				case "label": {
					const session = await this._ensureSession();
					await session.appendLabel(msg.targetId, msg.label);
					break;
				}
				case "navigate":
					await this._handleNavigate(ws, msg);
					break;
				case "ping":
					this._sendTo(ws, { type: "pong" });
					break;
				default:
					this._sendTo(ws, {
						type: "error",
						message: `Unknown message type: ${(msg as any).type}`,
						code: "UNKNOWN_TYPE",
					});
			}
		}
	};
}
