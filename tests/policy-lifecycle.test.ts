import { describe, expect, it } from 'vitest';

import { canCancel, ORDER_STATUSES, scheduleOrder, statusAt, timelineAt } from '../src/policy/lifecycle.ts';

const placedAt = new Date('2026-12-22T10:00:00Z');
const plus = (seconds: number) => new Date(placedAt.getTime() + seconds * 1000);
// 15 minutes of preparation, 27 minutes until delivery.
const times = scheduleOrder(placedAt, 15, 27, 1);

describe('scheduleOrder', () => {
  it('accepts after 20 s, prepares after 40 s, leaves after the preparation time, arrives at the estimate', () => {
    expect(times).toEqual({
      placedAt,
      acceptedAt: plus(20),
      preparingAt: plus(40),
      outForDeliveryAt: plus(15 * 60),
      deliveredAt: plus(27 * 60),
    });
  });

  it('divides every interval by the speed', () => {
    expect(scheduleOrder(placedAt, 15, 27, 60)).toEqual({
      placedAt,
      acceptedAt: new Date(placedAt.getTime() + 333.3333333333333),
      preparingAt: new Date(placedAt.getTime() + 666.6666666666666),
      outForDeliveryAt: plus(15),
      deliveredAt: plus(27),
    });
  });

  it('never puts a stage before the one it follows, even for odd inputs', () => {
    for (const [prep, eta] of [
      [0, 0],
      [1, 1],
      [30, 10],
      [10, 600],
    ] as const) {
      const schedule = Object.values(scheduleOrder(placedAt, prep, eta, 1)).map((time) => time.getTime());
      expect(schedule).toEqual([...schedule].sort((a, b) => a - b));
    }
  });
});

describe('invariant 14: statusAt only moves forward', () => {
  it.each([
    [0, 'PLACED'],
    [19, 'PLACED'],
    [20, 'ACCEPTED'],
    [39, 'ACCEPTED'],
    [40, 'PREPARING'],
    [15 * 60 - 1, 'PREPARING'],
    [15 * 60, 'OUT_FOR_DELIVERY'],
    [27 * 60 - 1, 'OUT_FOR_DELIVERY'],
    [27 * 60, 'DELIVERED'],
    [10 * 24 * 3600, 'DELIVERED'],
  ])('%i seconds after placing → %s', (seconds, status) => {
    expect(statusAt(times, null, plus(seconds))).toBe(status);
  });

  it('never goes back as time passes', () => {
    let last = 0;
    for (let seconds = 0; seconds <= 30 * 60; seconds += 7) {
      const rank = ORDER_STATUSES.indexOf(statusAt(times, null, plus(seconds)));
      expect(rank).toBeGreaterThanOrEqual(last);
      last = rank;
    }
  });

  it('a cancelled order stays cancelled for ever', () => {
    const cancelledAt = plus(50);
    for (const seconds of [50, 51, 15 * 60, 27 * 60, 10 * 24 * 3600]) {
      expect(statusAt(times, cancelledAt, plus(seconds))).toBe('CANCELLED');
    }
  });
});

describe('timelineAt', () => {
  it('lists the stages reached so far with their times', () => {
    expect(timelineAt(times, null, plus(45))).toEqual([
      { status: 'PLACED', at: placedAt },
      { status: 'ACCEPTED', at: plus(20) },
      { status: 'PREPARING', at: plus(40) },
    ]);
  });

  it('ends a cancelled order with CANCELLED after the stages it had reached', () => {
    expect(timelineAt(times, plus(30), plus(3600)).map((stage) => stage.status)).toEqual([
      'PLACED',
      'ACCEPTED',
      'CANCELLED',
    ]);
  });
});

describe('invariant 14: canCancel', () => {
  it.each([
    ['PLACED', true],
    ['ACCEPTED', true],
    ['PREPARING', true],
    ['OUT_FOR_DELIVERY', false],
    ['DELIVERED', false],
    ['CANCELLED', false],
  ] as const)('%s → %s', (status, allowed) => {
    expect(canCancel(status)).toBe(allowed);
  });
});
