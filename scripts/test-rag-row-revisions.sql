-- Invoked inside the disposable db:test-outbox transaction under a savepoint.
DO $$
DECLARE
	ref text := 'row-revisions-' || gen_random_uuid();
	first_revision timestamptz := '2099-01-02T00:00:00.123Z';
	revisions text[];
BEGIN
	IF inet_server_addr() IS NULL OR inet_server_addr() NOT IN ('127.0.0.1', '::1')
		OR current_database() NOT LIKE '%test%' THEN
		RAISE EXCEPTION 'Expected a disposable loopback test database';
	END IF;
	SET LOCAL DateStyle = 'SQL, DMY';
	SET LOCAL TimeZone = 'Asia/Jakarta';

	-- Roll back fixture DDL with the enclosing savepoint, including on failure.
	BEGIN
		INSERT INTO public.projects (id, title, slug, summary, description, category, "updatedAt")
		VALUES (ref, 'invalid', ref, 's', 'd', 'test', '-infinity');
		RAISE EXCEPTION 'Infinite insert was accepted';
	EXCEPTION WHEN datetime_field_overflow THEN NULL;
	END;
	ALTER TABLE public.projects DISABLE TRIGGER USER;
	INSERT INTO public.projects (id, title, slug, summary, description, category, "updatedAt")
	VALUES (ref || '-legacy', 'legacy', ref || '-legacy', 's', 'd', 'test', 'infinity'),
	       (ref || '-bad', 'bad', ref || '-bad', 's', 'd', 'test', '-infinity');
	ALTER TABLE public.projects ENABLE TRIGGER USER;
	DELETE FROM public.projects WHERE id = ref || '-legacy';
	UPDATE public.projects SET title = 'recovered' WHERE id = ref || '-bad';
	IF (SELECT count(*) FROM public.integration_outbox WHERE payload->>'documentId' IN (ref || '-legacy', ref || '-bad')
		AND isfinite((payload->>'sourceRevision')::timestamptz)) <> 2 THEN
		RAISE EXCEPTION 'Legacy source produced an invalid revision';
	END IF;
	BEGIN
		UPDATE public.projects SET "updatedAt" = 'infinity' WHERE id = ref || '-bad';
		RAISE EXCEPTION 'Infinite update was accepted';
	EXCEPTION WHEN datetime_field_overflow THEN NULL;
	END;

	-- A future destination fence survives deletion of its outbox history.
	INSERT INTO public.projects (id, title, slug, summary, description, category, "updatedAt")
	VALUES (ref || '-old', 'old', ref || '-destination', 's', 'd', 'test', first_revision + interval '1 year');
	DELETE FROM public.projects WHERE id = ref || '-old';
	IF NOT EXISTS (SELECT 1 FROM public.integration_outbox WHERE payload->>'documentId' = ref || '-destination'
		AND payload->>'type' = 'delete') THEN
		RAISE EXCEPTION 'No destination tombstone to remove';
	END IF;
	DELETE FROM public.integration_outbox WHERE payload->>'documentId' = ref || '-destination';
	UPDATE public.projects SET slug = ref || '-destination' WHERE id = ref || '-bad';
	IF NOT EXISTS (SELECT 1 FROM public.projects WHERE id = ref || '-bad'
		AND "updatedAt" > first_revision + interval '1 year 1 millisecond') THEN
		RAISE EXCEPTION 'Rename did not advance the destination tombstone';
	END IF;
	UPDATE public.projects SET "order" = "order" + 1, "updatedAt" = now() WHERE id = ref || '-bad';
	IF NOT EXISTS (SELECT 1 FROM public.projects WHERE id = ref || '-bad'
		AND "updatedAt" = first_revision + interval '1 year 2 milliseconds') OR
		(SELECT count(*) FROM public.integration_outbox WHERE payload->>'documentId' = ref || '-destination') <> 1 THEN
		RAISE EXCEPTION 'Reordering must preserve the content revision without emitting another event';
	END IF;

	-- The skipped candidate may advance the registry but must not change the first event.
	INSERT INTO public.projects (id, title, slug, summary, description, category, "updatedAt") VALUES
		(ref, 'First', ref, 's', 'd', 'test', first_revision),
		(ref || '-skipped', 'Skipped', ref, 's', 'd', 'test', first_revision)
	ON CONFLICT DO NOTHING;
	IF (SELECT "updatedAt" FROM public.projects WHERE id = ref) IS DISTINCT FROM first_revision
		OR (SELECT array_agg(payload->>'sourceRevision') FROM public.integration_outbox
			WHERE payload->>'documentId' = ref) IS DISTINCT FROM ARRAY['2099-01-02T00:00:00.123Z'] THEN
		RAISE EXCEPTION 'An ignored conflict changed a published row revision';
	END IF;

	-- Each statement releases and immediately reuses the same source key.
	WITH renamed AS (
		UPDATE public.projects SET slug = ref || '-renamed' WHERE id = ref RETURNING *
	)
	INSERT INTO public.projects (id, title, slug, summary, description, category, "updatedAt")
	SELECT ref || '-second', title, ref, summary, description, category, first_revision FROM renamed;
	WITH removed AS (
		DELETE FROM public.projects WHERE id = ref || '-second' RETURNING *
	)
	INSERT INTO public.projects (id, title, slug, summary, description, category, "updatedAt")
	SELECT ref || '-third', title, slug, summary, description, category, first_revision FROM removed;

	SELECT array_agg((payload->>'type') || ':' || (payload->>'sourceRevision') ORDER BY payload->>'sourceRevision')
	INTO revisions FROM public.integration_outbox WHERE payload->>'documentId' = ref;
	IF revisions IS DISTINCT FROM ARRAY[
		'project:2099-01-02T00:00:00.123Z',
		'delete:2099-01-02T00:00:00.125Z',
		'project:2099-01-02T00:00:00.126Z',
		'delete:2099-01-02T00:00:00.127Z',
		'project:2099-01-02T00:00:00.128Z'
	] OR (SELECT payload->>'sourceRevision' FROM public.integration_outbox
		WHERE payload->>'documentId' = ref || '-renamed') IS DISTINCT FROM '2099-01-02T00:00:00.124Z' THEN
		RAISE EXCEPTION 'Incorrect UTC revisions for source reuse: %', revisions;
	END IF;
END;
$$;
