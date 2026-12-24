// Speaking instead of typing, with the browser's own speech recognition where it has one
// (Chrome, Edge and Safari; not Firefox). The words only fill the message box. Nothing is
// sent until the person presses Send, so a spoken "yes" is never an approval by itself.

/** The part of the browser's recogniser this app uses. */
export interface Recogniser {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type RecogniserClass = new () => Recogniser;

/** The browser's recogniser, or null where there is none. */
export function recogniserClass(): RecogniserClass | null {
  const scope = globalThis as {
    SpeechRecognition?: RecogniserClass;
    webkitSpeechRecognition?: RecogniserClass;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

/** Indian English: it hears dish names and Hinglish better than a general English setting. */
export const DICTATION_LANGUAGE = 'en-IN';

/** What was already typed, followed by what has been heard so far. */
export function withSpoken(typed: string, heard: string): string {
  const said = heard.replace(/\s+/g, ' ').trim();
  if (said === '') return typed;
  const before = typed.trimEnd();
  return before === '' ? said : `${before} ${said}`;
}

/** Everything the recogniser has heard in this session, in order. */
export function heardSoFar(results: ArrayLike<ArrayLike<{ transcript: string }>>): string {
  return Array.from(results, (result) => result[0]?.transcript ?? '').join(' ');
}

/** Why listening stopped, in words; null when the person stopped it or nothing went wrong. */
export function dictationProblem(code: string): string | null {
  switch (code) {
    case 'aborted':
      return null;
    case 'not-allowed':
    case 'service-not-allowed':
      return "The microphone is blocked for this site. Allow it in your browser's site settings, or type instead.";
    case 'no-speech':
      return 'I did not hear anything. Try again, or type instead.';
    case 'audio-capture':
      return 'No microphone was found. Please type instead.';
    case 'network':
      return 'Voice input needs a connection and could not get one. Please type instead.';
    default:
      return 'Voice input did not work this time. Please type instead.';
  }
}
