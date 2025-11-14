import { Pool } from "pg";
const pools = new Map();
function resolveConnectionString(envVar) {
    const value = process.env[envVar] ?? process.env.DATABASE_URL;
    if (!value) {
        throw new Error(`Set the ${envVar} environment variable (or DATABASE_URL) to a PostgreSQL connection string.`);
    }
    return value;
}
function getPool(envVar) {
    const existing = pools.get(envVar);
    if (existing) {
        return existing;
    }
    const pool = new Pool({ connectionString: resolveConnectionString(envVar) });
    pools.set(envVar, pool);
    return pool;
}
async function closePool(envVar) {
    const pool = pools.get(envVar);
    if (!pool) {
        return;
    }
    pools.delete(envVar);
    await pool.end();
}
export function createBananaStore(envVar = "BANANA_DATABASE_URL") {
    async function ensureTables() {
        const pool = getPool(envVar);
        await pool.query(`
      CREATE TABLE IF NOT EXISTS banana_state (
        singleton_id SMALLINT PRIMARY KEY,
        banana_id TEXT,
        peeled BOOLEAN NOT NULL DEFAULT false,
        assigned_subscriber_id UUID,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
        await pool.query(`ALTER TABLE banana_state
         ADD COLUMN IF NOT EXISTS assigned_subscriber_id UUID;`);
        await pool.query(`
      CREATE TABLE IF NOT EXISTS subscribers (
        id UUID PRIMARY KEY,
        callback_url TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        failure_count INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
        await pool.query(`INSERT INTO banana_state (singleton_id, banana_id, peeled)
       VALUES (1, NULL, false)
       ON CONFLICT (singleton_id) DO NOTHING;`);
    }
    return {
        async init() {
            await ensureTables();
        },
        async load() {
            const pool = getPool(envVar);
            const { rows } = await pool.query(`SELECT banana_id, peeled, assigned_subscriber_id FROM banana_state WHERE singleton_id = 1;`);
            const row = rows[0];
            if (!row) {
                return { bananaId: null, peeled: false, assignedSubscriberId: null };
            }
            return {
                bananaId: row.banana_id,
                peeled: row.peeled,
                assignedSubscriberId: row.assigned_subscriber_id,
            };
        },
        async save(state) {
            const pool = getPool(envVar);
            await pool.query(`INSERT INTO banana_state (singleton_id, banana_id, peeled, assigned_subscriber_id, updated_at)
         VALUES (1, $1, $2, $3, now())
         ON CONFLICT (singleton_id)
         DO UPDATE SET banana_id = EXCLUDED.banana_id,
                       peeled = EXCLUDED.peeled,
                       assigned_subscriber_id = EXCLUDED.assigned_subscriber_id,
                       updated_at = now();`, [state.bananaId, state.peeled, state.assignedSubscriberId]);
        },
        async listSubscribers(status) {
            const pool = getPool(envVar);
            const conditions = [];
            const values = [];
            if (status) {
                conditions.push("status = $1");
                values.push(status);
            }
            const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
            const { rows } = await pool.query(`SELECT id, callback_url, status, failure_count
         FROM subscribers ${whereClause}
         ORDER BY created_at ASC`, values);
            return rows.map((row) => ({
                id: row.id,
                callbackUrl: row.callback_url,
                status: row.status,
                failureCount: row.failure_count,
            }));
        },
        async getSubscriber(id) {
            const pool = getPool(envVar);
            const { rows } = await pool.query(`SELECT id, callback_url, status, failure_count FROM subscribers WHERE id = $1`, [id]);
            const row = rows[0];
            if (!row) {
                return null;
            }
            return {
                id: row.id,
                callbackUrl: row.callback_url,
                status: row.status,
                failureCount: row.failure_count,
            };
        },
        async upsertSubscriber(subscriber) {
            const pool = getPool(envVar);
            const { rows } = await pool.query(`INSERT INTO subscribers (id, callback_url, status, failure_count, updated_at)
         VALUES ($1, $2, $3, 0, now())
         ON CONFLICT (id)
         DO UPDATE SET callback_url = EXCLUDED.callback_url,
                       status = EXCLUDED.status,
                       updated_at = now()
         RETURNING id, callback_url, status, failure_count`, [subscriber.id, subscriber.callbackUrl, subscriber.status]);
            const row = rows[0];
            if (!row) {
                throw new Error("Failed to upsert subscriber record.");
            }
            return {
                id: row.id,
                callbackUrl: row.callback_url,
                status: row.status,
                failureCount: row.failure_count,
            };
        },
        async setSubscriberStatus(id, status) {
            const pool = getPool(envVar);
            await pool.query(`UPDATE subscribers SET status = $2, updated_at = now() WHERE id = $1`, [
                id,
                status,
            ]);
        },
        async incrementSubscriberFailure(id) {
            const pool = getPool(envVar);
            await pool.query(`UPDATE subscribers SET failure_count = failure_count + 1, updated_at = now() WHERE id = $1`, [id]);
        },
        async resetSubscriberFailure(id) {
            const pool = getPool(envVar);
            await pool.query(`UPDATE subscribers SET failure_count = 0, updated_at = now() WHERE id = $1`, [id]);
        },
        async removeSubscriber(id) {
            const pool = getPool(envVar);
            await pool.query(`DELETE FROM subscribers WHERE id = $1`, [id]);
        },
        async setAssignedSubscriber(id) {
            const pool = getPool(envVar);
            await pool.query(`UPDATE banana_state SET assigned_subscriber_id = $1, updated_at = now() WHERE singleton_id = 1`, [id]);
        },
        async close() {
            await closePool(envVar);
        },
    };
}
export function createEaterStore(envVar = "EATER_DATABASE_URL") {
    async function ensureTables() {
        const pool = getPool(envVar);
        await pool.query(`
      CREATE TABLE IF NOT EXISTS eater_state (
        singleton_id SMALLINT PRIMARY KEY,
        banana_id TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        waiting BOOLEAN NOT NULL DEFAULT false,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
        await pool.query(`ALTER TABLE eater_state
         ADD COLUMN IF NOT EXISTS subscriber_id UUID;`);
        await pool.query(`INSERT INTO eater_state (singleton_id, banana_id, subscriber_id, status, waiting)
       VALUES (1, NULL, NULL, 'idle', false)
       ON CONFLICT (singleton_id) DO NOTHING;`);
    }
    return {
        async init() {
            await ensureTables();
        },
        async load() {
            const pool = getPool(envVar);
            const { rows } = await pool.query(`SELECT banana_id, subscriber_id, status, waiting
         FROM eater_state
         WHERE singleton_id = 1;`);
            const row = rows[0];
            if (!row) {
                return { bananaId: null, subscriberId: null, status: "idle", waiting: false };
            }
            return {
                bananaId: row.banana_id,
                subscriberId: row.subscriber_id,
                status: row.status,
                waiting: row.waiting,
            };
        },
        async save(state) {
            const pool = getPool(envVar);
            await pool.query(`INSERT INTO eater_state (singleton_id, banana_id, subscriber_id, status, waiting, updated_at)
         VALUES (1, $1, $2, $3, $4, now())
         ON CONFLICT (singleton_id)
         DO UPDATE SET banana_id = EXCLUDED.banana_id,
                       subscriber_id = EXCLUDED.subscriber_id,
                       status = EXCLUDED.status,
                       waiting = EXCLUDED.waiting,
                       updated_at = now();`, [state.bananaId, state.subscriberId, state.status, state.waiting]);
        },
        async close() {
            await closePool(envVar);
        },
    };
}
//# sourceMappingURL=db.js.map