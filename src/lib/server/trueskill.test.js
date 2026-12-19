import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateSkillRatingsFromEvents } from './trueskill.js';

function event(id, placements, index = 1) {
	return { eventId: String(id), yearId: 20, season: 4, weekNumber: index, completedAt: 200000 + index, placements };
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
