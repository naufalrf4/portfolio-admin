import { describe, expect, it } from 'bun:test';
import { renderNotification } from '@/lib/notifications/templates';
import { buildNotificationContent } from '@/lib/notifications/content';
import { canApplyBookingStatus } from '@/lib/api/handlers/booking-status-policy';

describe('booking status slot requirements', () => {
  it('allows confirmation with an existing slot', () => {
    expect(canApplyBookingStatus('CONFIRMED', true)).toBe(true);
  });

  it.each(['CANCELLED', 'COMPLETED'])('renders %s without an absent schedule', (status) => {
    const payload = { status, previousStatus: 'PENDING', name: 'Test', date: null, time: null };
    const content = buildNotificationContent('booking.status_changed', payload);
    expect(content.body).toBe(`PENDING → ${status}`);
    const message = renderNotification('booking.status_changed', payload);
    expect(message).toContain(status);
    expect(message).not.toContain('Schedule:');
    expect(renderNotification('booking.status_changed', {
      ...payload, date: '2026-12-13', time: '09:00',
    })).toContain('09:00 WIB');
  });

  it('rejects confirmation when its slot was deleted', () => {
    expect(canApplyBookingStatus('CONFIRMED', false)).toBe(false);
  });

  it('allows cancellation and completion after a slot was deleted', () => {
    expect(canApplyBookingStatus('CANCELLED', false)).toBe(true);
    expect(canApplyBookingStatus('COMPLETED', false)).toBe(true);
  });
});
