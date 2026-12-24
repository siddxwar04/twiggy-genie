import { ArrowUp, Mic, WifiOff } from 'lucide-react';
import {
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import {
  DICTATION_LANGUAGE,
  dictationProblem,
  heardSoFar,
  type Recogniser,
  recogniserClass,
  withSpoken,
} from '../lib/dictation.ts';
import { allergenName, DIET_LABEL, rupees } from '../lib/format.ts';
import type { Profile } from '../lib/types.ts';
import type { ChatApi } from '../state/use-chat.ts';
import type { OrderApi } from '../state/use-order.ts';
import { GenieReply } from './genie-message.tsx';

// The conversation column: the log of messages, and the box the person types in.

const MAX_CHARS = 1000;
const STARTERS = [
  'Something spicy under ₹300',
  'A light lunch',
  'Dessert under ₹150',
  'South Indian for dinner',
];

function profileSentence(profile: Profile): string {
  const parts = [DIET_LABEL[profile.diet].toLowerCase()];
  for (const allergen of profile.allergens) parts.push(`no listed ${allergenName(allergen)}`);
  if (profile.budget !== null) parts.push(`usually up to ${rupees(profile.budget)}`);
  return parts.join(', ');
}

export function Conversation({
  chat,
  order,
  profile,
  online,
  onOpenMenu,
}: {
  chat: ChatApi;
  order: OrderApi;
  profile: Profile;
  online: boolean;
  onOpenMenu: (restaurantId: string) => void;
}) {
  const log = useRef<HTMLDivElement>(null);
  // The log moves by itself until the person scrolls it; a new message hands it back.
  const follow = useRef(true);
  const count = useRef(0);

  useLayoutEffect(() => {
    const element = log.current;
    if (!element) return;
    if (chat.messages.length > count.current) follow.current = true;
    count.current = chat.messages.length;
    if (!follow.current) return;
    // A reply is read from its start: the log follows the newest content only until the
    // person's own message reaches the top, then stays there. A review card is the
    // exception, because it is what needs an answer.
    const bottom = element.scrollHeight - element.clientHeight;
    const question = element.querySelector<HTMLElement>('[data-last-question]');
    const last = chat.messages.at(-1);
    const hasReview = last?.role === 'genie' && last.reviewId !== null;
    element.scrollTop = question && !hasReview ? Math.min(bottom, question.offsetTop - 16) : bottom;
  }, [chat.messages]);

  const lastId = chat.messages.at(-1)?.id;
  const lastQuestionId = chat.messages.findLast((message) => message.role === 'user')?.id;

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
          {chat.messages.length === 0 ? (
            <div className="my-auto animate-rise pb-8">
              <h2 className="font-display text-display font-semibold tracking-[-0.01em]">
                What would you like to eat?
              </h2>
              <p className="mt-2 max-w-[52ch] text-body text-ink-2">
                I search open restaurants in {profile.city ?? 'your city'} and keep to your profile:{' '}
                {profileSentence(profile)}. Nothing is ordered until you say so.
              </p>
              <ul className="mt-6 flex flex-wrap gap-2">
                {STARTERS.map((starter) => (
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
            </div>
          ) : (
            chat.messages.map((message) =>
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
            )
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

  // Voice: the browser turns speech into text and the text goes into the box. It is never
  // sent from here; the person reads it and presses Send.
  const canListen = recogniserClass() !== null;
  const [listening, setListening] = useState(false);
  const [voiceProblem, setVoiceProblem] = useState<string | null>(null);
  const recogniser = useRef<Recogniser | null>(null);
  useEffect(() => () => recogniser.current?.abort(), []);

  function stopListening() {
    recogniser.current?.stop();
  }

  function startListening() {
    const Recognition = recogniserClass();
    if (!Recognition || listening) return;
    const typed = text;
    const session = new Recognition();
    session.lang = DICTATION_LANGUAGE;
    session.interimResults = true;
    session.continuous = false;
    session.onresult = (event) => setText(withSpoken(typed, heardSoFar(event.results)));
    session.onerror = (event) => setVoiceProblem(dictationProblem(event.error));
    session.onend = () => {
      recogniser.current = null;
      setListening(false);
      composerRef.current?.focus();
    };
    recogniser.current = session;
    setVoiceProblem(null);
    setListening(true);
    try {
      session.start();
    } catch {
      recogniser.current = null;
      setListening(false);
      setVoiceProblem(dictationProblem('failed'));
    }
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
    recogniser.current?.abort();
    void chat.send(text);
    setText('');
    composerRef.current?.focus();
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (chat.busy) chat.stop();
    else send();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends; Shift+Enter makes a new line. While text is being composed (for example
    // Hindi typed with an input method) Enter belongs to the keyboard, not to us.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
    if (event.key === 'Escape' && chat.busy) chat.stop();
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
          {canListen && !chat.busy && (
            <button
              type="button"
              className={`btn btn-secondary min-w-11 px-0 ${listening ? 'border-genie text-genie' : ''}`}
              aria-label={listening ? 'Stop listening' : 'Speak your message'}
              aria-pressed={listening}
              aria-disabled={!online}
              title={listening ? 'Stop listening' : 'Speak your message'}
              onClick={() => (listening ? stopListening() : online && startListening())}
            >
              {listening ? (
                <span className="size-2.5 animate-pulse rounded-full bg-genie" aria-hidden="true" />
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
        <p
          id="composer-help"
          aria-live="polite"
          className={`mt-1 px-1 text-small ${tooLong || voiceProblem ? 'text-danger' : 'text-ink-3'}`}
        >
          {tooLong
            ? `${text.length} of ${MAX_CHARS} characters. Please shorten your message.`
            : listening
              ? 'Listening… speak, check the words, then press Send. Nothing is sent by voice.'
              : (voiceProblem ?? 'Enter to send · Shift+Enter for a new line')}
        </p>
      </div>
    </form>
  );
}
