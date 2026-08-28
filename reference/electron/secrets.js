"use strict";
/* API key storage, main process only.
 *
 * Encrypted at rest with Electron safeStorage, which is backed by DPAPI on
 * Windows and the Keychain on macOS — so the key is not readable by copying
 * research.db off the machine. Falls back to an environment variable when no
 * key has been stored.
 *
 * The key never crosses the IPC bridge. The renderer can ask whether one is
 * configured and can set or clear it; it can never read it back.
 */

const KEY_PREFIX = "apikey.";

function makeSecrets({ db, safeStorage }){
  const readRow = (k) =>
    db.prepare(`SELECT value, encrypted FROM setting WHERE key = ?`).get(k);

  return {
    /* Returns null rather than throwing: "no key" is an expected state that
       the caller reports as a configuration prompt, not a crash. */
    async get(providerId){
      const row = readRow(KEY_PREFIX + providerId);
      if (row?.value){
        if (!row.encrypted) return row.value;
        try {
          return safeStorage.decryptString(Buffer.from(row.value, "base64"));
        } catch {
          return null;   // OS keychain changed or profile moved — treat as unset
        }
      }
      const env = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" }[providerId];
      return (env && process.env[env]) || null;
    },

    set(providerId, apiKey){
      const k = KEY_PREFIX + providerId;
      if (!apiKey){
        db.prepare(`DELETE FROM setting WHERE key = ?`).run(k);
        return { configured: false, encrypted: false };
      }
      const canEncrypt = safeStorage?.isEncryptionAvailable?.() ?? false;
      const value = canEncrypt
        ? safeStorage.encryptString(apiKey).toString("base64")
        : apiKey;
      db.prepare(
        `INSERT INTO setting (key, value, encrypted, updated_at) VALUES (?,?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,
           encrypted=excluded.encrypted, updated_at=excluded.updated_at`
      ).run(k, value, canEncrypt ? 1 : 0, Date.now());
      return { configured: true, encrypted: canEncrypt };
    },

    /* Everything the renderer is allowed to know about a key. */
    async status(providerId){
      const row = readRow(KEY_PREFIX + providerId);
      const env = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" }[providerId];
      return {
        provider: providerId,
        configured: Boolean(await this.get(providerId)),
        storedInApp: Boolean(row?.value),
        encryptedAtRest: Boolean(row?.encrypted),
        fromEnvironment: !row?.value && Boolean(env && process.env[env])
      };
    }
  };
}

module.exports = { makeSecrets };
