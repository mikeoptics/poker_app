import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { calculateSkillRatingsFromEvents } from './trueskill.js';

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


const networkSetState = database.prepare(`INSERT INTO network_scan_state (state_key, state_value, updated_at)
	VALUES (?, ?, ?) ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value, updated_at=excluded.updated_at`);
export function getNetworkScanState(key, fallback = null) {
	const row = database.prepare('SELECT state_value FROM network_scan_state WHERE state_key = ?').get(String(key));
	return row ? String(row.state_value) : fallback;
}
export function setNetworkScanState(key, value) {
	networkSetState.run(String(key), String(value), Date.now());
}
export function seedNetworkVenues(venues) {
	const insert = database.prepare(`INSERT INTO network_venues (venue_id, venue_name, active)
		VALUES (?, ?, 1) ON CONFLICT(venue_id) DO UPDATE SET venue_name=excluded.venue_name, active=1`);
	database.exec('BEGIN IMMEDIATE');
	try {
		for (const venue of venues) insert.run(String(venue.id).padStart(4, '0'), String(venue.name || 'Redtooth venue'));
		database.exec('COMMIT');
	} catch (error) { database.exec('ROLLBACK'); throw error; }
	return Number(database.prepare('SELECT COUNT(*) AS count FROM network_venues WHERE active=1').get().count);
}
export function getNetworkVenueCount() {
	return Number(database.prepare('SELECT COUNT(*) AS count FROM network_venues WHERE active=1').get().count);
}
export function listNetworkVenues(limit = 100, offset = 0) {
	return database.prepare(`SELECT venue_id AS venueId, venue_name AS venueName, last_scanned_at AS lastScannedAt, last_error AS lastError
		FROM network_venues WHERE active=1 ORDER BY venue_name COLLATE NOCASE, venue_id LIMIT ? OFFSET ?`).all(limit, offset)
		.map((row) => ({ venueId: String(row.venueId), venueName: String(row.venueName),
			lastScannedAt: row.lastScannedAt == null ? null : Number(row.lastScannedAt), lastError: row.lastError || '' }));
}
export function updateNetworkVenue(venueId, error = null) {
	database.prepare('UPDATE network_venues SET last_scanned_at=?, last_error=? WHERE venue_id=?')
		.run(Date.now(), error ? String(error).slice(0, 500) : null, String(venueId));
}
export function saveNetworkRoster(venueId, players) {
	const now = Date.now();
	const playerUpsert = database.prepare(`INSERT INTO network_players (membership_id, name, last_seen_at) VALUES (?, ?, ?)
		ON CONFLICT(membership_id) DO UPDATE SET name=excluded.name, last_seen_at=excluded.last_seen_at`);
	const membershipUpsert = database.prepare(`INSERT INTO network_memberships (venue_id, membership_id, first_seen_at, last_seen_at)
		VALUES (?, ?, ?, ?) ON CONFLICT(venue_id, membership_id) DO UPDATE SET last_seen_at=excluded.last_seen_at`);
	database.exec('BEGIN IMMEDIATE');
	try {
		for (const player of players) {
			const id = Number(player.redtoothId);
			if (!Number.isSafeInteger(id) || id <= 0) continue;
			playerUpsert.run(id, String(player.name || `Player ${id}`), now);
			membershipUpsert.run(String(venueId), id, now, now);
		}
		database.exec('COMMIT');
	} catch (error) { database.exec('ROLLBACK'); throw error; }
}
export function saveNetworkGraph(venueId, membershipId, yearId, season, weeks) {
	database.prepare(`INSERT INTO network_player_graphs (venue_id, membership_id, year_id, season, graph_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(venue_id, membership_id, year_id, season)
		DO UPDATE SET graph_json=excluded.graph_json, updated_at=excluded.updated_at`)
		.run(String(venueId), Number(membershipId), Number(yearId), Number(season), JSON.stringify(weeks), Date.now());
}
export function saveNetworkFinishes(venueId, yearId, season, weekNumber, placements) {
	const stmt = database.prepare(`INSERT INTO network_finishes
		(venue_id, year_id, season, week_number, membership_id, player_name, points, position, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(venue_id, year_id, season, week_number, membership_id)
		DO UPDATE SET player_name=excluded.player_name, points=excluded.points, position=excluded.position, updated_at=excluded.updated_at`);
	const now = Date.now();
	database.exec('BEGIN IMMEDIATE');
	try {
		for (const item of placements) stmt.run(String(venueId), Number(yearId), Number(season), Number(weekNumber),
			Number(item.redtoothId), String(item.name || 'Player'), Number(item.points), Number(item.position), now);
		database.exec('COMMIT');
	} catch (error) { database.exec('ROLLBACK'); throw error; }
}
export function getNetworkRatingEvents() {
	const rows = database.prepare(`SELECT venue_id AS venueId, year_id AS yearId, season, week_number AS weekNumber,
		membership_id AS redtoothId, player_name AS name, position
		FROM network_finishes ORDER BY year_id, season, week_number, venue_id, position`).all();
	const events = new Map();
	for (const row of rows) {
		const key = `${row.venueId}-${row.yearId}-${row.season}-${row.weekNumber}`;
		if (!events.has(key)) {
			// Redtooth seasons are 13 weeks (91 days). Season 20/4 began
			// on 19 October 2026; derive historical dates from that anchor so
			// every rating rebuild replays exactly the same timeline.
			const DAY = 86400000;
			const anchor = Date.UTC(2026, 9, 19);
			const cycle = (Number(row.yearId) - 20) * 4 + (Number(row.season) - 1);
			const seasonStart = anchor + (cycle - 3) * 91 * DAY;
			const completedAt = seasonStart + (Number(row.weekNumber) - 1) * 7 * DAY + 3 * DAY;
			events.set(key, { eventId: key, venueId: String(row.venueId), yearId: Number(row.yearId),
				season: Number(row.season), weekNumber: Number(row.weekNumber), completedAt, placements: [] });
		}
		events.get(key).placements.push({ redtoothId: Number(row.redtoothId), name: String(row.name), position: Number(row.position) });
	}
	return [...events.values()];
}
export function saveNetworkRatings(ratings) {
	const stmt = database.prepare(`INSERT INTO network_ratings (membership_id, name, rating_json, calculated_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(membership_id) DO UPDATE SET name=excluded.name, rating_json=excluded.rating_json, calculated_at=excluded.calculated_at`);
	const now = Date.now();
	database.exec('BEGIN IMMEDIATE');
	try {
		for (const rating of ratings) stmt.run(Number(rating.redtoothId), String(rating.name || 'Player'), JSON.stringify(rating), now);
		database.exec('COMMIT');
	} catch (error) { database.exec('ROLLBACK'); throw error; }
}
export function readNetworkRating(membershipId) {
	const row = database.prepare('SELECT rating_json FROM network_ratings WHERE membership_id=?').get(Number(membershipId));
	return row ? JSON.parse(String(row.rating_json)) : null;
}

