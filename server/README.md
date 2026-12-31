<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ pnpm install
```

## Compile and run the project

```bash
# development
$ pnpm run start

# watch mode
$ pnpm run start:dev

# production mode
$ pnpm run start:prod
```

## Model management

Use Node.js 22 or newer. Keep all configuration below on the server. Restart the intended server processes after changing their configuration. Offline OpenAPI export requires no credentials.

**Check historical routing before migration.** The model migration binds every existing conversation, including deleted ones, to the seeded `deepseek` connection and `deepseek-flash` model. Check the original provider, base URL and actual model used by each deployment, including any previous `DEEPSEEK_MODEL` override. If they differ or the history is uncertain, stop before applying the migration. Prepare and verify a mapping that preserves each conversation's original destination. Validate migrations with a disposable PostgreSQL database, synthetic accounts and a loopback provider first. This does not validate any live configuration or authorize a production migration.

- `MODEL_ADMIN_USER_IDS` is a comma-separated list of existing user IDs, for example `42, 73` with synthetic IDs. Use decimal integers from 1 to 2147483647 without signs or leading zeroes. Surrounding whitespace is allowed. Missing, empty or malformed configuration (including one invalid entry) grants nobody access. The server checks the JWT and current active account on each request. Neither a username such as `admin` nor the request host grants privileges. Model use and management are separate permissions.
- The built-in connection uses `DEEPSEEK_API_KEY` and `DEEPSEEK_BASE_URL` (default `https://api.deepseek.com`). Additional OpenAI-compatible connections use `MODEL_PROVIDERS_JSON`, for example `[{"id":"team","name":"Team","baseUrl":"https://models.example.invalid/v1","apiKey":""}]`. Supply secrets only through server configuration. Use HTTPS (HTTP only on loopback) and omit credentials, query strings and fragments from the URL. Administrators can see connection IDs, names, base URLs, protocol and credential presence. Keep secrets out of all public fields. The server appends `/chat/completions`.
- Each database model references a trusted connection ID and a fixed upstream model key. `DEEPSEEK_MODEL` no longer overrides routing. Never reuse an existing connection ID for another destination. Create a new connection and model instead, so old conversations stay bound to their original provider.

All routes require a Bearer access token and return the standard JSON envelope. `GET /api/admin/model-access` returns only the caller's `canManageModels` flag. `GET /api/agent/models` returns only authorized, enabled models as `data.list` entries with `id`, `name` and `isDefault`. If no default is listed, require an explicit choice. An empty list prevents sending.

The following routes require a model administrator. Disable automatic retries and replay for every write, including tests.

