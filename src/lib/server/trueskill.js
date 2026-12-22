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
// Skill uncertainty grows during inactivity. At roughly one year away,
// process noise adds about six points of sigma, making recent results more
// influential without deleting the player's established skill estimate.
const INACTIVITY_TAU_PER_SQRT_WEEK = 25 / 30;
const WEEK = 7 * 24 * 60 * 60 * 1000;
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
		if (Number.isFinite(rating.lastPlayedAt) && playedAt > rating.lastPlayedAt) {
			const inactiveWeeks = (playedAt - rating.lastPlayedAt) / WEEK;
			rating.sigma = Math.sqrt(rating.sigma ** 2 + INACTIVITY_TAU_PER_SQRT_WEEK ** 2 * inactiveWeeks);
		}
		rating.sigma = Math.sqrt(rating.sigma ** 2 + TAU ** 2);
		group.players.push({ id, rating });
	}
	if (groups.length < 2) return;

	// Compare every pair of players whose finishing positions differ.
	// This lets a win over a 20-player field carry more evidence than a win
	// over a 6-player field. Pairwise factors are correlated in a ranking, so
	// scale each factor by 1/sqrt(field size - 1) to grow evidence with field
	// size without allowing large tournaments to dominate linearly.
	const fieldSize = groups.reduce((total, group) => total + group.players.length, 0);
	const factorWeight = 1 / Math.sqrt(Math.max(1, fieldSize - 1));
	const changes = new Map();
	const accumulate = (rating, muDelta, varianceDelta) => {
		const current = changes.get(rating.redtoothId) ?? { mu: 0, variance: 0 };
		current.mu += muDelta * factorWeight;
		current.variance += varianceDelta * factorWeight;
		changes.set(rating.redtoothId, current);
	};
	for (let winnerIndex = 0; winnerIndex < groups.length - 1; winnerIndex++) {
		for (let loserIndex = winnerIndex + 1; loserIndex < groups.length; loserIndex++) {
			for (const winner of groups[winnerIndex].players) {
				for (const loser of groups[loserIndex].players) {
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

/** @param {any} state */
export function getSkillStandings(state, asOf = Date.now()) {
	return Object.values(state?.skillRatings ?? {})
		.map((rating) => {
			const mu = Number(rating.mu) || MU;
			const baseSigma = Number(rating.sigma) || SIGMA;
			const lastPlayedAt = Number(rating.lastPlayedAt) || null;
			const inactiveWeeks = lastPlayedAt ? Math.max(0, (asOf - lastPlayedAt) / WEEK) : 0;
			// Apply a small ongoing inactivity penalty to the conservative score.
			// Uncertainty grows while absent; the underlying skill estimate is retained.
			const sigma = Math.sqrt(baseSigma ** 2 + INACTIVITY_TAU_PER_SQRT_WEEK ** 2 * inactiveWeeks);
			return {
				redtoothId: Number(rating.redtoothId),
				name: String(rating.name ?? 'Player'),
				mu,
				sigma,
				rating: Math.max(0, mu - CONSERVATIVE_K * sigma),
				games: Number(rating.games) || 0,
				provisional: Number(rating.games) < 5
			};
		})
		.sort((a, b) => b.rating - a.rating || b.mu - a.mu || a.name.localeCompare(b.name))
		.map((item, index) => ({ ...item, position: index + 1 }));
}



/**
 * Convert Redtooth weekly points into inferred competition ranks.
 * Equal scores share the same position; the next position skips the tied places.
 * e.g. eight higher scores means every player on 10 points is joint 9th.
 */
export function rankPlayersByPoints(players = []) {
	const unique = new Map();
	for (const player of players) {
		const id = Number(player.redtoothId);
		const points = Number(player.points);
		if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(points) || points < 0) continue;
		if (!unique.has(id)) unique.set(id, { ...player, redtoothId: id, points });
	}
	const ranked = [...unique.values()];
	return ranked.map((player) => ({
		...player,
		position: 1 + ranked.filter((other) => other.points > player.points).length
	})).sort((a, b) => a.position - b.position || a.redtoothId - b.redtoothId);
}

/**
 * Build a partial tournament result from Redtooth weekly points.
 * Positive points identify attendees. Only the top eight positions are known;
 * all other attendees are retained as one tied lower group, never assigned
 * invented finishing positions. Ties at eighth are kept in the top group.
 */
export function rankTopEightByPoints(players = []) {
	const attendees = rankPlayersByPoints(players.filter((player) => Number(player.points) > 0));
	const knownTopEight = attendees.filter((player) => player.position <= 8);
	if (!knownTopEight.length) return [];
	const lowerGroupPosition = Math.max(9, ...knownTopEight.map((player) => player.position + 1));
	return attendees.map((player) => ({
		...player,
		position: player.position <= 8 ? player.position : lowerGroupPosition
	}));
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
		// Event timestamps must be supplied by the source data. A deterministic
		// fallback keeps rebuilds reproducible when older records lack one.
		const fallback = Date.UTC(2000 + Number(event.yearId || 0), Number(event.season || 1) - 1, 1) + Math.max(0, Number(event.weekNumber || 1) - 1) * WEEK;
		applyMatch(ratings, Array.isArray(event.placements) ? event.placements : [], Number(event.completedAt) || fallback);
	}
	return {
		ratings,
		standings: getSkillStandings({ skillRatings: ratings })
	};
}
