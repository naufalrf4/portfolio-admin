import { withMigrationLockTimeout } from './migration-connection';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is required to run migrations.');
}

const migration = Bun.spawn(['./node_modules/.bin/drizzle-kit', 'migrate'], {
  env: {
    ...process.env,
    DATABASE_URL: withMigrationLockTimeout(databaseUrl),
  },
  stdio: ['inherit', 'inherit', 'inherit'],
});

process.exitCode = await migration.exited;
