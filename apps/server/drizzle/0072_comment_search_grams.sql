CREATE FUNCTION "resolay_cut_grams"("input" text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
BEGIN ATOMIC
	SELECT ARRAY(
		SELECT (m[1] COLLATE "default") FROM regexp_matches("input", '..', 'gs') AS m WHERE m[1] !~ '[[:space:]]'
		UNION
		SELECT (m[1] COLLATE "default") FROM regexp_matches(substr("input", 2), '..', 'gs') AS m WHERE m[1] !~ '[[:space:]]'
	);
END;--> statement-breakpoint
CREATE FUNCTION "resolay_search_grams"("input" text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
BEGIN ATOMIC
	SELECT resolay_cut_grams(s.norm) FROM (
		SELECT CASE
			WHEN octet_length("input") = char_length("input") THEN lower("input" collate pg_c_utf8)
			WHEN normalize("input", NFKC) = "input" THEN lower("input" collate pg_c_utf8)
			ELSE lower("input" collate pg_c_utf8) || chr(10) || lower(normalize("input", NFKC) collate pg_c_utf8)
		END COLLATE "default" AS norm
	) AS s;
END;--> statement-breakpoint
CREATE INDEX "comment_search_grams" ON "comment" USING gin (resolay_search_grams("body")) WHERE "comment"."deleted_at" IS NULL AND "comment"."type" <> 'agent_progress';--> statement-breakpoint
CREATE INDEX "comment_search_words" ON "comment" USING gin (to_tsvector('simple', "body")) WHERE "comment"."deleted_at" IS NULL AND "comment"."type" <> 'agent_progress';--> statement-breakpoint
CREATE INDEX "task_search_words" ON "task" USING gin (to_tsvector('simple', "title" || ' ' || "description"));
