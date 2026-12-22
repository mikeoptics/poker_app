import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateMikeMark, calculateSkillRatingsFromEvents, getSkillStandings, rankPlayersByPoints, rankTopEightByPoints } from './trueskill.js';

function event(id, placements, index = 1) {
	return { eventId: String(id), yearId: 20, season: 4, weekNumber: index, completedAt: Date.now() + index * 1000, placements };
}

test('ratings are calculated from imported Redtooth finishing positions', () => {
	const { ratings } = calculateSkillRatingsFromEvents([event('one', [
		{ redtoothId: 101, name: 'A', position: 1 },
		{ redtoothId: 102, name: 'B', position: 2 }
	])]);
	assert.ok(ratings['101'].mu > 25);
	assert.ok(ratings['102'].mu < 25);
	assert.equal(ratings['101'].games, 1);
});

test('historical events are applied in chronological order', () => {
	const first = event('first', [
		{ redtoothId: 101, name: 'A', position: 1 },
		{ redtoothId: 102, name: 'B', position: 2 }
	], 1);
	const second = event('second', [
		{ redtoothId: 102, name: 'B', position: 1 },
		{ redtoothId: 101, name: 'A', position: 2 }
	], 2);
	const { ratings } = calculateSkillRatingsFromEvents([second, first]);
	assert.equal(ratings['101'].games, 2);
	assert.equal(ratings['102'].games, 2);
	assert.notEqual(ratings['101'].mu, 25);
});

test('players with tied finishing positions receive symmetric ratings', () => {
	const { ratings } = calculateSkillRatingsFromEvents([event('tie', [
		{ redtoothId: 101, name: 'A', position: 1 },
		{ redtoothId: 102, name: 'B', position: 1 },
		{ redtoothId: 103, name: 'C', position: 3 }
	])]);
	assert.equal(ratings['101'].mu, ratings['102'].mu);
	assert.equal(ratings['101'].sigma, ratings['102'].sigma);
});

test('unlinked and invalid players are excluded', () => {
	const { ratings } = calculateSkillRatingsFromEvents([event('invalid', [
		{ redtoothId: 101, name: 'A', position: 1 },
		{ redtoothId: null, name: 'Guest', position: 2 },
		{ redtoothId: 103, name: 'C', position: 3 }
	])]);
	assert.deepEqual(Object.keys(ratings), ['101', '103']);
});

test('five imported tournaments clear provisional status', () => {
	const events = Array.from({ length: 5 }, (_, index) => event(String(index), [
		{ redtoothId: 101, name: 'A', position: 1 },
		{ redtoothId: 102, name: 'B', position: 2 }
	], index + 1));
	const { standings } = calculateSkillRatingsFromEvents(events);
	const winner = standings.find((row) => row.redtoothId === 101);
	assert.equal(winner.games, 5);
	assert.equal(winner.provisional, false);
});

test('empty Redtooth import produces no ratings', () => {
	const { ratings, standings } = calculateSkillRatingsFromEvents([]);
	assert.deepEqual(ratings, {});
	assert.deepEqual(standings, []);
});

test('equal weekly points share a competition rank, including joint ninth', () => {
	const players = Array.from({ length: 12 }, (_, index) => ({
		redtoothId: index + 1,
		name: `Player ${index + 1}`,
		points: [100, 80, 70, 60, 50, 40, 30, 20, 10, 10, 10, 0][index]
	}));
	const ranked = rankPlayersByPoints(players);
	assert.deepEqual(ranked.filter((player) => player.points === 10).map((player) => player.position), [9, 9, 9]);
	assert.equal(ranked.find((player) => player.points === 0).position, 12);
});

test('all equal scores share first place', () => {
	const ranked = rankPlayersByPoints([
		{ redtoothId: 1, points: 10 },
		{ redtoothId: 2, points: 10 },
		{ redtoothId: 3, points: 10 }
	]);
	assert.deepEqual(ranked.map((player) => player.position), [1, 1, 1]);
});


