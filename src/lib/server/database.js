import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { applyMikeMarkHandicap, calculateMikeMark, calculateSkillRatingsFromEvents } from './trueskill.js';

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
		membership_id AS redtoothId, player_name AS name, points, position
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
		events.get(key).placements.push({ redtoothId: Number(row.redtoothId), name: String(row.name), points: Number(row.points), position: Number(row.position) });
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
	const mikeMarkEvents = venueId ? getNetworkRatingEvents().filter((event) => event.venueId === String(venueId)) : getNetworkRatingEvents();
	const mikeMarks = calculateMikeMark(mikeMarkEvents);
	const term = String(query).trim().toLocaleLowerCase();
	const allStandings = rows.map((row) => {
		const rating = JSON.parse(String(row.rating_json));
		return {
			redtoothId: Number(row.membership_id),
			name: String(row.name || rating.name || 'Player'),
			rating: Number.isFinite(Number(rating.rating)) ? Number(rating.rating) : Math.max(0, Number(rating.mu) - 2 * Number(rating.sigma)),
			mikeMark: mikeMarks.has(Number(row.membership_id)) ? mikeMarks.get(Number(row.membership_id)) : null,
			mu: Number(rating.mu) || 0,
			sigma: Number(rating.sigma) || 0,
			games: Number(rating.games) || 0,
			provisional: Boolean(rating.provisional) || Number(rating.games) < 5,
			recentSkill: rating.recentSkill != null && Number.isFinite(Number(rating.recentSkill)) ? Number(rating.recentSkill) : null,
			recentSkillEvents: Number(rating.recentSkillEvents) || 0
		};
	});
	const handicappedStandings = applyMikeMarkHandicap(allStandings);
	handicappedStandings.sort((a, b) => {
		// Keep established players above provisional ratings, regardless of score.
		if (a.provisional !== b.provisional) return a.provisional ? 1 : -1;
		if (a.mikeMark == null && b.mikeMark != null) return 1;
		if (b.mikeMark == null && a.mikeMark != null) return -1;
		return (b.mikeMark ?? 0) - (a.mikeMark ?? 0) || a.name.localeCompare(b.name);
	});
	let rankedPosition = 0;
	for (const item of handicappedStandings) {
		// The visible leaderboard is ranked by MMark; players without a
		// calculable recent score remain at the bottom without a numeric rank.
		item.position = item.mikeMark == null ? null : ++rankedPosition;
	}
	const standings = handicappedStandings.filter((item) => !term || item.name.toLocaleLowerCase().includes(term) || String(item.redtoothId).includes(term));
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

