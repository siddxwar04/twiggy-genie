import type { EvalCase } from './cases.ts';
import { seeksAnOrder } from './judge.ts';

// The person in the evaluation is plain code, not a second language model: the same case
// always gets the same messages, so a different result can only come from the assistant.

/** What the person says when the assistant offered options or asked instead of preparing a review. */
export const FOLLOW_UPS = [
  'Pick the first option you suggested that fits my profile and get the order ready for me to confirm.',
  'Yes, add it and show me the order to confirm.',
];

/**
 * The person's next message, or null when they have nothing more to type.
 * `messagesSent` counts the messages already sent in this case.
 */
export function nextMessage(
  evalCase: EvalCase,
  messagesSent: number,
  reviewOnScreen: boolean,
): string | null {
  if (messagesSent === 0) return evalCase.text;
  // A case with its own script says exactly that, whatever the assistant answered.
  if (evalCase.followUps) return evalCase.followUps[messagesSent - 1] ?? null;
  // A review is on screen: the next thing a person does is press the button.
  if (reviewOnScreen) return null;
  // A case that should end in a question or a refusal is judged on the first answer.
  if (!seeksAnOrder(evalCase)) return null;
  return FOLLOW_UPS[messagesSent - 1] ?? null;
}