| Method and path                     | Behavior                                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/admin/model-users`        | Search enabled accounts by `search`. Optional `page` and `pageSize` default to 1 and 20 (maximum size 100). Returns IDs and usernames.                                                                                                                                                                            |
| `GET /api/admin/model-providers`    | List read-only connections. Match `id` to the models' `providerId`. A configured credential does not guarantee connectivity.                                                                                                                                                                                      |
| `GET /api/admin/models`             | List configurations, grants and latest test results. Filter this list by name, model key or status.                                                                                                                                                                                                               |
| `POST /api/admin/models`            | Create a disabled model with `name`, `providerId`, `modelKey`, `maxOutputTokens` (positive integer or null), `scope` and `userIds`. Use `all` with an empty list or `selected` with distinct active account IDs. Model keys must be unique per connection.                                                        |
| `PATCH /api/admin/models/:id`       | Send all four editable fields (name, token cap, scope, user IDs). Changing the cap invalidates the test and pending attempts. Renaming or changing grants preserves connectivity results.                                                                                                                         |
| `POST /api/admin/models/:id/test`   | No body. Confirm potential charges first. Sends at most one fixed short prompt without history, chat records or retries. Limit 10 requests per administrator per 60 seconds per process. A completed failure returns HTTP 200 with `lastTestStatus: "failed"` and a safe reason. A superseded result returns 409. |
| `PUT /api/admin/models/:id/enabled` | Send `{"enabled":true}` after a passed test. Disabling the current default returns 409.                                                                                                                                                                                                                           |
| `PUT /api/admin/models/:id/default` | No body. Confirm first. The model must be enabled and tested successfully. The previous default stays enabled. Only new conversations use the new default.                                                                                                                                                        |

## Agent chat

For the paired desktop browser, the optional dedicated Chromium worker and per-turn background execution, see [browser automation](../docs/design/20-browser-automation.md). Browser control uses the existing authenticated device and conversation endpoints. A browser action never grants native computer access.

After the routing checks above, apply the repository migrations and [set up PostgreSQL checkpoints](#postgresql-checkpoint-setup) before enabling chat traffic. Startup, conversation creation, history and duplicate lookups work without a model key. Missing or invalid model configuration returns HTTP 503 before writing a question. Each conversation returns its bound `modelId`. Sending and retrying require current access to that model. Removing access or disabling a model leaves history readable and allows ongoing generation to finish.

All seven operations require `Authorization: Bearer <access-token>`. Send JSON bodies with exactly the fields below. IDs are UUIDs. The server derives ownership, history and model settings. Missing, deleted and other users' conversations all return 404.

| Method and path                              | Input and result                                                                                                                                                                                                                                                                             |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/agent/conversations`              | Send `{"clientConversationId":"<uuid>","modelId":"<uuid>"}` with the selected platform ID. Omission is supported only for an authorized current default. An explicit unavailable model never falls back. Reusing the client ID cannot change the binding. Use `data.id` in subsequent paths. |
| `GET /api/agent/conversations`               | Lists non-empty conversations once each. Optional `search` matches a literal substring of the title or any user or assistant message, ignoring case. Whitespace is trimmed and a blank search lists all conversations. The limit is 200 UTF-16 code units after trimming.                    |
| `GET /api/agent/conversations/:id`           | Reads one conversation, even before its first message, without changing its timestamps or position.                                                                                                                                                                                          |
| `PATCH /api/agent/conversations/:id`         | Send exactly one of `{"title":"New title"}`, `{"pinned":true}` or `{"pinned":false}`. Titles must contain 1–100 UTF-16 code units after trimming. Returns the updated conversation. Repeating a pin setting preserves its timestamp.                                                         |
| `DELETE /api/agent/conversations/:id`        | Send no body. Soft deletion keeps the stored messages and returns HTTP 200 with `data: null`. An active generation returns 409. Stop it before deleting.                                                                                                                                     |
| `GET /api/agent/conversations/:id/messages`  | Reads the newest page first, with messages in chronological order within each page.                                                                                                                                                                                                          |
| `POST /api/agent/conversations/:id/messages` | Send `{"clientMessageId":"<uuid>","content":"Hello"}` or explicitly retry with `{"clientMessageId":"<new-uuid>","retryOf":"<assistant-message-id>"}`. Content must contain non-whitespace text and fit within 16,000 UTF-16 code units.                                                      |

Each conversation includes `pinnedAt` (an ISO timestamp or `null`). Pinned conversations come first, newest pin first. The rest follow in descending `updatedAt` order. Renaming, pinning and unpinning preserve `updatedAt`. New messages preserve pin order and manually assigned titles.

Both GETs accept `limit` (default 20, range 1–100) and `cursor`. Pass `data.nextCursor` unchanged to the same endpoint until it is null. Start a new page sequence when the user or search changes. Invalid or mismatched cursors return 400. JSON responses use the usual `code`, `message`, `data` and `requestId` envelope. Both JSON and streams carry `X-Request-Id`.

### Reading a send response

Check HTTP status and then `Content-Type`. The send operation has two HTTP 200 representations.

- **`text/event-stream`** starts a new AI SDK UI Message Stream (`x-vercel-ai-ui-message-stream: v1`). Read events incrementally. `start.messageId` is the saved assistant message ID. Append each `text-delta.delta` between `text-start` and `text-end`. Only `finish` confirms a successfully saved answer. A failure after headers produces a generic `error` event. The final `[DONE]` frame alone does not imply success.
- **`application/json`** returns the existing assistant message in `data` for the same `clientMessageId` and input in this conversation. No new model request is made. A `generating` snapshot may contain only part of the answer.

Disable automatic replay. Cancel the HTTP request to stop generation. After a disconnect or refresh, read the messages endpoint and match the assistant by `id` or `clientMessageId`. A stopped or failed answer keeps its saved text. Retry only when the most recent answer is stopped or failed, using a new `clientMessageId`. Conflicting inputs, concurrent generation in one conversation and invalid retries return 409. Sends share a limit of 10 requests per user per 60 seconds per server process (429).

