import { json } from '@sveltejs/kit';
import { getTdSession } from '#lib/server/td-auth.js';
import { getNetworkMembershipVenueCount, readNetworkRating, readVenue, writeVenue } from '#lib/server/database.js';
import { calculateMikeMark, calculateSkillRatingsFromEvents, rankPlayersByPoints } from '#lib/server/trueskill.js';

const REDTOOTH_VENUE_SEARCH_URL = 'https://www.redtoothpoker.com/venues/find_ajax/';

const REDTOOTH_LEAGUE_URL = 'https://www.redtoothpoker.com/league/GetVenueLeagueTable';
const REDTOOTH_PLAYER_GRAPH_URL = 'https://www.redtoothpoker.com/league/GetPlayerGraphData';

// Redtooth seasons run for 13 weeks (91 days). Season 4, Year 20
// starts on 19 October 2026. Calculate using the UK calendar date so
// the season changes on the correct local date regardless of server timezone.
const SEASON_ANCHOR_DATE = '2026-10-19';
const SEASON_ANCHOR_NUMBER = 4;
const YEAR_ANCHOR_ID = 20;
const DAYS_PER_SEASON = 91;

function getRedtoothSeason(now = new Date(), seasonOffset = 0) {
	const dateParts = new Intl.DateTimeFormat('en-GB', {
		timeZone: 'Europe/London',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	}).formatToParts(now);
	const dateValues = Object.fromEntries(dateParts.map((part) => [part.type, part.value]));
	const todayUtc = Date.UTC(
		Number(dateValues.year),
		Number(dateValues.month) - 1,
		Number(dateValues.day)
	);
	const [anchorYear, anchorMonth, anchorDay] = SEASON_ANCHOR_DATE.split('-').map(Number);
	const anchorUtc = Date.UTC(anchorYear, anchorMonth - 1, anchorDay);
	const elapsedSeasons = Math.floor((todayUtc - anchorUtc) / (DAYS_PER_SEASON * 24 * 60 * 60 * 1000)) + seasonOffset;
	const cyclePosition = SEASON_ANCHOR_NUMBER - 1 + elapsedSeasons;

	return {
		season: ((cyclePosition % 4) + 4) % 4 + 1,
		yearId: YEAR_ANCHOR_ID + Math.floor(cyclePosition / 4)
	};
}

/**
 * @param {unknown} value
 */
function cleanText(value) {
	return String(value ?? '')
		.replace(/&nbsp;/gi, ' ')
		.replace(/<[^>]*>/g, '')
		.replace(/&amp;/gi, '&')
		.replace(/&#39;/g, "'")
		.replace(/&quot;/g, '"')
		.trim();
}

/**
 * @param {string} html
 */
function parseLeagueTable(html) {
	const rows = [];
	const rowRegex = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi;
	let match;

	while ((match = rowRegex.exec(html))) {
		const attributes = match[1] ?? '';
		const rowHtml = match[2] ?? '';

		const cells = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
			cleanText(m[1])
		);

		if (cells.length < 4) continue;

		const position = Number.parseInt(cells[0], 10);
		const games = Number.parseInt(cells[2], 10);
		const points = Number.parseInt(cells[3], 10);

		if (!Number.isFinite(position) || !Number.isFinite(games) || !Number.isFinite(points)) {
			continue;
		}

		const name = cells[1];

		const onclick = `${attributes} ${rowHtml}`.match(/onclick\s*=\s*["'][^"']*getGraph\s*\(\s*this\s*,\s*(\d+)/i);

		const redtoothId = onclick ? Number.parseInt(onclick[1], 10) : null;

		const style = attributes.match(/style\s*=\s*["']([^"']*)["']/i)?.[1] ?? '';

		const qualificationMarker = /border-bottom\s*:\s*3px\s+solid\s+red/i.test(style)
			? 'regional'
			: /border-bottom\s*:\s*3px\s+dashed\s+red/i.test(style)
				? 'playoff'
				: null;

		rows.push({
			position,
			name,
			games,
			points,
			redtoothId,
			qualificationMarker
		});
	}

	let regionalBoundary = null;
	let playoffBoundary = null;

	for (const row of rows) {
		if (row.qualificationMarker === 'regional') {
			regionalBoundary = row.position;
		}

		if (row.qualificationMarker === 'playoff') {
			playoffBoundary = row.position;
		}
	}

	return rows.map((row) => ({
		...row,
		qualification:
			regionalBoundary !== null && row.position <= regionalBoundary
				? 'regional'
				: playoffBoundary !== null && row.position <= playoffBoundary
					? 'playoff'
					: null
	}));
}

/**
 * @param {string} query
 */
async function geocodeSearch(query) {
	const url = new URL('https://nominatim.openstreetmap.org/search');

	url.searchParams.set('q', `${query}, United Kingdom`);
	url.searchParams.set('format', 'jsonv2');
	url.searchParams.set('limit', '1');
	url.searchParams.set('countrycodes', 'gb');

	const response = await fetch(url, {
		headers: {
			'User-Agent': 'MixedTournamentTimer/1.0'
		}
	});

	if (!response.ok) {
		throw new Error(`Geocoder returned HTTP ${response.status}`);
	}

	const results = await response.json();

	if (!Array.isArray(results) || results.length === 0) {
		return null;
	}

	const lat = Number(results[0].lat);
	const lng = Number(results[0].lon);

	if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
		return null;
	}

	return {
		lat,
		lng
	};
}

/**
 * @param {string} query
 */
async function findVenues(query) {
	const location = await geocodeSearch(query);

	if (!location) {
		return {
			venues: [],
			location: null
		};
	}

	const response = await fetch(REDTOOTH_VENUE_SEARCH_URL, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
			'User-Agent': 'Mozilla/5.0'
		},
		body: new URLSearchParams({
			lat: String(location.lat),
			lng: String(location.lng)
		})
	});

	if (!response.ok) {
		throw new Error(`Redtooth venue search returned HTTP ${response.status}`);
	}

	const data = await response.json();

	if (!Array.isArray(data)) {
		throw new Error('Redtooth returned an invalid venue response.');
	}

	const venues = data
		.slice(1)
		.filter((venue) => venue?.venueid)
		.map((venue) => ({
			venueid: Number(venue.venueid),
			venuename: cleanText(venue.venuename),
			address1: cleanText(venue.venueaddress1),
			address2: cleanText(venue.venueaddress2),
			town: cleanText(venue.venuetown),
			county: cleanText(venue.venuecounty),
			postcode: cleanText(venue.venuepostcode),
			gamenight: cleanText(venue.gamenight),
			distanceMiles: Number(venue.distance_miles),
			active: venue.active,
			lat: Number(venue.lat),
			lng: Number(venue.longi)
		}));

	return {
		venues,
		location
	};
}

