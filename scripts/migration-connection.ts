export function withMigrationLockTimeout(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  // postgres.js forwards these as startup parameters, which override -c options.
  for (const key of [...url.searchParams.keys()]) {
    if (key.toLowerCase() === 'lock_timeout') url.searchParams.delete(key);
  }
  url.searchParams.set('lock_timeout', '5s');
  return url.toString();
}
