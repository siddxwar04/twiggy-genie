import { Ban, Check, Info, Minus, Plus, TriangleAlert, X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef } from 'react';

import type { VegType } from '../lib/types.ts';

// Small pieces used on every screen.

/** The mark: a wisp rising from a flat line. It labels Genie's messages and the wordmark. */
export function Wisp({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0 text-genie"
    >
      <path d="M5 20h14" />
      <path d="M12 16C8 13 16 10 12 7c-1.5-1.5 0-3 1-3.5" />
    </svg>
  );
}

const DIET_WORD: Record<VegType, string> = { veg: 'Veg', egg: 'Contains egg', nonveg: 'Non-veg' };

/** The diet marks known from food packaging, each with its word for screen readers. */
export function DietMark({ type }: { type: VegType }) {
  const colour = type === 'veg' ? 'text-veg' : type === 'egg' ? 'text-egg' : 'text-nonveg';
  return (
    <span className={`inline-flex shrink-0 ${colour}`}>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <rect
          x="1.25"
          y="1.25"
          width="13.5"
          height="13.5"
          rx="2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        {type === 'veg' && <circle cx="8" cy="8" r="3" fill="currentColor" />}
        {type === 'egg' && <ellipse cx="8" cy="8" rx="2.5" ry="3.5" fill="currentColor" />}
        {type === 'nonveg' && <path d="M8 4.5 11.5 11h-7z" fill="currentColor" />}
      </svg>
      <span className="sr-only">{DIET_WORD[type]}. </span>
    </span>
  );
}

/** A ring that turns while something is in progress. With reduced motion it stands still. */
export function Spinner() {
  return (
    <span
      aria-hidden="true"
      className="inline-block size-3 shrink-0 animate-spin rounded-full border-[1.5px] border-edge border-t-genie"
    />
  );
}

const TONES = {
  neutral: { box: 'border-line bg-surface', icon: <Info size={20} className="text-ink-3" /> },
  caution: {
    box: 'border-warn-edge bg-warn-bg',
    icon: <TriangleAlert size={20} className="text-warn-edge" />,
  },
  blocked: { box: 'border-danger bg-danger-bg', icon: <Ban size={20} className="text-danger" /> },
  success: { box: 'border-ok bg-ok-bg', icon: <Check size={20} className="text-ok" /> },
};

/** A message in place: what happened, why, and what to do. Never a toast. */
export function Notice({
  tone,
  title,
  children,
}: {
  tone: keyof typeof TONES;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className={`flex gap-3 rounded-[10px] border px-4 py-3 ${TONES[tone].box}`}>
      <span className="mt-0.5 shrink-0" aria-hidden="true">
        {TONES[tone].icon}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-ui font-semibold">{title}</p>
        {children && <div className="mt-1 text-ui text-ink-2">{children}</div>}
      </div>
    </div>
  );
}

/** The dotted line between a name and its amount. */
export function Leader() {
  return <span className="leader" aria-hidden="true" />;
}

/**
 * − quantity +. At one, the minus becomes a remove button. While the server is being asked
 * the buttons wait; they stay focusable so the keyboard does not lose its place.
 */
export function Stepper({
  name,
  quantity,
  busy,
  onChange,
}: {
  name: string;
  quantity: number;
  busy: boolean;
  onChange: (quantity: number) => void;
}) {
  const button =
    'inline-flex size-9 items-center justify-center rounded-md border border-edge bg-surface hover:bg-paper pointer-coarse:size-11';
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        className={button}
        aria-disabled={busy}
        aria-label={quantity <= 1 ? `Remove ${name}` : `Remove one ${name}`}
        onClick={() => !busy && onChange(quantity - 1)}
      >
        {quantity <= 1 ? <X size={16} aria-hidden="true" /> : <Minus size={16} aria-hidden="true" />}
      </button>
      <span className="price min-w-5 text-center text-ui">
        <span className="sr-only">Quantity </span>
        {quantity}
      </span>
      <button
        type="button"
        className={button}
        aria-disabled={busy}
        aria-label={`Add one more ${name}`}
        onClick={() => !busy && onChange(quantity + 1)}
      >
        <Plus size={16} aria-hidden="true" />
      </button>
    </span>
  );
}

/**
 * A dialog on the browser's own <dialog>: it traps focus, closes on Escape and gives focus
 * back to the control that opened it. On a phone it sits at the bottom as a sheet.
 */
export function Modal({
  open,
  title,
  subtitle,
  onClose,
  children,
  footer,
  wide = false,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  // The close event also fires when this component closes the dialog itself (another dialog
  // took its place). Only a close the person made is reported.
  const wanted = useRef(open);
  wanted.current = open;

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) {
      element.showModal();
      // Reading starts at the title, on every browser.
      heading.current?.focus();
    }
    if (!open && element.open) element.close();
  }, [open]);

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard way out is Escape, which the dialog element handles itself
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onClose={() => wanted.current && onClose()}
      // A press on the dimmed area outside the panel closes it, like Escape.
      onClick={(event) => event.target === dialog.current && onClose()}
      className={`mx-auto mt-auto mb-0 max-h-[88dvh] w-full max-w-none animate-sheet flex-col rounded-t-2xl bg-surface p-0 shadow-overlay open:flex lg:my-auto lg:max-h-[80dvh] lg:rounded-[10px] ${wide ? 'lg:max-w-[720px]' : 'lg:max-w-[480px]'}`}
    >
      {open && (
        <>
          <header className="flex items-center justify-between gap-4 border-b border-line py-2 pr-3 pl-5">
            <div className="min-w-0">
              <h2
                ref={heading}
                id={titleId}
                tabIndex={-1}
                className="font-display text-title font-semibold outline-none"
              >
                {title}
              </h2>
              {subtitle && <p className="mt-0.5 text-meta text-ink-2">{subtitle}</p>}
            </div>
            <button
              type="button"
              className="-mr-2 inline-flex size-11 shrink-0 items-center justify-center rounded-md hover:bg-paper"
              aria-label={`Close ${title}`}
              onClick={onClose}
            >
              <X size={20} aria-hidden="true" />
            </button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
          {footer && (
            <footer className="border-t border-line px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              {footer}
            </footer>
          )}
        </>
      )}
    </dialog>
  );
}

/** Text only screen readers hear. The three regions exist from the start and are never re-created. */
export function LiveRegions({
  status,
  orderNews,
  alert,
}: {
  status: string;
  orderNews: string;
  alert: string;
}) {
  return (
    <div className="sr-only">
      <div role="status" aria-live="polite" aria-atomic="true">
        {status}
      </div>
      <div role="status" aria-live="polite" aria-atomic="true">
        {orderNews}
      </div>
      <div role="alert">{alert}</div>
    </div>
  );
}
