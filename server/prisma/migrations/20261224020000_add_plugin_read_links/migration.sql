BEGIN;
-- CreateTable
CREATE TABLE "plugin_read_slots" (
    "user_id" INTEGER NOT NULL,
    "installation_id" UUID NOT NULL,
    "revision_id" UUID NOT NULL,
    "binding_ref" VARCHAR(64) NOT NULL,
    "source" VARCHAR(16) NOT NULL,
    "plugin_id" VARCHAR(64) NOT NULL,
    "version" INTEGER NOT NULL,
    "connection_id" UUID NOT NULL,
    "service_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,

    CONSTRAINT "plugin_read_slots_pkey" PRIMARY KEY ("user_id","installation_id","revision_id","binding_ref")
);

-- CreateTable
CREATE TABLE "plugin_read_links" (
    "link_id" UUID NOT NULL,
    "previous_link_id" UUID,
    "user_id" INTEGER NOT NULL,
    "installation_id" UUID NOT NULL,
    "revision_id" UUID NOT NULL,
    "binding_ref" VARCHAR(64) NOT NULL,
    "ref" VARCHAR(64) NOT NULL,
    "tool_id" VARCHAR(48) NOT NULL,
    "definition_hash" VARCHAR(64) NOT NULL,
    "grant_hash" VARCHAR(64) NOT NULL,

    CONSTRAINT "plugin_read_links_pkey" PRIMARY KEY ("link_id")
);

-- CreateIndex
CREATE INDEX "plugin_read_slots_connection_idx" ON "plugin_read_slots"("user_id", "connection_id");

-- CreateIndex
CREATE INDEX "plugin_read_links_slot_idx" ON "plugin_read_links"("user_id", "installation_id", "revision_id", "binding_ref");

-- CreateIndex
CREATE UNIQUE INDEX "plugin_read_links_ref_key" ON "plugin_read_links"("user_id", "installation_id", "revision_id", "ref");

-- AddForeignKey
ALTER TABLE "plugin_read_slots" ADD CONSTRAINT "plugin_read_slots_installation_fk" FOREIGN KEY ("user_id", "installation_id") REFERENCES "personal_plugins"("user_id", "id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "plugin_read_slots" ADD CONSTRAINT "plugin_read_slots_package_fk" FOREIGN KEY ("user_id", "installation_id", "source", "plugin_id", "revision_id") REFERENCES "plugin_package_revisions"("user_id", "installation_id", "source", "plugin_id", "id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "plugin_read_links" ADD CONSTRAINT "plugin_read_links_slot_fk" FOREIGN KEY ("user_id", "installation_id", "revision_id", "binding_ref") REFERENCES "plugin_read_slots"("user_id", "installation_id", "revision_id", "binding_ref") ON DELETE CASCADE ON UPDATE RESTRICT;

ALTER TABLE plugin_read_slots ADD CONSTRAINT plugin_read_slots_check CHECK (
    version > 0 AND revision > 0 AND source = 'directory'
    AND binding_ref ~ '^[a-zA-Z][a-zA-Z0-9_-]{0,63}$'
);

ALTER TABLE plugin_read_links ADD CONSTRAINT plugin_read_links_check CHECK (
    ref ~ '^[a-zA-Z][a-zA-Z0-9_-]{0,63}$'
    AND tool_id ~ '^mcp[.]t[0-9a-f]{32}@[1-9][0-9]{0,8}$'
    AND definition_hash ~ '^[0-9a-f]{64}$' AND grant_hash ~ '^[0-9a-f]{64}$'
    AND link_id IS DISTINCT FROM previous_link_id
);

COMMIT;
