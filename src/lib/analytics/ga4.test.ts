import { describe, expect, it } from 'bun:test';
import { OVERVIEW_METRICS } from '@/lib/analytics/ga4-metrics';

describe('GA4 overview metrics', () => {
  it('uses total users for the dashboard unique visitor count', () => {
    expect(OVERVIEW_METRICS).toEqual([
      { name: 'screenPageViews' },
      { name: 'totalUsers' },
      { name: 'eventCount' },
    ]);
  });
});
