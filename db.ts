import { Pool, type PoolClient } from "pg";

export type BananaStatus = "idle" | "waiting" | "eaten";

export type BananaState = {
  bananaId: string | null;
  peeled: boolean;
  assignedSubscriberId: string | null;
};

export type SubscriberRecord = {
  id: string;
  callbackUrl: string;
  status: "idle" | "waiting" | "assigned";
  failureCount: number;
};

export type SubscriberInput = {
  id: string;
  callbackUrl: string;
  status: "idle" | "waiting" | "assigned";
};

export type EaterState = {
  bananaId: string | null;
  status: BananaStatus;
  waiting: boolean;
  subscriberId: string | null;
};

type BananaStore = {
  // Stand-side store: manages banana_state + subscribers.
  init(): Promise<void>;
  load(): Promise<BananaState>;
  save(state: BananaState): Promise<void>;
  withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
  lockBanana(client: PoolClient): Promise<{
    banana_id: string | null;
    peeled: boolean;
    assigned_subscriber_id: string | null;
  }>;
  selectNextWaitingSubscriber(client: PoolClient): Promise<SubscriberRecord | null>;
  setBananaStateTx(
    client: PoolClient,
    state: { bananaId: string | null; peeled: boolean; assignedSubscriberId: string | null }
  ): Promise<void>;
  setSubscriberStatusTx(
    client: PoolClient,
    id: string,
    status: "idle" | "waiting" | "assigned"
  ): Promise<void>;
  upsertSubscriberTx(subscriber: SubscriberInput, client: PoolClient): Promise<SubscriberRecord>;
  getSubscriberForUpdate(id: string, client: PoolClient): Promise<SubscriberRecord | null>;
  resetSubscriberFailureTx(id: string, client: PoolClient): Promise<void>;
  listSubscribers(status?: string): Promise<SubscriberRecord[]>;
  getSubscriber(id: string): Promise<SubscriberRecord | null>;
  upsertSubscriber(subscriber: SubscriberInput): Promise<SubscriberRecord>;
  setSubscriberStatus(id: string, status: "idle" | "waiting" | "assigned"): Promise<void>;
  incrementSubscriberFailure(id: string): Promise<void>;
  resetSubscriberFailure(id: string): Promise<void>;
  removeSubscriber(id: string): Promise<void>;
  setAssignedSubscriber(id: string | null): Promise<void>;
  reserveBananaForSubscriber(id: string): Promise<boolean>;
  close(): Promise<void>;
};

type EaterStore = {
  // Eater-side store: single row capturing the eater's local view.
  init(): Promise<void>;
  load(): Promise<EaterState>;
  save(state: EaterState): Promise<void>;
  close(): Promise<void>;
};

const pools = new Map<string, Pool>();

function resolveConnectionString(envVar: string) {
  const value = process.env[envVar] ?? process.env.DATABASE_URL;
  if (!value) {
    throw new Error(
      `Set the ${envVar} environment variable (or DATABASE_URL) to a PostgreSQL connection string.`
    );
  }
  return value;
}

function shouldUseSsl(connectionString: string) {
  if (process.env.FORCE_PG_SSL === "true") {
    return true;
  }
  return connectionString.includes("rds.amazonaws.com");
}

function getPool(envVar: string) {
  const existing = pools.get(envVar);
  if (existing) {
    return existing;
  }

  const connectionString = resolveConnectionString(envVar);
  const pool = new Pool({
    connectionString,
    ssl: shouldUseSsl(connectionString) ? { rejectUnauthorized: false } : undefined,
  });
  pools.set(envVar, pool);
  return pool;
}

async function closePool(envVar: string) {
  const pool = pools.get(envVar);
  if (!pool) {
    return;
  }
  pools.delete(envVar);
  await pool.end();
}

