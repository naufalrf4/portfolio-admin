import { describe, expect, test } from 'bun:test';
import { withMigrationLockTimeout } from './migration-connection';

describe('migration connection options', () => {
  test('adds the lock timeout without dropping existing connection options', () => {
    const result = new URL(withMigrationLockTimeout('postgres://db.example/app?sslmode=require&options=-c%20timezone%3DAsia%2FJakarta'));

    expect(result.searchParams.get('sslmode')).toBe('require');
    expect(result.searchParams.get('options')).toBe('-c timezone=Asia/Jakarta -c lock_timeout=5s');
  });

  test('adds a lock timeout when the connection URL has no options', () => {
    const result = new URL(withMigrationLockTimeout('postgres://db.example/app'));

    expect(result.searchParams.get('options')).toBe('-c lock_timeout=5s');
  });
});
