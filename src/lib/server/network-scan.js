import {
	createNetworkScanRun, getLatestNetworkScanRun, getNetworkPlayerCount, getNetworkScanState,
	getNetworkVenueCount, getNetworkRatingEvents, listNetworkVenues, readNetworkRating,
	replaceNetworkVenueSeasonFinishes, saveNetworkFinishes, saveNetworkGraph, saveNetworkRatings, saveNetworkRoster,
	seedNetworkVenues, setNetworkScanState, updateNetworkScanRun, updateNetworkVenue
} from './database.js';
import { calculateSkillRatingsFromEvents, rankTopEightByPoints } from './trueskill.js';

const BASE = 'https://www.redtoothpoker.com';
const DIRECTORY_SIZE = 10000;
const DIRECTORY_CONCURRENCY = 8;
const VENUE_BATCH_SIZE = 6;
const GRAPH_CONCURRENCY = 3;
const REQUEST_TIMEOUT = 15000;
const DAY = 86400000;

function getSeason(now = new Date(), offset = 0) {
	const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
	const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
	const today = Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day));
	const anchor = Date.UTC(2026, 9, 19);
	const cycle = 3 + Math.floor((today - anchor) / (91 * DAY)) + offset;
	return { season: ((cycle % 4) + 4) % 4 + 1, yearId: 20 + Math.floor(cycle / 4) };
}

function parseLeagueRows(html) {
	const players = [];
	for (const row of html.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi)) {
		const cells = [...row[2].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => stripHtml(cell[1]));
		if (cells.length < 4) continue;
		const games = Number.parseInt(cells[2], 10), points = Number.parseInt(cells[3], 10);
		const idMatch = (row[1] + ' ' + row[2]).match(/getGraph\s*\(\s*this\s*,\s*(\d+)/i);
		const redtoothId = idMatch ? Number(idMatch[1]) : null;
		if (!redtoothId || !Number.isSafeInteger(redtoothId) || !Number.isFinite(games) || !Number.isFinite(points)) continue;
		players.push({ redtoothId, name: cells[1] || `Player ${redtoothId}`, games, points });
	}
	return players;
}

function stripHtml(value) {
	return String(value ?? '').replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]*>/g, ' ')
		.replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/&#39;/gi, "'")
		.replace(/&quot;/gi, '"').replace(/\s+/g, ' ').trim();
}

async function request(url, body = null) {
	let lastError;
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
		const response = await fetch(url, {
		method: body ? 'POST' : 'GET',
		headers: { 'User-Agent': 'Mozilla/5.0 (compatible; STACKS/1.0)', ...(body ? {
			'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
			'X-Requested-With': 'XMLHttpRequest'
		} : {}) },
		...(body ? { body: new URLSearchParams(body) } : {}),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT)
	});
		if (!response.ok) {
			if ((response.status === 429 || response.status >= 500) && attempt < 2) {
				const retryAfter = Number(response.headers.get('retry-after'));
				await new Promise((resolve) => setTimeout(resolve, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * (attempt + 1)));
				continue;
			}
			throw Object.assign(new Error(`Redtooth HTTP ${response.status}`), { retryable: false });
		}
		return response;
		} catch (error) {
			lastError = error;
			if (error?.retryable === false || attempt >= 2) break;
			await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
		}
	}
	throw lastError instanceof Error ? lastError : new Error('Redtooth request failed.');
}

async function discoverVenue(id) {
	const html = await (await request(`${BASE}/league/${String(id).padStart(4, '0')}`)).text();
	const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
	const headings = [...html.matchAll(/<(?:h1|h2|h3)\b[^>]*>([\s\S]*?)<\/(?:h1|h2|h3)>/gi)].map((match) => stripHtml(match[1]));
	const titleText = stripHtml(title);
	const headingText = headings.find((value) => value && !/^player stats$/i.test(value)) ?? '';
	if (!/\s-\sRedtooth Poker$/i.test(titleText) || !headingText || /^player stats$/i.test(headingText)) return null;
	const name = titleText.replace(/\s-\sRedtooth Poker$/i, '').trim();
	if (!name || /^\(\)$/i.test(name)) return null;
	return { id: String(id).padStart(4, '0'), name };
}

