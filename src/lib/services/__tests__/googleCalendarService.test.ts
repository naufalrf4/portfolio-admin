import { afterEach, describe, expect, it } from 'bun:test';
import { getMeetUrl, googleCalendarService } from '@/lib/services/googleCalendarService';

const oauthEnvironment = [
  'NEXTAUTH_URL',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REDIRECT_URI',
] as const;
const originalOAuthEnvironment = new Map(
  oauthEnvironment.map((name) => [name, process.env[name]] as const)
);

afterEach(() => {
  for (const name of oauthEnvironment) {
    const originalValue = originalOAuthEnvironment.get(name);
    if (originalValue === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = originalValue;
    }
  }
});

describe('getMeetUrl', () => {
  it('prefers the event hangout link when Google provides it', () => {
    expect(
      getMeetUrl({
        hangoutLink: 'https://meet.google.com/primary',
        conferenceData: {
          entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/fallback' }],
        },
      })
    ).toBe('https://meet.google.com/primary');
  });

  it('uses the conference video entry point when hangoutLink is absent', () => {
    expect(
      getMeetUrl({
        conferenceData: {
          entryPoints: [
            { entryPointType: 'phone', uri: 'tel:+15555550100' },
            { entryPointType: 'video', uri: 'https://meet.google.com/video-entry' },
          ],
        },
      })
    ).toBe('https://meet.google.com/video-entry');
  });

  it('returns null when the event has no video entry point', () => {
    expect(
      getMeetUrl({
        conferenceData: { entryPoints: [{ entryPointType: 'phone', uri: 'tel:+15555550100' }] },
      })
    ).toBeNull();
  });

  it('builds the Calendar callback from the canonical origin and Calendar route', () => {
    process.env.NEXTAUTH_URL = 'https://admin.example.test/base-path';
    process.env.GOOGLE_CLIENT_ID = 'controlled-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'controlled-client-secret';
    process.env.GOOGLE_REDIRECT_URI = 'https://admin.example.test/api/auth/callback/google';

    const authorizationUrl = new URL(
      googleCalendarService.buildAuthorizationUrl('controlled-state')
    );

    expect(authorizationUrl.searchParams.get('redirect_uri')).toBe(
      'https://admin.example.test/api/v1/admin/booking-settings/google/callback'
    );
  });
});