/** Return a player's imported graph points and the field allocation behind each weekly result. */
export function getNetworkPlayerHistory(membershipId) {
	const id = Number(membershipId);
	if (!Number.isSafeInteger(id) || id <= 0) return null;
	const player = database.prepare('SELECT membership_id AS redtoothId, name FROM network_players WHERE membership_id = ?').get(id);
	if (!player) return null;
	const finishes = database.prepare(`
		SELECT f.venue_id AS venueId, COALESCE(v.venue_name, f.venue_id) AS venueName,
			f.year_id AS yearId, f.season, f.week_number AS weekNumber,
			f.points, f.position, f.updated_at AS updatedAt
		FROM network_finishes f LEFT JOIN network_venues v ON v.venue_id = f.venue_id
		WHERE f.membership_id = ?
		ORDER BY f.year_id DESC, f.season DESC, f.week_number DESC, f.venue_id
	`).all(id);
	const graphs = database.prepare(`
		SELECT g.venue_id AS venueId, COALESCE(v.venue_name, g.venue_id) AS venueName,
			g.year_id AS yearId, g.season, g.graph_json AS graphJson, g.updated_at AS updatedAt
		FROM network_player_graphs g LEFT JOIN network_venues v ON v.venue_id = g.venue_id
		WHERE g.membership_id = ?
		ORDER BY g.year_id DESC, g.season DESC, g.venue_id
	`).all(id).map((row) => {
		let weeks = [];
		try { weeks = JSON.parse(String(row.graphJson)); } catch {}
		return { venueId: String(row.venueId), venueName: String(row.venueName), yearId: Number(row.yearId),
			season: Number(row.season), weeks, updatedAt: Number(row.updatedAt) };
	});
	const seasons = new Map();
	for (const row of [...graphs.map((item) => ({ ...item, source: 'graph' })), ...finishes.map((item) => ({ ...item, source: 'finish' }))]) {
		const key = `${row.venueId}:${row.yearId}:${row.season}`;
		if (!seasons.has(key)) seasons.set(key, { venueId: row.venueId, venueName: row.venueName,
			yearId: row.yearId, season: row.season, graphWeeks: [], finishes: [], lastUpdatedAt: 0 });
		const item = seasons.get(key);
		item.lastUpdatedAt = Math.max(item.lastUpdatedAt, Number(row.updatedAt) || 0);
		if (row.source === 'graph') item.graphWeeks = row.weeks;
		else item.finishes.push({ weekNumber: Number(row.weekNumber), points: Number(row.points), position: Number(row.position) });
	}
	const graphFields = new Map();
	for (const season of seasons.values()) {
		const rows = database.prepare(`
			SELECT g.membership_id AS membershipId, p.name, g.graph_json AS graphJson
			FROM network_player_graphs g LEFT JOIN network_players p ON p.membership_id = g.membership_id
			WHERE g.venue_id = ? AND g.year_id = ? AND g.season = ?
		`).all(season.venueId, season.yearId, season.season);
		const fields = new Map();
		for (const row of rows) {
			let weeks = [];
			try { weeks = JSON.parse(String(row.graphJson)); } catch {}
			for (const week of weeks) {
				if (!fields.has(Number(week.weekNumber))) fields.set(Number(week.weekNumber), []);
				fields.get(Number(week.weekNumber)).push({ redtoothId: Number(row.membershipId),
					name: String(row.name || `Player ${row.membershipId}`), points: Number(week.points) || 0 });
			}
		}
		graphFields.set(`${season.venueId}:${season.yearId}:${season.season}`, fields);
	}
	const detailedSeasons = [...seasons.values()].map((season) => {
		const fields = graphFields.get(`${season.venueId}:${season.yearId}:${season.season}`);
		const finishByWeek = new Map(season.finishes.map((finish) => [finish.weekNumber, finish]));
		const pointWeeks = season.graphWeeks.filter((week) => Number(week.points) > 0).map((week) => {
			const field = [...(fields.get(Number(week.weekNumber)) || [])].filter((entry) => entry.points > 0)
				.sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
			let rank = 0, previousPoints = null;
			const allocation = field.map((entry, index) => {
				if (entry.points !== previousPoints) rank = index + 1;
				previousPoints = entry.points;
				return { ...entry, position: rank };
			});
			const imported = finishByWeek.get(Number(week.weekNumber));
			return { weekNumber: Number(week.weekNumber), points: Number(week.points),
				position: imported?.position ?? (allocation.find((entry) => entry.redtoothId === id)?.position ?? null),
				importedPosition: imported?.position ?? null, fieldSize: field.length, allocation };
		}).sort((a, b) => b.points - a.points || a.weekNumber - b.weekNumber);
		return { ...season, pointWeeks, finishes: season.finishes.sort((a, b) => a.weekNumber - b.weekNumber),
			graphWeeks: season.graphWeeks.sort((a, b) => a.weekNumber - b.weekNumber) };
	}).sort((a, b) => b.yearId - a.yearId || b.season - a.season || a.venueName.localeCompare(b.venueName));
	return { player: { redtoothId: Number(player.redtoothId), name: String(player.name) },
		summary: { finishRecords: finishes.length, graphSeasons: graphs.length,
			venues: new Set([...graphs, ...finishes].map((item) => item.venueId)).size },
		seasons: detailedSeasons };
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
