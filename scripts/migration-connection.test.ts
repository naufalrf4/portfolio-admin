import { describe, expect, test } from 'bun:test';
import { withMigrationLockTimeout } from './migration-connection';

describe('migration connection options', () => {
  test('adds the lock timeout without dropping existing connection options', () => {
    const result = new URL(withMigrationLockTimeout('postgres://db.example/app?sslmode=require&options=-c%20timezone%3DAsia%2FJakarta'));

    expect(result.searchParams.get('sslmode')).toBe('require');
    expect(result.searchParams.get('options')).toBe('-c timezone=Asia/Jakarta');
    expect(result.searchParams.get('lock_timeout')).toBe('5s');
  });

  test('adds a lock timeout when the connection URL has no options', () => {
    const result = new URL(withMigrationLockTimeout('postgres://db.example/app'));

    expect(result.searchParams.get('lock_timeout')).toBe('5s');
  });

  test('preserves a multi-host authority with explicit ports and escaped credentials', () => {
    const base = 'postgresql://user:p%23%3F@db-a.example:5432,db-b.example:6432/app';
    const url = base + '?target_session_attrs=read-write&lock_timeout=0';
    expect(withMigrationLockTimeout(url)).toBe(base + '?target_session_attrs=read-write&lock_timeout=5s');
  });

  test('overrides conflicting startup parameters, including duplicates', () => {
    const url = 'postgres://db.example/app?lock_timeout=0&LOCK_TIMEOUT=30s&lock_timeout=45s&options=-c%20lock_timeout%3D0';
    const result = new URL(withMigrationLockTimeout(url));
    expect(result.searchParams.getAll('lock_timeout')).toEqual(['5s']);
    expect(result.searchParams.has('LOCK_TIMEOUT')).toBe(false);
    expect(result.searchParams.get('options')).toBe('-c lock_timeout=0');
    expect(withMigrationLockTimeout(result.toString())).toBe(result.toString());
  });
});