/** Return the global TrueSkill leaderboard, ordered by conservative skill score. */
export function listNetworkRatings({ query = '', limit = 100, venueId = '' } = {}) {
	let rows;
	if (venueId) {
		const venueEvents = getNetworkRatingEvents().filter((event) => event.venueId === String(venueId));
		const calculated = calculateSkillRatingsFromEvents(venueEvents);
		rows = calculated.standings.map((rating) => ({
			membership_id: rating.redtoothId, name: rating.name, rating_json: JSON.stringify(rating)
		}));
	} else {
		rows = database.prepare('SELECT membership_id, name, rating_json FROM network_ratings').all();
	}
	const term = String(query).trim().toLocaleLowerCase();
	const allStandings = rows.map((row) => {
		const rating = JSON.parse(String(row.rating_json));
		return {
			redtoothId: Number(row.membership_id),
			name: String(row.name || rating.name || 'Player'),
			rating: Math.max(0, Number(rating.mu) - 3 * Number(rating.sigma)),
			mu: Number(rating.mu) || 0,
			sigma: Number(rating.sigma) || 0,
			games: Number(rating.games) || 0,
			provisional: Boolean(rating.provisional) || Number(rating.games) < 5
		};
	}).sort((a, b) => Number(a.provisional) - Number(b.provisional) || b.rating - a.rating || b.mu - a.mu || a.name.localeCompare(b.name));
	let establishedPosition = 0;
	for (const item of allStandings) {
		// Players with fewer than five recorded tournaments are visible for
		// transparency, but do not occupy a competitive leaderboard position.
		item.position = item.provisional ? null : ++establishedPosition;
	}
	const standings = allStandings.filter((item) => !term || item.name.toLocaleLowerCase().includes(term) || String(item.redtoothId).includes(term));
	const total = standings.length;
	return { total, standings: standings.slice(0, Math.max(1, Math.min(500, Number(limit) || 100))) };
}