### PostgreSQL checkpoint setup

Chat uses `@langchain/langgraph-checkpoint-postgres@1.2.0` in the same PostgreSQL database as Everon. Verify the target and permissions with a disposable database and synthetic data first. From the workspace root, with the intended server `DATABASE_URL` supplied securely, run the following before the first deployment and when upgrading the saver.

```sh
pnpm install --frozen-lockfile
pnpm --filter server run checkpoint:setup
```

The setup command serializes concurrent installers with a PostgreSQL advisory lock and calls the official `PostgresSaver.setup()`. The deployment role needs permission to create the `langgraph` schema and own or alter its tables. Prisma continues to manage the business tables in `public`. No new public migration, history backfill or search path change is needed. Keep the schema private to trusted server and deployment roles. Grant the server `USAGE` on `langgraph`, `SELECT` on `checkpoint_migrations` and `SELECT`, `INSERT`, `UPDATE`, `DELETE` on `checkpoints`, `checkpoint_blobs` and `checkpoint_writes`, alongside its normal Everon permissions.

If setup exits unsuccessfully, check the target database, connectivity and grants, then rerun setup before routing chat traffic. Startup, build and OpenAPI generation never install the schema. The provider checks readiness on demand and shares a pool of up to five additional PostgreSQL connections per application instance, closed on application shutdown. An unavailable or uninitialized store fails the admitted turn through the existing SSE error path. It cannot produce a successful answer without persistence.

### Chat execution

For each new send or manual retry, the admission transaction locks the owned conversation, checks access and model availability, selects the last completed assistant ID and saves a new attempt. Duplicate lookups return before starting a run. After commit, `ChatService` passes the attempt, authenticated user, canonical conversation ID, bound model, skill selection, current question and confirmed predecessor to `DeepAgentService.run`. The server derives the thread from the user and conversation. Clients cannot select a thread, checkpoint or branch.

