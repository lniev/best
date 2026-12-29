BEGIN;

CREATE TABLE "personal_skills" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "slug" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1 CHECK ("version" > 0),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "personal_skills_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "skill_versions" (
    "skill_id" UUID NOT NULL,
    "version" INTEGER NOT NULL CHECK ("version" > 0),
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "instructions" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "auto_trigger" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "skill_versions_pkey" PRIMARY KEY ("skill_id","version")
);

CREATE TABLE "message_skills" (
    "message_id" UUID NOT NULL,
    "skill_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "manual" BOOLEAN NOT NULL,
    "activated" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "message_skills_pkey" PRIMARY KEY ("message_id")
);

CREATE INDEX "personal_skills_user_id_created_at_id_idx" ON "personal_skills"("user_id", "created_at" DESC, "id" DESC);

CREATE UNIQUE INDEX "personal_skills_id_version_key" ON "personal_skills"("id", "version");

ALTER TABLE "personal_skills" ADD CONSTRAINT "personal_skills_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The first version and its owning skill are inserted in the same transaction.
ALTER TABLE "personal_skills" ADD CONSTRAINT "personal_skills_id_version_fkey" FOREIGN KEY ("id", "version") REFERENCES "skill_versions"("skill_id", "version") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE "skill_versions" ADD CONSTRAINT "skill_versions_skill_id_fkey" FOREIGN KEY ("skill_id") REFERENCES "personal_skills"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "message_skills" ADD CONSTRAINT "message_skills_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "message_skills" ADD CONSTRAINT "message_skills_skill_id_version_fkey" FOREIGN KEY ("skill_id", "version") REFERENCES "skill_versions"("skill_id", "version") ON DELETE RESTRICT ON UPDATE RESTRICT;


CREATE UNIQUE INDEX "personal_skills_live_slug_key"
    ON "personal_skills" ("user_id", "slug") WHERE "deleted_at" IS NULL;

-- A rename or a status change must leave every historical snapshot untouched.
CREATE FUNCTION "reject_skill_version_change"() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Skill versions are immutable' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER "skill_versions_immutable"
    BEFORE UPDATE OR DELETE ON "skill_versions"
    FOR EACH ROW EXECUTE FUNCTION "reject_skill_version_change"();

COMMIT;
