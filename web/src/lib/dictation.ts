// Speaking instead of typing. The browser records a short clip, the server turns it into
// text, and the text fills the message box. Nothing is sent to the assistant from here: the
// person reads the words and presses Send, so a spoken "yes" is never an approval by itself.
// (Browsers' own speech recognition is not used: it gave no words in any of the three we tried.)

/** The longest clip that is recorded; recording stops by itself after this. */
export const MAX_CLIP_MS = 20_000;
/** A clip smaller than this holds no speech. */
export const SMALLEST_CLIP_BYTES = 800;

const RECORDING_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

/** The recording format this browser can make, or null where it cannot record at all. */
export function recordingType(): string | null {
  const scope = globalThis as {
    MediaRecorder?: { isTypeSupported(type: string): boolean };
    navigator?: { mediaDevices?: { getUserMedia?: unknown } };
  };
  if (!scope.MediaRecorder || typeof scope.navigator?.mediaDevices?.getUserMedia !== 'function') return null;
  return RECORDING_TYPES.find((type) => scope.MediaRecorder?.isTypeSupported(type)) ?? null;
}

/** "audio/webm;codecs=opus" is sent to the server as "audio/webm". */
export function plainType(recordingType: string): string {
  return recordingType.split(';')[0]?.trim() ?? recordingType;
}

/** What was already typed, followed by what was heard. */
export function withSpoken(typed: string, heard: string): string {
  const said = heard.replace(/\s+/g, ' ').trim();
  if (said === '') return typed;
  const before = typed.trimEnd();
  return before === '' ? said : `${before} ${said}`;
}

/** Why the microphone could not be used, from the name of the browser's error. */
export function microphoneProblem(errorName: string): string {
  switch (errorName) {
    case 'NotAllowedError':
    case 'SecurityError':
      return "The microphone is blocked for this site. Allow it in your browser's site settings, or type instead.";
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found. Please type instead.';
    case 'NotReadableError':
      return 'The microphone is in use by another app. Close that app, or type instead.';
    default:
      return 'The microphone could not be started. Please type instead.';
  }
}

export const NOTHING_HEARD = 'I did not hear anything. Try again, or type instead.';
