const MIGRATION_LOCK_TIMEOUT = '-c lock_timeout=5s';

export function withMigrationLockTimeout(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  const existingOptions = url.searchParams.get('options');
  url.searchParams.set('options', [existingOptions, MIGRATION_LOCK_TIMEOUT].filter(Boolean).join(' '));
  return url.toString();
}
