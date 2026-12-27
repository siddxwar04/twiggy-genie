// Reading Genie's replies aloud, for a person who asks for it. The browser's own speech is
// used, so nothing is sent anywhere. Only the words of a reply are read: never a tool step,
// and never anything that is not on the screen.

/** Hindi written in Devanagari is read by a Hindi voice; everything else by an Indian English one. */
export function speechLanguage(text: string): 'hi-IN' | 'en-IN' {
  return /[\u0900-\u097F]/.test(text) ? 'hi-IN' : 'en-IN';
}

/**
 * The words of a reply without the marks a model sometimes writes around them. The screen
 * shows a reply as plain text, so "**two** dosas" is on it as typed; read aloud, the marks
 * would be spoken as "asterisk". Nothing is added and no word is changed.
 */
export function textToSpeak(text: string): string {
  return (
    text
      // A link is read as its words, not its address.
      .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1')
      // Heading, quote and list marks at the start of a line. "1." stays: it is read as a number.
      .replace(/^[ \t]*(?:#{1,6}|>|[-*+•])[ \t]+/gm, '')
      .replace(/\*+|`+|~~/g, '')
      // Underscores around a word are emphasis; inside a word ("tree_nut") they are left alone.
      .replace(/(^|[^\p{L}\p{N}_])_{1,2}([^_\n]+?)_{1,2}(?![\p{L}\p{N}_])/gmu, '$1$2')
      .replace(/[ \t]+/g, ' ')
      .replace(/ ?\n[ \n]*/g, '\n')
      .trim()
  );
}

/**
 * The installed voice for a language: the same language and country if there is one, then
 * the same language. Null leaves the choice to the browser.
 */
export function voiceFor<Voice extends { lang: string }>(
  language: string,
  voices: readonly Voice[],
): Voice | null {
  // Some phones write "hi_IN" where others write "hi-IN".
  const tag = (voice: Voice) => voice.lang.replace('_', '-').toLowerCase();
  const wanted = language.toLowerCase();
  const family = wanted.split('-')[0];
  return (
    voices.find((voice) => tag(voice) === wanted) ??
    voices.find((voice) => tag(voice).split('-')[0] === family) ??
    null
  );
}

// Only the parts of the browser's speech interface that are used here.
interface InstalledVoice {
  lang: string;
}
interface Utterance {
  lang: string;
  voice: InstalledVoice | null;
}
interface Speaker {
  speak(utterance: Utterance): void;
  cancel(): void;
  getVoices(): InstalledVoice[];
}

function speechOutput(): { speaker: Speaker; newUtterance: (text: string) => Utterance } | null {
  const scope = globalThis as {
    speechSynthesis?: Speaker;
    SpeechSynthesisUtterance?: new (text: string) => Utterance;
  };
  const { speechSynthesis: speaker, SpeechSynthesisUtterance: Sentence } = scope;
  if (!speaker || !Sentence) return null;
  return { speaker, newUtterance: (text) => new Sentence(text) };
}

/** Whether this browser can read text aloud at all. Where it cannot, the control is not shown. */
export function canSpeak(): boolean {
  return speechOutput() !== null;
}

/**
 * Called from the press that turns reading aloud on. Browsers load their list of voices
 * only after it is first asked for, and some phones let a page speak later only if it has
 * spoken once in answer to a press. The utterance is empty: nothing is heard.
 */
export function prepareSpeech(): void {
  const output = speechOutput();
  if (!output) return;
  try {
    output.speaker.getVoices();
    output.speaker.speak(output.newUtterance(''));
  } catch {
    // A browser that refuses stays silent; reading aloud is an extra, never needed to order.
  }
}

/** Reads a reply aloud, in place of anything still being read. */
export function speak(text: string): void {
  const output = speechOutput();
  if (!output) return;
  const words = textToSpeak(text);
  if (words === '') return;
  const language = speechLanguage(words);
  try {
    output.speaker.cancel();
    const voice = voiceFor(language, output.speaker.getVoices());
    // One utterance for each line: some browsers cut a single long utterance short.
    for (const line of words.split('\n')) {
      const utterance = output.newUtterance(line);
      utterance.lang = language;
      if (voice) utterance.voice = voice;
      output.speaker.speak(utterance);
    }
  } catch {
    // As above: a failure to speak changes nothing else on the page.
  }
}

/** Stops reading at once and drops what was waiting to be read. */
export function stopSpeaking(): void {
  try {
    speechOutput()?.speaker.cancel();
  } catch {
    // Nothing was being read.
  }
}
