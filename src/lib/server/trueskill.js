/**
 * Venue-scoped TrueSkill-style ratings for completed STACKS tournaments.
 *
 * Each player's skill is a Gaussian distribution (mu, sigma). Every attendee
 * is compared with every other attendee using a TrueSkill-style truncated-
 * Gaussian factor. Updates use pre-tournament beliefs and are weighted by
 * field size and the age of the result. The public score is mu - 2*sigma.
 *
 * Redtooth membership IDs are the stable identity key. Guests and unlinked
 * players are deliberately excluded rather than guessed from display names.
 */
const MU = 25;
const SIGMA = 25 / 3;
const BETA = 25 / 6;
const TAU = 25 / 300;
// Inactivity increases uncertainty without directly erasing established skill.
const INACTIVITY_TAU_PER_SQRT_WEEK = 25 / 30;
const WEEK = 7 * 24 * 60 * 60 * 1000;
// Exponential decay: evidence halves every 26 weeks. Older results
// lose influence materially faster than under the previous long-tail model.
const RESULT_HALF_LIFE_WEEKS = 26;
const RESULT_DECAY_EXPONENT = 1;
const RECENT_FORM_WINDOW_WEEKS = 3;
const CONSERVATIVE_K = 2;
const MIN_SIGMA = 0.0001;

// Podium finishes are paid positions and should carry disproportionate
// evidence. The multiplier applies to the comparison made by that finishing
// group, so a win over the field from 1st is more meaningful than a lower
// finishing group's win over the players beneath it.
const LOWER_FINISH_EVIDENCE_WEIGHT = 0.05;

function positionEvidenceWeight(position, fieldSize) {
	if (position > 8) return LOWER_FINISH_EVIDENCE_WEIGHT;
	const proportionBeaten = (fieldSize - position) / Math.max(1, fieldSize - 1);
	return 0.05 + 3.95 * proportionBeaten ** 2;
}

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

