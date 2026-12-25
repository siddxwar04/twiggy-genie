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

/** Speech needs no more than this; it also keeps twenty seconds well under the upload limit. */
export const WAV_SAMPLE_RATE = 16_000;

/** Sound samples (one channel, -1 to 1) as a 16-bit WAV file. */
export function wavFile(samples: Float32Array, sampleRate: number): Blob {
  const bytes = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const writeText = (at: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) bytes.setUint8(at + index, text.charCodeAt(index));
  };
  writeText(0, 'RIFF');
  bytes.setUint32(4, 36 + samples.length * 2, true);
  writeText(8, 'WAVE');
  writeText(12, 'fmt ');
  bytes.setUint32(16, 16, true); // size of the format block
  bytes.setUint16(20, 1, true); // plain samples, not compressed
  bytes.setUint16(22, 1, true); // one channel
  bytes.setUint32(24, sampleRate, true);
  bytes.setUint32(28, sampleRate * 2, true); // bytes in one second
  bytes.setUint16(32, 2, true); // bytes in one sample
  bytes.setUint16(34, 16, true); // bits in one sample
  writeText(36, 'data');
  bytes.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index] ?? 0));
    bytes.setInt16(44 + index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return new Blob([bytes.buffer], { type: 'audio/wav' });
}

/**
 * The browser's recording as a WAV file: one channel at 16 kHz. Every speech service reads
 * WAV, while the formats browsers record in differ from browser to browser. Where the
 * browser cannot do the conversion, the recording is returned as it is.
 */
export async function asWav(recording: Blob): Promise<Blob> {
  // Only the parts of the browser's sound interface that are used here.
  interface Sound {
    duration: number;
    getChannelData(channel: number): Float32Array;
  }
  interface Mixer {
    destination: unknown;
    createBufferSource(): { buffer: Sound | null; connect(to: unknown): void; start(): void };
    startRendering(): Promise<Sound>;
  }
  const scope = globalThis as {
    AudioContext?: new () => { decodeAudioData(data: ArrayBuffer): Promise<Sound>; close(): Promise<void> };
    OfflineAudioContext?: new (channels: number, frames: number, sampleRate: number) => Mixer;
  };
  if (!scope.AudioContext || !scope.OfflineAudioContext) return recording;
  try {
    const decoder = new scope.AudioContext();
    let heard: Sound;
    try {
      heard = await decoder.decodeAudioData(await recording.arrayBuffer());
    } finally {
      await decoder.close();
    }
    // Rendering into one 16 kHz channel mixes the channels and changes the rate in one step.
    const frames = Math.max(1, Math.ceil(heard.duration * WAV_SAMPLE_RATE));
    const mixer = new scope.OfflineAudioContext(1, frames, WAV_SAMPLE_RATE);
    const source = mixer.createBufferSource();
    source.buffer = heard;
    source.connect(mixer.destination);
    source.start();
    const mixed = await mixer.startRendering();
    return wavFile(mixed.getChannelData(0), WAV_SAMPLE_RATE);
  } catch {
    return recording;
  }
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
