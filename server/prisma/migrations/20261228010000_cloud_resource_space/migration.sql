CREATE TABLE "cloud_resource_catalogs" (
    "user_id" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "catalog" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "cloud_resource_catalogs_pkey" PRIMARY KEY ("user_id"),
    CONSTRAINT "cloud_resource_catalogs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "cloud_resource_pages" (
    "user_id" INTEGER NOT NULL,
    "id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "file_id" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "cloud_resource_pages_pkey" PRIMARY KEY ("user_id", "id"),
    CONSTRAINT "cloud_resource_pages_user_id_file_id_fkey" FOREIGN KEY ("user_id", "file_id") REFERENCES "cloud_files"("user_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "cloud_resource_pages_user_id_file_id_idx" ON "cloud_resource_pages"("user_id", "file_id");
