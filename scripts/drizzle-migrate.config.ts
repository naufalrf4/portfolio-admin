import baseConfig from '../drizzle.config';
import { withMigrationLockTimeout } from './migration-connection';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required to run migrations.');

export default {
  ...baseConfig,
  dbCredentials: { url: withMigrationLockTimeout(databaseUrl) },
};