test('partial results preserve top eight and tie all remaining attendees below them', () => {
	const players = Array.from({ length: 16 }, (_, index) => ({
		redtoothId: index + 1,
		name: `Player ${index + 1}`,
		points: 100 - index * 5
	}));
	const ranked = rankTopEightByPoints(players);
	assert.deepEqual(ranked.slice(0, 8).map((player) => player.position), [1, 2, 3, 4, 5, 6, 7, 8]);
	assert.deepEqual(ranked.slice(8).map((player) => player.position), Array(8).fill(9));
});

test('ties at eighth remain known top-eight results', () => {
	const ranked = rankTopEightByPoints([
		{ redtoothId: 1, points: 100 },
		{ redtoothId: 2, points: 90 },
		{ redtoothId: 3, points: 80 },
		{ redtoothId: 4, points: 70 },
		{ redtoothId: 5, points: 60 },
		{ redtoothId: 6, points: 50 },
		{ redtoothId: 7, points: 40 },
		{ redtoothId: 8, points: 30 },
		{ redtoothId: 9, points: 30 },
		{ redtoothId: 10, points: 20 },
		{ redtoothId: 11, points: 0 }
	]);
	assert.equal(ranked.find((player) => player.redtoothId === 8).position, 8);
	assert.equal(ranked.find((player) => player.redtoothId === 9).position, 8);
	assert.equal(ranked.find((player) => player.redtoothId === 10).position, 9);
	assert.equal(ranked.some((player) => player.redtoothId === 11), false);
});


test('larger fields give a high finish more evidence than a smaller field', () => {
	const now = Date.now();
	const small = calculateSkillRatingsFromEvents([{
		completedAt: now,
		placements: [
			{ redtoothId: 1, name: 'Player', position: 1 },
			{ redtoothId: 2, name: 'S2', position: 2 },
			{ redtoothId: 3, name: 'S3', position: 3 },
			{ redtoothId: 4, name: 'S4', position: 4 }
		]
	}], now).ratings['1'];
	const large = calculateSkillRatingsFromEvents([{
		completedAt: now,
		placements: [
			{ redtoothId: 1, name: 'Player', position: 2 },
			...Array.from({ length: 19 }, (_, index) => ({
				redtoothId: index + 2, name: `L${index + 2}`, position: index === 0 ? 1 : 9
			}))
		]
	}], now).ratings['1'];
	assert.ok(large.mu > small.mu, `20-player second place (${large.mu}) should exceed four-player first (${small.mu})`);
});

test('result influence halves at the 26-week reference point', () => {
	const now = Date.now();
	const placements = [
		{ redtoothId: 1, name: 'A', position: 1 },
		{ redtoothId: 2, name: 'B', position: 2 }
	];
	const recent = calculateSkillRatingsFromEvents([{ completedAt: now, placements }], now).ratings['1'];
	const old = calculateSkillRatingsFromEvents([{ completedAt: now - 26 * 7 * 24 * 60 * 60 * 1000, placements }], now).ratings['1'];
	const recentGain = recent.mu - 25;
	const oldGain = old.mu - 25;
	assert.ok(Math.abs(oldGain / recentGain - 0.5) < 0.01);
});

test('conservative rating falls gradually during inactivity', () => {
	const state = { skillRatings: {
		101: { redtoothId: 101, name: 'A', mu: 30, sigma: 5, games: 10, lastPlayedAt: 1000 }
	} };
	const active = getSkillStandings(state, 1000)[0];
	const absent = getSkillStandings(state, 1000 + 7 * 24 * 60 * 60 * 1000)[0];
	assert.ok(absent.rating < active.rating);
	assert.equal(absent.mu, active.mu);
});


