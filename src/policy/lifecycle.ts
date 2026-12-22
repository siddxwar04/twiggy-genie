// The life of an order, as pure functions.
//
// When an order is placed, the time of every later stage is worked out once and stored.
// The status at any moment is then a comparison of those times with the clock. Nothing
// runs in the background, so a restart or a sleeping server cannot lose or delay a stage.

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface StageTimes {
  placedAt: Date;
  acceptedAt: Date;
  preparingAt: Date;
  outForDeliveryAt: Date;
  deliveredAt: Date;
}

const ACCEPT_AFTER_SECONDS = 20;
const PREPARE_AFTER_SECONDS = 40;

/**
 * The schedule of an order placed at `placedAt`.
 * `speed` divides every interval: 1 is real time; a demonstration may use a larger number.
 * A preparation shorter than the two fixed steps cannot move a stage backwards.
 */
export function scheduleOrder(
  placedAt: Date,
  prepMinutes: number,
  etaMinutes: number,
  speed: number,
): StageTimes {
  const after = (seconds: number) => new Date(placedAt.getTime() + (seconds * 1000) / speed);
  const outForDelivery = Math.max(prepMinutes * 60, PREPARE_AFTER_SECONDS);
  return {
    placedAt,
    acceptedAt: after(ACCEPT_AFTER_SECONDS),
    preparingAt: after(PREPARE_AFTER_SECONDS),
    outForDeliveryAt: after(outForDelivery),
    deliveredAt: after(Math.max(etaMinutes * 60, outForDelivery)),
  };
}

function stagesOf(times: StageTimes): { status: OrderStatus; at: Date }[] {
  return [
    { status: 'PLACED', at: times.placedAt },
    { status: 'ACCEPTED', at: times.acceptedAt },
    { status: 'PREPARING', at: times.preparingAt },
    { status: 'OUT_FOR_DELIVERY', at: times.outForDeliveryAt },
    { status: 'DELIVERED', at: times.deliveredAt },
  ];
}

/**
 * Every stage the order has reached by `now`, oldest first. A cancelled order keeps the
 * stages it reached before the cancellation and ends with CANCELLED: it never moves again.
 */
export function timelineAt(
  times: StageTimes,
  cancelledAt: Date | null,
  now: Date,
): { status: OrderStatus; at: Date }[] {
  const until = cancelledAt ?? now;
  const reached = stagesOf(times).filter((stage) => stage.at.getTime() <= until.getTime());
  return cancelledAt ? [...reached, { status: 'CANCELLED', at: cancelledAt }] : reached;
}

export function statusAt(times: StageTimes, cancelledAt: Date | null, now: Date): OrderStatus {
  const timeline = timelineAt(times, cancelledAt, now);
  return timeline[timeline.length - 1]?.status ?? 'PLACED';
}

/** An order can be cancelled until it leaves the restaurant. */
export function canCancel(status: OrderStatus): boolean {
  return status === 'PLACED' || status === 'ACCEPTED' || status === 'PREPARING';
}

/** What the order services need to know about time. Tests supply their own clock. */
export interface OrderSettings {
  now: () => Date;
  /** How much faster than real time orders move through their stages. 1 in production. */
  lifecycleSpeed: number;
}