/**
 * @param {number|string} venueId
 */
/** @param {number|string} venueId @param {number} season @param {number} yearId */
async function fetchPlayerGraphData(punterId, season, yearId) {
	const response = await fetch(REDTOOTH_PLAYER_GRAPH_URL, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
			'User-Agent': 'Mozilla/5.0',
			'X-Requested-With': 'XMLHttpRequest'
		},
		signal: AbortSignal.timeout(15000),
		body: new URLSearchParams({
			punterid: String(punterId),
			season: String(season),
			yearid: String(yearId)
		})
	});
	if (!response.ok) throw new Error(`Redtooth player graph returned HTTP ${response.status}`);
	const raw = (await response.text()).trim();
	if (!raw || !/\d+\s*,\s*\d+/.test(raw)) return [];
	return raw.split('||').map((entry) => {
		const [weekValue, pointsValue] = entry.split(',').map((value) => Number(value.trim()));
		return { weekNumber: weekValue, points: pointsValue };
	}).filter((entry) =>
		Number.isInteger(entry.weekNumber) && entry.weekNumber > 0 &&
		Number.isFinite(entry.points) && entry.points >= 0
	).sort((a, b) => a.weekNumber - b.weekNumber);
}

async function fetchSeasonTable(venueId, season, yearId) {
	const response = await fetch(REDTOOTH_LEAGUE_URL, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
			'User-Agent': 'Mozilla/5.0'
		},
		body: new URLSearchParams({
			venueid: String(venueId),
			season: String(season),
			yearid: String(yearId)
		})
	});

	if (!response.ok) {
		throw new Error(`Redtooth returned HTTP ${response.status}`);
	}

	return parseLeagueTable(await response.text());
}

/**
 * Load current-season standings and a player directory that also includes
 * players from the previous season for start-of-season autocomplete.
 * Previous-season records are identity-only: their old points are not carried
 * into the new season.
 * @param {number|string} venueId
 */
async function getLeagueTable(venueId) {
	const current = getRedtoothSeason();
	const previous = getRedtoothSeason(new Date(), -1);
	const [players, previousPlayers] = await Promise.all([
		fetchSeasonTable(venueId, current.season, current.yearId),
		fetchSeasonTable(venueId, previous.season, previous.yearId)
	]);

	// Keep every named player searchable, even if Redtooth changes its
	// getGraph markup and we cannot extract a membership ID. ID-linked
	// records take precedence; otherwise de-duplicate by normalized name.
	const directory = new Map();
	const directoryKey = (player) => Number.isSafeInteger(Number(player.redtoothId)) && Number(player.redtoothId) > 0
		? `id:${Number(player.redtoothId)}`
		: `name:${String(player.name ?? '').trim().toLowerCase().replace(/\s+/g, ' ')}`;
	for (const player of previousPlayers) {
		if (!player.name?.trim()) continue;
		directory.set(directoryKey(player), {
			...player,
			games: 0,
			points: 0,
			position: 0,
			qualification: null,
			qualificationMarker: null
		});
	}
	for (const player of players) {
		if (!player.name?.trim()) continue;
		directory.set(directoryKey(player), player);
	}

	return {
		venueId: Number(venueId),
		season: current.season,
		yearId: current.yearId,
		players,
		playerDirectory: [...directory.values()],
		previousSeason: previous,
		fetchedAt: new Date().toISOString()
	};
}


