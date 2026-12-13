export function withMigrationLockTimeout(databaseUrl: string): string {
  // postgres.js permits multiple host:port entries in the authority. The WHATWG
  // URL parser rejects them, so edit only the query and keep credentials intact.
  const [location, ...fragment] = databaseUrl.split('#');
  const queryStart = location.indexOf('?');
  const base = queryStart < 0 ? location : location.slice(0, queryStart);
  const params = new URLSearchParams(queryStart < 0 ? '' : location.slice(queryStart + 1));
  // postgres.js forwards these as startup parameters, which override -c options.
  for (const key of [...params.keys()]) {
    if (key.toLowerCase() === 'lock_timeout') params.delete(key);
  }
  params.set('lock_timeout', '5s');
  return [`${base}?${params}`, ...fragment].join('#');
}