test('paid podium positions receive progressively stronger rating evidence', () => {
	const now = Date.now();
	const placements = [
		{ redtoothId: 1, name: 'First', position: 1 },
		{ redtoothId: 2, name: 'Second', position: 2 },
		{ redtoothId: 3, name: 'Third', position: 3 },
		{ redtoothId: 4, name: 'Fourth', position: 4 },
		{ redtoothId: 5, name: 'Fifth', position: 5 },
		{ redtoothId: 6, name: 'Sixth', position: 6 }
	];
	const { ratings } = calculateSkillRatingsFromEvents([{ completedAt: now, placements }], now);
	assert.ok(ratings['1'].mu > ratings['2'].mu, '1st should receive more rating credit than 2nd');
	assert.ok(ratings['2'].mu > ratings['3'].mu, '2nd should receive more rating credit than 3rd');
	assert.ok(ratings['3'].mu > ratings['4'].mu, '3rd should receive more rating credit than 4th');
	assert.ok(ratings['4'].mu > ratings['5'].mu, '4th should receive more rating credit than 5th');
	assert.ok(ratings['5'].mu > ratings['6'].mu, '5th should receive more rating credit than 6th');
});


test('repeated podium wins outweigh a much larger volume of lower finishes', () => {
	const now = Date.now();
	const events = [];
	for (let week = 1; week <= 20; week++) {
		events.push({
			completedAt: now - (20 - week) * 7 * 24 * 60 * 60 * 1000,
			placements: [
				{ redtoothId: 1, name: 'Consistent lower finisher', position: 4 },
				{ redtoothId: 2, name: 'Volatile winner', position: week <= 5 ? 1 : 9 },
				{ redtoothId: 3, name: 'Field player', position: 2 },
				{ redtoothId: 4, name: 'Field player 2', position: 3 },
				{ redtoothId: 5, name: 'Field player 3', position: 5 },
				{ redtoothId: 6, name: 'Field player 4', position: 6 },
				{ redtoothId: 7, name: 'Field player 5', position: 7 },
				{ redtoothId: 8, name: 'Field player 6', position: 8 }
			]
		});
	}
	const { standings } = calculateSkillRatingsFromEvents(events, now);
	const winner = standings.find((row) => row.redtoothId === 2);
	const regular = standings.find((row) => row.redtoothId === 1);
	assert.ok(winner.rating > regular.rating,
		`five wins plus fifteen missed final tables (${winner.rating}) should outrank twenty fourths (${regular.rating})`);
});

test('multi-season podium results decay substantially across seasons', () => {
	const now = Date.now();
	const placements = [
		{ redtoothId: 1, name: 'Season winner', position: 1 },
		{ redtoothId: 2, name: 'Regular', position: 4 },
		{ redtoothId: 3, name: 'Opponent', position: 2 },
		{ redtoothId: 4, name: 'Opponent 2', position: 3 }
	];
	const recent = calculateSkillRatingsFromEvents([{ completedAt: now, placements }], now).ratings['1'];
	const yearOld = calculateSkillRatingsFromEvents([{ completedAt: now - 52 * 7 * 24 * 60 * 60 * 1000, placements }], now).ratings['1'];
	assert.ok(yearOld.mu - 25 > 0, 'a one-year-old win should still contribute');
	assert.ok(Math.abs((yearOld.mu - 25) / (recent.mu - 25) - 0.25) < 0.01);
});


const WEEK = 7 * 24 * 60 * 60 * 1000;

test('position weighting scales with field size', () => {
	const now = Date.now();
	const makeEvent = (fieldSize) => ({
		completedAt: now,
		placements: Array.from({ length: fieldSize }, (_, index) => ({
			redtoothId: index + 1,
			name: `Player ${index + 1}`,
			position: index === 0 ? 4 : index + 1 <= 8 ? index + 1 : 9
		}))
	});
	const small = calculateSkillRatingsFromEvents([makeEvent(8)], now).ratings['1'];
	const large = calculateSkillRatingsFromEvents([makeEvent(20)], now).ratings['1'];
	assert.ok(large.mu > small.mu, '4th in a 20-player field should carry more evidence than 4th in an 8-player field');
});

test('recent form expires by calendar age rather than last attended event', () => {
	const now = Date.UTC(2026, 11, 22);
	const placements = [
		{ redtoothId: 1, name: 'A', position: 1 },
		{ redtoothId: 2, name: 'B', position: 2 }
	];
	const { ratings } = calculateSkillRatingsFromEvents([
		{ completedAt: now - 8 * WEEK, placements },
		{ completedAt: now - 2 * WEEK, placements: placements.map((item) => ({ ...item, position: item.position === 1 ? 2 : 1 })) }
	], now);
	assert.equal(ratings['1'].recentFormEvents, 1);
	assert.ok(ratings['1'].recentForm < 4);
});

