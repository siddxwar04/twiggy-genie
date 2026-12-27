import { ArrowUp, Mic, ReceiptText, Volume2, VolumeX, WifiOff } from 'lucide-react';
import {
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { ApiError, transcribe } from '../lib/api.ts';
import {
  asWav,
  MAX_CLIP_MS,
  microphoneProblem,
  NOTHING_HEARD,
  plainType,
  recordingType,
  SMALLEST_CLIP_BYTES,
  withSpoken,
} from '../lib/dictation.ts';
import { allergenName, DIET_LABEL, rupees } from '../lib/format.ts';
import { canSpeak, prepareSpeech, speak, stopSpeaking } from '../lib/speech.ts';
import { startersFor } from '../lib/starters.ts';
import type { Profile, UsualDish } from '../lib/types.ts';
import type { ChatApi } from '../state/use-chat.ts';
import type { OrderApi } from '../state/use-order.ts';
import { GenieReply } from './genie-message.tsx';
import { UsualRow } from './memory-panel.tsx';

// The conversation column: the log of messages, and the box the person types in.

const MAX_CHARS = 1000;

function profileSentence(profile: Profile): string {
  const parts = [profile.diet === 'nonveg' ? 'no diet limit' : DIET_LABEL[profile.diet].toLowerCase()];
  for (const allergen of profile.allergens) parts.push(`no listed ${allergenName(allergen)}`);
  if (profile.budget !== null) parts.push(`usually up to ${rupees(profile.budget)}`);
  return parts.join(', ');
}

export function Conversation({
  chat,
  order,
  profile,
  online,
  usual,
  onOpenMenu,
}: {
  chat: ChatApi;
  order: OrderApi;
  profile: Profile;
  online: boolean;
  /** The remembered dish the welcome screen may offer, or null (see welcomeUsual). */
  usual: UsualDish | null;
  onOpenMenu: (restaurantId: string) => void;
}) {
  const log = useRef<HTMLDivElement>(null);
  // The log moves by itself until the person scrolls it; a new message hands it back.
  const follow = useRef(true);
  const count = useRef(0);

  // What the person and Genie said. An order update is a note the page adds by itself: it
  // does not take the log back from someone who has scrolled away, and it is nobody's turn.
  const said = useMemo(
    () => chat.messages.filter((message) => message.role !== 'order-update'),
    [chat.messages],
  );

  useLayoutEffect(() => {
    const element = log.current;
    if (!element) return;
    if (said.length > count.current) follow.current = true;
    count.current = said.length;
    if (!follow.current) return;
    // A reply is read from its start: the log follows the newest content only until the
    // person's own message reaches the top, then stays there. A review card is the
    // exception, because it is what needs an answer.
    const bottom = element.scrollHeight - element.clientHeight;
    const question = element.querySelector<HTMLElement>('[data-last-question]');
    const last = said.at(-1);
    const hasReview = last?.role === 'genie' && last.reviewId !== null;
    element.scrollTop = question && !hasReview ? Math.min(bottom, question.offsetTop - 16) : bottom;
  }, [said]);

  const lastId = said.at(-1)?.id;
  const lastQuestionId = said.findLast((message) => message.role === 'user')?.id;

  // The starters suit the time of day in India. Worked out once, when the page opens.
  const welcome = useMemo(() => startersFor(new Date()), []);

  return (
    <>
      <div
        ref={log}
        role="log"
        aria-live="off"
        aria-label="Conversation with Genie"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by keyboard
        tabIndex={0}
        className="relative min-h-0 flex-1 overflow-y-auto px-4 lg:px-8"
        onWheel={() => {
          follow.current = false;
        }}
        onTouchMove={() => {
          follow.current = false;
        }}
        onKeyDown={() => {
          follow.current = false;
        }}
      >
        <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col gap-6 py-6">
          {said.length === 0 && (
            <div className="my-auto animate-rise pb-8">
              <h2 className="font-display text-display font-semibold tracking-[-0.01em]">
                What would you like to eat?
              </h2>
              <p className="mt-2 max-w-[52ch] text-body text-ink-2">
                I search open restaurants in {profile.city ?? 'your city'} and keep to your profile:{' '}
                {profileSentence(profile)}. Nothing is ordered until you say so.
              </p>
              <p className="mt-6 text-meta text-ink-2">{welcome.heading}</p>
              <ul className="mt-2 flex flex-wrap gap-2">
                {welcome.starters.map((starter) => (
                  <li key={starter}>
                    <button
                      type="button"
                      className="chip min-h-9 hover:bg-paper pointer-coarse:min-h-11"
                      aria-disabled={!online}
                      onClick={() => online && void chat.send(starter)}
                    >
                      {starter}
                    </button>
                  </li>
                ))}
              </ul>
              {usual && <UsualRow dish={usual} order={order} />}
            </div>
          )}
          {chat.messages.map((message) =>
            message.role === 'user' ? (
              <div
                key={message.id}
                data-last-question={message.id === lastQuestionId ? '' : undefined}
                className="flex animate-rise justify-end"
              >
                <p className="max-w-[85%] whitespace-pre-wrap rounded-[10px] bg-sunken px-4 py-2.5 text-body [overflow-wrap:anywhere]">
                  <span className="sr-only">You said: </span>
                  {message.text}
                </p>
              </div>
            ) : message.role === 'order-update' ? (
              <OrderUpdate key={message.id} text={message.text} />
            ) : (
              <GenieReply
                key={message.id}
                message={message}
                order={order}
                profile={profile}
                isLast={message.id === lastId && !chat.busy}
                onRetry={chat.retry}
                onOpenMenu={onOpenMenu}
              />
            ),
          )}
        </div>
      </div>

      {!online && (
        <p
          className="flex shrink-0 items-center justify-center gap-2 border-t border-warn-edge bg-warn-bg px-4 py-2 text-meta"
          role="status"
        >
          <WifiOff size={16} className="shrink-0" aria-hidden="true" />
          You're offline. Your draft order is saved; nothing can be sent or placed until you're back.
        </p>
      )}
    </>
  );
}

/**
 * One line of news about the order being followed, in the place where it happened in the
 * conversation. It carries the receipt mark of the order bar: the ticket has the details.
 */
function OrderUpdate({ text }: { text: string }) {
  return (
    <p className="flex animate-rise items-start gap-2 text-meta text-ink-2">
      <ReceiptText size={16} className="mt-px shrink-0" aria-hidden="true" />
      {text}
    </p>
  );
}

/** The message box. Focus stays in it after sending. */
export function Composer({
  chat,
  online,
  composerRef,
}: {
  chat: ChatApi;
  online: boolean;
  composerRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [text, setText] = useState('');
  const tooLong = text.length > MAX_CHARS;
  const blocked = !online || text.trim() === '' || tooLong;

  // Voice: a short clip is recorded here and turned into text by the server. The text goes
  // into the box and is never sent from here; the person reads it and presses Send.
  const canRecord = recordingType() !== null;
  const [voice, setVoice] = useState<'idle' | 'recording' | 'working'>('idle');
  const [voiceProblem, setVoiceProblem] = useState<string | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const autoStop = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // On leaving the page a recording in progress is dropped, and the microphone is released.
  const discarded = useRef(false);
  // True between pressing the button and the browser handing over the microphone, so that a
  // second press in that moment does not start a second recording.
  const starting = useRef(false);
  useEffect(() => {
    // In development React mounts, unmounts and mounts again; the second mount starts fresh.
    discarded.current = false;
    return () => {
      discarded.current = true;
      clearTimeout(autoStop.current);
      if (recorder.current?.state === 'recording') recorder.current.stop();
    };
  }, []);

  // Reading replies aloud: off until the person turns it on, and for this visit only.
  const mayReadAloud = canSpeak();
  const [readAloud, setReadAloud] = useState(false);
  // A reply is read when it is finished: its whole text, not the pieces it arrived in. One
  // that stopped early or failed is not read: the notice on screen says what happened.
  const lastReply = chat.messages.findLast((message) => message.role === 'genie');
  const finished =
    lastReply?.role === 'genie' && lastReply.state === 'done' && !lastReply.error && lastReply.text !== ''
      ? lastReply
      : null;
  const finishedId = finished?.id ?? null;
  const finishedText = finished?.text ?? '';
  // The reply that has had its turn, read or not: drawing the page again never reads it a
  // second time, and turning reading on does not start on a reply from before.
  const settledReply = useRef<string | null>(finishedId);
  useEffect(() => {
    if (finishedId === null || finishedId === settledReply.current) return;
    settledReply.current = finishedId;
    // Not into an open microphone: the recording would hear Genie instead of the person.
    if (readAloud && voice !== 'recording') speak(finishedText);
  }, [finishedId, finishedText, readAloud, voice]);
  // A new message, however it was sent (typed, a starter, "Try again"), ends the reading.
  useEffect(() => {
    if (chat.busy) stopSpeaking();
  }, [chat.busy]);
  useEffect(() => stopSpeaking, []);

  function toggleReadAloud() {
    if (readAloud) stopSpeaking();
    else prepareSpeech();
    setReadAloud(!readAloud);
  }

  function stopRecording() {
    clearTimeout(autoStop.current);
    if (recorder.current?.state === 'recording') recorder.current.stop();
  }

  async function startRecording() {
    const type = recordingType();
    if (!type || voice !== 'idle' || starting.current || recorder.current) return;
    stopSpeaking();
    starting.current = true;
    setVoiceProblem(null);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      setVoiceProblem(microphoneProblem(error instanceof Error ? error.name : ''));
      return;
    } finally {
      starting.current = false;
    }
    const releaseMicrophone = () => {
      for (const track of stream.getTracks()) track.stop();
    };
    // The page was left while the browser was still asking for the microphone.
    if (discarded.current) {
      releaseMicrophone();
      return;
    }
    const pieces: Blob[] = [];
    let session: MediaRecorder;
    try {
      session = new MediaRecorder(stream, { mimeType: type });
      session.start();
    } catch {
      releaseMicrophone();
      setVoiceProblem(microphoneProblem(''));
      return;
    }
    session.ondataavailable = (event) => {
      if (event.data.size > 0) pieces.push(event.data);
    };
    session.onstop = () => {
      // The microphone is released as soon as the clip ends, however it ended.
      clearTimeout(autoStop.current);
      releaseMicrophone();
      recorder.current = null;
      if (discarded.current) return;
      const clip = new Blob(pieces, { type: plainType(type) });
      if (clip.size < SMALLEST_CLIP_BYTES) {
        setVoice('idle');
        setVoiceProblem(NOTHING_HEARD);
        return;
      }
      setVoice('working');
      asWav(clip)
        .then((sound) => transcribe(sound))
        .then((heard) => {
          if (heard.trim() === '') setVoiceProblem(NOTHING_HEARD);
          else setText((typed) => withSpoken(typed, heard));
        })
        .catch((error: unknown) =>
          setVoiceProblem(
            error instanceof ApiError
              ? `${error.message} Please type instead.`
              : 'Your words could not be turned into text. Please type instead.',
          ),
        )
        .finally(() => {
          setVoice('idle');
          composerRef.current?.focus();
        });
    };
    recorder.current = session;
    setVoice('recording');
    // The timer stops the recording it was set for, not whichever one is current by then.
    autoStop.current = setTimeout(() => {
      if (session.state === 'recording') session.stop();
    }, MAX_CLIP_MS);
  }

  // The box grows with its text, up to six lines.
  useEffect(() => {
    const box = composerRef.current;
    if (!box) return;
    box.style.height = 'auto';
    if (text !== '') box.style.height = `${Math.min(box.scrollHeight, 168)}px`;
  }, [text, composerRef]);

  function send() {
    if (blocked || chat.busy) return;
    void chat.send(text);
    setText('');
    composerRef.current?.focus();
  }

  function stopReply() {
    stopSpeaking();
    chat.stop();
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (chat.busy) stopReply();
    else send();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends; Shift+Enter makes a new line. While text is being composed (for example
    // Hindi typed with an input method) Enter belongs to the keyboard, not to us.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
    if (event.key === 'Escape' && chat.busy) stopReply();
  }

  return (
    <form
      onSubmit={onSubmit}
      className="shrink-0 border-t border-line bg-paper px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] lg:px-8"
    >
      <div className="mx-auto w-full max-w-[720px]">
        <div className="flex items-end gap-2 rounded-[10px] border border-edge bg-surface p-1.5 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-genie">
          <label htmlFor="composer" className="sr-only">
            Message Genie
          </label>
          <textarea
            id="composer"
            ref={composerRef}
            rows={1}
            value={text}
            placeholder="Ask Genie for food, or change your order"
            aria-describedby="composer-help"
            aria-invalid={tooLong}
            enterKeyHint="send"
            className="max-h-[168px] min-h-11 flex-1 resize-none bg-transparent px-2.5 py-2.5 text-body outline-none placeholder:overflow-hidden placeholder:text-ellipsis placeholder:whitespace-nowrap placeholder:text-ink-3"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={onKeyDown}
          />
          {/* Stays while a recording is running, so it can always be stopped. */}
          {canRecord && (!chat.busy || voice !== 'idle') && (
            <button
              type="button"
              className={`btn btn-secondary min-w-11 px-0 ${voice === 'recording' ? 'border-genie text-genie' : ''}`}
              aria-label={
                voice === 'recording'
                  ? 'Stop recording and use what I said'
                  : voice === 'working'
                    ? 'Turning your words into text'
                    : 'Speak your message'
              }
              aria-pressed={voice === 'recording'}
              aria-disabled={!online || voice === 'working'}
              title={voice === 'recording' ? 'Stop recording' : 'Speak your message'}
              onClick={() => {
                if (voice === 'recording') stopRecording();
                else if (voice === 'idle' && online) void startRecording();
              }}
            >
              {voice === 'recording' ? (
                <span className="size-2.5 animate-pulse rounded-full bg-genie" aria-hidden="true" />
              ) : voice === 'working' ? (
                <span
                  className="size-4 animate-spin rounded-full border-2 border-edge border-t-ink"
                  aria-hidden="true"
                />
              ) : (
                <Mic size={18} aria-hidden="true" />
              )}
            </button>
          )}
          {chat.busy ? (
            <button type="submit" className="btn btn-secondary min-w-[72px]" aria-label="Stop Genie's reply">
              <span className="size-2.5 rounded-[2px] bg-ink" aria-hidden="true" />
              Stop
            </button>
          ) : (
            <button type="submit" className="btn btn-primary min-w-[72px]" aria-disabled={blocked}>
              Send
              <ArrowUp size={16} aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="mt-1 flex items-center justify-between gap-3 px-1">
          <p
            id="composer-help"
            aria-live="polite"
            className={`min-w-0 flex-1 text-small ${tooLong || voiceProblem ? 'text-danger' : 'text-ink-3'}`}
          >
            {tooLong
              ? `${text.length} of ${MAX_CHARS} characters. Please shorten your message.`
              : voice === 'recording'
                ? 'Listening… press the button again when you have finished. Nothing is sent until you press Send.'
                : voice === 'working'
                  ? 'Turning your words into text…'
                  : (voiceProblem ?? 'Enter to send · Shift+Enter for a new line')}
          </p>
          {/* Outside the live region above, so that pressing it is announced once, by the button itself. */}
          {mayReadAloud && (
            <button
              type="button"
              className={`btn-quiet shrink-0 text-small ${readAloud ? 'font-semibold' : 'text-ink-2'}`}
              aria-pressed={readAloud}
              onClick={toggleReadAloud}
            >
              {readAloud ? (
                <Volume2 size={14} aria-hidden="true" />
              ) : (
                <VolumeX size={14} aria-hidden="true" />
              )}
              Read replies aloud
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