function applyMatch(ratings, placements, playedAt, recencyWeight = 1) {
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

	// Every player is compared with every other attendee. The TrueSkill
	// truncated-normal factor estimates the probability of beating each
	// opponent from the ratings that existed before this tournament. Beating
	// a stronger opponent is therefore more informative than beating a
	// substantially weaker one.
	//
	// The number of comparisons makes field size matter: a second-place
	// finish in a 20-player field beats 18 opponents, while a win in a
	// four-player field beats only three. sqrt(N-1) normalization prevents
	// large fields from dominating ratings linearly.
	const fieldSize = groups.reduce((total, group) => total + group.players.length, 0);
	const factorWeight = 1 / Math.sqrt(Math.max(1, fieldSize - 1));
	const changes = new Map();
	const accumulate = (rating, muDelta, varianceDelta) => {
		const current = changes.get(rating.redtoothId) ?? { mu: 0, variance: 0 };
		// Mean evidence scales with sqrt(field size); variance information uses
		// the squared factor weight to avoid treating correlated opponents as
		// independent certainty and collapsing sigma in large fields.
		current.mu += muDelta * factorWeight * recencyWeight;
		current.variance += varianceDelta * factorWeight ** 2 * recencyWeight;
		changes.set(rating.redtoothId, current);
	};
	for (let winnerIndex = 0; winnerIndex < groups.length - 1; winnerIndex++) {
		const winnerGroup = groups[winnerIndex];
		const placementWeight = positionEvidenceWeight(winnerGroup.position, fieldSize);
		for (let loserIndex = winnerIndex + 1; loserIndex < groups.length; loserIndex++) {
			for (const winner of winnerGroup.players) {
				for (const loser of groups[loserIndex].players) {
					const a = winner.rating, b = loser.rating;
					const c = Math.sqrt(a.sigma ** 2 + b.sigma ** 2 + 2 * BETA ** 2);
					const t = (a.mu - b.mu) / c;
					// This is an expectation-aware update: favourites gain less
					// for an expected result; an upset produces a larger update.
					const v = normalPdf(t) / Math.max(1e-12, normalCdf(t));
					const w = v * (v + t);
					const aVariance = a.sigma ** 2, bVariance = b.sigma ** 2;
					accumulate(a, (aVariance / c) * v * placementWeight, -(aVariance ** 2 / (c * c)) * w * placementWeight);
					accumulate(b, -(bVariance / c) * v * placementWeight, -(bVariance ** 2 / (c * c)) * w * placementWeight);
				}
			}
		}
	}
	for (const group of groups) {
		for (const item of group.players) {
			const change = changes.get(item.rating.redtoothId);
			if (!change) continue;
			item.rating.mu += change.mu;
			item.rating.sigma = Math.max(MIN_SIGMA, Math.sqrt(Math.max(MIN_SIGMA ** 2, item.rating.sigma ** 2 + change.variance)));
		}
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
				rating: (() => {
				const established = Math.max(0, mu - CONSERVATIVE_K * sigma);
				const recent = Number(rating.recentSkill);
				const confidence = Math.max(0, Math.min(1, Number(rating.recentSkillConfidence) || 0));
				const recentWeight = 0.30 * confidence;
				return Number.isFinite(recent) ? established * (1 - recentWeight) + recent * recentWeight : established;
			})(),
				games: Number(rating.games) || 0,
				provisional: Number(rating.games) < 5,
				recentSkill: rating.recentSkill != null && Number.isFinite(Number(rating.recentSkill)) ? Number(rating.recentSkill) : null,
				recentSkillEvents: Number(rating.recentSkillEvents) || 0,
				recentSkillConfidence: Number(rating.recentSkillConfidence) || 0,
				recentForm: rating.recentForm != null && Number.isFinite(Number(rating.recentForm)) ? Number(rating.recentForm) : null,
				recentFormEvents: Number(rating.recentFormEvents) || 0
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
function calculateBaseRatings(events = [], asOf = Date.now()) {
	const ratings = {};
	const orderedEvents = [...events].sort((a, b) => {
		const order = (event) => Number(event.yearId || 0) * 10000 + Number(event.season || 0) * 100 + Number(event.weekNumber || 0);
		return order(a) - order(b) || Number(a.completedAt || 0) - Number(b.completedAt || 0);
	});
	for (const event of orderedEvents) {
		const fallback = Date.UTC(2000 + Number(event.yearId || 0), Number(event.season || 1) - 1, 1) + Math.max(0, Number(event.weekNumber || 1) - 1) * WEEK;
		const playedAt = Number(event.completedAt) || fallback;
		const ageWeeks = Math.max(0, (Number(asOf) - playedAt) / WEEK);
		const recencyWeight = Math.exp(-Math.LN2 * Math.pow(ageWeeks / RESULT_HALF_LIFE_WEEKS, RESULT_DECAY_EXPONENT));
		applyMatch(ratings, Array.isArray(event.placements) ? event.placements : [], playedAt, recencyWeight);
	}
	return ratings;
}


/**
 * MikeMark: mean of the last three completed venue weeks. Actual weekly
 * points receive an 8% compounded age reduction. If a player did not attend,
 * substitute that week's venue average, excluding the player (who is absent).
 * Weeks without a completed/imported venue result are not included.
 */
export function calculateMikeMark(events = [], asOf = Date.now()) {
	const weeks = new Map();
	const players = new Map();
	for (const event of events) {
		const playedAt = Number(event.completedAt);
		if (!Number.isFinite(playedAt) || playedAt > Number(asOf)) continue;
		const ageWeeks = Math.round((Number(asOf) - playedAt) / WEEK);
		if (ageWeeks < 0 || ageWeeks > 2) continue;
		const scores = new Map();
		for (const player of Array.isArray(event.placements) ? event.placements : []) {
			const id = Number(player.redtoothId);
			const points = Number(player.points);
			if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(points) || points <= 0) continue;
			scores.set(id, points);
			players.set(id, true);
		}
		if (scores.size) weeks.set(ageWeeks, scores);
	}
	const averages = new Map([...weeks].map(([age, scores]) => {
		const total = [...scores.values()].reduce((sum, points) => sum + points, 0);
		return [age, { scores, average: total / scores.size }];
	}));
	return new Map([...players.keys()].map((id) => {
		let total = 0;
		let count = 0;
		for (const [age, week] of averages) {
			// An attendee's actual result is used; an absent player receives the
			// average of that venue's attendees for the same completed week.
			const points = week.scores.has(id) ? week.scores.get(id) : week.average;
			total += points * Math.pow(0.92, age);
			count += 1;
		}
		return [id, count ? total / count : null];
	}));
}

/**
 * Pull provisional MMarks towards the leaderboard median until five games
 * have been recorded, reducing extreme scores from very small samples.
 */
export function applyMikeMarkHandicap(standings = [], minimumGames = 5) {
	const scores = standings.map((player) => Number(player.mikeMark)).filter(Number.isFinite).sort((a, b) => a - b);
	if (!scores.length) return standings;
	const middle = Math.floor(scores.length / 2);
	const baseline = scores.length % 2 ? scores[middle] : (scores[middle - 1] + scores[middle]) / 2;
	return standings.map((player) => {
		if (player.mikeMark == null || !Number.isFinite(Number(player.mikeMark))) return player;
		const games = Math.max(0, Number(player.games) || 0);
		if (games >= minimumGames) return player;
		const confidence = games / minimumGames;
		return { ...player, mikeMark: baseline + (Number(player.mikeMark) - baseline) * confidence };
	});
}

export function calculateSkillRatingsFromEvents(events = [], asOf = Date.now()) {
	const allEvents = Array.isArray(events) ? events : [];
	const ratings = calculateBaseRatings(allEvents, asOf);
	const recentCutoff = Number(asOf) - RECENT_FORM_WINDOW_WEEKS * WEEK;
	const recentEvents = allEvents.filter((event) => {
		const fallback = Date.UTC(2000 + Number(event.yearId || 0), Number(event.season || 1) - 1, 1) + Math.max(0, Number(event.weekNumber || 1) - 1) * WEEK;
		const playedAt = Number(event.completedAt) || fallback;
		return playedAt >= recentCutoff && playedAt <= Number(asOf);
	});
	// Separate recent-only replay on the same prior and model keeps the estimate
	// on the established TrueSkill scale without counting those results twice.
	const recentRatings = calculateBaseRatings(recentEvents, asOf);
	for (const [id, rating] of Object.entries(ratings)) {
		const recent = recentRatings[id];
		rating.recentForm = null;
		rating.recentFormEvents = recent?.games ?? 0;
		if (recent) {
			rating.recentSkill = Math.max(0, recent.mu - CONSERVATIVE_K * recent.sigma);
			rating.recentSkillConfidence = recent.games / (recent.games + 2);
		} else {
			rating.recentSkill = null;
			rating.recentSkillConfidence = 0;
		}
	}
	return { ratings, standings: getSkillStandings({ skillRatings: ratings }, asOf) };
}
