import type { TransactionSql } from 'postgres';

// Only the service tables used by the current runtimes and the previous Admin.
// Keep the operator's grant proposal and the effective privilege check together.
export const access = {
  admin: {
    'SELECT, INSERT, UPDATE, DELETE': [
      'chat_logs', 'profile_links', 'knowledge_docs', 'booking_availability', 'project_images',
      'booking_slots', 'anonymous_messages', 'bookings', 'contact_forms', 'guestbook_entries',
      'projects', 'BlogLink', 'achievements', 'notification_channels', 'notifications',
      'push_subscriptions', 'notification_outbox',
    ],
    'SELECT, INSERT, UPDATE': [
      'users', 'contact_settings', 'booking_settings', 'AboutMe', 'llm_settings',
      'log_settings', 'notification_preferences', 'integration_outbox',
    ],
    'SELECT, INSERT': ['analytics_events'],
    'SELECT, INSERT, DELETE': ['app_logs'],
  },
  rag: {
    'SELECT, INSERT, UPDATE': ['documents', 'ingestion_runs'],
    'SELECT, INSERT, DELETE': ['chunks'],
    'SELECT, INSERT, UPDATE, DELETE': ['staged_actions'],
  },
};

export function runtimeRoles() {
  const admin = process.env.ADMIN_APP_ROLE;
  const rag = process.env.RAG_APP_ROLE;
  const valid = /^[a-z_][a-z0-9_-]{0,62}$/;
  if (!admin || !rag || admin === rag || !valid.test(admin) || !valid.test(rag)) {
    throw new Error('Provide distinct ADMIN_APP_ROLE and RAG_APP_ROLE login names.');
  }
  return { admin, rag };
}

export async function verifyLogins(tx: TransactionSql, roles: ReturnType<typeof runtimeRoles>, planning = false) {
  const migration = process.env.MIGRATION_ROLE;
  if (!migration || !/^[a-z_][a-z0-9_-]{0,62}$/.test(migration)) {
    throw new Error('Provide MIGRATION_ROLE for the dedicated migration login.');
  }
  const [owner] = await tx`
    SELECT current_user = session_user AND current_user = rolname AS connected,
      has_database_privilege(oid, current_database(), 'CREATE') AS can_create,
      has_schema_privilege(oid, 'public', 'CREATE') AS can_migrate
    FROM pg_roles WHERE rolname::text = ${migration}
  `;
  if (!owner || (!planning && !owner.connected) || !owner.can_create || !owner.can_migrate ||
      [roles.admin, roles.rag].includes(migration)) {
    throw new Error('Use a dedicated migration login with CREATE on the database and public schema.');
  }
  for (const login of [migration, roles.admin, roles.rag]) {
    const [role] = await tx`
      SELECT rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
        AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid OR roleid = r.oid) AS dedicated,
        has_database_privilege(r.oid, current_database(), 'CREATE') OR EXISTS (
          SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = r.oid
        ) OR EXISTS (
          SELECT 1 FROM pg_namespace n WHERE nspname IN ('public','drizzle','rag') AND (
            n.nspowner = r.oid OR has_schema_privilege(r.oid, n.oid, 'CREATE')
            OR EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = n.oid AND relowner = r.oid)
            OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = n.oid AND proowner = r.oid)
            OR EXISTS (SELECT 1 FROM pg_type WHERE typnamespace = n.oid AND typowner = r.oid)
            OR has_schema_privilege(r.oid, n.oid, 'USAGE WITH GRANT OPTION')
          )
        ) AS ddl
      FROM pg_roles AS r WHERE rolname::text = ${login}
    `;
    if (!role?.dedicated || (login !== migration && role.ddl)) {
      throw new Error(`Missing or overprivileged database login: ${login}`);
    }
  }
  return migration;
}

