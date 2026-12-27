import { describe, expect, it } from 'vitest';

import {
  canSpeak,
  speak,
  speechLanguage,
  stopSpeaking,
  textToSpeak,
  voiceFor,
} from '../web/src/lib/speech.ts';
import { dayPart, hourInIndia, startersFor } from '../web/src/lib/starters.ts';

// Two parts of the web app that are plain functions: what is read aloud from a reply, and
// which starters the empty conversation offers at which time of day.

describe('reading a reply aloud', () => {
  it('reads Hindi in Devanagari with a Hindi voice and everything else with an Indian English one', () => {
    expect(speechLanguage('Two dishes fit your order.')).toBe('en-IN');
    expect(speechLanguage('Aapke liye do dish mile hain.')).toBe('en-IN');
    expect(speechLanguage('आपके लिए दो डिश मिली हैं।')).toBe('hi-IN');
    expect(speechLanguage('Total ₹272 है')).toBe('hi-IN');
    expect(speechLanguage('')).toBe('en-IN');
  });

  it('reads the words of a reply as they are when it has no marks', () => {
    const reply = 'I found two dishes under ₹300. Shall I add the first one?';
    expect(textToSpeak(reply)).toBe(reply);
    expect(textToSpeak('  Looking.\n\nTwo dosas fit.  ')).toBe('Looking.\nTwo dosas fit.');
  });

  it('leaves out the marks a model writes around words, and adds nothing', () => {
    expect(textToSpeak('**Two** dishes fit: *one* is `new`, ~~three~~.')).toBe(
      'Two dishes fit: one is new, three.',
    );
    expect(textToSpeak('## Your order\n- First dish\n* Second dish\n> Total ₹272')).toBe(
      'Your order\nFirst dish\nSecond dish\nTotal ₹272',
    );
    expect(textToSpeak('1. First dish\n2. Second dish')).toBe('1. First dish\n2. Second dish');
    expect(textToSpeak('See [the menu](https://example.com/menu) first.')).toBe('See the menu first.');
    expect(textToSpeak('This is _really_ mild and __very__ quick.')).toBe(
      'This is really mild and very quick.',
    );
  });

  it('does not change a word that has an underscore or a hyphen inside it', () => {
    expect(textToSpeak('It lists tree_nut and is non-veg - sorry.')).toBe(
      'It lists tree_nut and is non-veg - sorry.',
    );
  });

  it('has nothing to read when a reply is only marks or empty', () => {
    expect(textToSpeak('')).toBe('');
    expect(textToSpeak(' ** \n\n')).toBe('');
  });

  it('picks the installed voice of the same language and country, then of the same language', () => {
    const voices = [{ lang: 'en-US' }, { lang: 'en-IN' }, { lang: 'hi_IN' }, { lang: 'ta-IN' }];
    expect(voiceFor('en-IN', voices)).toBe(voices[1]);
    // Some phones write the tag with an underscore.
    expect(voiceFor('hi-IN', voices)).toBe(voices[2]);
    expect(voiceFor('en-IN', [{ lang: 'ta-IN' }, { lang: 'en-GB' }])).toEqual({ lang: 'en-GB' });
  });

  it('leaves the choice to the browser when no installed voice speaks the language', () => {
    expect(voiceFor('hi-IN', [{ lang: 'en-US' }, { lang: 'ta-IN' }])).toBeNull();
    expect(voiceFor('en-IN', [])).toBeNull();
  });

  it('offers no control and does nothing where the browser cannot speak', () => {
    // Node has no speech output, like a browser without one.
    expect(canSpeak()).toBe(false);
    expect(() => speak('Two dishes fit.')).not.toThrow();
    expect(() => stopSpeaking()).not.toThrow();
  });
});

describe('reading aloud through the browser', () => {
  /** A stand-in for the browser's speech output that records what it was asked to do. */
  function withSpeaker(voices: { lang: string }[], run: (calls: string[]) => void) {
    const calls: string[] = [];
    const scope = globalThis as Record<string, unknown>;
    scope.speechSynthesis = {
      speak: (utterance: { text: string; lang: string; voice: { lang: string } | null }) =>
        calls.push(`speak ${utterance.lang} ${utterance.voice?.lang ?? 'browser voice'}: ${utterance.text}`),
      cancel: () => calls.push('cancel'),
      getVoices: () => voices,
    };
    scope.SpeechSynthesisUtterance = function Utterance(this: Record<string, unknown>, text: string) {
      this.text = text;
      this.lang = '';
      this.voice = null;
    };
    try {
      run(calls);
    } finally {
      delete scope.speechSynthesis;
      delete scope.SpeechSynthesisUtterance;
    }
  }

  it('stops what was being read, then reads each line of the reply in its language', () => {
    withSpeaker([{ lang: 'en-IN' }], (calls) => {
      expect(canSpeak()).toBe(true);
      speak('**Two** dishes fit.\n\nShall I add one?');
      expect(calls).toEqual([
        'cancel',
        'speak en-IN en-IN: Two dishes fit.',
        'speak en-IN en-IN: Shall I add one?',
      ]);
    });
  });

  it('asks for Hindi and lets the browser choose when no Hindi voice is installed', () => {
    withSpeaker([{ lang: 'en-US' }], (calls) => {
      speak('दो डिश मिली हैं।');
      expect(calls).toEqual(['cancel', 'speak hi-IN browser voice: दो डिश मिली हैं।']);
    });
  });

  it('reads nothing for an empty reply, and stopping only cancels', () => {
    withSpeaker([], (calls) => {
      speak('  ');
      expect(calls).toEqual([]);
      stopSpeaking();
      expect(calls).toEqual(['cancel']);
    });
  });
});

