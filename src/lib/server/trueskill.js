/**
 * Venue-scoped TrueSkill-style ratings for completed STACKS tournaments.
 *
 * Each player's skill is a Gaussian distribution (mu, sigma). We use the
 * standard TrueSkill 1v1 truncated-Gaussian update on adjacent finishing
 * positions, by applying adjacent-rank factors symmetrically to pre-match
 * beliefs, approximating a multi-player ranking factor graph. The conservative public score is mu - 3*sigma.
 *
 * Redtooth membership IDs are the stable identity key. Guests and unlinked
 * players are deliberately excluded rather than guessed from display names.
 */
const MU = 25;
const SIGMA = 25 / 3;
const BETA = 25 / 6;
const TAU = 25 / 300;
const CONSERVATIVE_K = 3;
const MIN_SIGMA = 0.0001;

function normalPdf(value) {
	return Math.exp(-0.5 * value * value) / Math.sqrt(2 * Math.PI);
}

// Abramowitz-Stegun approximation; sufficient for stable rating updates.
function normalCdf(value) {
	const x = Math.abs(value);
	const t = 1 / (1 + 0.2316419 * x);
	const d = 0.3989422804014327 * Math.exp(-x * x / 2);
	const probability = 1 - d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
	return value >= 0 ? probability : 1 - probability;
}

function applyMatch(ratings, placements, playedAt) {
	const ranked = placements
		.filter((item) => Number.isSafeInteger(Number(item.redtoothId)) && Number(item.redtoothId) > 0 && Number.isInteger(Number(item.position)) && Number(item.position) > 0)
		.sort((a, b) => Number(a.position) - Number(b.position));
	const groups = [];
	for (const player of ranked) {
		const position = Number(player.position);
		let group = groups[groups.length - 1];
		if (!group || group.position !== position) {
			group = { position, players: [] };
			groups.push(group);
		}
		const id = String(Number(player.redtoothId));
		if (group.players.some((item) => item.id === id)) continue;
		let rating = ratings[id];
		if (!rating) rating = ratings[id] = { redtoothId: Number(id), name: String(player.name ?? 'Player'), mu: MU, sigma: SIGMA, games: 0, lastPlayedAt: null };
		rating.name = String(player.name ?? rating.name ?? 'Player');
		rating.sigma = Math.sqrt(rating.sigma ** 2 + TAU ** 2);
		group.players.push({ id, rating });
	}
	if (groups.length < 2) return;

	// Adjacent finishing groups are the ranking factors in this multi-player
	// approximation. Apply each factor once from the pre-match beliefs so tied
	// players receive symmetric updates and evidence is not double-counted.
	const changes = new Map();
	const accumulate = (rating, muDelta, varianceDelta) => {
		const current = changes.get(rating.redtoothId) ?? { mu: 0, variance: 0 };
		current.mu += muDelta;
		current.variance += varianceDelta;
		changes.set(rating.redtoothId, current);
	};
	for (let index = 0; index < groups.length - 1; index++) {
		for (const winner of groups[index].players) {
			for (const loser of groups[index + 1].players) {
				const a = winner.rating, b = loser.rating;
				const c = Math.sqrt(a.sigma ** 2 + b.sigma ** 2 + 2 * BETA ** 2);
				const t = (a.mu - b.mu) / c;
				const v = normalPdf(t) / Math.max(1e-12, normalCdf(t));
				const w = v * (v + t);
				const aVariance = a.sigma ** 2, bVariance = b.sigma ** 2;
				accumulate(a, (aVariance / c) * v, -(aVariance ** 2 / (c * c)) * w);
				accumulate(b, -(bVariance / c) * v, -(bVariance ** 2 / (c * c)) * w);
			}
		}
	}
	for (const group of groups) for (const item of group.players) {
		const change = changes.get(item.rating.redtoothId);
		if (!change) continue;
		item.rating.mu += change.mu;
		item.rating.sigma = Math.max(MIN_SIGMA, Math.sqrt(Math.max(MIN_SIGMA ** 2, item.rating.sigma ** 2 + change.variance)));
	}
	for (const group of groups) {
		for (const item of group.players) {
			item.rating.games += 1;
			item.rating.lastPlayedAt = playedAt;
		}
	}
}

/**
 * Rebuild ratings from the venue's completed tournament history. Rebuilding
 * makes late placement corrections and restored players safe and repeatable.
 * Mutates state and returns the sorted leaderboard.
 * @param {any} state
 * @param {string|number} venueId
 */
