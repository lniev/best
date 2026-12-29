BEGIN;
-- CreateTable
CREATE TABLE "mcp_devices" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "key_hash" VARCHAR(64) NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "mcp_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_connections" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "service_id" UUID NOT NULL,
    "label" VARCHAR(64) NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "protocol_version" VARCHAR(10),
    "endpoint" VARCHAR(2048),
    "credential" BYTEA,
    "credential_revision" INTEGER NOT NULL DEFAULT 1,
    "device_id" UUID,
    "profile_hash" VARCHAR(64),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "mcp_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_tools" (
    "id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "wire_hash" VARCHAR(64) NOT NULL,
    "definition_hash" VARCHAR(64) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "grant_hash" VARCHAR(64),
    "enabled" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "mcp_tools_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_selections" (
    "message_id" UUID NOT NULL,
    "tool_id" VARCHAR(48) NOT NULL,
    "proof" VARCHAR(64) NOT NULL,

    CONSTRAINT "mcp_selections_pkey" PRIMARY KEY ("message_id","tool_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcp_devices_user_id_id_key" ON "mcp_devices"("user_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_connections_service_id_key" ON "mcp_connections"("service_id");

-- CreateIndex
CREATE INDEX "mcp_connections_user_id_device_id_deleted_at_idx" ON "mcp_connections"("user_id", "device_id", "deleted_at");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_tools_connection_id_wire_hash_key" ON "mcp_tools"("connection_id", "wire_hash");

-- AddForeignKey
ALTER TABLE "mcp_devices" ADD CONSTRAINT "mcp_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_user_id_device_id_fkey" FOREIGN KEY ("user_id", "device_id") REFERENCES "mcp_devices"("user_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "mcp_tools" ADD CONSTRAINT "mcp_tools_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "mcp_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_selections" ADD CONSTRAINT "mcp_selections_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- The two transports cannot inherit each other's secrets or device bindings.
ALTER TABLE "mcp_devices" ADD CONSTRAINT "mcp_device_identity" CHECK (
    generation > 0 AND key_hash ~ '^[0-9a-f]{64}$'
);
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connection_scope" CHECK (
    revision >= credential_revision AND credential_revision > 0
    AND (enabled OR protocol_version IS NULL)
    AND (deleted_at IS NULL OR (NOT enabled AND credential IS NULL))
    AND (protocol_version IS NULL OR protocol_version IN ('2025-11-25', '2026-07-28'))
    AND (
        (device_id IS NULL AND profile_hash IS NULL AND endpoint IS NOT NULL
          AND endpoint LIKE 'https://%' AND (credential IS NULL OR octet_length(credential) BETWEEN 29 AND 4124))
        OR (device_id IS NOT NULL AND profile_hash IS NOT NULL
          AND profile_hash ~ '^[0-9a-f]{64}$' AND endpoint IS NULL AND credential IS NULL)
    )
);
ALTER TABLE "mcp_tools" ADD CONSTRAINT "mcp_tool_declaration" CHECK (
    version BETWEEN 1 AND 999999999 AND wire_hash ~ '^[0-9a-f]{64}$'
    AND definition_hash ~ '^[0-9a-f]{64}$'
    AND (grant_hash IS NULL OR grant_hash ~ '^[0-9a-f]{64}$')
    AND (NOT enabled OR grant_hash IS NOT NULL)
);
ALTER TABLE "mcp_selections" ADD CONSTRAINT "mcp_selection_proof" CHECK (
    proof ~ '^[0-9a-f]{64}$' AND tool_id ~ '^mcp[.]t[0-9a-f]{32}@[1-9][0-9]{0,8}$'
);
COMMIT;