describe('starters that follow the time of day in India', () => {
  // Indian time is UTC + 5:30, so 05:00 in India is 23:30 UTC the evening before.
  const partAt = (utc: string) => dayPart(new Date(utc));

  it('changes at 5 am, 11 am, 4 pm, 7 pm and 11 pm Indian time, to the minute', () => {
    expect(partAt('2026-12-26T23:29:59.999Z')).toBe('late'); // 04:59 in India
    expect(partAt('2026-12-26T23:30:00.000Z')).toBe('breakfast'); // 05:00
    expect(partAt('2026-12-27T05:29:59.999Z')).toBe('breakfast'); // 10:59
    expect(partAt('2026-12-27T05:30:00.000Z')).toBe('lunch'); // 11:00
    expect(partAt('2026-12-27T10:29:59.999Z')).toBe('lunch'); // 15:59
    expect(partAt('2026-12-27T10:30:00.000Z')).toBe('snack'); // 16:00
    expect(partAt('2026-12-27T13:29:59.999Z')).toBe('snack'); // 18:59
    expect(partAt('2026-12-27T13:30:00.000Z')).toBe('dinner'); // 19:00
    expect(partAt('2026-12-27T17:29:59.999Z')).toBe('dinner'); // 22:59
    expect(partAt('2026-12-27T17:30:00.000Z')).toBe('late'); // 23:00
    expect(partAt('2026-12-27T18:30:00.000Z')).toBe('late'); // midnight
  });

  it('goes by the clock in India, whatever time zone the moment is written in', () => {
    // 9 am in New York (UTC-5) is 7:30 pm in India: dinner, not breakfast.
    expect(partAt('2026-12-27T09:00:00-05:00')).toBe('dinner');
    // 8 pm in Tokyo (UTC+9) is 4:30 pm in India: a snack, not dinner.
    expect(partAt('2026-12-27T20:00:00+09:00')).toBe('snack');
    // Noon in London (UTC) is 5:30 pm in India.
    expect(hourInIndia(new Date('2026-12-27T12:00:00Z'))).toBe(17);
    expect(hourInIndia(new Date('2026-12-27T18:29:00Z'))).toBe(23);
    expect(hourInIndia(new Date('2026-12-27T18:30:00Z'))).toBe(0);
    // A moment before 1970 still gives an hour of the day.
    expect(hourInIndia(new Date('1969-12-31T23:00:00Z'))).toBe(4);
  });

  const moments = {
    breakfast: '2026-12-27T02:00:00Z',
    lunch: '2026-12-27T07:00:00Z',
    snack: '2026-12-27T11:30:00Z',
    dinner: '2026-12-27T15:00:00Z',
    late: '2026-12-27T20:00:00Z',
  };

  it('gives every part of the day its own heading and three or four different starters', () => {
    const headings = new Set<string>();
    for (const [part, utc] of Object.entries(moments)) {
      const welcome = startersFor(new Date(utc));
      expect(dayPart(new Date(utc)), part).toBe(part);
      expect(welcome.heading, part).toMatch(/\. Some places to start:$/);
      headings.add(welcome.heading);
      expect(welcome.starters.length, part).toBeGreaterThanOrEqual(3);
      expect(welcome.starters.length, part).toBeLessThanOrEqual(4);
      // Each starter is also the key of its button.
      expect(new Set(welcome.starters).size, part).toBe(welcome.starters.length);
    }
    expect(headings.size).toBe(5);
    expect(startersFor(new Date(moments.dinner)).starters).toContain('South Indian for dinner');
  });

  it('promises nothing the app does not check, and claims nothing about allergens', () => {
    for (const utc of Object.values(moments)) {
      const { heading, starters } = startersFor(new Date(utc));
      for (const line of [heading, ...starters]) {
        expect(line).not.toMatch(/-free|\bsafe\b|healthy|open now|fastest|best|cheapest|!/i);
        // No dataset id: a starter names no restaurant and no dish.
        expect(line).not.toMatch(/\b[RD]\d{3,4}\b/);
      }
    }
  });
});