export function refreshSkillRatings(state, venueId) {
	state.skillHistory = Array.isArray(state.skillHistory) ? state.skillHistory : [];
	state.skillRatings = state.skillRatings && typeof state.skillRatings === 'object' ? state.skillRatings : {};
	state.tournamentId = String(state.tournamentId || `${venueId}-${Date.now()}`);

	const players = Array.isArray(state.players) ? state.players : [];
	const activePlayers = players.filter((player) => !player.eliminated);
	const tournamentHasStarted = Boolean(state.tournamentStarted || state.running || players.some((player) => player.eliminated));
	const completed = players.length >= 2 && (activePlayers.length === 0 || (activePlayers.length === 1 && tournamentHasStarted));
	const currentEventIndex = state.skillHistory.findIndex((event) => event.tournamentId === state.tournamentId);
	if (state.redtoothWeek?.demoMode || !completed) {
		if (currentEventIndex >= 0) state.skillHistory.splice(currentEventIndex, 1);
	} else {
		// STACKS keeps the champion active. The last remaining player is first;
		// eliminations are then ordered newest-to-oldest for 2nd, 3rd, etc.
		const eliminated = [...players].filter((player) => player.eliminated)
			.sort((a, b) => Number(b.eliminatedAt) - Number(a.eliminatedAt));
		const finishers = activePlayers.length === 1
			? [{ ...activePlayers[0], position: 1 }, ...eliminated.map((player, index) => ({ ...player, position: index + 2 }))]
			: eliminated.map((player, index) => ({ ...player, position: index + 1 }));
		const ordered = finishers
			.map((player) => ({
				redtoothId: Number(player.redtoothId),
				name: String(player.name ?? 'Player'),
				position: Number(player.position),
				eliminatedAt: Number(player.eliminatedAt)
			}))
			.filter((player) => !player.guest && Number.isSafeInteger(player.redtoothId) && player.redtoothId > 0)
			.filter((player) => Number.isInteger(player.position) && player.position > 0);
		const unique = new Map();
		for (const player of ordered) if (!unique.has(player.redtoothId)) unique.set(player.redtoothId, player);
		const placements = [...unique.values()];
		if (placements.length >= 2) {
			const event = {
				tournamentId: state.tournamentId,
				completedAt: Number(state.skillHistory[currentEventIndex]?.completedAt) || Number(state.completedAt) || Date.now(),
				placements
			};
			if (currentEventIndex >= 0) state.skillHistory[currentEventIndex] = event;
			else state.skillHistory.push(event);
		} else if (currentEventIndex >= 0) {
			state.skillHistory.splice(currentEventIndex, 1);
		}
	}

	const ratings = {};
	const history = [...state.skillHistory].sort((a, b) => Number(a.completedAt) - Number(b.completedAt));
	for (const event of history) applyMatch(ratings, Array.isArray(event.placements) ? event.placements : [], Number(event.completedAt) || Date.now());
	state.skillRatings = ratings;
	return getSkillStandings(state);
}

/** @param {any} state */
export function getSkillStandings(state) {
	return Object.values(state?.skillRatings ?? {})
		.map((rating) => ({
			redtoothId: Number(rating.redtoothId),
			name: String(rating.name ?? 'Player'),
			mu: Number(rating.mu) || MU,
			sigma: Number(rating.sigma) || SIGMA,
			rating: Math.max(0, Number(rating.mu) - CONSERVATIVE_K * Number(rating.sigma)),
			games: Number(rating.games) || 0,
			provisional: Number(rating.games) < 5
		}))
		.sort((a, b) => b.rating - a.rating || b.mu - a.mu || a.name.localeCompare(b.name))
		.map((item, index) => ({ ...item, position: index + 1 }));
}


/**
 * Calculate ratings exclusively from imported Redtooth finishing-position
 * records. No STACKS tournament state or skillHistory is consulted.
 * @param {Array<{completedAt?: number, yearId?: number, season?: number, weekNumber?: number, placements: Array<{redtoothId:number|string,name?:string,position:number}>}>} events
 */
export function calculateSkillRatingsFromEvents(events = []) {
	const ratings = {};
	const orderedEvents = [...events].sort((a, b) => {
		const order = (event) => Number(event.yearId || 0) * 10000 + Number(event.season || 0) * 100 + Number(event.weekNumber || 0);
		return order(a) - order(b) || Number(a.completedAt || 0) - Number(b.completedAt || 0);
	});
	for (const event of orderedEvents) {
		applyMatch(ratings, Array.isArray(event.placements) ? event.placements : [], Number(event.completedAt) || Date.now());
	}
	return {
		ratings,
		standings: getSkillStandings({ skillRatings: ratings })
	};
}