export function createBananaStore(envVar = "BANANA_DATABASE_URL"): BananaStore {
  async function ensureTables() {
    const pool = getPool(envVar);
    // Singleton banana_state tracks peeled/assigned status.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS banana_state (
        singleton_id SMALLINT PRIMARY KEY,
        banana_id TEXT,
        peeled BOOLEAN NOT NULL DEFAULT false,
        assigned_subscriber_id UUID,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    await pool.query(
      `ALTER TABLE banana_state
         ADD COLUMN IF NOT EXISTS assigned_subscriber_id UUID;`
    );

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

    // Enforce status domain and add a cheap ordering index for wait selection.
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint
          WHERE conname = 'subscribers_status_check_domain'
        ) THEN
          ALTER TABLE subscribers
            ADD CONSTRAINT subscribers_status_check_domain
            CHECK (status IN ('idle','waiting','assigned'));
        END IF;
      END
      $$;
    `);

    await pool.query(
      `CREATE INDEX IF NOT EXISTS subscribers_status_created_idx
         ON subscribers(status, created_at)`
    );

    // Ensure we always have exactly one banana row.
    await pool.query(
      `INSERT INTO banana_state (singleton_id, banana_id, peeled)
       VALUES (1, NULL, false)
       ON CONFLICT (singleton_id) DO NOTHING;`
    );
  }

  return {
    async init() {
      await ensureTables();
    },

    async load() {
      const pool = getPool(envVar);
      const { rows } = await pool.query<{
        banana_id: string | null;
        peeled: boolean;
        assigned_subscriber_id: string | null;
      }>(`SELECT banana_id, peeled, assigned_subscriber_id FROM banana_state WHERE singleton_id = 1;`);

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

  async save(state: BananaState) {
      const pool = getPool(envVar);
      await pool.query(
        `INSERT INTO banana_state (singleton_id, banana_id, peeled, assigned_subscriber_id, updated_at)
         VALUES (1, $1, $2, $3, now())
         ON CONFLICT (singleton_id)
         DO UPDATE SET banana_id = EXCLUDED.banana_id,
                       peeled = EXCLUDED.peeled,
                       assigned_subscriber_id = EXCLUDED.assigned_subscriber_id,
                       updated_at = now();`,
        [state.bananaId, state.peeled, state.assignedSubscriberId]
      );
    },

    async withTransaction(fn) {
      const client = await getPool(envVar).connect();
      try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          /* ignore rollback error */
        }
        throw error;
      } finally {
        client.release();
      }
    },

    async lockBanana(client: PoolClient) {
      // Lock the singleton banana row to serialize peel/assign/consume.
      const { rows } = await client.query<{
        banana_id: string | null;
        peeled: boolean;
        assigned_subscriber_id: string | null;
      }>(
        `SELECT banana_id, peeled, assigned_subscriber_id
         FROM banana_state
         WHERE singleton_id = 1
         FOR UPDATE`
      );
      if (!rows[0]) {
        throw new Error("Banana row missing");
      }
      return rows[0];
    },

    async setBananaStateTx(client: PoolClient, state: BananaState) {
      await client.query(
        `UPDATE banana_state
           SET banana_id = $1,
               peeled = $2,
               assigned_subscriber_id = $3,
               updated_at = now()
         WHERE singleton_id = 1`,
        [state.bananaId, state.peeled, state.assignedSubscriberId]
      );
    },

    async selectNextWaitingSubscriber(client: PoolClient) {
      // Oldest waiter, locked to avoid two workers assigning the same banana.
      const { rows } = await client.query<{
        id: string;
        callback_url: string;
        status: "waiting";
        failure_count: number;
      }>(
        `SELECT id, callback_url, status, failure_count
         FROM subscribers
         WHERE status = 'waiting'
         ORDER BY created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`
      );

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

    async setSubscriberStatusTx(client: PoolClient, id: string, status: "idle" | "waiting" | "assigned") {
      await client.query(`UPDATE subscribers SET status = $2, updated_at = now() WHERE id = $1`, [
        id,
        status,
      ]);
    },

    async upsertSubscriberTx(subscriber: SubscriberInput, client: PoolClient) {
      const { rows } = await client.query<{
        id: string;
        callback_url: string;
        status: "idle" | "waiting" | "assigned";
        failure_count: number;
      }>(
        `INSERT INTO subscribers (id, callback_url, status, failure_count, updated_at)
         VALUES ($1, $2, $3, 0, now())
         ON CONFLICT (id)
         DO UPDATE SET callback_url = EXCLUDED.callback_url,
                       status = EXCLUDED.status,
                       updated_at = now()
         RETURNING id, callback_url, status, failure_count`,
        [subscriber.id, subscriber.callbackUrl, subscriber.status]
      );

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

    async getSubscriberForUpdate(id: string, client: PoolClient) {
      const { rows } = await client.query<{
        id: string;
        callback_url: string;
        status: "idle" | "waiting" | "assigned";
        failure_count: number;
      }>(
        `SELECT id, callback_url, status, failure_count
         FROM subscribers
         WHERE id = $1
         FOR UPDATE`,
        [id]
      );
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

    async resetSubscriberFailureTx(id: string, client: PoolClient) {
      await client.query(
        `UPDATE subscribers SET failure_count = 0, updated_at = now() WHERE id = $1`,
        [id]
      );
    },

    async listSubscribers(status?: string) {
      const pool = getPool(envVar);
      const conditions = [];
      const values: unknown[] = [];

      if (status) {
        conditions.push("status = $1");
        values.push(status);
      }

      const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

      const { rows } = await pool.query<{
        id: string;
        callback_url: string;
        status: "idle" | "waiting";
        failure_count: number;
      }>(
        `SELECT id, callback_url, status, failure_count
         FROM subscribers ${whereClause}
         ORDER BY created_at ASC`,
        values
      );

      return rows.map((row) => ({
        id: row.id,
        callbackUrl: row.callback_url,
        status: row.status,
        failureCount: row.failure_count,
      }));
    },

    async getSubscriber(id: string) {
      const pool = getPool(envVar);
      const { rows } = await pool.query<{
        id: string;
        callback_url: string;
        status: "idle" | "waiting";
        failure_count: number;
      }>(`SELECT id, callback_url, status, failure_count FROM subscribers WHERE id = $1`, [id]);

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

    async upsertSubscriber(subscriber: SubscriberInput) {
      const pool = getPool(envVar);
      const { rows } = await pool.query<{
        id: string;
        callback_url: string;
        status: "idle" | "waiting";
        failure_count: number;
      }>(
        `INSERT INTO subscribers (id, callback_url, status, failure_count, updated_at)
         VALUES ($1, $2, $3, 0, now())
         ON CONFLICT (id)
         DO UPDATE SET callback_url = EXCLUDED.callback_url,
                       status = EXCLUDED.status,
                       updated_at = now()
         RETURNING id, callback_url, status, failure_count`,
        [subscriber.id, subscriber.callbackUrl, subscriber.status]
      );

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

    async setSubscriberStatus(id: string, status: "idle" | "waiting" | "assigned") {
      const pool = getPool(envVar);
      await pool.query(`UPDATE subscribers SET status = $2, updated_at = now() WHERE id = $1`, [
        id,
        status,
      ]);
    },

    async incrementSubscriberFailure(id: string) {
      const pool = getPool(envVar);
      await pool.query(
        `UPDATE subscribers SET failure_count = failure_count + 1, updated_at = now() WHERE id = $1`,
        [id]
      );
    },

    async resetSubscriberFailure(id: string) {
      const pool = getPool(envVar);
      await pool.query(
        `UPDATE subscribers SET failure_count = 0, updated_at = now() WHERE id = $1`,
        [id]
      );
    },

    async removeSubscriber(id: string) {
      const pool = getPool(envVar);
      await pool.query(`DELETE FROM subscribers WHERE id = $1`, [id]);
    },

    async setAssignedSubscriber(id: string | null) {
      const pool = getPool(envVar);
      await pool.query(
        `UPDATE banana_state SET assigned_subscriber_id = $1, updated_at = now() WHERE singleton_id = 1`,
        [id]
      );
    },

    async reserveBananaForSubscriber(id: string) {
      const pool = getPool(envVar);
      const result = await pool.query(
        `UPDATE banana_state
           SET assigned_subscriber_id = $1, updated_at = now()
         WHERE singleton_id = 1
           AND peeled = true
           AND (assigned_subscriber_id IS NULL OR assigned_subscriber_id = $1)
         RETURNING assigned_subscriber_id`,
        [id]
      );
      return (result.rowCount ?? 0) > 0;
    },

    async close() {
      await closePool(envVar);
    },
  };
}

export function createEaterStore(envVar = "EATER_DATABASE_URL"): EaterStore {
  async function ensureTables() {
    const pool = getPool(envVar);
    // Single-row table capturing the eater's local view of the world.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS eater_state (
        singleton_id SMALLINT PRIMARY KEY,
        banana_id TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        waiting BOOLEAN NOT NULL DEFAULT false,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    await pool.query(
      `ALTER TABLE eater_state
         ADD COLUMN IF NOT EXISTS subscriber_id UUID;`
    );

    await pool.query(
      `INSERT INTO eater_state (singleton_id, banana_id, subscriber_id, status, waiting)
       VALUES (1, NULL, NULL, 'idle', false)
       ON CONFLICT (singleton_id) DO NOTHING;`
    );
  }

  return {
    async init() {
      await ensureTables();
    },

    async load() {
      const pool = getPool(envVar);
      const { rows } = await pool.query<{
        banana_id: string | null;
        subscriber_id: string | null;
        status: BananaStatus;
        waiting: boolean;
      }>(
        `SELECT banana_id, subscriber_id, status, waiting
         FROM eater_state
         WHERE singleton_id = 1;`
      );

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

    async save(state: EaterState) {
      const pool = getPool(envVar);
      await pool.query(
        `INSERT INTO eater_state (singleton_id, banana_id, subscriber_id, status, waiting, updated_at)
         VALUES (1, $1, $2, $3, $4, now())
         ON CONFLICT (singleton_id)
         DO UPDATE SET banana_id = EXCLUDED.banana_id,
                       subscriber_id = EXCLUDED.subscriber_id,
                       status = EXCLUDED.status,
                       waiting = EXCLUDED.waiting,
                       updated_at = now();`,
        [state.bananaId, state.subscriberId, state.status, state.waiting]
      );
    },

    async close() {
      await closePool(envVar);
    },
  };
}
