import fs from "node:fs/promises";
import path from "node:path";
import { BufferJSON, initAuthCreds, proto } from "@whiskeysockets/baileys";
import { pool, query } from "./db.js";

const LEGACY_AUTH_DIR = "auth_info_baileys";

export async function clearPostgresAuthState(userId) {
  if (!userId) return 0;

  const res = await query(
    `DELETE FROM baileys_auth_state WHERE user_id = $1`,
    [userId]
  );

  // Also remove any leftover local auth files for this user
  const legacyDir = path.join(LEGACY_AUTH_DIR, userId);
  await fs.rm(legacyDir, { recursive: true, force: true }).catch(() => {});

  return res.rowCount ?? 0;
}

export async function listPostgresAuthUserIds() {
  const res = await query(
    `SELECT DISTINCT user_id
     FROM baileys_auth_state
     WHERE category = 'creds'`
  );
  return res.rows.map((r) => r.user_id);
}

export async function usePostgresAuthState(userId) {
  if (!userId) {
    throw new Error("userId is required for Postgres auth state.");
  }

  const credsRes = await query(
    `SELECT data
     FROM baileys_auth_state
     WHERE user_id = $1 AND category = 'creds' AND key_id = 'creds'`,
    [userId]
  );

  const creds =
    credsRes.rows.length > 0
      ? JSON.parse(credsRes.rows[0].data, BufferJSON.reviver)
      : initAuthCreds();

  const saveCreds = async () => {
    const serialized = JSON.stringify(creds, BufferJSON.replacer);
    await query(
      `INSERT INTO baileys_auth_state (user_id, category, key_id, data, updated_at)
       VALUES ($1, 'creds', 'creds', $2, NOW())
       ON CONFLICT (user_id, category, key_id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [userId, serialized]
    );
  };

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!Array.isArray(ids) || ids.length === 0) {
            return data;
          }

          const res = await query(
            `SELECT key_id, data
             FROM baileys_auth_state
             WHERE user_id = $1
               AND category = $2
               AND key_id = ANY($3::text[])`,
            [userId, type, ids]
          );

          for (const row of res.rows) {
            let value = JSON.parse(row.data, BufferJSON.reviver);
            if (type === "app-state-sync-key" && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[row.key_id] = value;
          }

          return data;
        },

        set: async (data) => {
          const upsertCats = [];
          const upsertIds = [];
          const upsertPayloads = [];

          const deleteCats = [];
          const deleteIds = [];

          for (const category of Object.keys(data)) {
            const categoryEntries = data[category];
            if (!categoryEntries) continue;

            for (const id of Object.keys(categoryEntries)) {
              const value = categoryEntries[id];
              if (value) {
                upsertCats.push(category);
                upsertIds.push(id);
                upsertPayloads.push(JSON.stringify(value, BufferJSON.replacer));
              } else {
                deleteCats.push(category);
                deleteIds.push(id);
              }
            }
          }

          if (upsertCats.length === 0 && deleteCats.length === 0) {
            return;
          }

          const client = await pool.connect();
          try {
            await client.query("BEGIN");

            if (upsertCats.length > 0) {
              await client.query(
                `INSERT INTO baileys_auth_state (user_id, category, key_id, data, updated_at)
                 SELECT $1, u.cat, u.kid, u.val, NOW()
                 FROM UNNEST($2::text[], $3::text[], $4::text[]) AS u(cat, kid, val)
                 ON CONFLICT (user_id, category, key_id)
                 DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
                [userId, upsertCats, upsertIds, upsertPayloads]
              );
            }

            if (deleteCats.length > 0) {
              await client.query(
                `DELETE FROM baileys_auth_state
                 WHERE user_id = $1
                   AND (category, key_id) IN (
                     SELECT d.cat, d.kid
                     FROM UNNEST($2::text[], $3::text[]) AS d(cat, kid)
                   )`,
                [userId, deleteCats, deleteIds]
              );
            }

            await client.query("COMMIT");
          } catch (err) {
            await client.query("ROLLBACK");
            throw err;
          } finally {
            client.release();
          }
        },
      },
    },
    saveCreds,
  };
}