// Effective CONNECT alone also succeeds on a new database through PUBLIC.
// During handoff, check existing sessions too: a REVOKE only affects new ones.
export async function verifyDatabaseAccess(
  tx: TransactionSql,
  roles: ReturnType<typeof runtimeRoles>,
  phase: 'cutover' | 'preflight' | 'startup',
) {
  const grants = await tx`
    SELECT acl.grantee = 0 AS public_access, r.rolname, acl.is_grantable
    FROM pg_database db
    CROSS JOIN LATERAL aclexplode(coalesce(db.datacl, acldefault('d', db.datdba))) acl
    LEFT JOIN pg_roles r ON r.oid = acl.grantee
    WHERE db.datname = current_database() AND acl.privilege_type = 'CONNECT'
  `;
  if (grants.some(grant => grant.public_access)) {
    throw new Error('Revoke PUBLIC CONNECT on the target database before migration or startup.');
  }
  for (const login of [roles.admin, roles.rag]) {
    const direct = grants.filter(grant => grant.rolname === login);
    if (direct.some(grant => grant.is_grantable)) {
      throw new Error(`Remove CONNECT WITH GRANT OPTION from ${login}.`);
    }
    if (phase === 'startup' && !direct.length) {
      throw new Error('Both runtime logins need CONNECT granted directly before startup.');
    }
  }
  if (phase === 'cutover') {
    const [access] = await tx`
      SELECT EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolcanlogin AND NOT rolsuper AND rolname <> current_user
          AND has_database_privilege(oid, current_database(), 'CONNECT')
      ) OR EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND usename IS NOT NULL
      ) AS other_clients
    `;
    if (access?.other_clients !== false) {
      throw new Error('Cutover requires no other clients and only the migrator may connect as a non-superuser.');
    }
  }
}

export async function verifyTableAccess(tx: TransactionSql, kind: keyof typeof access, login: string) {
  const schema = kind === 'admin' ? 'public' : 'rag';
  // RAG needs public for pgvector types and operators, never Admin table rights.
  const [usage] = await tx`
    SELECT has_schema_privilege(${login}, 'public', 'USAGE')
       AND has_schema_privilege(${login}, ${schema}, 'USAGE') AS allowed
  `;
  if (!usage?.allowed) throw new Error(`Missing schema USAGE for ${login}`);

  const expected = new Set<string>();
  for (const [privileges, tables] of Object.entries(access[kind])) {
    for (const table of tables) {
      for (const privilege of privileges.split(', ')) expected.add(`${schema}.${table} ${privilege}`);
    }
  }
  // Memberships are rejected above. Include PUBLIC and column grants, which a
  // table-only has_table_privilege check would miss. A column grant cannot
  // satisfy a required table-wide grant.
  const grants = await tx`
    SELECT n.nspname, c.relname, a.privilege_type, a.is_grantable, g.is_column
    FROM pg_roles r CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL (
      SELECT coalesce(c.relacl, acldefault('r', c.relowner)) AS permissions, false AS is_column
      UNION ALL
      SELECT attacl, true FROM pg_attribute WHERE attrelid = c.oid AND attacl IS NOT NULL
    ) g CROSS JOIN LATERAL aclexplode(g.permissions) a
    WHERE r.rolname::text = ${login} AND n.nspname IN ('public', 'rag', 'drizzle')
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND a.grantee IN (0, r.oid)
  `;
  for (const grant of grants) {
    const key = `${grant.nspname}.${grant.relname} ${grant.privilege_type}`;
    if (grant.is_grantable || grant.is_column || !expected.delete(key)) {
      throw new Error(`Unexpected access for ${login}: ${key}`);
    }
  }
  if (expected.size) throw new Error(`Missing access for ${login}: ${[...expected].join(', ')}`);
}

if (import.meta.main) {
  // Print a reviewable proposal only. This command never connects to a database.
  const roles = runtimeRoles();
  console.log(`GRANT USAGE ON SCHEMA public TO "${roles.rag}";`);
  for (const kind of ['admin', 'rag'] as const) {
    const schema = kind === 'admin' ? 'public' : 'rag';
    console.log(`GRANT USAGE ON SCHEMA ${schema} TO "${roles[kind]}";`);
    for (const [privileges, tables] of Object.entries(access[kind])) {
      const names = tables.map((table) => `${schema}."${table}"`).join(', ');
      console.log(`GRANT ${privileges} ON TABLE ${names} TO "${roles[kind]}";`);
    }
  }
}
