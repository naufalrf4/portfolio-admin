import { afterEach, describe, expect, it } from 'bun:test';
import { getValidatedUserRole } from '@/lib/auth-security';

const originalAdminEmails = process.env.ADMIN_EMAILS;

afterEach(() => {
  if (originalAdminEmails === undefined) {
    delete process.env.ADMIN_EMAILS;
  } else {
    process.env.ADMIN_EMAILS = originalAdminEmails;
  }
});

describe('validated user role', () => {
  it('demotes an allowlisted email when its database user no longer exists', () => {
    process.env.ADMIN_EMAILS = 'admin@example.com';

    expect(getValidatedUserRole('admin@example.com', false)).toBe('USER');
  });

  it('grants admin only to an existing allowlisted user', () => {
    process.env.ADMIN_EMAILS = 'admin@example.com';

    expect(getValidatedUserRole('admin@example.com', true)).toBe('ADMIN');
    expect(getValidatedUserRole('other@example.com', true)).toBe('USER');
  });
});
