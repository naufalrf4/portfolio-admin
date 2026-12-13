-- Also replayed as the restore owner after pg_restore --no-acl, even if journaled.
REVOKE ALL ON FUNCTION public.advance_rag_source_revision(text, text, timestamptz),
	public.advance_rag_source_updated_at(),
	public.enqueue_rag_content_change()
FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON TABLE public.rag_source_revisions FROM PUBLIC;
