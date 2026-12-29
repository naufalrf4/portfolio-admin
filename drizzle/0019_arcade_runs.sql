CREATE TABLE "game_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"game" text NOT NULL,
	"alias" text NOT NULL,
	"token_hash" text NOT NULL,
	"board" text NOT NULL,
	"round" integer DEFAULT 0 NOT NULL,
	"score" integer DEFAULT 0 NOT NULL,
	"streak" integer DEFAULT 0 NOT NULL,
	"lives" integer DEFAULT 3 NOT NULL,
	"last_moves" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"round_started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"hidden_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "game_runs_recent" ON "game_runs" USING btree ("started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "game_runs_leaders" ON "game_runs" USING btree ("game","score" DESC NULLS LAST,"finished_at") WHERE "game_runs"."hidden_at" is null and "game_runs"."finished_at" is not null;