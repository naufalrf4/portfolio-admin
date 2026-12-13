import postgres from 'postgres';

const databaseUrl = process.env.INTEGRATION_OUTBOX_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error('Set INTEGRATION_OUTBOX_TEST_DATABASE_URL to a disposable loopback database.');
}

const url = new URL(databaseUrl);
if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname.replace(/^\[|\]$/g, '')) ||
    !decodeURIComponent(url.pathname.slice(1)).includes('test')) {
  throw new Error('Refusing to run unless the database is loopback and its name contains "test".');
}

const sql = postgres(databaseUrl, { max: 4 });
const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
const runtimeRole = `outbox_runtime_${suffix}`;
const projectId = `outbox-test-${suffix}`;
const originalSlug = `outbox-test-${suffix}`;
const renamedSlug = `outbox-renamed-${suffix}`;
const recycledSlug = `outbox-recycled-${suffix}`;
const knowledgeId = `outbox-knowledge-${suffix}`;
const blogId = `outbox-blog-${suffix}`;
const concurrentSlug = `outbox-concurrent-${suffix}`;
const runtimeCheck = new URL('./verify-rag-restore.sql', import.meta.url);
const aclCheck = new URL('./verify-rag-acl.sql', import.meta.url);
let concurrentFixtureCommitted = false;

// An absent source leaves only the registry lock to wait on. With a live
// source, hold its row first so the upsert cannot take the registry ahead of us.
async function probeInsertLock(registryOnly: boolean) {
  let insert: Promise<unknown> | undefined;
  try {
    await sql.begin(async (holder) => {
      if (registryOnly) {
        await holder`
          INSERT INTO public.rag_source_revisions (source_type, source_ref, source_revision)
          VALUES ('project', ${concurrentSlug}, '2099-01-01T00:00:00Z')
        `;
      } else {
        await holder`SELECT id FROM public.projects WHERE slug = ${concurrentSlug} FOR UPDATE`;
      }

      const ready = Promise.withResolvers<number>();
      insert = sql.begin(async (writer) => {
        await writer.unsafe("SET LOCAL lock_timeout = '8s'");
        const [session] = await writer`SELECT pg_backend_pid() AS pid`;
        ready.resolve(session.pid);
        await writer`
          INSERT INTO public.projects (id, title, slug, summary, description, category, "updatedAt")
          VALUES (${`${projectId}-${registryOnly ? 'first' : 'second'}`}, 'Concurrent recreation',
                  ${concurrentSlug}, 'summary', 'description', 'test', '2000-01-01')
          ON CONFLICT (slug) DO UPDATE SET title = excluded.title
        `;
      });
      const pid = await Promise.race([ready.promise, insert.then(() => { throw new Error('Insert skipped the lock'); })]);
      const deadline = performance.now() + 4_000;
      while (true) {
        const [state] = await holder`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid})) AS blocked`;
        if (state.blocked) break;
        if (performance.now() > deadline) throw new Error('PostgreSQL did not report the expected blocker');
        await Bun.sleep(10);
      }
      if (!registryOnly) await holder`DELETE FROM public.projects WHERE slug = ${concurrentSlug}`;
    });
  } finally {
    await insert;
  }
}


