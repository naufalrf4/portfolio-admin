-- Run with psql against a disposable 0024 database. Roll back the entire probe.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
	IF inet_server_addr() IS NULL OR inet_server_addr() NOT IN ('127.0.0.1', '::1')
		OR current_database() NOT LIKE '%test%'
		OR to_regclass('public.rag_source_revisions') IS NOT NULL
		OR NOT EXISTS (
			SELECT 1 FROM drizzle.__drizzle_migrations
			WHERE created_at = 1797145318591 -- 0024_repair_source_revision_recreation
				AND hash = 'c146a0c580b85c0afb1ff6ece1571a29bcb88ea23769c484305982a87fc1b0b0'
		)
		OR (SELECT count(*) FROM drizzle.__drizzle_migrations) <> 25 THEN
		RAISE EXCEPTION 'Expected a disposable loopback test database at 0024';
	END IF;
END;
$$;

INSERT INTO public.integration_outbox (id, event_type, idempotency_key, payload)
SELECT ref, 'rag', ref, jsonb_build_object(
	'sourceType', 'project', 'documentId', ref, 'sourceRevision', revision
)
FROM (VALUES
	('probe-0025-zone', '2026-12-13 08:00:00 Mars/Olympus'),
	('probe-0025-zoneless', '2099-01-02 03:04:05'),
	('probe-0025-iso-zoneless', '2099-01-02T03:04:05.123'),
	('probe-0025-offset', '2026-12-13T08:00:00+14:30'),
	('probe-0025-date', '2026-02-31T08:00:00Z'),
	('probe-0025-infinity', 'infinity'),
	('probe-0025-z', '2026-12-13T01:00:00.123Z'),
	('probe-0025-hour', '2026-12-13 01:00:00.123+00'),
	('probe-0025-valid', '2026-12-13T08:00:00.123+07:00')
) AS fixture(ref, revision);

\ir ../drizzle/0025_add_rag_source_revision_registry.sql

DO $$
BEGIN
	IF (SELECT count(*) FROM public.integration_outbox WHERE id LIKE 'probe-0025-%') <> 9
		OR (SELECT count(*) FROM public.rag_source_revisions WHERE source_ref LIKE 'probe-0025-%') <> 3
		OR (SELECT count(*) FROM public.rag_source_revisions
			WHERE source_type = 'project' AND source_ref IN ('probe-0025-valid', 'probe-0025-z', 'probe-0025-hour')
				AND source_revision = '2026-12-13T01:00:00.123Z'::timestamptz
		) <> 3 OR to_regprocedure('public.try_rag_revision_0025(text)') IS NOT NULL THEN
		RAISE EXCEPTION '0025 failed to retain events, backfill only zoned revisions, or remove the parser';
	END IF;
	IF EXISTS (
		SELECT 1 FROM pg_catalog.pg_locks
		WHERE pid = pg_backend_pid() AND mode = 'AccessExclusiveLock'
			AND relation IN ('public.projects'::regclass, 'public.knowledge_docs'::regclass, 'public."BlogLink"'::regclass)
	) THEN
		RAISE EXCEPTION '0025 took a source lock that blocks readers';
	END IF;
END;
$$;
ROLLBACK;