const REDTOOTH_WEEKS_URL = 'https://www.redtoothpoker.com/venue_admin/GetYearSeasonWeeksTable';
const REDTOOTH_EDIT_URL = 'https://www.redtoothpoker.com/venue_admin/editscores/';
const REDTOOTH_UPDATE_URL = 'https://www.redtoothpoker.com/venue_admin/UpdateScores';
const REDTOOTH_HOME_URL = 'https://www.redtoothpoker.com/venue_admin/home';

function getSetCookieHeaders(headers) {
	if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
	const value = headers.get('set-cookie');
	return value ? [value] : [];
}

function describeCookie(header) {
	const parts = String(header).split(';').map((part) => part.trim());
	const first = parts.shift() || '';
	const separator = first.indexOf('=');
	const attributes = {};
	for (const part of parts) {
		const index = part.indexOf('=');
		const key = (index < 0 ? part : part.slice(0, index)).trim().toLowerCase();
		const value = index < 0 ? true : part.slice(index + 1).trim();
		if (key) attributes[key] = value;
	}
	return {
		name: separator < 0 ? first : first.slice(0, separator),
		valuePresent: separator >= 0 && first.slice(separator + 1).length > 0,
		attributes: {
			expires: attributes.expires ?? null,
			'max-age': attributes['max-age'] ?? null,
			domain: attributes.domain ?? null,
			path: attributes.path ?? null,
			secure: Boolean(attributes.secure),
			httponly: Boolean(attributes.httponly),
			samesite: attributes.samesite ?? null
		}
	};
}

