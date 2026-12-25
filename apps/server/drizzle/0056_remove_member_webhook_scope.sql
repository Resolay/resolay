UPDATE "api_token"
SET "scopes" = array_remove("scopes", 'webhooks:manage'),
  "revoked_at" = CASE
    WHEN array_remove("scopes", 'webhooks:manage') = '{}' THEN coalesce("revoked_at", now())
    ELSE "revoked_at"
  END
WHERE 'webhooks:manage' = ANY ("scopes")
  AND "actor_id" NOT IN (SELECT "actor_id" FROM "app_user" WHERE "role" = 'admin');
