CREATE FUNCTION "resolay_search_grams"("input" text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
	SELECT ARRAY(
		SELECT m[1] FROM regexp_matches(norm, '..', 'gs') AS m WHERE m[1] !~ '[[:space:]]'
		UNION
		SELECT m[1] FROM regexp_matches(substr(norm, 2), '..', 'gs') AS m WHERE m[1] !~ '[[:space:]]'
	)
	FROM (
		SELECT CASE
			WHEN octet_length("input") = char_length("input") THEN lower("input" collate pg_c_utf8)
			WHEN normalize("input", NFKC) = "input" THEN lower("input" collate pg_c_utf8)
			ELSE lower("input" collate pg_c_utf8) || ' ' || lower(normalize("input", NFKC) collate pg_c_utf8)
		END AS norm
	) AS s
$$;--> statement-breakpoint
CREATE INDEX "comment_search_grams" ON "comment" USING gin (resolay_search_grams("body")) WHERE "comment"."deleted_at" IS NULL AND "comment"."type" <> 'agent_progress';