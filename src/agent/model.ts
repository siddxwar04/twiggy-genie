// What the agent needs from a language model, and nothing more. The loop in run-turn.ts
// talks only to this interface, so the provider can be changed in one file and the tests
// can run the whole agent with a scripted model that costs nothing.

/** A tool as it is described to the model: a name, what it does, and a JSON Schema for its arguments. */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** One tool call the model asked for. The arguments are already parsed from JSON. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /**
   * Fields the provider attached to this call and wants back unchanged with the next request
   * (one provider signs its calls this way and refuses the conversation without it). The
   * loop never reads it; it only travels with the call.
   */
  providerExtra?: Record<string, unknown>;
}

export type ChatMessage =
  | { role: 'system'; text: string }
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls: ToolCall[] }
  | { role: 'tool'; callId: string; content: string };

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
}

/** The model's answer to one request: text for the person, tool calls to run, or both. */
export interface ModelReply {
  text: string;
  toolCalls: ToolCall[];
  usage: ModelUsage;
}

export interface ModelRequest {
  messages: ChatMessage[];
  tools: ToolDefinition[];
  /** 'none' asks for an answer in words: the model may not call a tool in this step. Default 'auto'. */
  toolChoice?: 'auto' | 'none';
  /** Aborts the request when the turn runs out of time. */
  signal?: AbortSignal;
  /**
   * Called with each piece of the answer's text as the provider sends it, so the person can
   * read while the model is still writing. A model that cannot stream never calls it. The
   * whole text is in the reply either way.
   */
  onText?: (piece: string) => void;
}

export interface ChatModel {
  /** The model id, reported in the `done` event and in logs. */
  readonly name: string;
  complete(request: ModelRequest): Promise<ModelReply>;
}

/**
 * The provider could not answer. `status` is the HTTP status when there was one. The message
 * never contains the API key or the provider's response text.
 */
export class ModelError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;

  constructor(message: string, options: { status?: number | null; retryable?: boolean } = {}) {
    super(message);
    this.name = 'ModelError';
    this.status = options.status ?? null;
    this.retryable = options.retryable ?? false;
  }
}