export function createNetworkScanRun(phase, venueTotal) {
	const result = database.prepare(`INSERT INTO network_scan_runs (started_at, status, phase, venues_total)
		VALUES (?, 'running', ?, ?)`).run(Date.now(), String(phase), Number(venueTotal));
	return Number(result.lastInsertRowid);
}
export function updateNetworkScanRun(id, values = {}) {
	const fields = ['status','phase','venues_total','venues_scanned','players_seen','graphs_updated','error_count','last_error','finished_at'];
	const sets = [], params = [];
	for (const field of fields) if (Object.hasOwn(values, field)) { sets.push(field + '=?'); params.push(values[field]); }
	if (!sets.length) return;
	params.push(Number(id));
	database.prepare('UPDATE network_scan_runs SET ' + sets.join(', ') + ' WHERE id=?').run(...params);
}
export function getLatestNetworkScanRun() {
	const row = database.prepare('SELECT * FROM network_scan_runs ORDER BY id DESC LIMIT 1').get();
	return row ? { id: Number(row.id), startedAt: Number(row.started_at), finishedAt: row.finished_at ? Number(row.finished_at) : null,
		status: String(row.status), phase: String(row.phase), venuesTotal: Number(row.venues_total), venuesScanned: Number(row.venues_scanned),
		playersSeen: Number(row.players_seen), graphsUpdated: Number(row.graphs_updated), errorCount: Number(row.error_count), lastError: row.last_error || '' } : null;
}
export function getNetworkPlayerCount() {
	return Number(database.prepare('SELECT COUNT(*) AS count FROM network_players').get().count);
}

export function getNetworkMembershipVenueCount(membershipId) {
	return Number(database.prepare('SELECT COUNT(*) AS count FROM network_memberships WHERE membership_id=?').get(Number(membershipId)).count);
}

export function replaceNetworkVenueSeasonFinishes(venueId, yearId, season, weeks) {
	const insert = database.prepare(`INSERT INTO network_finishes
		(venue_id, year_id, season, week_number, membership_id, player_name, points, position, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
	const now = Date.now();
	database.exec('BEGIN IMMEDIATE');
	try {
		database.prepare('DELETE FROM network_finishes WHERE venue_id=? AND year_id=? AND season=?')
			.run(String(venueId), Number(yearId), Number(season));
		for (const week of weeks) {
			for (const player of week.placements) {
				insert.run(String(venueId), Number(yearId), Number(season), Number(week.weekNumber),
					Number(player.redtoothId), String(player.name || 'Player'), Number(player.points), Number(player.position), now);
			}
		}
		database.exec('COMMIT');
	} catch (error) { database.exec('ROLLBACK'); throw error; }
}
