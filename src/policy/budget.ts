// The three money rules, as pure functions. They are independent: none cancels another.
//
//   1. A limit stated for the order (max_total) is a hard cap.
//   2. A total above the profile budget needs a second confirmation.
//   3. A total strictly above ₹2,000 needs a second confirmation.
//
// All amounts are whole rupees.

export const SECOND_CONFIRMATION_ABOVE = 2000;

export interface PricedLine {
  unitPrice: number;
  quantity: number;
}

/** The only definition of a total: the sum of price × quantity. There are no fees or taxes. */
export function totalOf(lines: readonly PricedLine[]): number {
  return lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
}

/** True when the total respects a stated limit, or when no limit was stated. */
export function withinStatedLimit(total: number, maxTotal: number | null): boolean {
  return maxTotal === null || total <= maxTotal;
}

export type SecondConfirmationReason = 'OVER_PROFILE_BUDGET' | 'ABOVE_2000';

/** Why this total needs the second confirmation step. Empty means one confirmation is enough. */
export function secondConfirmationReasons(
  total: number,
  profileBudget: number | null,
): SecondConfirmationReason[] {
  const reasons: SecondConfirmationReason[] = [];
  if (profileBudget !== null && total > profileBudget) reasons.push('OVER_PROFILE_BUDGET');
  if (total > SECOND_CONFIRMATION_ABOVE) reasons.push('ABOVE_2000');
  return reasons;
}
