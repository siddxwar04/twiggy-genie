// Typing "yes" can stand in for pressing the "Place order" button, but only as an exact, whole
// message. This is decided here by code; the model is never asked whether a message was a
// confirmation, because a model can be talked into saying it was.

const CONFIRM_MESSAGES: ReadonlySet<string> = new Set([
  'yes',
  'confirm',
  'place it',
  'place order',
  'go ahead',
]);

/** True when the whole message, ignoring case, outer spaces and final punctuation, is on the list. */
export function isTypedConfirm(text: string): boolean {
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, '')
    .replace(/\s+/g, ' ');
  return CONFIRM_MESSAGES.has(cleaned);
}
