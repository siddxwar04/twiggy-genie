import type { ChatModel, ModelReply, ModelRequest, ToolCall } from '../../src/agent/model.ts';

// A stand-in for the language model: it answers each request with the next step of a
// script and records what it was sent. The whole agent runs against it, so the tests need
// no API key and no network, and each one says exactly what "the model" does.

export type ScriptStep = Partial<ModelReply> | Error | ((request: ModelRequest) => Partial<ModelReply>);

export interface ScriptedModel extends ChatModel {
  /** Every request the agent made, oldest first. */
  requests: ModelRequest[];
  /** Replaces the script and forgets earlier requests. */
  play(steps: ScriptStep[]): void;
}

let callNumber = 0;

/** A tool call as the model would make it. */
export function toolCall(name: string, args: Record<string, unknown> = {}): ToolCall {
  callNumber += 1;
  return { id: `call_${callNumber}`, name, arguments: args };
}

export function scriptedModel(tokensPerStep = { inputTokens: 100, outputTokens: 10 }): ScriptedModel {
  let steps: ScriptStep[] = [];
  const model: ScriptedModel = {
    name: 'scripted-model',
    requests: [],
    play(next) {
      steps = [...next];
      model.requests = [];
    },
    async complete(request) {
      // A copy: the agent goes on adding to the same list of messages after this call.
      model.requests.push({ ...request, messages: structuredClone(request.messages) });
      const step = steps.shift();
      if (step instanceof Error) throw step;
      const reply = typeof step === 'function' ? step(request) : (step ?? { text: 'Done.' });
      return { text: '', toolCalls: [], usage: tokensPerStep, ...reply };
    },
  };
  return model;
}
