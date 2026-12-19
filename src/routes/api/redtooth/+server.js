import { json } from '@sveltejs/kit';
import { getTdSession } from '#lib/server/td-auth.js';
import { readVenue, writeVenue } from '#lib/server/database.js';
import { calculateSkillRatingsFromEvents, rankPlayersByPoints } from '#lib/server/trueskill.js';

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

	const directoryById = new Map();
	for (const player of previousPlayers) {
		if (player.redtoothId === null) continue;
		directoryById.set(player.redtoothId, { ...player, games: 0, points: 0, position: 0, qualification: null, qualificationMarker: null });
	}
	for (const player of players) {
		if (player.redtoothId !== null) directoryById.set(player.redtoothId, player);
	}

	return {
		venueId: Number(venueId),
		season: current.season,
		yearId: current.yearId,
		players,
		playerDirectory: [...directoryById.values()],
		previousSeason: previous,
		fetchedAt: new Date().toISOString()
	};
}


const REDTOOTH_WEEKS_URL = 'https://www.redtoothpoker.com/venue_admin/GetYearSeasonWeeksTable';
const REDTOOTH_EDIT_URL = 'https://www.redtoothpoker.com/venue_admin/editscores/';
const REDTOOTH_UPDATE_URL = 'https://www.redtoothpoker.com/venue_admin/UpdateScores';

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
 * Import a player's historical Redtooth tournament placements. The graph
 * endpoint identifies seasons in which they scored; the authenticated weekly
 * score pages provide the actual finishing positions used by TrueSkill.
 */
