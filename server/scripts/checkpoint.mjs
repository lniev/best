import { pathToFileURL } from 'node:url';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { Pool } from 'pg';

async function setup(pool, saver) {
  // setup() checks the migration version before applying each batch. Hold a
  // database-wide lock on a separate connection while it uses the second one.
  const lock = await pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query(
      "SELECT pg_advisory_xact_lock(hashtext('best.langgraph.setup'))",
    );
    await saver.setup();
    await lock.query('COMMIT');
  } finally {
    // Closing also rolls back the lock transaction on failure.
    lock.release(true);
  }
}

async function cleanup(pool, saver, userId, conversationId) {
  const { rows } = await pool.query(
    `SELECT id, user_id FROM public.conversations
     WHERE user_id = $1 AND id = $2::uuid AND deleted_at IS NOT NULL`,
    [userId, conversationId],
  );
  if (rows.length !== 1) throw new Error();
  // Use the canonical database identifiers, never an operator-supplied thread.
  await saver.deleteThread(`best:${rows[0].user_id}:${rows[0].id}`);
}

async function main() {
  await import('dotenv/config');
  const [command, ...args] = process.argv.slice(2);
  if (args[0] === '--') args.shift();
  if (!process.env.DATABASE_URL?.trim()) throw new Error();
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 60_000,
  });
  pool.on('error', () => {
    process.exitCode = 1;
  });
  const saver = new PostgresSaver(pool, undefined, { schema: 'langgraph' });
  try {
    if (command === 'setup' && args.length === 0) await setup(pool, saver);
    else if (command === 'cleanup' && args.length === 2)
      await cleanup(pool, saver, ...args);
    else throw new Error();
  } finally {
    await saver.end();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main();
    if (!process.exitCode) console.log('Checkpoint operation completed.');
  } catch {
    console.error(
      'Checkpoint operation failed. Check the database, permissions and arguments.',
    );
    process.exitCode = 1;
  }
}
