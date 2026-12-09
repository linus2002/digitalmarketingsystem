import { pathToFileURL } from "node:url";
import { pool } from "../lib/db.js";
import { decrypt, encrypt, needsReencrypt } from "../lib/crypto.js";

// Changing the encryption key: re-encrypts every encrypted value with the current DATA_ENCRYPTION_KEY.
//   1. npm run gen:keys                      (makes a new key)
//   2. In .env: DATA_ENCRYPTION_KEY=<new>, DATA_ENCRYPTION_KEY_OLD=<old>, and (if DATA_HMAC_KEY is still empty)
//      DATA_HMAC_KEY=<old> so keyed hashes keep matching. Restart the app (it reads both keys).
//   3. npm run rotate:key -w server          (this script; safe to run again)
//   4. When it reports nothing left, remove DATA_ENCRYPTION_KEY_OLD and restart.
// Take a database backup first. Values that can't be read with any configured key are left as they are and counted.

/** Every text column named *_enc, plus the saved webhook deliveries. */
async function columns(): Promise<{ table: string; column: string }[]> {
  const r = await pool.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND data_type IN ('text','character varying')
       AND (column_name LIKE '%\_enc' OR (table_name = 'webhook_inbox' AND column_name = 'body'))`,
  );
  return r.rows.map((x) => ({ table: x.table_name, column: x.column_name }));
}

/** Re-encrypts encrypted strings anywhere inside a settings value (tokens are stored encrypted inside JSON). */
function walk(v: unknown, counts: { done: number; bad: number }): unknown {
  if (typeof v === "string") {
    if (!needsReencrypt(v)) return v;
    try {
      const plain = decrypt(v);
      counts.done++;
      return plain === null ? v : encrypt(plain);
    } catch {
      counts.bad++;
      return v;
    }
  }
  if (Array.isArray(v)) return v.map((x) => walk(x, counts));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, counts)]));
  return v;
}

export async function rotateKey() {
  const total = { done: 0, bad: 0 };
  for (const { table, column } of await columns()) {
    // In batches of 500 by id, so a long message history is never loaded into memory at once.
    let done = 0;
    for (let after: number | string = 0; ; ) {
      const rows: { rows: { id: number | string; v: string }[] } = await pool.query<{ id: number | string; v: string }>(
        `SELECT id, "${column}" AS v FROM "${table}" WHERE id > $1 AND "${column}" LIKE 'v_.%' ORDER BY id LIMIT 500`,
        [after],
      );
      if (!rows.rows.length) break;
      after = rows.rows[rows.rows.length - 1].id;
      for (const r of rows.rows) {
      if (!needsReencrypt(r.v)) continue;
      try {
        const plain = decrypt(r.v);
        if (plain === null) continue;
        // Only if unchanged meanwhile, so a value written by the running app is never overwritten with an old one.
        await pool.query(`UPDATE "${table}" SET "${column}"=$2 WHERE id=$1 AND "${column}"=$3`, [r.id, encrypt(plain), r.v]);
        done++;
      } catch {
        total.bad++;
      }
      }
    }
    if (done) console.log(`${table}.${column}: ${done} re-encrypted`);
    total.done += done;
  }
  const keys = (await pool.query<{ key: string }>("SELECT key FROM settings")).rows.map((r) => r.key);
  for (const key of keys) {
    // Only if the setting is still what was read: the running app may refresh a platform's tokens in the meantime,
    // and writing back the older copy would undo that (and disconnect platforms that rotate their refresh token).
    // If it changed, read it again and retry (a few times).
    for (let attempt = 0; attempt < 5; attempt++) {
      const cur = (await pool.query<{ value: unknown }>("SELECT value FROM settings WHERE key=$1", [key])).rows[0];
      if (!cur) break;
      const counts = { done: 0, bad: 0 };
      const next = walk(cur.value, counts);
      if (!counts.done) {
        total.bad += counts.bad;
        break;
      }
      const upd = await pool.query("UPDATE settings SET value=$2 WHERE key=$1 AND value = $3::jsonb", [key, JSON.stringify(next), JSON.stringify(cur.value)]);
      if (upd.rowCount) {
        console.log(`settings ${key}: ${counts.done} re-encrypted`);
        total.done += counts.done;
        total.bad += counts.bad;
        break;
      }
    }
  }
  console.log(`\nDone: ${total.done} values re-encrypted with the current key.${total.bad ? ` ${total.bad} couldn't be read with any configured key and were left as they were.` : " Nothing is left on an old key: you can remove DATA_ENCRYPTION_KEY_OLD."}`);
  return total;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  rotateKey()
    .catch((err) => {
      console.error("Key rotation failed:", (err as Error).message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
