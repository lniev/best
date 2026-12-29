BEGIN;

-- CreateTable
CREATE TABLE "plugin_catalogs" (
    "user_id" INTEGER NOT NULL,
    "catalog_version" INTEGER NOT NULL DEFAULT 1,
    "pins_version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "plugin_catalogs_check" CHECK (catalog_version > 0 AND pins_version BETWEEN 1 AND catalog_version),
    CONSTRAINT "plugin_catalogs_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "personal_plugins" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "icon" TEXT,
    "url" VARCHAR(2048) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "personal_plugins_check" CHECK (version > 0 AND (icon IS NULL OR icon IN ('calendar', 'globe', 'grid', 'book'))),
    CONSTRAINT "personal_plugins_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plugin_pins" (
    "user_id" INTEGER NOT NULL,
    "installation_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "plugin_pins_check" CHECK (position BETWEEN 0 AND 99),
    CONSTRAINT "plugin_pins_pkey" PRIMARY KEY ("user_id","installation_id")
);

-- CreateTable
CREATE TABLE "plugin_operations" (
    "user_id" INTEGER NOT NULL,
    "operation_id" UUID NOT NULL,
    "digest" CHAR(64) NOT NULL,
    "installation_id" UUID,
    "catalog_version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plugin_operations_check" CHECK (catalog_version > 0),
    CONSTRAINT "plugin_operations_pkey" PRIMARY KEY ("user_id","operation_id")
);

-- CreateIndex
CREATE INDEX "personal_plugins_user_id_created_at_id_idx" ON "personal_plugins"("user_id", "created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "personal_plugins_user_id_url_key" ON "personal_plugins"("user_id", "url");

-- CreateIndex
CREATE UNIQUE INDEX "personal_plugins_user_id_id_key" ON "personal_plugins"("user_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "plugin_pins_user_id_position_key" ON "plugin_pins"("user_id", "position");

-- AddForeignKey
ALTER TABLE "plugin_catalogs" ADD CONSTRAINT "plugin_catalogs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personal_plugins" ADD CONSTRAINT "personal_plugins_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "plugin_catalogs"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plugin_pins" ADD CONSTRAINT "plugin_pins_user_id_installation_id_fkey" FOREIGN KEY ("user_id", "installation_id") REFERENCES "personal_plugins"("user_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plugin_operations" ADD CONSTRAINT "plugin_operations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "plugin_catalogs"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
