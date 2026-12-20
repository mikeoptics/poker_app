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


// Redtooth-wide network data is kept separately from venue-local tournament state.
database.exec(`
	CREATE TABLE IF NOT EXISTS network_venues (
		venue_id TEXT PRIMARY KEY,
		venue_name TEXT NOT NULL,
		last_scanned_at INTEGER,
		last_error TEXT,
		active INTEGER NOT NULL DEFAULT 1
	);
	CREATE TABLE IF NOT EXISTS network_players (
		membership_id INTEGER PRIMARY KEY,
		name TEXT NOT NULL,
		last_seen_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS network_memberships (
		venue_id TEXT NOT NULL,
		membership_id INTEGER NOT NULL,
		first_seen_at INTEGER NOT NULL,
		last_seen_at INTEGER NOT NULL,
		PRIMARY KEY (venue_id, membership_id),
		FOREIGN KEY (venue_id) REFERENCES network_venues(venue_id),
		FOREIGN KEY (membership_id) REFERENCES network_players(membership_id)
	);
	CREATE INDEX IF NOT EXISTS idx_network_memberships_player ON network_memberships(membership_id);
	CREATE TABLE IF NOT EXISTS network_player_graphs (
		venue_id TEXT NOT NULL,
		membership_id INTEGER NOT NULL,
		year_id INTEGER NOT NULL,
		season INTEGER NOT NULL,
		graph_json TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (venue_id, membership_id, year_id, season)
	);
	CREATE TABLE IF NOT EXISTS network_finishes (
		venue_id TEXT NOT NULL,
		year_id INTEGER NOT NULL,
		season INTEGER NOT NULL,
		week_number INTEGER NOT NULL,
		membership_id INTEGER NOT NULL,
		player_name TEXT NOT NULL,
		points INTEGER NOT NULL,
		position INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (venue_id, year_id, season, week_number, membership_id)
	);
	CREATE INDEX IF NOT EXISTS idx_network_finishes_player ON network_finishes(membership_id, year_id, season, week_number);
	CREATE TABLE IF NOT EXISTS network_scan_runs (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		started_at INTEGER NOT NULL,
		finished_at INTEGER,
		status TEXT NOT NULL,
		phase TEXT NOT NULL,
		venues_total INTEGER NOT NULL DEFAULT 0,
		venues_scanned INTEGER NOT NULL DEFAULT 0,
		players_seen INTEGER NOT NULL DEFAULT 0,
		graphs_updated INTEGER NOT NULL DEFAULT 0,
		error_count INTEGER NOT NULL DEFAULT 0,
		last_error TEXT
	);
	CREATE TABLE IF NOT EXISTS network_scan_state (
		state_key TEXT PRIMARY KEY,
		state_value TEXT NOT NULL,
		updated_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS network_ratings (
		membership_id INTEGER PRIMARY KEY,
		name TEXT NOT NULL,
		rating_json TEXT NOT NULL,
		calculated_at INTEGER NOT NULL
	);
`);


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
