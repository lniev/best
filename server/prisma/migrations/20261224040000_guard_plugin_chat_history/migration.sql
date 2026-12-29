BEGIN;

-- The existing marker constraint only checks non-null hashes. Clearing both
-- fields would make older readers treat a protected answer as plain text.
-- No new column, table, backfill or change to the v2 personal proof format.
CREATE FUNCTION guard_plugin_chat_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF (OLD.tool_history -> 'admission') IS DISTINCT FROM (NEW.tool_history -> 'admission')
           OR (OLD.tool_history ->> 'version' = '3' AND
               (NEW.tool_history ->> 'version' IS DISTINCT FROM '3'
                OR (NEW.id, NEW.conversation_id, NEW.parent_id, NEW.client_message_id, NEW.retry_of)
                   IS DISTINCT FROM
                   (OLD.id, OLD.conversation_id, OLD.parent_id, OLD.client_message_id, OLD.retry_of))) THEN
            RAISE EXCEPTION 'Immutable chat source' USING ERRCODE = '23514';
        END IF;
    END IF;

    -- A future ordinary turn may inherit protected history without itself
    -- having a plugin admission. Only a new plugin turn can set admission.
    IF NEW.tool_history ->> 'version' = '3' OR NEW.tool_history ? 'admission' THEN
        IF NEW.tool_history -> 'version' IS DISTINCT FROM '3'::jsonb
           OR NEW.tool_history ->> 'assistantId' IS DISTINCT FROM NEW.id::text
           OR NEW.mcp_history_hash IS NULL
           OR (NEW.tool_history ? 'admission' AND (
               NEW.tool_history #> '{admission,protocolVersion}' IS DISTINCT FROM '2'::jsonb
               OR NEW.retry_of IS NOT NULL)) THEN
            RAISE EXCEPTION 'Invalid chat source' USING ERRCODE = '23514';
        END IF;
    END IF;

    IF NEW.retry_of IS NOT NULL AND EXISTS (
        SELECT 1 FROM messages WHERE id = NEW.retry_of AND conversation_id = NEW.conversation_id
        AND tool_history ? 'admission'
    ) THEN
        RAISE EXCEPTION 'Plugin turns cannot be retried' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER messages_guard_plugin_chat_history
    BEFORE INSERT OR UPDATE OF tool_history, mcp_history_hash, id, conversation_id, parent_id, client_message_id, retry_of
    ON messages FOR EACH ROW EXECUTE FUNCTION guard_plugin_chat_history();

COMMIT;
