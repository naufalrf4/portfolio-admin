ALTER TABLE "rag"."documents" ADD COLUMN "source_revision" timestamp(6) with time zone DEFAULT 'epoch'::timestamptz NOT NULL;
