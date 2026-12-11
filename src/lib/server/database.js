import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DATA_ROOT = path.join(PROJECT_ROOT, '.data');
const LEGACY_DIR = path.join(DATA_ROOT, 'venues');
const DATABASE_PATH = path.join(DATA_ROOT, 'poker.sqlite');

fs.mkdirSync(DATA_ROOT, { recursive: true });

const database = new DatabaseSync(DATABASE_PATH);
database.exec(`
	PRAGMA journal_mode = WAL;
	PRAGMA synchronous = FULL;
	PRAGMA foreign_keys = ON;
	PRAGMA busy_timeout = 5000;
	CREATE TABLE IF NOT EXISTS venues (
		venue_id TEXT PRIMARY KEY,
		state_json TEXT NOT NULL,
		updated_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS td_sessions (
		session_hash TEXT PRIMARY KEY,
		venue_id TEXT NOT NULL,
		venue_name TEXT NOT NULL,
		redtooth_cookie TEXT NOT NULL,
		expires_at INTEGER NOT NULL,
		created_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS idx_td_sessions_expiry ON td_sessions(expires_at);
	CREATE TABLE IF NOT EXISTS schema_migrations (
		migration TEXT PRIMARY KEY,
		applied_at INTEGER NOT NULL
	);
`);

const getVenue = database.prepare('SELECT state_json FROM venues WHERE venue_id = ?');
const insertVenue = database.prepare(
	'INSERT OR IGNORE INTO venues (venue_id, state_json, updated_at) VALUES (?, ?, ?)'
);
const upsertVenue = database.prepare(
	'INSERT INTO venues (venue_id, state_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(venue_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at'
);

/**
 * Import legacy JSON files once. Existing SQLite rows always win, so a stale
 * JSON backup can never overwrite newer live tournament data.
 */
function migrateLegacyVenues() {
	const migration = 'import-legacy-venue-json-v1';
	database.exec('BEGIN IMMEDIATE');
	try {
		// Recheck after acquiring the write lock so two server starts cannot
		// race to apply the same one-time migration.
		if (!database.prepare('SELECT 1 FROM schema_migrations WHERE migration = ?').get(migration)) {
			let hasInvalidLegacyFiles = false;
			if (fs.existsSync(LEGACY_DIR)) {
				for (const name of fs.readdirSync(LEGACY_DIR)) {
					const match = /^(\d{1,12})\.json$/.exec(name);
					if (!match) continue;
					let state;
					try {
						state = JSON.parse(fs.readFileSync(path.join(LEGACY_DIR, name), 'utf8'));
					} catch (error) {
						console.error(`Unable to read legacy venue file ${name}; migration will retry on next startup:`, error);
						hasInvalidLegacyFiles = true;
						continue;
					}
					if (!state || typeof state !== 'object' || Array.isArray(state)) {
						console.error(`Invalid legacy venue file ${name}; migration will retry on next startup.`);
						hasInvalidLegacyFiles = true;
						continue;
					}
					insertVenue.run(match[1], JSON.stringify(state), Number(state.updatedAt) || Date.now());
				}
			}
			// Keep the migration pending if any legacy file was unreadable. Valid
			// rows are safe to re-process because INSERT OR IGNORE never overwrites
			// an existing SQLite record; fixing the bad file then retrying startup
			// will import it without losing the rows already migrated.
			if (!hasInvalidLegacyFiles) {
				database.prepare('INSERT INTO schema_migrations (migration, applied_at) VALUES (?, ?)').run(migration, Date.now());
			}
		}
		database.exec('COMMIT');
	} catch (error) {
		database.exec('ROLLBACK');
		throw error;
	}
}

migrateLegacyVenues();

/** @param {string | number} id */
export function readVenue(id) {
	const key = String(id);
	const row = getVenue.get(key);
	if (!row) return null;
	return JSON.parse(String(row.state_json));
}

/** @param {string | number} id @param {any} state */
export function writeVenue(id, state) {
	const key = String(id);
	const updatedAt = Number(state?.updatedAt) || Date.now();
	upsertVenue.run(key, JSON.stringify(state), updatedAt);
}

/** @returns {string[]} */
export function listVenueIds() {
	return database.prepare('SELECT venue_id FROM venues ORDER BY venue_id').all().map((row) => String(row.venue_id));
}

/** Remove expired TD sessions and persist a new opaque session identifier. */
export function createTdSession(sessionHash, session) {
	const now = Date.now();
	database.prepare('DELETE FROM td_sessions WHERE expires_at <= ?').run(now);
	database.prepare(`
		INSERT INTO td_sessions (session_hash, venue_id, venue_name, redtooth_cookie, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(session_hash) DO UPDATE SET venue_id=excluded.venue_id, venue_name=excluded.venue_name,
		redtooth_cookie=excluded.redtooth_cookie, expires_at=excluded.expires_at
	`).run(sessionHash, String(session.venueId), String(session.venueName ?? ''), String(session.cookie), now + Number(session.maxAgeMs), now);
}

/** Resolve an opaque browser session ID to its server-side Redtooth session. */
export function readTdSession(sessionHash) {
	const now = Date.now();
	const row = database.prepare('SELECT venue_id, venue_name, redtooth_cookie, expires_at FROM td_sessions WHERE session_hash = ? AND expires_at > ?').get(sessionHash, now);
	if (!row) return null;
	return { venueId: String(row.venue_id), venueName: String(row.venue_name), cookie: String(row.redtooth_cookie), exp: Number(row.expires_at) };
}

/** Revoke a TD session immediately. */
export function deleteTdSession(sessionHash) {
	database.prepare('DELETE FROM td_sessions WHERE session_hash = ?').run(sessionHash);
}
