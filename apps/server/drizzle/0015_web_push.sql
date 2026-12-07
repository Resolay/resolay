CREATE TABLE "push_delivery" (
	"subscription_id" uuid NOT NULL,
	"event_seq" bigint NOT NULL,
	"notification_id" uuid NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempt" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_status" smallint,
	"last_error" text,
	CONSTRAINT "push_delivery_subscription_id_event_seq_pk" PRIMARY KEY("subscription_id","event_seq"),
	CONSTRAINT "push_delivery_state" CHECK ("push_delivery"."state" IN ('pending', 'succeeded', 'dead'))
);
--> statement-breakpoint
CREATE TABLE "push_subscription" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id_hash" "bytea" NOT NULL,
	"channel" text NOT NULL,
	"endpoint" "bytea" NOT NULL,
	"endpoint_hash" "bytea" NOT NULL,
	"keys" "bytea" NOT NULL,
	"endpoint_hint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_subscription_session_id_hash_unique" UNIQUE("session_id_hash"),
	CONSTRAINT "push_subscription_endpoint_hash_unique" UNIQUE("endpoint_hash"),
	CONSTRAINT "push_subscription_channel" CHECK ("push_subscription"."channel" IN ('desktop', 'mobile'))
);
--> statement-breakpoint
CREATE TABLE "push_test" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "push_test_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"subscription_id" uuid NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempt" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_status" smallint,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_test_state" CHECK ("push_test"."state" IN ('pending', 'succeeded', 'dead'))
);
--> statement-breakpoint
CREATE TABLE "push_test_request" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "push_test_request_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "push_vapid" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"public_key" text NOT NULL,
	"private_key" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_vapid_singleton" CHECK ("push_vapid"."id")
);
--> statement-breakpoint
ALTER TABLE "push_delivery" ADD CONSTRAINT "push_delivery_subscription_id_push_subscription_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."push_subscription"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_delivery" ADD CONSTRAINT "push_delivery_notification_id_notification_id_fk" FOREIGN KEY ("notification_id") REFERENCES "public"."notification"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscription" ADD CONSTRAINT "push_subscription_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscription" ADD CONSTRAINT "push_subscription_session_id_hash_web_session_id_hash_fk" FOREIGN KEY ("session_id_hash") REFERENCES "public"."web_session"("id_hash") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_test" ADD CONSTRAINT "push_test_subscription_id_push_subscription_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."push_subscription"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_test_request" ADD CONSTRAINT "push_test_request_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "push_delivery_due" ON "push_delivery" USING btree ("next_attempt_at") WHERE "push_delivery"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "push_subscription_user" ON "push_subscription" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "push_test_due" ON "push_test" USING btree ("next_attempt_at") WHERE "push_test"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "push_test_subscription" ON "push_test" USING btree ("subscription_id");--> statement-breakpoint
CREATE INDEX "push_test_request_user" ON "push_test_request" USING btree ("user_id","requested_at");