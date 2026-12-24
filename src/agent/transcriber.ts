import { ModelError } from './model.ts';

// Speech to text for the microphone button of the web app. The recording goes to the same
// provider as the chat, over its transcription endpoint, and comes back as plain text. The
// text is only put into the message box; the person reads it and sends it like typed text.

export interface Transcriber {
  readonly name: string;
  /** Turns one short recording into text. Empty when nothing could be heard. */
  transcribe(audio: Uint8Array, mediaType: string, signal?: AbortSignal): Promise<string>;
}

export interface OpenAiTranscriberOptions {
  apiKey: string;
  model: string;
  /** Where the API lives. Any server that speaks the same protocol can be used. */
  baseUrl?: string;
  /** Replaced in tests, so no test ever reaches the network. */
  fetch?: typeof fetch;
}

/**
 * The recording formats browsers produce, with the file name each is sent under. The
 * provider reads the format from the name's ending.
 */
const FILE_NAMES: Readonly<Record<string, string>> = {
  'audio/webm': 'speech.webm',
  'audio/ogg': 'speech.ogg',
  'audio/mp4': 'speech.mp4',
  'audio/mpeg': 'speech.mp3',
  'audio/wav': 'speech.wav',
};

export const AUDIO_TYPES: readonly string[] = Object.keys(FILE_NAMES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createOpenAiTranscriber(options: OpenAiTranscriberOptions): Transcriber {
  const send = options.fetch ?? fetch;
  const endpoint = `${(options.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '')}/audio/transcriptions`;

  return {
    name: options.model,

    async transcribe(audio, mediaType, signal) {
      const fileName = FILE_NAMES[mediaType];
      if (!fileName) throw new ModelError('This kind of recording cannot be transcribed.');

      // No language is named: the provider detects it, so Hindi and English both work.
      const form = new FormData();
      form.append('model', options.model);
      form.append('response_format', 'json');
      form.append('file', new Blob([audio as Uint8Array<ArrayBuffer>], { type: mediaType }), fileName);

      let response: Response;
      try {
        response = await send(endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${options.apiKey}` },
          body: form,
          signal,
        });
      } catch {
        // The cause is not attached: a network error can carry the request, and the request carries the key.
        throw new ModelError('The transcription service could not be reached.', { retryable: true });
      }
      if (!response.ok) {
        // The provider's error text is not read: it can repeat parts of the request.
        await response.body?.cancel().catch(() => undefined);
        throw new ModelError(`The transcription service answered with status ${response.status}.`, {
          status: response.status,
          retryable: response.status === 429 || response.status >= 500,
        });
      }
      const data: unknown = await response.json().catch(() => null);
      if (!isRecord(data) || typeof data.text !== 'string') {
        throw new ModelError('The transcription service sent an answer that could not be read.');
      }
      return data.text;
    },
  };
}