async function fetchSeasonTable(venueId, season) {
	const html = await (await request(`${BASE}/league/GetVenueLeagueTable`, {
		venueid: String(Number(venueId)), season: String(season.season), yearid: String(season.yearId)
	})).text();
	return parseLeagueRows(html);
}

async function fetchGraph(membershipId, season) {
	const raw = (await (await request(`${BASE}/league/GetPlayerGraphData`, {
		punterid: String(membershipId), season: String(season.season), yearid: String(season.yearId)
	})).text()).trim();
	if (!raw || !/\d+\s*,\s*\d+/.test(raw)) return [];
	return raw.split('||').map((part) => {
		const [weekNumber, points] = part.split(',').map((value) => Number(value.trim()));
		return { weekNumber, points };
	}).filter((item) => Number.isInteger(item.weekNumber) && item.weekNumber > 0 && Number.isFinite(item.points) && item.points >= 0)
		.sort((a, b) => a.weekNumber - b.weekNumber);
}

async function fetchGraphCached(membershipId, season) {
	const key = `${membershipId}:${season.yearId}:${season.season}`;
	if (!graphFetchCache.has(key)) {
		const pending = fetchGraph(membershipId, season).catch((error) => {
			graphFetchCache.delete(key);
			throw error;
		});
		graphFetchCache.set(key, pending);
	}
	return graphFetchCache.get(key);
}

async function mapLimit(items, limit, worker) {
	const results = new Array(items.length);
	let cursor = 0;
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (cursor < items.length) {
			const index = cursor++;
			try { results[index] = await worker(items[index], index); }
			catch (error) { results[index] = { error: error instanceof Error ? error.message : String(error) }; }
		}
	}));
	return results;
}

const graphFetchCache = new Map();
let activePromise = null;
let schedulerStarted = false;
let scheduledTimer = null;

async function runDirectoryDiscovery(runId) {
	let cursor = Number(getNetworkScanState('directory_cursor', '0'));
	let discovered = 0, errors = 0;
	while (cursor < DIRECTORY_SIZE) {
		const ids = Array.from({ length: Math.min(DIRECTORY_CONCURRENCY, DIRECTORY_SIZE - cursor) }, (_, index) => cursor + index);
		const results = await mapLimit(ids, DIRECTORY_CONCURRENCY, (id) => discoverVenue(id));
		const valid = results.filter((item) => item && !item.error);
		if (valid.length) discovered += seedNetworkVenues(valid);
		for (const result of results) if (result?.error) errors++;
		cursor += ids.length;
		setNetworkScanState('directory_cursor', cursor);
		updateNetworkScanRun(runId, { phase: 'directory', venues_total: DIRECTORY_SIZE, venues_scanned: cursor, players_seen: getNetworkPlayerCount(), error_count: errors });
	}
	setNetworkScanState('directory_cursor', '0');
	setNetworkScanState('directory_completed_at', Date.now());
	return { discovered: getNetworkVenueCount(), errors };
}

