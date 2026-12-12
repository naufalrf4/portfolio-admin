import { describe, expect, it } from 'bun:test';
import { canApplyBookingStatus } from '@/lib/api/handlers/booking-status-policy';

describe('booking status slot requirements', () => {
  it('rejects confirmation when its slot was deleted', () => {
    expect(canApplyBookingStatus('CONFIRMED', false)).toBe(false);
  });

  it('allows cancellation and completion after a slot was deleted', () => {
    expect(canApplyBookingStatus('CANCELLED', false)).toBe(true);
    expect(canApplyBookingStatus('COMPLETED', false)).toBe(true);
  });
});