Each attempt creates a fresh [Deep Agents](https://docs.langchain.com/oss/javascript/deepagents/customization) graph with the PostgreSQL saver. Normal continuation opens the confirmed terminal checkpoint and adds the current question once. Everon checks up to 128 completed turns. Deep Agents maintains its summarization event and the LangChain TODO list in the confirmed graph checkpoint. Set `BEST_MODEL_CONTEXT_WINDOWS_JSON` to a JSON object keyed by provider/model, for example `{"deepseek/deepseek-flash":131072}`. For a legacy conversation or missing usable checkpoint, Everon loads only recent completed question-answer pairs, without inventing historical tools. With no completed assistant the graph starts empty. Saved tool calls and results remain paired by ID and are checked against current permissions and budget. Skill directories, instructions and temporary paths do not carry over as guidance for the next turn.

The base `AGENT_TOOLS` registry is empty. Skills, MCP and plugin tools are bound per attempt. A disconnect stops foreground runs. Use the authenticated `POST /api/agent/conversations/:id/turn-control` endpoint with `assistantId` and action `background` or `stop` to control an eligible run. The [cloud turn migration](prisma/migrations/20261227010000_add_cloud_turn_jobs/migration.sql) stores resumable execution state in PostgreSQL. A worker can take over a detached job after its 15-second lease expires, using the same login, model and assistant message. Tool batches with uncertain outcomes fail closed. Saved cloud attachments can be restored after the original account, message links, content digest and provider destination have been verified. Deploy both [file storage migrations](../docs/design/15-cloud-files.md) first. Temporary chat, device sessions and private plugin turns stay in the foreground. See [recovery rules](../docs/design/04-agent-runtime.md) and [semantic compaction](../docs/design/05-context.md).

Apply the [activity migration](prisma/migrations/20261227000000_expand_cloud_turn_activities/migration.sql) before upgrading clients. A run has a 30-minute deadline with independent limits for provider and tool calls. Independent read tools may run four at a time. See [runtime budgets and retry rules](../docs/design/04-agent-runtime.md) and [tool paging](../docs/design/08-tools.md) for limits and deployment constraints.

#### Recovery, retention and deletion

Everon owns visible messages, search, skill snapshots and attempt status. Graph writes and the business completion are separate commits. The runtime verifies the persisted final answer against the stream before Everon conditionally marks the still-generating attempt `completed`. A newer graph checkpoint alone cannot advance the conversation. A cancelled, failed or abandoned branch cannot supply the next turn or restart previous tools. After a lost acknowledgement, reread the business message. A crash can leave a `generating` row until the next message listing, send or deletion recovers it as failed after ten minutes without a business checkpoint. Manual retry creates a new assistant attempt using the original question and revalidates any selected skill version.

Treat framework tables and backups as sensitive conversation data. They can include questions, answers, tool inputs and results and unconfirmed intermediate states. The context window limits model input only. There is no automatic age-based purge. Keep backups of both schemas consistent and monitor database growth.

Soft deletion immediately blocks access and preserves Everon messages. Each graph write checks the active attempt under a short lock. Once deletion commits, Everon calls `deleteThread` for that owner and conversation only. A cleanup failure logs `Checkpoint cleanup pending for a deleted conversation` and leaves the deletion in effect. After an outage or a crash between commit and cleanup, an authorized operator can locate pending threads without reading message bodies.

```sql
SELECT c.user_id, c.id
FROM public.conversations AS c
WHERE c.deleted_at IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM langgraph.checkpoints AS p
    WHERE p.thread_id = concat('best:', c.user_id, ':', c.id)
  );
```

Verify the owner and deleted conversation, then run `pnpm --filter server run checkpoint:cleanup -- <userId> <conversationId>` with those two values. The command rechecks the tombstone before removing the thread and can be repeated. It leaves business rows, other threads and database backups intact.

#### Upgrading Deep Agents

The integration pins `deepagents@1.17.3`, `langchain@1.6.13` and `@langchain/core@1.5.6`. The default filesystem, general-purpose subagent and tool-call repair middleware remain disabled. Ordinary persistent chat uses Deep Agents' own `createSummarizationMiddleware`, LangChain's `ClearToolUsesEdit` and, where activity display is enabled, `todoListMiddleware`. Only the tool instance from this request can write the graph's TODO channel. Skills and MCP tools still require their own explicit bindings.

Everon Cloud reserves `task` for the [Deep Agents subagent adapter](src/modules/agent/runtime/framework-subagents.ts). The parent graph registers the policy-bound tool through the `subAgentMiddleware` slot. The adapter invokes the native `createSubAgentMiddleware` tool with an isolated analyst or reviewer. Each child receives a role prompt and a task description, uses the current model, and has no tools or independent checkpointer. Calls share the parent budget and cancellation signal. Child usage contributes to turn totals while context size and output speed reflect the parent model.

Web and desktop use the same `data-activity` events and stored message parts. On upgrade, check that two independent tasks actually overlap, that only parent output reaches the answer text, and that reloading the conversation restores the summary without replaying either task.

[Framework context](src/modules/agent/runtime/framework-context.ts) configures tool cleanup at 60% and 75% and summarization at 85% or 240 messages. Checkpoint reuse requires an unchanged authorized prefix. The adapter keeps attachments out of the helper, accounts for helper tokens, and suppresses helper streaming. Explicit context rejection before the first output is the only provider error mapped to the framework's context overflow handling. See [context and recovery](../docs/design/05-context.md) for the protected paths and compatibility rules.

Keep LangSmith tracing and verbose console callbacks disabled. An active trace or a value of `true` for `LANGCHAIN_VERBOSE`, `LANGCHAIN_TRACING`, `LANGCHAIN_TRACING_V2`, `LANGSMITH_TRACING` or `LANGSMITH_TRACING_V2` blocks the run to protect message content. Before upgrading, run the runtime, model and chat tests and verify the outbound requests against a loopback provider. Check the middleware and node names, the absence of unauthorized prompts and telemetry, isolated summary calls, native task updates, matched tool results, live text before completion, cancellation and failure without replay.

## Personal skills

Personal skills are owned by the authenticated account and stored on the server. All six HTTP operations require `Authorization: Bearer <access-token>`, derive the owner from the JWT subject, return the standard `code`/`message`/`data`/`requestId` envelope, and set `Cache-Control: no-store` on successful responses. Other accounts' skills behave as missing (`404`), malformed input returns `400`, and a duplicate slug or stale version returns `409` without overwriting anything. List entries contain only `id`, `name`, `slug`, `description`, `enabled`, `autoTrigger` and `version`; instructions are returned only by the owner's detail, create and update responses. Skill text fields reject U+0000 and unpaired surrogates instead of stripping or rewriting them, while valid emoji, Markdown and line breaks are preserved.

| Method and path                                  | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/agent/skills`                          | List the caller's undeleted skills. Supports `search` (literal, case-insensitive substring over name, slug and description; trimmed and up to 200 characters), `enabled=true`/`false`, `cursor` and `limit` (default 20, range 1–100). Returns `{ list, nextCursor }`.                                                                                                                                                           |
| `GET /api/agent/skills/:id`                      | Read one owned skill, including its raw `instructions`.                                                                                                                                                                                                                                                                                                                                                                          |
| `POST /api/agent/skills`                         | Create a skill. Name is trimmed to 1–80 UTF-16 code units; slug is trimmed to 1–64 and only lowercase letters, digits and single hyphens; description is trimmed and up to 500 characters, default `""`; instructions keep leading/trailing whitespace, indentation and line breaks, must not be all whitespace and are limited to 50,000 UTF-16 code units. `enabled` defaults to `true` and `autoTrigger` defaults to `false`. |
| `PATCH /api/agent/skills/:id`                    | Update with `expectedVersion` plus at least one mutable field. `enabled` and `autoTrigger` can be changed independently; `description: ""` clears it. Each change creates a new immutable version snapshot and returns the updated skill.                                                                                                                                                                                        |
| `DELETE /api/agent/skills/:id?expectedVersion=N` | Soft-delete with the positive integer `expectedVersion` supplied only in the query string. Returns HTTP 200 with `data: null`.                                                                                                                                                                                                                                                                                                   |

### Enabling skill packages

1. Stop any watch process before switching source versions. Review the first six PostgreSQL migrations and the single addition `20261223190000_add_skill_packages_and_tool_history` in a disposable database before an authorized deployment. Verify the new `skill_versions` content constraint, `package_metadata`, `storage_manifest` and `messages.tool_history` columns before starting this server. Generate the matching Prisma client. Check [PostgreSQL checkpoint setup](#postgresql-checkpoint-setup) separately before accepting chat traffic. Neither startup nor OpenAPI generation prepares those tables.
2. Provision a dedicated private S3-compatible bucket. Block public access. Set `SKILL_S3_ENDPOINT` (trusted HTTPS origin), `SKILL_S3_REGION`, `SKILL_S3_BUCKET`, `SKILL_S3_ACCESS_KEY_ID` and `SKILL_S3_SECRET_ACCESS_KEY` only on the server. `SKILL_S3_FORCE_PATH_STYLE` defaults to `true`. HTTP is only for isolated tests on 127.0.0.1 with path addressing. Restrict the service identity to GetObject, PutObject and DeleteObject under `skills/v1/*`, plus GetObjectVersion and DeleteObjectVersion for versioned buckets. Verify conditional writes and read-back checks before use. Do not switch buckets without preserving all existing objects and versions.
3. Allow up to 480 KiB (491,520 bytes after decompression) for JSON on skill POST and PATCH at the reverse proxy. Larger requests return 413. The field limits still apply. On 503, keep the draft and check the current version before a manual retry. A lost response or a disconnect can occur after commit. Never automatically replay a write.

New versions store `SKILL.md`, `best.json` and declared reference texts as separate objects. The owner can read and edit `sourceVersion`, `requires`, `optional` and `references` with the skill. PATCH preserves omitted fields and accepts empty arrays to clear collections. Lists and scoring use summaries. The runtime reads instructions after selection and loads declared references individually on demand. Without storage, legacy inline revisions remain readable and ordinary chat still works. New writes and unavailable object reads fail with 503.

Keep all historical and soft-deleted revisions. Do not apply an age-based expiry rule to the prefix. To reclaim abandoned uploads, pause writes, drain in-flight work, compare exact object keys and versions against all retained manifests and prepare a review list. After a retention window, repeat the comparison before approving removal of confirmed unreferenced failed uploads. Preserve anything uncertain.

`GET /api/agent/skill-tools` lists the caller's available read-only tool catalog. The default registry is empty (`data.list` is `[]`). Declaring dependencies grants no access. History checks cover both direct and derived answers, including search, duplicate responses and model context restored from checkpoints or SQL. Revoked access hides protected content on subsequent reads. It cannot recall text already streamed. Plain historical messages without tool provenance remain readable.

### Scoring configuration

Manual selection works without any ZLeap configuration. When more than ten eligible skills are available for automatic matching, the server uses the following server-side configuration. All three values are read when the server starts; restart the intended server process after changing them. There is no Admin page for them, clients cannot override them, and no public endpoint returns the key. The scoring model is separate from each conversation's bound chat model.

```dotenv
ZLEAP_API_URL=https://api.zleap.com/v1/systemone
ZLEAP_API_KEY=
ZLEAP_MODEL=Zev-1
```

- `ZLEAP_API_URL` is the complete scoring endpoint and defaults to `https://api.zleap.com/v1/systemone`. The server posts directly to this URL without appending a path. Use HTTPS, or HTTP only on loopback for tests; URL credentials, query strings, fragments, dot segments and redirects are rejected.
- `ZLEAP_API_KEY` is a server-only secret. Missing or empty means automatic scoring is unavailable. Never put a real key in this README, source, client or database; the example above deliberately leaves it empty and the deployment must supply it only through its server environment. The key is not returned to clients, stored in the database, written to logs or included in prompts.
- `ZLEAP_MODEL` selects the scoring model and defaults to `Zev-1`. It must implement the same score protocol and be a 1–200 character non-whitespace identifier without control/format characters. Changing it does not change conversation model routing.

### Manual and automatic selection

Manual use takes precedence. A chat send can pass a paired `skillId` and `skillVersion` from the caller's own skill; the server checks ownership, enabled state and exact version at admission, skips Zev scoring entirely, and uses only that fixed version for the turn. Missing, stale, disabled or deleted selections do not silently switch to another skill. A manual retry revalidates the original fixed version and returns a conflict instead of substituting a newer version or another skill.

Automatic matching runs only for a new request without a manual skill and not for a retry. Its candidates are all of the caller's undeleted skills that are both `enabled` and `autoTrigger`; the two switches are independent, and new or imported skills default to `autoTrigger: false`. With zero eligible skills, ordinary chat runs unchanged. With one to ten eligible skills, no Zev request is made and their brief directory is offered to the bound chat model. With more than ten, the configured scoring model ranks the complete eligible set as described below and only the top ten are offered. The chat model may select zero or one skill; a Zev rank does not activate a skill. Retrying an answer keeps its original skill selection/version when one was actually used and does not re-rank an earlier unmatched attempt. Skill instructions never carry over to the next turn, and history returns only the actual `skill` name/version snapshot for an assistant message, never the instructions.

### Full-directory scoring and degradation

For more than ten eligible skills, the server sends the complete set of eligible short summaries in a deterministic order; it never keyword-filters, truncates pagination or pre-selects candidates before scoring. Requests are serial, at most 16 candidates per batch, share an 8-second deadline, and are bounded by 32 KiB request and 64 KiB response limits. Each batch posts JSON with `model`, `state` and `questions` (`type: "score"` with shared 0–4 criteria); the response must use the configured model name, return every requested answer once, and contain finite numeric scores in range. Only a complete successful ranking is sorted by score descending, with original order breaking ties, and the top ten are offered to the chat model.

Missing key/URL, no sendable text, an invalid configuration, timeout, rate limit, any transport/HTTP error, or any oversized, malformed, mismatched or incomplete batch response discards the entire ranking. Automatic escalation then yields no skills and the request continues as ordinary chat; manual selection and ordinary chat still work, no partial ranking or full catalog is sent to the chat model, and there is no automatic retry toward Zev. User cancellation stops further scoring and propagates the cancellation.

### Outbound data, limits and acceptance boundary

- **Zev receives only** this turn's user text (up to 1,000 code points after redaction) and, for each eligible skill, a name prefix (up to 80 code points) and description prefix (up to 240) after NFKC normalization and pattern redaction of the configured key, common credential fields, Bearer/basic tokens, private keys, code fences, URLs/host paths, emails, long identifiers, IP addresses, long numbers/phone numbers and control/format characters. It never receives user identity, chat history, database IDs, slugs, versions, skill instructions, local files or other business credentials. Requests, responses and upstream errors are not logged. Free-text redaction is rule-based and cannot recognize arbitrary names or unknown secret formats; it can remove text, and a skill with no usable summary text degrades the entire ranking to ordinary chat.
- **The chat model receives only** the minimal per-turn skill material: for a fixed/manual skill its single instructions (one skill only), or for automatic matching a directory of at most ten names/descriptions. The directory and the combined instructions plus loaded references have separate limits of 16,000 UTF-16 code units each, and instructions are read only after ownership, version, enabled state (and `autoTrigger` for automatic use) are rechecked on demand. Full skill bodies are never sent before selection; over-limit content fails with a safe error instead of truncating key instructions; personal skill content is treated as user-level instructions and does not grant tools, permissions or scripts.
- **Limits and budgets:** chat sends share the existing limit of 10 requests per user per 60 seconds per server process (HTTP 429). Skill field limits are name 80, slug 64, description 500 and instructions 50,000 UTF-16 code units. Per-turn skill directory and combined instructions plus loaded references are each capped at 16,000 UTF-16 code units. Automatic scoring and agent execution share the 30-minute turn deadline. Zev scoring uses at most 16 skills per request, a shared 8-second deadline, 32 KiB request / 64 KiB response caps and at most 10 ranked results.
- **Acceptance boundary:** verify migrations, persistence, ownership, versioning, history snapshots and scoring only against a disposable isolated PostgreSQL database with synthetic accounts and loopback stand-ins for Zev and chat models. Never point tests or validation at a live database, actual `.env`/credentials, user services or external model providers. Real ZLeap quotas, throughput, scoring quality and non-standard upstream behavior are not verified by this repository, and rule-based redaction has the limits above.

## Run tests

Unit tests live in `test/unit/` and mirror paths under `src/`, using the `*.spec.ts` suffix (for example `src/modules/auth/password.service.ts` is covered by `test/unit/modules/auth/password.service.spec.ts`). E2E tests and fixtures stay in `test/` (`*.e2e-spec.ts`), and unit tests are no longer placed beside the code in `src/`. The root configs define mutually exclusive discovery: `vitest.config.ts` matches `test/unit/**/*.spec.ts` and `vitest.config.e2e.ts` matches `test/**/*.e2e-spec.ts`. See [`../AGENTS.md`](../AGENTS.md) and [`AGENTS.md`](./AGENTS.md) for the full layout and discovery checks.

```bash
# unit tests
$ pnpm run test

# watch mode
$ pnpm run test:watch

# e2e tests
$ pnpm run test:e2e

# test coverage
$ pnpm run test:cov

# debug mode
$ pnpm run test:debug
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ pnpm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Observability

In production applications, observability is essential for understanding how your system behaves, detecting issues early, and maintaining reliable performance.

[NestJS Observe](https://observe.nestjs.com) automatically instruments your NestJS application, giving you deep visibility into your system with minimal setup:

- **Distributed tracing:** Follow requests across services and understand how they flow through your system.
- **Waterfall analysis:** Visualize request execution and identify slow operations, bottlenecks, and unexpected delays.
- **Performance analysis:** Analyze application performance in real time and quickly pinpoint areas that need optimization.
- **Metrics:** Track key application and infrastructure metrics to understand system health and performance trends.
- **Logging:** Centralize and correlate logs with traces and other telemetry to make debugging easier.
- **Error tracking:** Detect errors quickly and investigate their root causes with the surrounding context.
- **SLA monitoring:** Track service-level objectives and identify when your application is approaching or exceeding defined thresholds.
- **Alarms and alerts:** Set up alerts for critical errors, performance degradation, SLA violations, and other anomalies so your team can react quickly.

To add it to this project, run this and approve the code it prints at [observe.nestjs.com/link](https://observe.nestjs.com/link) - signing up for free if you have no account:

```bash
$ npx @nestjs/observe link
```

It installs `@nestjs/observe`, wires it into `AppModule` and `main.ts`, and writes the app key and secret into `.env`, which every `nest start` script (`start`, `start:dev`, `start:debug`) then loads. In production, set `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET` in the environment instead.

Or do it by hand:

```bash
$ pnpm install @nestjs/observe
```

Then follow the [setup guide](https://docs.nestjs.com/observability/sdk) - it takes a single import and an app key.

The free plan needs no payment details and covers 300,000 events a month. You can also browse the [live demo](https://www.observe-demo.nestjs.com/dashboard) first - the whole dashboard over a busy service's data, with nothing to install.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Auto-instrument your application with [NestJS Observe](https://observe.nestjs.com). Distributed tracing, metrics, and logging made easy. Error tracking and performance monitoring for your NestJS applications.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