async function scanVenue(venue, season, runId) {
	const players = await fetchSeasonTable(venue.venueId, season);
	saveNetworkRoster(venue.venueId, players);
	const graphResults = await mapLimit(players, GRAPH_CONCURRENCY, async (player) => {
		const weeks = await fetchGraphCached(player.redtoothId, season);
		saveNetworkGraph(venue.venueId, player.redtoothId, season.yearId, season.season, weeks);
		return { ...player, weeks };
	});
	const successful = graphResults.filter((item) => item && !item.error);
	const weekNumbers = new Set(successful.flatMap((player) => player.weeks.filter((week) => week.points > 0).map((week) => week.weekNumber)));
	const weeklyFinishes = [];
	for (const weekNumber of weekNumbers) {
		const placements = rankTopEightByPoints(successful.map((player) => ({
			redtoothId: player.redtoothId, name: player.name,
			points: Number(player.weeks.find((week) => week.weekNumber === weekNumber)?.points ?? 0)
		})));
		if (placements.length > 1) weeklyFinishes.push({ weekNumber, placements });
	}
	// Only replace the season snapshot when every roster graph was retrieved.
	// A partial Redtooth outage must not erase previously collected finishes.
	if (successful.length === players.length) {
		replaceNetworkVenueSeasonFinishes(venue.venueId, season.yearId, season.season, weeklyFinishes);
	} else {
		for (const week of weeklyFinishes) saveNetworkFinishes(venue.venueId, season.yearId, season.season, week.weekNumber, week.placements);
	}
	updateNetworkVenue(venue.venueId);
	return { players: players.length, graphs: successful.length, errors: graphResults.filter((item) => item?.error).length };
}

async function recalculateRatings() {
	const events = getNetworkRatingEvents();
	const calculated = calculateSkillRatingsFromEvents(events);
	saveNetworkRatings(calculated.standings);
	return { eventCount: events.length, playerCount: calculated.standings.length };
}

async function runNetworkScan() {
	graphFetchCache.clear();
	const season = getSeason();
	const lastDirectoryScan = Number(getNetworkScanState('last_directory_scan_at', '0'));
	const hasDirectory = getNetworkVenueCount() > 0 && getNetworkScanState('directory_completed_at') && Date.now() - lastDirectoryScan < 30 * DAY;
	const phase = hasDirectory ? 'venues' : 'directory';
	const runId = createNetworkScanRun(phase, hasDirectory ? getNetworkVenueCount() : DIRECTORY_SIZE);
	setNetworkScanState('scan_status', 'running');
	let venuesScanned = 0, playersSeen = 0, graphsUpdated = 0, errorCount = 0;
	try {
		if (!hasDirectory) {
			await runDirectoryDiscovery(runId);
			setNetworkScanState('last_directory_scan_at', Date.now());
		}
		const total = getNetworkVenueCount();
		// Rebuild historical finish snapshots when the partial-results model changes.
		// Each scan refreshes the current season plus one historical season.
		if (getNetworkScanState('rating_model_version') !== '2') {
			setNetworkScanState('history_season_offset', '1');
			setNetworkScanState('rating_model_version', '2');
		}
		const historyOffset = Number(getNetworkScanState('history_season_offset', '1'));
		const historySeason = getSeason(new Date(), -historyOffset);
		const historyAvailable = historySeason.yearId >= 1;
		let offset = Number(getNetworkScanState('venue_cursor', '0'));
		let historyComplete = historyAvailable;
		while (offset < total) {
			const batch = listNetworkVenues(VENUE_BATCH_SIZE, offset);
			const results = await mapLimit(batch, 2, async (venue) => {
				const current = await scanVenue(venue, season, runId);
				const historical = historyAvailable ? await scanVenue(venue, historySeason, runId) : { players: 0, graphs: 0, errors: 0 };
				return { current, historical };
			});
			for (let index = 0; index < results.length; index++) {
				const result = results[index];
				if (result?.error) {
					historyComplete = false;
					errorCount++;
					updateNetworkVenue(batch[index].venueId, result.error);
				} else {
					venuesScanned++;
					playersSeen += result.current.players + result.historical.players;
					graphsUpdated += result.current.graphs + result.historical.graphs;
					errorCount += result.current.errors + result.historical.errors;
					if (result.historical.errors > 0) historyComplete = false;
				}
			}
			offset += batch.length;
			setNetworkScanState('venue_cursor', offset);
			updateNetworkScanRun(runId, { phase: 'venues + history', venues_total: total, venues_scanned: offset, players_seen: playersSeen, graphs_updated: graphsUpdated, error_count: errorCount });
		}
		setNetworkScanState('venue_cursor', '0');
		if (historyComplete) {
			setNetworkScanState('history_season_offset', historyOffset + 1);
			setNetworkScanState('last_history_season', `${historySeason.yearId}-${historySeason.season}`);
		}
		const ratings = await recalculateRatings();
		const completedAt = Date.now();
		setNetworkScanState('last_success_at', completedAt);
		setNetworkScanState('last_season', `${season.yearId}-${season.season}`);
		setNetworkScanState('scan_status', 'complete');
		updateNetworkScanRun(runId, { status: 'complete', phase: 'complete', venues_total: total, venues_scanned: total, players_seen: playersSeen, graphs_updated: graphsUpdated, error_count: errorCount, finished_at: completedAt });
		return { ok: true, runId, venuesScanned, playersSeen, graphsUpdated, errorCount, ...ratings };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		setNetworkScanState('scan_status', 'error');
		updateNetworkScanRun(runId, { status: 'error', phase: getNetworkScanState('venue_cursor') ? 'venues' : 'directory', venues_scanned: venuesScanned, players_seen: playersSeen, graphs_updated: graphsUpdated, error_count: errorCount + 1, last_error: message, finished_at: Date.now() });
		throw error;
	}
}