test('an old win remains established evidence but is absent from recent form', () => {
	const now = Date.UTC(2026, 11, 22);
	const placements = [
		{ redtoothId: 1, name: 'A', position: 1 },
		{ redtoothId: 2, name: 'B', position: 2 }
	];
	const { ratings } = calculateSkillRatingsFromEvents([{ completedAt: now - 8 * WEEK, placements }], now);
	assert.equal(ratings['1'].recentForm, null);
	assert.equal(ratings['1'].recentFormEvents, 0);
	assert.ok(ratings['1'].mu > 25, 'the old win remains part of established skill');
});


test('recent skill is blended into the public rating and expires after 21 days', () => {
	const now = Date.now();
	const recent = { completedAt: now - 2 * 86400000, placements: [
		{ redtoothId: 201, name: 'Recent winner', position: 1 },
		{ redtoothId: 202, name: 'Opponent', position: 2 }
	] };
	const stale = { completedAt: now - 22 * 86400000, placements: [
		{ redtoothId: 203, name: 'Stale winner', position: 1 },
		{ redtoothId: 204, name: 'Opponent 2', position: 2 }
	] };
	const result = calculateSkillRatingsFromEvents([recent, stale], now);
	const current = result.standings.find((row) => row.redtoothId === 201);
	const established = result.standings.find((row) => row.redtoothId === 203);
	assert.equal(current.recentSkillEvents, 1);
	assert.ok(current.recentSkill != null);
	const establishedScore = Math.max(0, current.mu - 2 * current.sigma);
	const expectedRecentWeight = 0.30 * (1 / 3);
	assert.ok(Math.abs(current.rating - (establishedScore * (1 - expectedRecentWeight) + current.recentSkill * expectedRecentWeight)) < 1e-9);
	assert.equal(established.recentSkill, null);
	assert.equal(established.recentSkillEvents, 0);
});


test('MMark averages every played week in the rolling 52-week window with 2% weekly decay', () => {
	const now = Date.UTC(2026, 11, 22);
	const events = [
		{ completedAt: now, placements: [
			{ redtoothId: 1, points: 30 }, { redtoothId: 2, points: 10 }
		] },
		{ completedAt: now - WEEK, placements: [
			{ redtoothId: 2, points: 20 }, { redtoothId: 3, points: 10 }
		] },
		{ completedAt: now - 2 * WEEK, placements: [
			{ redtoothId: 1, points: 20 }, { redtoothId: 2, points: 10 }
		] },
		{ completedAt: now - 10 * WEEK, placements: [
			{ redtoothId: 1, points: 40 }
		] },
		{ completedAt: now - 53 * WEEK, placements: [
			{ redtoothId: 1, points: 1000 }
		] }
	];
	const marks = calculateMikeMark(events, now);
	assert.ok(Math.abs(marks.get(1) - ((30 + 20 * 0.98 ** 2 + 40 * 0.98 ** 10) / 3)) < 1e-9);
	assert.ok(Math.abs(marks.get(2) - ((10 + 20 * 0.98) / 2)) < 1e-9);
	assert.ok(Math.abs(marks.get(3) - 10) < 1e-9);
});


test('provisional MMarks are progressively handicapped towards the leaderboard median', () => {
	const standings = [
		{ redtoothId: 1, mikeMark: 100, games: 1 },
		{ redtoothId: 2, mikeMark: 40, games: 5 },
		{ redtoothId: 3, mikeMark: 20, games: 0 },
		{ redtoothId: 4, mikeMark: 60, games: 3 }
	];
	const result = applyMikeMarkHandicap(standings);
	// Median of [20, 40, 60, 100] is 50.
	assert.equal(result[0].mikeMark, 60);
	assert.equal(result[1].mikeMark, 40);
	assert.equal(result[2].mikeMark, 50);
	assert.equal(result[3].mikeMark, 56);
});
