BEGIN;

-- AlterTable
ALTER TABLE "personal_plugins" ADD COLUMN     "plugin_id" VARCHAR(64),
ADD COLUMN     "removing" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "revision_id" UUID,
ADD COLUMN     "source" VARCHAR(16),
ALTER COLUMN "url" DROP NOT NULL;

-- CreateTable
CREATE TABLE "plugin_package_revisions" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "installation_id" UUID NOT NULL,
    "source" VARCHAR(16) NOT NULL,
    "plugin_id" VARCHAR(64) NOT NULL,
    "package_version" VARCHAR(64) NOT NULL,
    "package_digest" CHAR(64) NOT NULL,
    "summary" JSONB NOT NULL,
    "bytes" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "object_version" TEXT,
    "state" VARCHAR(16) NOT NULL,
    "gc_after" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plugin_package_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "plugin_package_revisions_state_gc_after_idx" ON "plugin_package_revisions"("state", "gc_after");

-- CreateIndex
CREATE UNIQUE INDEX "plugin_package_revision_owner_key" ON "plugin_package_revisions"("user_id", "installation_id", "source", "plugin_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "personal_plugins_user_id_source_plugin_id_key" ON "personal_plugins"("user_id", "source", "plugin_id");

-- AddForeignKey
ALTER TABLE "personal_plugins" ADD CONSTRAINT "personal_plugins_revision_fk" FOREIGN KEY ("user_id", "id", "source", "plugin_id", "revision_id") REFERENCES "plugin_package_revisions"("user_id", "installation_id", "source", "plugin_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "plugin_package_revisions" ADD CONSTRAINT "plugin_package_revisions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "plugin_catalogs"("user_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE personal_plugins ADD CONSTRAINT personal_plugins_source_check CHECK (
  (url IS NOT NULL AND source IS NULL AND plugin_id IS NULL AND revision_id IS NULL AND NOT removing)
  OR
  (url IS NULL AND source IS NOT NULL AND source = 'directory' AND plugin_id IS NOT NULL
    AND revision_id IS NOT NULL AND icon IS NULL AND (NOT removing OR NOT enabled))
);
ALTER TABLE plugin_package_revisions ADD CONSTRAINT plugin_package_revisions_check CHECK (
  source = 'directory' AND plugin_id ~ '^[a-z][a-z0-9-]{0,63}$'
  AND package_digest ~ '^[a-f0-9]{64}$' AND sha256 ~ '^[a-f0-9]{64}$'
  AND bytes BETWEEN 1 AND 1572864 AND jsonb_typeof(summary) = 'object'
  AND (object_version IS NULL OR length(object_version) BETWEEN 1 AND 1024)
  AND ((state = 'live' AND gc_after IS NULL)
    OR (state IN ('pending','staged','garbage','deleting','uncertain') AND gc_after IS NOT NULL))
);

-- Do not allow editing a published object or changing its ownership in place.
-- Only the acknowledgement of a pending PUT may attach a storage version.
CREATE FUNCTION check_plugin_revision_update() RETURNS trigger AS $$
BEGIN
    IF (NEW.id, NEW.user_id, NEW.installation_id, NEW.source, NEW.plugin_id,
        NEW.package_version, NEW.package_digest, NEW.summary, NEW.bytes, NEW.sha256, NEW.created_at)
       IS DISTINCT FROM
       (OLD.id, OLD.user_id, OLD.installation_id, OLD.source, OLD.plugin_id,
        OLD.package_version, OLD.package_digest, OLD.summary, OLD.bytes, OLD.sha256, OLD.created_at)
       OR (NEW.object_version IS DISTINCT FROM OLD.object_version
           AND NOT (OLD.state = 'pending' AND NEW.state IN ('staged','garbage')))
       OR (NEW.state = 'live' AND OLD.state NOT IN ('staged','live'))
       OR (NEW.state IN ('pending','staged') AND OLD.state NOT IN ('pending','staged'))
    THEN
        RAISE EXCEPTION 'Invalid plugin revision transition' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER plugin_revision_immutable BEFORE UPDATE ON plugin_package_revisions
FOR EACH ROW EXECUTE FUNCTION check_plugin_revision_update();

COMMIT;