try {
  const [{ is_superuser: isSuperuser }] = await sql<{ is_superuser: boolean }[]>`
    SELECT current_setting('is_superuser') = 'on' AS is_superuser
  `;
  if (!isSuperuser) {
    throw new Error('The disposable PostgreSQL test connection must be a superuser to create and assume the mixed-version role.');
  }

  await sql.begin(async (tx) => {
    await tx.unsafe(`CREATE ROLE ${runtimeRole} LOGIN`);
    await tx.unsafe(`GRANT USAGE ON SCHEMA public TO ${runtimeRole}`);
    await tx.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.projects TO ${runtimeRole}`);
    await tx.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.knowledge_docs TO ${runtimeRole}`);
    await tx.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON public."BlogLink" TO ${runtimeRole}`);

    // Each invalid state must be detected, then rolled back before the next test.
    const expectRejected = async (setup: string, check: URL, reason: string) => {
      try {
        await tx.savepoint(async (probe) => {
          await probe.unsafe(setup).simple();
          if (check === runtimeCheck) await probe.unsafe(`SET LOCAL ROLE ${runtimeRole}`);
          await probe.file(check);
        });
      } catch (error) {
        if (error instanceof postgres.PostgresError && error.code === 'P0001' && error.message.includes(reason)) return;
        throw error;
      }
      throw new Error(`Privilege check accepted an invalid state: ${reason}`);
    };
    await tx`SELECT set_config('portfolio.admin_role', ${process.env.ADMIN_APP_ROLE ?? ''}, true)`;
    await tx.file(aclCheck);
    await expectRejected("SET LOCAL portfolio.runtime = 'admn'", runtimeCheck, 'Set portfolio.runtime');
    await tx.unsafe("SET LOCAL portfolio.runtime = 'rag'");
    await expectRejected(`ALTER ROLE ${runtimeRole} NOLOGIN`, runtimeCheck, 'non-login runtime role');
    await expectRejected(`CREATE TRIGGER extra_outbox AFTER INSERT OR UPDATE ON public.projects
      FOR EACH ROW WHEN (false) EXECUTE FUNCTION public.enqueue_rag_content_change()`,
    runtimeCheck, 'misconfigured');
    await expectRejected(`GRANT EXECUTE ON FUNCTION public.advance_rag_source_revision(text,text,timestamptz) TO ${runtimeRole}`,
      aclCheck, 'Non-owner EXECUTE');
    await expectRejected(`GRANT UPDATE (source_revision) ON public.rag_source_revisions TO ${runtimeRole}`,
      aclCheck, 'Unexpected non-owner UPDATE');
    await expectRejected('GRANT SELECT (payload) ON public.integration_outbox TO PUBLIC',
      aclCheck, 'Unexpected non-owner SELECT');
    await expectRejected(`GRANT SELECT (payload) ON public.integration_outbox TO ${runtimeRole}`,
      runtimeCheck, 'Unexpected outbox access');
    await expectRejected(`GRANT DELETE ON public.integration_outbox TO ${runtimeRole}`,
      runtimeCheck, 'excessive outbox');
    await expectRejected("SET LOCAL portfolio.runtime = 'admin'", runtimeCheck, 'needs SELECT, INSERT and UPDATE');
    await expectRejected(`GRANT TRIGGER ON public.projects TO ${runtimeRole}`, runtimeCheck, 'install triggers');
    for (const [event, filter] of [['UPDATE', 'WHEN (false)'], ['UPDATE OF slug', '']]) {
      await expectRejected(`CREATE OR REPLACE TRIGGER projects_rag_outbox AFTER INSERT OR ${event}
        ON public.projects FOR EACH ROW ${filter} EXECUTE FUNCTION public.enqueue_rag_content_change()`,
      runtimeCheck, 'misconfigured');
    }
    await tx.unsafe('SAVEPOINT current_admin');
    await tx.unsafe(`GRANT SELECT, INSERT, UPDATE ON public.integration_outbox TO ${runtimeRole}`);
    await tx.unsafe("SET LOCAL portfolio.runtime = 'admin'");
    await tx.unsafe(`SET LOCAL ROLE ${runtimeRole}`);
    await tx.file(runtimeCheck);
    await tx.unsafe('ROLLBACK TO SAVEPOINT current_admin');
    await tx.unsafe('SAVEPOINT row_revisions');
    await tx.file(new URL('./test-rag-row-revisions.sql', import.meta.url));
    await tx.unsafe('ROLLBACK TO SAVEPOINT row_revisions');

    await tx.unsafe(`SET LOCAL ROLE ${runtimeRole}`);
    await tx.file(runtimeCheck);
    await tx`
      DO $$
      BEGIN
        PERFORM public.advance_rag_source_revision('project', 'forbidden-test-call', now());
        RAISE EXCEPTION 'The runtime role directly advanced a revision';
      EXCEPTION WHEN insufficient_privilege THEN
        NULL;
      END;
      $$
    `;
    await tx`
      INSERT INTO public.projects (id, title, slug, summary, description, category, "updatedAt")
      VALUES (${projectId}, 'Outbox test project', ${originalSlug}, 'summary', 'description', 'test', now())
    `;
    const [createdProject] = await tx<{ title: string }[]>`
      SELECT title FROM public.projects WHERE id = ${projectId}
    `;
    if (createdProject?.title !== 'Outbox test project') throw new Error('Mixed-version role could not read a created project.');
    await tx`UPDATE public.projects SET slug = ${renamedSlug}, "updatedAt" = now() WHERE id = ${projectId}`;

    await tx`
      INSERT INTO public.knowledge_docs (id, filename, content, "updatedAt")
      VALUES (${knowledgeId}, ${`${knowledgeId}.md`}, 'created', now())
    `;
    const [createdKnowledge] = await tx<{ content: string }[]>`
      SELECT content FROM public.knowledge_docs WHERE id = ${knowledgeId}
    `;
    if (createdKnowledge?.content !== 'created') throw new Error('Mixed-version role could not read a created knowledge document.');
    await tx`UPDATE public.knowledge_docs SET content = 'updated' WHERE id = ${knowledgeId}`;
    await tx`DELETE FROM public.knowledge_docs WHERE id = ${knowledgeId}`;

    await tx`
      INSERT INTO public."BlogLink" (id, url, title, source, "publishedAt", "updatedAt")
      VALUES (${blogId}, 'https://example.test/outbox', 'created', 'test', now(), now())
    `;
    const [createdBlog] = await tx<{ title: string }[]>`
      SELECT title FROM public."BlogLink" WHERE id = ${blogId}
    `;
    if (createdBlog?.title !== 'created') throw new Error('Mixed-version role could not read a created blog link.');
    await tx`UPDATE public."BlogLink" SET title = 'updated' WHERE id = ${blogId}`;
    await tx`DELETE FROM public."BlogLink" WHERE id = ${blogId}`;
    await tx.unsafe('RESET ROLE');

    for (const [sourceType, documentId] of [['knowledge', knowledgeId], ['blog', blogId]] as const) {
      const events = await tx<{ type: string }[]>`
        SELECT payload->>'type' AS type FROM public.integration_outbox
        WHERE payload->>'sourceType' = ${sourceType} AND payload->>'documentId' = ${documentId}
      `;
      if (events.length !== 3) {
        throw new Error(`Expected mixed-version create/update/delete events for ${sourceType}, received ${events.length}.`);
      }
      if (events.filter((event) => event.type === sourceType).length !== 2 ||
          events.filter((event) => event.type === 'delete').length !== 1) {
        throw new Error(`Mixed-version ${sourceType} CRUD did not enqueue the expected content and tombstone events.`);
      }
      await tx`
        DELETE FROM public.integration_outbox
        WHERE payload->>'sourceType' = ${sourceType} AND payload->>'documentId' = ${documentId}
      `;
      await tx`
        DELETE FROM public.rag_source_revisions WHERE source_type = ${sourceType} AND source_ref = ${documentId}
      `;
    }

    const renamedEvents = await tx<{ idempotency_key: string; payload: { type: string; documentId: string } }[]>`
      SELECT idempotency_key, payload FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project'
        AND payload->>'documentId' IN (${originalSlug}, ${renamedSlug})
      ORDER BY created_at
    `;
    if (renamedEvents.length !== 3 || new Set(renamedEvents.map((row) => row.idempotency_key)).size !== 3) {
      throw new Error(`Expected 3 distinct create/rename/delete events, received ${renamedEvents.length}.`);
    }
    if (!renamedEvents.some((row) => row.payload.type === 'delete' && row.payload.documentId === originalSlug)) {
      throw new Error('Slug rename did not enqueue deletion of the old RAG document.');
    }
    const [{ mismatchedRevisionCount }] = await tx<{ mismatchedRevisionCount: number }[]>`
      SELECT count(*)::int AS "mismatchedRevisionCount"
      FROM public.integration_outbox AS outbox
      JOIN public.projects AS project ON project.slug = ${renamedSlug}
      WHERE outbox.payload->>'documentId' = ${renamedSlug}
        AND (outbox.payload->>'sourceRevision')::timestamptz <> project."updatedAt"::timestamptz
    `;
    if (mismatchedRevisionCount !== 0) {
      throw new Error('Outbox source revision does not match the revision returned by the content export.');
    }

    await tx`
      INSERT INTO public.projects (id, title, slug, summary, description, category, "updatedAt")
      VALUES (${`${projectId}-recycled-1`}, 'Recycled project', ${recycledSlug}, 'summary', 'description', 'test', '2000-01-01')
    `;
    await tx`DELETE FROM public.projects WHERE slug = ${recycledSlug}`;
    const [{ tombstoneRevision }] = await tx<{ tombstoneRevision: string | null }[]>`
      SELECT max((payload->>'sourceRevision')::timestamptz)::text AS "tombstoneRevision"
      FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project' AND payload->>'documentId' = ${recycledSlug}
        AND payload->>'type' = 'delete'
    `;
    if (!tombstoneRevision) throw new Error('Deletion must publish a tombstone before recreation');
    await tx`DELETE FROM public.integration_outbox WHERE payload->>'documentId' = ${recycledSlug}`;
    await tx`
      INSERT INTO public.projects (id, title, slug, summary, description, category, "updatedAt")
      VALUES (${`${projectId}-recycled-2`}, 'Recreated project', ${recycledSlug}, 'summary', 'description', 'test', '2000-01-01')
    `;
    const [{ recreationRevision }] = await tx<{ recreationRevision: string }[]>`
      SELECT "updatedAt"::timestamptz::text AS "recreationRevision"
      FROM public.projects WHERE slug = ${recycledSlug}
    `;
    if (Date.parse(recreationRevision) <= Date.parse(tombstoneRevision)) {
      throw new Error('Recreated source revision did not advance beyond its outbox tombstone.');
    }
    const [{ recreationEventRevision }] = await tx<{ recreationEventRevision: string }[]>`
      SELECT max((payload->>'sourceRevision')::timestamptz)::text AS "recreationEventRevision"
      FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project' AND payload->>'documentId' = ${recycledSlug}
    `;
    if (Date.parse(recreationEventRevision) !== Date.parse(recreationRevision)) {
      throw new Error('Recreation outbox revision diverged from the newly created source row.');
    }
    await tx`DELETE FROM public.projects WHERE slug = ${recycledSlug}`;
    await tx`DELETE FROM public.integration_outbox WHERE payload->>'documentId' = ${recycledSlug}`;

    concurrentFixtureCommitted = true;
    await probeInsertLock(true);
    const [registryProbe] = await tx`
      SELECT "updatedAt" > '2099-01-01T00:00:00Z' AS advanced FROM public.projects WHERE slug = ${concurrentSlug}
    `;
    if (!registryProbe?.advanced) throw new Error('Creation ignored a concurrent registry fence');
    await probeInsertLock(false);
    const concurrentEvents = await tx<{ type: string; sourceRevision: string }[]>`
      SELECT payload->>'type' AS type, payload->>'sourceRevision' AS "sourceRevision"
      FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project' AND payload->>'documentId' = ${concurrentSlug}
    `;
    const concurrentTombstone = Math.max(...concurrentEvents
      .filter((event) => event.type === 'delete')
      .map((event) => Date.parse(event.sourceRevision)));
    const concurrentRecreation = Math.max(...concurrentEvents
      .filter((event) => event.type === 'project')
      .map((event) => Date.parse(event.sourceRevision)));
    if (!Number.isFinite(concurrentTombstone) || concurrentRecreation <= concurrentTombstone) {
      throw new Error('Concurrent delete/recreate did not produce a newer creation revision after its tombstone.');
    }
    const [{ concurrentRowRevision }] = await tx<{ concurrentRowRevision: string }[]>`
      SELECT "updatedAt"::timestamptz::text AS "concurrentRowRevision"
      FROM public.projects WHERE slug = ${concurrentSlug}
    `;
    if (Date.parse(concurrentRowRevision) !== concurrentRecreation) {
      throw new Error('Concurrent recreation event revision did not match the persisted source row.');
    }
    await tx`DELETE FROM public.projects WHERE slug = ${concurrentSlug}`;
    await tx`DELETE FROM public.integration_outbox WHERE payload->>'documentId' = ${concurrentSlug}`;

    await tx.unsafe(`CREATE TEMP TABLE project_restore_snapshot ON COMMIT DROP AS SELECT * FROM public.projects WHERE id = '${projectId}'`);
    await tx.unsafe(`CREATE TEMP TABLE outbox_restore_snapshot ON COMMIT DROP AS
      SELECT * FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project'
        AND payload->>'documentId' IN ('${originalSlug}', '${renamedSlug}')`);
    const [{ count: backedUpCount }] = await tx<{ count: number }[]>`
      SELECT count(*)::int AS count FROM outbox_restore_snapshot
    `;

    await tx`
      DELETE FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project'
        AND payload->>'documentId' IN (${originalSlug}, ${renamedSlug})
    `;

    // A data-only restore into an existing schema with enabled triggers queues synthetic work.
    await tx`DELETE FROM public.projects WHERE id = ${projectId}`;
    await tx`DELETE FROM public.integration_outbox WHERE payload->>'sourceType' = 'project'
      AND payload->>'documentId' IN (${originalSlug}, ${renamedSlug})`;
    await tx.unsafe(`INSERT INTO public.projects SELECT * FROM project_restore_snapshot`);
    const [{ count: syntheticCount }] = await tx<{ count: number }[]>`
      SELECT count(*)::int AS count FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project' AND payload->>'documentId' = ${renamedSlug}
    `;
    if (syntheticCount !== 1) {
      throw new Error(`Expected data-only restore to demonstrate one synthetic event, received ${syntheticCount}.`);
    }
    await tx`DELETE FROM public.projects WHERE id = ${projectId}`;
    await tx`DELETE FROM public.integration_outbox WHERE payload->>'sourceType' = 'project'
      AND payload->>'documentId' IN (${originalSlug}, ${renamedSlug})`;

    // Match pg_restore --data-only --disable-triggers: restore all data with source triggers disabled.
    await tx.unsafe('ALTER TABLE public.projects DISABLE TRIGGER projects_rag_source_revision');
    await tx.unsafe('ALTER TABLE public.projects DISABLE TRIGGER projects_rag_outbox');
    await tx.unsafe(`INSERT INTO public.integration_outbox SELECT * FROM outbox_restore_snapshot`);
    await tx.unsafe(`INSERT INTO public.projects SELECT * FROM project_restore_snapshot`);
    await tx.unsafe('ALTER TABLE public.projects ENABLE TRIGGER projects_rag_outbox');
    await tx.unsafe('ALTER TABLE public.projects ENABLE TRIGGER projects_rag_source_revision');
    const [{ count: restoredCount }] = await tx<{ count: number }[]>`
      SELECT count(*)::int AS count FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project'
        AND payload->>'documentId' IN (${originalSlug}, ${renamedSlug})
    `;
    if (restoredCount !== backedUpCount) {
      throw new Error(`Restore replay added duplicate outbox events (${backedUpCount} became ${restoredCount}).`);
    }
    const [{ triggerEnabled }] = await tx<{ triggerEnabled: string }[]>`
      SELECT tgenabled AS "triggerEnabled" FROM pg_catalog.pg_trigger
      WHERE tgrelid = 'public.projects'::regclass AND tgname = 'projects_rag_outbox'
    `;
    if (triggerEnabled !== 'O' && triggerEnabled !== 'A') {
      throw new Error(`Safe restore left projects_rag_outbox disabled (tgenabled=${triggerEnabled}).`);
    }
    const [{ eventCountBeforeWrite }] = await tx<{ eventCountBeforeWrite: number }[]>`
      SELECT count(*)::int AS "eventCountBeforeWrite" FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project' AND payload->>'documentId' = ${renamedSlug}
    `;
    await tx`UPDATE public.projects SET title = 'Post-restore trigger probe' WHERE id = ${projectId}`;
    const [{ count: eventCountAfterWrite }] = await tx<{ count: number }[]>`
      SELECT count(*)::int AS count FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project' AND payload->>'documentId' = ${renamedSlug}
    `;
    if (eventCountAfterWrite !== eventCountBeforeWrite + 1) {
      throw new Error('The source trigger did not enqueue after safe restore re-enabled it.');
    }
    const [{ revisionMismatchAfterWrite }] = await tx<{ revisionMismatchAfterWrite: boolean }[]>`
      SELECT (SELECT max((outbox.payload->>'sourceRevision')::timestamptz)
        FROM public.integration_outbox AS outbox
        WHERE outbox.payload->>'documentId' = ${renamedSlug}) <> project."updatedAt"::timestamptz AS "revisionMismatchAfterWrite"
      FROM public.projects AS project WHERE project.slug = ${renamedSlug}
    `;
    if (revisionMismatchAfterWrite) {
      throw new Error('Post-restore outbox revision diverged from the source row revision.');
    }

    const stuckId = crypto.randomUUID();
    await tx`
      INSERT INTO public.integration_outbox (id, event_type, idempotency_key, payload, status, attempts, lease_token, lease_expires_at)
      VALUES (${stuckId}, 'rag', ${`test-stuck:${stuckId}`}, ${tx.json({ kind: 'rag', type: 'project' })},
        'processing', 8, 'expired-test-lease', now() - interval '1 minute')
    `;
    await tx`
      UPDATE public.integration_outbox
      SET status = 'dead', last_error = COALESCE(last_error, 'delivery lease expired after maximum attempts'),
          lease_token = NULL, lease_expires_at = NULL
      WHERE id = ${stuckId} AND status = 'processing' AND lease_expires_at <= now() AND attempts >= 8
    `;
    const [stuck] = await tx<{ status: string; lease_token: string | null; lease_expires_at: string | null }[]>`
      SELECT status, lease_token, lease_expires_at FROM public.integration_outbox WHERE id = ${stuckId}
    `;
    if (stuck?.status !== 'dead' || stuck.lease_token !== null || stuck.lease_expires_at !== null) {
      throw new Error('An exhausted processing lease was not moved to dead and cleared.');
    }

    await tx.unsafe(`SET LOCAL ROLE ${runtimeRole}`);
    await tx`DELETE FROM public.projects WHERE id = ${projectId}`;
    await tx.unsafe('RESET ROLE');
    const [deletedProjectEvent] = await tx<{ count: number }[]>`
      SELECT count(*)::int AS count FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project' AND payload->>'documentId' = ${renamedSlug}
        AND payload->>'type' = 'delete'
    `;
    if (deletedProjectEvent?.count !== 1) throw new Error('Mixed-version project delete did not enqueue its tombstone.');
    await tx`
      DELETE FROM public.integration_outbox
      WHERE payload->>'sourceType' = 'project'
        AND payload->>'documentId' IN (${originalSlug}, ${renamedSlug})
    `;
    await tx`DELETE FROM public.integration_outbox WHERE id = ${stuckId}`;
    await tx`
      DELETE FROM public.rag_source_revisions
      WHERE source_type = 'project'
        AND source_ref IN (${originalSlug}, ${renamedSlug}, ${recycledSlug}, ${concurrentSlug})
    `;
    await tx.unsafe(`REVOKE ALL ON public.projects FROM ${runtimeRole}`);
    await tx.unsafe(`REVOKE ALL ON public.knowledge_docs FROM ${runtimeRole}`);
    await tx.unsafe(`REVOKE ALL ON public."BlogLink" FROM ${runtimeRole}`);
    await tx.unsafe(`REVOKE USAGE ON SCHEMA public FROM ${runtimeRole}`);
    await tx.unsafe(`DROP ROLE ${runtimeRole}`);
  });
  concurrentFixtureCommitted = false;
  console.log('PostgreSQL outbox checks passed: upgrade ACLs, runtime privileges, multi-row revisions, DateStyle, mixed-version CRUD, rename, history removal, concurrent recreation and restore.');
} finally {
  try {
    // The concurrency probe uses independent connections outside the main transaction.
    if (concurrentFixtureCommitted) {
      await sql.begin(async (cleanup) => {
        await cleanup`DELETE FROM public.projects WHERE slug = ${concurrentSlug}`;
        await cleanup`DELETE FROM public.integration_outbox
          WHERE payload->>'sourceType' = 'project' AND payload->>'documentId' = ${concurrentSlug}`;
        await cleanup`DELETE FROM public.rag_source_revisions
          WHERE source_type = 'project' AND source_ref = ${concurrentSlug}`;
      });
    }
  } finally {
    await sql.end();
  }
}