async function inspectRedtoothCookie(session) {
	const requestedAt = new Date().toISOString();
	const response = await fetch(REDTOOTH_HOME_URL, {
		headers: { 'User-Agent': 'Mozilla/5.0', Cookie: session.cookie },
		redirect: 'follow',
		signal: AbortSignal.timeout(20000)
	});
	const setCookies = getSetCookieHeaders(response.headers).map(describeCookie);
	const body = await response.text();
	const cookieNamesSent = String(session.cookie || '').split(';')
		.map((part) => part.trim().split('=', 1)[0]).filter(Boolean);
	return {
		requestedAt,
		requestUrl: REDTOOTH_HOME_URL,
		status: response.status,
		ok: response.ok,
		finalUrl: response.url,
		authenticated: !/loginTournamentDirector|name=["'](?:password|venue_password)["']/i.test(body)
			&& !/\/venue_admin\/login(?:[/?#]|$)/i.test(response.url),
		cookieNamesSent,
		setCookieCount: setCookies.length,
		setCookies,
		note: 'Cookie values are deliberately redacted. A Set-Cookie response indicates renewal; no Set-Cookie response does not prove the server-side session has no inactivity timeout.'
	};
}


async function redtoothDirectorRequest(url, cookie, body) {
	const response = await fetch(url, {
		method: body ? 'POST' : 'GET',
		headers: { 'User-Agent': 'Mozilla/5.0', Cookie: cookie, ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', Origin: 'https://www.redtoothpoker.com', Referer: 'https://www.redtoothpoker.com/venue_admin/home', 'X-Requested-With': 'XMLHttpRequest' } : {}) },
		...(body ? { body: new URLSearchParams(body) } : {}),
		redirect: 'follow', signal: AbortSignal.timeout(20000)
	});
	if (!response.ok) throw new Error(`Redtooth returned HTTP ${response.status}.`);
	return response;
}

function parseDirectorWeeks(html) {
	const weeksByGameId = new Map();
	const rowMatches = [...html.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)];

	// Redtooth has returned more than one layout for this endpoint. In some
	// responses the week link is inside a table row; in others the table markup
	// is omitted. Find the edit link first, then derive the week/date from its
	// containing row (or its surrounding text) rather than requiring a fixed
	// number of cells.
	const linkMatches = [...html.matchAll(/<a\b([^>]*href\s*=\s*["'][^"']*editscores\/(\d+)[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi)];

	for (const link of linkMatches) {
		const gameId = Number(link[2]);
		if (!Number.isSafeInteger(gameId) || gameId <= 0 || weeksByGameId.has(gameId)) continue;

		const linkIndex = link.index ?? 0;
		const row = rowMatches.find((match) => {
			const rowStart = match.index ?? 0;
			return linkIndex >= rowStart && linkIndex < rowStart + match[0].length;
		});
		const contextHtml = row?.[0] ?? link[0];
		const cells = [...contextHtml.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)]
			.map((cell) => cleanText(cell[1]));
		const contextText = cleanText(contextHtml);
		const linkText = cleanText(link[3]);
		const weekMatch = contextText.match(/\bweek\s*(\d{1,2})\b/i)
			?? linkText.match(/\bweek\s*(\d{1,2})\b/i);
		const numericCell = cells.find((cell) => /^\d{1,2}$/.test(cell));
		const weekNumber = Number(weekMatch?.[1] ?? numericCell ?? 0);
		if (!Number.isInteger(weekNumber) || weekNumber < 1 || weekNumber > 20) continue;

		const dateLabel = cells.length > 1
			? cells.find((cell) => cell !== String(weekNumber) && !/^week\s*\d+$/i.test(cell)) ?? ''
			: contextText.replace(new RegExp('\\bweek\\s*' + weekNumber + '\\b', 'i'), '').trim();
		weeksByGameId.set(gameId, {
			weekNumber,
			dateLabel: dateLabel || 'Date unavailable',
			gameId,
			label: `Week ${weekNumber}${dateLabel ? ` · ${dateLabel}` : ''}`
		});
	}

	return [...weeksByGameId.values()].sort((a, b) => a.weekNumber - b.weekNumber);
}

function parseDirectorWeekPlayers(html) {
	const players = [];
	for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
		const rowHtml = row[1] ?? '';
		const select = rowHtml.match(/<select\b([^>]*)>([\s\S]*?)<\/select>/i);
		if (!select) continue;
		const attributes = select[1] ?? '';
		const idMatch = attributes.match(/(?:name|id|data-player-id|data-playerid)=["'][^"']*?(\d{3,})[^"']*["']/i);
		if (!idMatch) continue;
		const redtoothId = Number(idMatch[1]);
		if (!Number.isSafeInteger(redtoothId) || redtoothId <= 0) continue;
		const selectedOption = [...(select[2] ?? '').matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)]
			.find((option) => /\bselected(?:\s*=|\s|$)/i.test(option[1] ?? ''));
		const selectedAttributes = selectedOption?.[1] ?? '';
		const position = Number(selectedAttributes.match(/\bvalue=["']?(\d+)/i)?.[1] ?? 0);
		const cells = [...rowHtml.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)]
			.map((cell) => cleanText(cell[1].replace(/<select\b[\s\S]*?<\/select>/gi, '')));
		const name = cells.find((cell) => cell && !/^\d+$/.test(cell)) ?? `Player ${redtoothId}`;
		players.push({ redtoothId, name, position: Number.isInteger(position) && position > 0 ? position : 0 });
	}
	return players;
}

/** Run external Redtooth requests with bounded concurrency. */
async function mapWithConcurrency(items, limit, worker) {
	const results = new Array(items.length);
	let next = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (true) {
			const index = next++;
			if (index >= items.length) return;
			results[index] = await worker(items[index], index);
		}
	});
	await Promise.all(runners);
	return results;
}

/**
 * Build venue-wide tournament fields from the weekly graph data already
 * available for every player in each season's Redtooth league table.
 * This runs automatically when a player profile is requested; no TD session
 * or separate history import is needed.
 */
async function buildVenueSkillEvents(venueId, historicalGraphs) {
	const activeSeasons = historicalGraphs.filter((item) => item.weeks.some((week) => week.points > 0));
	const events = [];
	for (const season of activeSeasons) {
		const seasonPlayers = await fetchSeasonTable(venueId, season.season, season.yearId);
		const roster = seasonPlayers.filter((player) => Number.isSafeInteger(Number(player.redtoothId)) && Number(player.redtoothId) > 0);
		if (roster.length < 2) continue;
		const playerGraphs = await mapWithConcurrency(roster, 6, async (player) => ({
			redtoothId: Number(player.redtoothId),
			name: player.name,
			weeks: player.redtoothId === Number(season.targetMembershipId)
				? season.weeks
				: await fetchPlayerGraphData(player.redtoothId, season.season, season.yearId)
		}));
		const weekNumbers = new Set(playerGraphs.flatMap((player) => player.weeks.filter((week) => week.points > 0).map((week) => week.weekNumber)));
		for (const weekNumber of weekNumbers) {
			const points = playerGraphs.map((player) => ({
				redtoothId: player.redtoothId,
				name: player.name,
				points: Number(player.weeks.find((week) => week.weekNumber === weekNumber)?.points ?? 0)
			})).filter((player) => player.points > 0);
			const placements = rankPlayersByPoints(points);
			if (placements.length < 2) continue;
			events.push({
				eventId: `${season.yearId}-${season.season}-${weekNumber}`,
				yearId: season.yearId,
				season: season.season,
				weekNumber,
				completedAt: season.yearId * 10000 + season.season * 100 + weekNumber,
				rankingSource: 'Redtooth weekly points across venue player field',
				placements
			});
		}
	}
	return events;
}

async function getDirectorWeeks(session) {
	const current = getRedtoothSeason();
	const response = await redtoothDirectorRequest(REDTOOTH_WEEKS_URL, session.cookie, { season: String(current.season), yearid: String(current.yearId), dataType: 'html' });
	const html = await response.text();
	if (/Sorry Season Is No Longer Available/i.test(html)) throw new Error('The current Redtooth season is no longer available.');
	const listedWeeks = parseDirectorWeeks(html);
	const weeks = [];
	const recordedWeeks = [];
	for (const week of listedWeeks) {
		const editResponse = await redtoothDirectorRequest(REDTOOTH_EDIT_URL + week.gameId, session.cookie);
		const editHtml = await editResponse.text();
		if (/loginTournamentDirector|name=["']password["']/i.test(editHtml) && !/<select\b/i.test(editHtml)) throw new Error('Redtooth session expired while checking weekly scores.');
		const players = parseDirectorWeekPlayers(editHtml);
		const hasRecordedPositions = players.some((player) => player.position > 0);
		if (hasRecordedPositions) recordedWeeks.push({ ...week, statusLabel: 'Recorded · edit placements', players });
		else weeks.push({ ...week, statusLabel: 'Available to record' });
	}
	return { season: current.season, yearId: current.yearId, weeks, recordedWeeks };
}

async function submitDirectorResults(session, gameId, results) {
	const id = Number(gameId);
	if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid Redtooth week.');
	if (!Array.isArray(results) || results.length === 0) throw new Error('There are no tournament results to submit.');
	const byPlayer = new Map();
	const positions = new Set();
	for (const item of results) {
		const playerId = Number(item?.redtoothId), position = Number(item?.position);
		if (!Number.isSafeInteger(playerId) || playerId <= 0 || !Number.isInteger(position) || position < 1 || position > 100) continue;
		if (positions.has(position)) throw new Error('Two players cannot have the same finishing position.');
		positions.add(position); byPlayer.set(playerId, position);
	}
	if (!byPlayer.size) throw new Error('No Redtooth-linked players are available to submit.');
	const editResponse = await redtoothDirectorRequest(REDTOOTH_EDIT_URL + id, session.cookie);
	const editHtml = await editResponse.text();
	const playerIds = new Set();
	// Redtooth has used several markup variants for the player score controls.
	// Inspect select/input names, IDs and data attributes instead of assuming
	// the player number only appears in a select's name.
	for (const element of editHtml.matchAll(/<(?:select|input)\b([^>]*)>/gi)) {
		const attributes = element[1] ?? '';
		for (const candidate of attributes.matchAll(/(?:name|id|data-player-id|data-playerid)\s*=\s*["'][^"']*?(\d{3,})[^"']*["']/gi)) {
			const playerId = Number(candidate[1]);
			if (Number.isSafeInteger(playerId) && playerId > 0) playerIds.add(playerId);
		}
	}
	if (!playerIds.size) {
		for (const match of editHtml.matchAll(/(?:player_id|playerid|data-player-id)["']?\s*[:=]\s*["']?(\d{3,})/gi)) {
			playerIds.add(Number(match[1]));
		}
	}
	if (!playerIds.size) {
		const title = cleanText(editHtml.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
		console.error('Redtooth score page did not expose player IDs:', {
			url: editResponse.url,
			title,
			status: editResponse.status,
			selectCount: [...editHtml.matchAll(/<select\b/gi)].length,
			inputCount: [...editHtml.matchAll(/<input\b/gi)].length,
			formCount: [...editHtml.matchAll(/<form\b/gi)].length,
			selectAttributes: [...editHtml.matchAll(/<select\b([^>]*)>/gi)].slice(0, 12).map((match) => match[1].slice(0, 240)),
			inputAttributes: [...editHtml.matchAll(/<input\b([^>]*)>/gi)].slice(0, 12).map((match) => match[1].slice(0, 240)),
			pageStart: cleanText(editHtml).slice(0, 500)
		});
		throw new Error('Redtooth opened the selected week, but its player controls did not contain recognisable player IDs. No results were submitted. Check the server log for page diagnostics.');
	}
	const data = [...playerIds].map((player_id) => ({ player_id, rank: byPlayer.get(player_id) ?? 0, skill: 0 }));
	const updateResponse = await redtoothDirectorRequest(REDTOOTH_UPDATE_URL, session.cookie, { gameid: String(id), data: JSON.stringify(data) });
	const responseText = await updateResponse.text();
	if (/loginTournamentDirector/i.test(updateResponse.url) || /<input[^>]+type=["']password["']/i.test(responseText)) throw new Error('Redtooth session expired. The results were not submitted.');
	let result = null; try { result = JSON.parse(responseText); } catch {}
	if (result && (result.ok === false || result.success === false || result.error)) throw new Error(String(result.error || result.message || 'Redtooth rejected the results.'));
	if (/error|invalid|duplicate rank|failed/i.test(cleanText(responseText)) && !/success|updated|saved/i.test(cleanText(responseText))) throw new Error(cleanText(responseText).slice(0, 240) || 'Redtooth rejected the results.');
	return { submitted: data.length, response: result };
}

/**
 * Year-end venue poll data. Redtooth year IDs are mapped to calendar
 * years using the existing season anchor (year 20 = 2026).
 */
async function getYearEndPollData(venueId, calendarYear = 2026) {
	const yearId = YEAR_ANCHOR_ID + (calendarYear - 2026);
	if (!Number.isInteger(calendarYear) || calendarYear < 2026 || calendarYear > 2026) {
		throw new Error('Year-end exports are currently available for 2026 only.');
	}
	const seasonKeys = Array.from({ length: 4 }, (_, index) => ({ yearId, season: index + 1 }));
	const historicKeys = [];
	for (let historicalYearId = 1; historicalYearId < yearId; historicalYearId++) {
		for (let season = 1; season <= 4; season++) historicKeys.push({ yearId: historicalYearId, season });
	}
	const [yearTables, historicTables] = await Promise.all([
		mapWithConcurrency(seasonKeys, 4, async (item) => ({
			...item,
			players: await fetchSeasonTable(venueId, item.season, item.yearId)
		})),
		mapWithConcurrency(historicKeys, 8, async (item) => ({
			...item,
			players: await fetchSeasonTable(venueId, item.season, item.yearId)
		}))
	]);
	const playerKey = (player) => Number.isSafeInteger(Number(player.redtoothId)) && Number(player.redtoothId) > 0
		? `id:${Number(player.redtoothId)}`
		: `name:${String(player.name ?? '').trim().toLocaleLowerCase('en-GB').replace(/\s+/g, ' ')}`;
	const playedThisYear = new Map();
	for (const season of yearTables) {
		for (const player of season.players) {
			if (!player.name?.trim() || !(Number(player.games) > 0)) continue;
			const key = playerKey(player);
			const existing = playedThisYear.get(key);
			playedThisYear.set(key, {
				name: player.name.trim(),
				redtoothId: player.redtoothId ?? existing?.redtoothId ?? null,
				games: (existing?.games ?? 0) + Number(player.games),
				seasonsPlayed: [...new Set([...(existing?.seasonsPlayed ?? []), season.season])]
			});
		}
	}
	const playedBefore = new Set();
	for (const season of historicTables) {
		for (const player of season.players) {
			if (player.name?.trim() && Number(player.games) > 0) playedBefore.add(playerKey(player));
		}
	}
	const allPlayers = [...playedThisYear.values()].sort((a, b) => a.name.localeCompare(b.name, 'en-GB'));
	const newcomers = allPlayers.filter((player) => {
		const key = playerKey(player);
		return !playedBefore.has(key);
	}).sort((a, b) => a.name.localeCompare(b.name, 'en-GB'));
	const allNamesText = allPlayers.map((player) => player.name).join('\n');
	const newcomerNamesText = newcomers.map((player) => player.name).join('\n');
	return {
		year: calendarYear,
		venueId: Number(venueId),
		definition: 'Played means Redtooth records at least one game in a venue season table during the calendar year. Newcomer means no recorded games at this venue in any earlier Redtooth year.',
		counts: { players: allPlayers.length, newcomers: newcomers.length },
		newcomers,
		players: allPlayers,
		copy: {
			newcomers: newcomerNamesText,
			players: allNamesText
		},
		fetchedAt: new Date().toISOString()
	};
}

export async function GET({ url, cookies }) {
	try {
		const mode = url.searchParams.get('mode') ?? 'league';

		if (mode === 'venues') {
			const query = url.searchParams.get('query')?.trim() ?? '';

			if (!query) {
				return json(
					{
						ok: false,
						error: 'Please enter a postcode, town or location.'
					},
					{ status: 400 }
				);
			}

			const result = await findVenues(query);

			return json({
				ok: true,
				...result,
				fetchedAt: new Date().toISOString()
			});
		}

		if (mode === 'player') {
			const membershipId = url.searchParams.get('membershipId') ?? '';
			const venueId = url.searchParams.get('venueId') ?? '';
			if (!/^\d+$/.test(membershipId) || Number(membershipId) <= 0)
				return json({ ok: false, error: 'A valid Redtooth membership ID is required.' }, { status: 400 });
			if (!/^\d+$/.test(venueId) || Number(venueId) <= 0)
				return json({ ok: false, error: 'A valid Redtooth venue ID is required.' }, { status: 400 });

			const current = getRedtoothSeason();
			const [graphWeeks, leaguePlayers] = await Promise.all([
				fetchPlayerGraphData(Number(membershipId), current.season, current.yearId),
				fetchSeasonTable(Number(venueId), current.season, current.yearId)
			]);
			const leaguePlayer = leaguePlayers.find((player) => player.redtoothId === Number(membershipId));
			const seasonKeys = [];
			for (let yearId = current.yearId; yearId >= 1; yearId--) {
				const lastSeason = yearId === current.yearId ? current.season : 4;
				for (let seasonNumber = lastSeason; seasonNumber >= 1; seasonNumber--) seasonKeys.push({ yearId, season: seasonNumber });
			}
			const historicalGraphs = await mapWithConcurrency(seasonKeys, 6, async (item) => ({
				...item,
				weeks: item.yearId === current.yearId && item.season === current.season
					? graphWeeks
					: await fetchPlayerGraphData(Number(membershipId), item.season, item.yearId)
			}));
			// Redtooth's weekly points encode the finishing-place ladder:
			// 100, 80, 70, 60, 50, 40, 30, 20, 10 = 1st through 9th.
			// Equal points therefore represent a joint finish.
			const pointsToPosition = new Map([100, 80, 70, 60, 50, 40, 30, 20, 10].map((points, index) => [points, index + 1]));
			const historicalResults = historicalGraphs.flatMap((item) => item.weeks
				.filter((week) => week.points > 0 && pointsToPosition.has(week.points))
				.map((week) => ({
					eventId: `${item.yearId}-${item.season}-${week.weekNumber}`,
					yearId: item.yearId,
					season: item.season,
					weekNumber: week.weekNumber,
					dateLabel: `Week ${week.weekNumber}`,
					position: pointsToPosition.get(week.points),
					points: week.points,
					tied: false,
					fieldSize: null
				})))
				.sort((a, b) => b.yearId - a.yearId || b.season - a.season || b.weekNumber - a.weekNumber);
			const skillEvents = await buildVenueSkillEvents(
				venueId,
				historicalGraphs.filter((item) => item.weeks.some((week) => week.points > 0)).map((item) => ({ ...item, targetMembershipId: Number(membershipId) }))
			);
			// MMark is the 52-week, 2%-per-week decayed average of this
			// player's actual Redtooth weekly points at this venue.
			const seasonAnchor = Date.UTC(2026, 9, 19);
			const mmarkEvents = historicalGraphs.flatMap((item) => {
				const seasonIndex = (Number(item.yearId) - YEAR_ANCHOR_ID) * 4 + (Number(item.season) - SEASON_ANCHOR_NUMBER);
				const seasonStart = seasonAnchor + seasonIndex * DAYS_PER_SEASON * 24 * 60 * 60 * 1000;
				return item.weeks.filter((week) => Number(week.points) > 0).map((week) => ({
					completedAt: seasonStart + (Number(week.weekNumber) * 7 - 1) * 24 * 60 * 60 * 1000,
					placements: [{ redtoothId: Number(membershipId), points: Number(week.points) }]
				}));
			});
			const mikeMark = calculateMikeMark(mmarkEvents).get(Number(membershipId)) ?? null;
			const calculated = calculateSkillRatingsFromEvents(skillEvents);
			const skillRecord = calculated.ratings[String(Number(membershipId))] ?? null;
			const skillRating = skillRecord ? {
				rating: Math.max(0, Number(skillRecord.mu) - 3 * Number(skillRecord.sigma)),
				mu: Number(skillRecord.mu), sigma: Number(skillRecord.sigma),
				games: Number(skillRecord.games) || 0,
				provisional: Number(skillRecord.games) < 5
			} : null;
			const skillImportStatus = skillRating ? 'Calculated from venue-wide Redtooth tournament fields' : 'Not enough full-field Redtooth data yet';
			// Global ratings are calculated by the persistent network scanner, not
			// by making thousands of Redtooth requests during a player-profile visit.
			const globalRecord = readNetworkRating(Number(membershipId));
			const globalSkillRating = globalRecord ? {
				rating: Number(globalRecord.rating) || 0,
				mu: Number(globalRecord.mu) || 0,
				sigma: Number(globalRecord.sigma) || 0,
				games: Number(globalRecord.games) || 0,
				provisional: Boolean(globalRecord.provisional),
				position: Number(globalRecord.position) || null,
				venueCount: getNetworkMembershipVenueCount(Number(membershipId))
			} : null;
			const totalPoints = graphWeeks.reduce((total, week) => total + week.points, 0);
			const scoringWeeks = graphWeeks.filter((week) => week.points > 0);
			const bestWeek = graphWeeks.reduce((best, week) => week.points > best.points ? week : best, { weekNumber: null, points: 0 });
			const weeks = graphWeeks.map((week) => ({
				...week,
				dateLabel: `Week ${week.weekNumber}`
			}));
			return json({
				ok: true,
				season: current.season,
				yearId: current.yearId,
				membershipId: Number(membershipId),
				player: {
					name: leaguePlayer?.name ?? `Player ${membershipId}`,
					weeksPlayed: scoringWeeks.length,
					totalPoints,
					bestWeekPoints: bestWeek.points,
					bestWeekNumber: bestWeek.weekNumber,
					leaguePosition: leaguePlayer?.position ?? null,
					mikeMark
				},
				weeks,
				historicalResults
			});
		}

		const session = getTdSession(cookies);
		if (mode === 'cookie-diagnostics') {
			if (!session) return json({ ok: false, error: 'TD login required.' }, { status: 401 });
			const diagnostics = await inspectRedtoothCookie(session);
			return json({ ok: true, ...diagnostics });
		}
		if (mode === 'year-end') {
			if (!session) return json({ ok: false, error: 'TD login required.' }, { status: 401 });
			const result = await getYearEndPollData(session.venueId, Number(url.searchParams.get('year') ?? 2026));
			return json({ ok: true, ...result });
		}
		if (!session) return json({ ok: false, error: 'TD login required.' }, { status: 401 });
		if (mode === 'weeks') {
			const result = await getDirectorWeeks(session);
			return json({ ok: true, ...result });
		}

		if (mode === 'share-results') {
			const gameId = Number(url.searchParams.get('gameId'));
			if (!Number.isSafeInteger(gameId) || gameId <= 0) {
				return json({ ok: false, error: 'A valid Redtooth week is required.' }, { status: 400 });
			}
			const venueState = readVenue(session.venueId);
			if (Number(venueState?.redtoothWeek?.gameId) !== gameId || !venueState?.redtoothWeek?.submittedAt) {
				return json({ ok: false, error: 'This Redtooth week has not been submitted by STACKS.' }, { status: 409 });
			}
			// The share image only needs the current season's standings. Avoid
			// getLeagueTable() here: it also fetches the previous season and builds
			// an autocomplete directory, adding an unnecessary Redtooth request
			// to this time-sensitive share operation.
			const current = getRedtoothSeason();
			const [weekResponse, leaguePlayers] = await Promise.all([
				redtoothDirectorRequest(REDTOOTH_EDIT_URL + gameId, session.cookie),
				fetchSeasonTable(session.venueId, current.season, current.yearId)
			]);
			const weekHtml = await weekResponse.text();
			const weekPlayers = parseDirectorWeekPlayers(weekHtml)
				.filter((player) => player.position > 0)
				.sort((a, b) => a.position - b.position);

			// Do not infer an expired session from a generic password field:
			// Redtooth may include account/password markup on otherwise valid
			// director pages. The final URL and actual score controls are stronger
			// indicators of whether this request reached the requested edit page.
			const redirectedToLogin = /\/venue_admin\/login(?:[/?#]|$)/i.test(weekResponse.url);
			const loginPage = /id=["']loginTournamentDirector["']/i.test(weekHtml)
				|| (/name=["']password["']/i.test(weekHtml) && weekPlayers.length === 0);
			if (redirectedToLogin || loginPage) {
				console.error('Redtooth share-results authentication diagnostic:', {
					status: weekResponse.status,
					finalUrl: weekResponse.url,
					title: cleanText(weekHtml.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''),
					passwordField: /name=["']password["']/i.test(weekHtml),
					scoreSelectCount: [...weekHtml.matchAll(/<select\b/gi)].length,
					parsedPlayerCount: weekPlayers.length,
					pageStart: cleanText(weekHtml).slice(0, 350)
				});
				throw new Error('Redtooth redirected the submitted-week request to its login page. The Tournament Director session needs to be refreshed.');
			}
			if (!weekPlayers.length) throw new Error('Redtooth did not return the saved finishing positions for this week.');
			if (!leaguePlayers.length) throw new Error('Redtooth did not return the updated league table.');
			return json({
				ok: true,
				weekPlayers,
				leaguePlayers,
				fetchedAt: new Date().toISOString()
			});
		}

		const requestedVenueId = String(session.venueId);

		if (!/^\d+$/.test(requestedVenueId)) {
			return json(
				{
					ok: false,
					error: 'Invalid Redtooth venue ID.'
				},
				{ status: 400 }
			);
		}

		const result = await getLeagueTable(requestedVenueId);

		return json({
			ok: true,
			...result
		});
	} catch (error) {
		console.error('Redtooth request failed:', error);

		return json(
			{
				ok: false,
				error: error instanceof Error ? error.message : 'Unable to contact Redtooth.'
			},
			{ status: 502 }
		);
	}
}


export async function POST({ request, cookies }) {
	const session = getTdSession(cookies);
	if (!session) return json({ ok: false, error: 'TD login required.' }, { status: 401 });
	try {
		const body = await request.json();

		if (body?.mode === 'edit') {
			const gameId = Number(body.gameId);
			const { recordedWeeks } = await getDirectorWeeks(session);
			if (!recordedWeeks.some((week) => week.gameId === gameId))
				return json({ ok: false, error: 'Only recorded weeks in the current Redtooth season can be edited.' }, { status: 409 });
			const result = await submitDirectorResults(session, gameId, body.results);
			return json({ ok: true, ...result, updatedAt: Date.now() });
		}
		if (body?.mode !== 'submit') return json({ ok: false, error: 'Unsupported Redtooth action.' }, { status: 400 });
		const venueState = readVenue(session.venueId);
		if (venueState?.redtoothWeek?.demoMode) return json({ ok: false, error: 'Demo mode games cannot be submitted to the Redtooth league.' }, { status: 409 });
		if (!venueState?.redtoothWeek || Number(venueState.redtoothWeek.gameId) !== Number(body.gameId))
			return json({ ok: false, error: 'Select the Redtooth week assigned to this tournament before submitting.' }, { status: 409 });
		if (venueState.redtoothWeek.submittedAt)
			return json({ ok: false, error: 'These results have already been submitted to Redtooth.' }, { status: 409 });
		const result = await submitDirectorResults(session, body.gameId, body.results);
		if (venueState?.redtoothWeek && Number(venueState.redtoothWeek.gameId) === Number(body.gameId)) {
			venueState.redtoothWeek.submittedAt = Date.now();
			writeVenue(session.venueId, venueState);
		}
		return json({ ok: true, ...result, submittedAt: venueState?.redtoothWeek?.submittedAt ?? Date.now() });
	} catch (error) {
		console.error('Redtooth result submission failed:', error);
		return json({ ok: false, error: error instanceof Error ? error.message : 'Unable to submit Redtooth results.' }, { status: 502 });
	}
}