export function startNetworkScan(force = false) {
	if (activePromise) return getNetworkScanStatus();
	const lastSuccess = Number(getNetworkScanState('last_success_at', '0'));
	if (!force && lastSuccess && Date.now() - lastSuccess < 7 * DAY) return getNetworkScanStatus();
	activePromise = runNetworkScan().catch((error) => {
		console.error('STACKS Redtooth network scan failed:', error);
	}).finally(() => { activePromise = null; scheduleNextScan(); });
	return getNetworkScanStatus();
}

export function getNetworkScanStatus() {
	const run = getLatestNetworkScanRun();
	return {
		status: activePromise ? 'running' : (getNetworkScanState('scan_status', 'idle')),
		run,
		venueCount: getNetworkVenueCount(),
		playerCount: getNetworkPlayerCount(),
		lastSuccessAt: Number(getNetworkScanState('last_success_at', '0')) || null,
		lastDirectoryScanAt: Number(getNetworkScanState('last_directory_scan_at', '0')) || null,
		lastSeason: getNetworkScanState('last_season'),
		lastHistorySeason: getNetworkScanState('last_history_season'),
		historySeasonOffset: Number(getNetworkScanState('history_season_offset', '1')),
		active: Boolean(activePromise)
	};
}

function scheduleNextScan() {
	if (scheduledTimer) clearTimeout(scheduledTimer);
	const lastSuccess = Number(getNetworkScanState('last_success_at', '0'));
	const dueAt = lastSuccess ? lastSuccess + 7 * DAY : Date.now() + 30000;
	const delay = Math.max(30000, dueAt - Date.now());
	scheduledTimer = setTimeout(() => {
		startNetworkScan(true);
	}, delay);
	scheduledTimer.unref?.();
}

export function ensureNetworkScheduler() {
	if (schedulerStarted) return;
	// Rebuild stored global ratings once when the rating algorithm changes;
	// historical finish records are already persisted and need not be rescanned.
	if (getNetworkScanState('rating_algorithm_version') !== '3') {
		recalculateRatings();
		setNetworkScanState('rating_algorithm_version', '3');
	}
	schedulerStarted = true;
	// Resume an interrupted scan after a server restart; otherwise run at the weekly cadence.
	if (getNetworkScanState('scan_status') === 'running' || getNetworkScanState('scan_status') === 'error') startNetworkScan(true);
	else if (!Number(getNetworkScanState('last_success_at', '0')) || Date.now() - Number(getNetworkScanState('last_success_at', '0')) >= 7 * DAY) startNetworkScan(false);
	else scheduleNextScan();
}

export function getStoredGlobalRating(membershipId) {
	return readNetworkRating(membershipId);
}