async function importRedtoothPlayerHistory(session, membershipId) {
	const current = getRedtoothSeason();
	const seasonKeys = [];
	for (let yearId = current.yearId; yearId >= 1; yearId--) {
		const lastSeason = yearId === current.yearId ? current.season : 4;
		for (let season = lastSeason; season >= 1; season--) seasonKeys.push({ yearId, season });
	}
	const seasonActivity = await mapWithConcurrency(seasonKeys, 6, async (item) => {
		try {
			const graph = await fetchPlayerGraphData(membershipId, item.season, item.yearId);
			return { ...item, participated: graph.some((week) => week.points > 0) };
		} catch (error) {
			console.warn('Redtooth historical graph lookup failed:', item, error);
			return { ...item, participated: false, lookupFailed: true };
		}
	});
	const failedSeasonLookups = seasonActivity.filter((item) => item.lookupFailed);
	if (failedSeasonLookups.length) {
		throw new Error(`Redtooth could not be checked for ${failedSeasonLookups.length} historical season(s). The import was not marked complete; try again.`);
	}
	const activeSeasons = seasonActivity.filter((item) => item.participated);
	const importedEvents = [];
	for (const item of activeSeasons) {
		const weeksResponse = await redtoothDirectorRequest(REDTOOTH_WEEKS_URL, session.cookie, {
			season: String(item.season), yearid: String(item.yearId), dataType: 'html'
		});
		const weeksHtml = await weeksResponse.text();
		if (/Sorry Season Is No Longer Available/i.test(weeksHtml)) continue;
		const weeks = parseDirectorWeeks(weeksHtml);
		const events = await mapWithConcurrency(weeks, 4, async (week) => {
			try {
				const response = await redtoothDirectorRequest(REDTOOTH_EDIT_URL + week.gameId, session.cookie);
				const html = await response.text();
				if (/loginTournamentDirector|name=["']password["']/i.test(html) && !/<select\b/i.test(html)) {
					throw new Error('Redtooth TD session expired while importing historical results.');
				}
				const roster = parseDirectorWeekPlayers(html);
				if (!roster.some((player) => player.redtoothId === Number(membershipId)) || roster.length < 2) return null;
				// Redtooth's player graph is the authoritative weekly points source.
				// Query each player for this season/week, then convert points to
				// competition positions. Equal points receive the same position.
				const graphResults = await mapWithConcurrency(roster, 5, async (player) => {
					const graph = await fetchPlayerGraphData(player.redtoothId, item.season, item.yearId);
					const weekScore = graph.find((entry) => entry.weekNumber === week.weekNumber);
					return { redtoothId: player.redtoothId, name: player.name, points: Number(weekScore?.points ?? 0) };
				});
				const placements = rankPlayersByPoints(graphResults.filter((player) => player.points > 0));
				if (placements.length < 2 || !placements.some((player) => player.redtoothId === Number(membershipId))) return null;
				return { event: {
					eventId: `${item.yearId}-${item.season}-${week.gameId}`,
					gameId: week.gameId,
					yearId: item.yearId,
					season: item.season,
					weekNumber: week.weekNumber,
					dateLabel: week.dateLabel,
					completedAt: item.yearId * 10000 + item.season * 100 + week.weekNumber,
					rankingSource: 'Redtooth weekly points; equal scores share position',
					placements
				} };
			} catch (error) {
				console.warn('Redtooth historical score-page import failed:', week.gameId, error);
				return { error };
			}
		});
		const failedWeekPages = events.filter((result) => result?.error);
		if (failedWeekPages.length) {
			throw new Error(`Redtooth failed to return ${failedWeekPages.length} historical score page(s) for season ${item.season}, year ${item.yearId}. The import was not marked complete; try again.`);
		}
		importedEvents.push(...events.map((result) => result?.event).filter(Boolean));
	}
	return {
		membershipId: Number(membershipId),
		importedAt: Date.now(),
		seasonsChecked: seasonKeys.length,
		seasonsWithActivity: activeSeasons.length,
		events: importedEvents
	};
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
			const venueState = readVenue(venueId);
			const calculated = calculateSkillRatingsFromEvents(Array.isArray(venueState?.redtoothSkillImport?.events) ? venueState.redtoothSkillImport.events : []);
			const skillRecord = calculated.ratings[String(Number(membershipId))] ?? null;
			const skillRating = skillRecord ? {
				rating: Math.max(0, Number(skillRecord.mu) - 3 * Number(skillRecord.sigma)),
				mu: Number(skillRecord.mu), sigma: Number(skillRecord.sigma),
				games: Number(skillRecord.games) || 0,
				provisional: Number(skillRecord.games) < 5
			} : null;
			const skillImportStatus = skillRating ? 'Based on imported full-field results' : '';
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
					skillRating,
					skillImportStatus
				},
				weeks,
				historicalResults
			});
		}

		const session = getTdSession(cookies);
		if (!session) return json({ ok: false, error: 'TD login required.' }, { status: 401 });
		if (mode === 'weeks') {
			const result = await getDirectorWeeks(session);
			return json({ ok: true, ...result });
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
		if (body?.mode === 'importSkill') {
			const venueId = String(body.venueId ?? '');
			const membershipId = Number(body.membershipId);
			if (!/^\d+$/.test(venueId) || Number(venueId) <= 0 || venueId !== String(session.venueId))
				return json({ ok: false, error: 'Log in as Tournament Director for this venue before importing its skill history.' }, { status: 403 });
			if (!Number.isSafeInteger(membershipId) || membershipId <= 0)
				return json({ ok: false, error: 'A valid Redtooth membership ID is required.' }, { status: 400 });
			const imported = await importRedtoothPlayerHistory(session, membershipId);
			const venueState = readVenue(venueId) ?? {};
			const existing = Array.isArray(venueState.redtoothSkillImport?.events) ? venueState.redtoothSkillImport.events : [];
			const eventsById = new Map(existing.map((event) => [String(event.eventId), event]));
			for (const event of imported.events) eventsById.set(String(event.eventId), event);
			venueState.redtoothSkillImport = {
				importedAt: imported.importedAt,
				seasonsChecked: imported.seasonsChecked,
				seasonsWithActivity: imported.seasonsWithActivity,
				events: [...eventsById.values()].sort((a, b) => Number(a.yearId) - Number(b.yearId) || Number(a.season) - Number(b.season) || Number(a.weekNumber) - Number(b.weekNumber))
			};
			writeVenue(venueId, venueState);
			const calculated = calculateSkillRatingsFromEvents(venueState.redtoothSkillImport.events);
			const record = calculated.ratings[String(membershipId)] ?? null;
			const skillRating = record ? {
				rating: Math.max(0, Number(record.mu) - 3 * Number(record.sigma)),
				mu: Number(record.mu), sigma: Number(record.sigma),
				games: Number(record.games) || 0,
				provisional: Number(record.games) < 5
			} : null;
			return json({
				ok: true, importedEvents: imported.events.length,
				totalImportedEvents: venueState.redtoothSkillImport.events.length, skillRating,
				message: skillRating
					? `Imported ${imported.events.length} historical tournaments; STACKS Skill Rating recalculated.`
					: 'Historical results were checked, but Redtooth returned no usable finishing positions for this player.'
			});
		}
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
