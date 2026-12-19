import test from 'node:test';
import assert from 'node:assert/strict';
import { refreshSkillRatings, getSkillStandings } from './trueskill.js';

function completed(players, id = 'venue-1-event-1') {
	const state = {
		tournamentId: id,
		players: players.map((player, index) => ({
			id: index + 1, name: player.name, redtoothId: player.id,
			guest: Boolean(player.guest), eliminated: true,
			eliminatedAt: players.length - player.position + 1
		})),
		redtoothWeek: { gameId: 100 }
	};
	refreshSkillRatings(state, 1);
	return state;
}

test('new players begin provisional with zero conservative rating', () => {
	const state = completed([{ id: 101, name: 'A', position: 1 }, { id: 102, name: 'B', position: 2 }]);
	const rows = getSkillStandings(state);
	assert.equal(rows.length, 2);
	assert.ok(rows.every((row) => row.provisional));
	assert.ok(rows.every((row) => row.rating >= 0));
});

test('a winner gains skill estimate relative to the lower finisher', () => {
	const state = completed([{ id: 101, name: 'A', position: 1 }, { id: 102, name: 'B', position: 2 }]);
	const a = state.skillRatings['101'];
	const b = state.skillRatings['102'];
	assert.ok(a.mu > 25);
	assert.ok(b.mu < 25);
	assert.ok(a.sigma < 25 / 3);
	assert.ok(b.sigma < 25 / 3);
});

test('ties are not arbitrarily ordered against each other', () => {
	const state = completed([
		{ id: 101, name: 'A', position: 1 },
		{ id: 102, name: 'B', position: 1 },
		{ id: 103, name: 'C', position: 3 }
	]);
	assert.equal(state.skillRatings['101'].mu, state.skillRatings['102'].mu);
	assert.equal(state.skillRatings['101'].sigma, state.skillRatings['102'].sigma);
});

test('guest and unlinked players are excluded', () => {
	const state = completed([
		{ id: 101, name: 'A', position: 1 },
		{ id: 102, name: 'Guest', position: 2, guest: true },
		{ id: null, name: 'Unlinked', position: 3 }
	]);
	assert.deepEqual(Object.keys(state.skillRatings), []);
});

test('reprocessing the same completed tournament is idempotent', () => {
	const state = completed([{ id: 101, name: 'A', position: 1 }, { id: 102, name: 'B', position: 2 }]);
	const first = JSON.stringify(state.skillRatings);
	refreshSkillRatings(state, 1);
	assert.equal(JSON.stringify(state.skillRatings), first);
	assert.equal(state.skillHistory.length, 1);
});

test('restoring a player removes the unfinished result from ratings', () => {
	const state = completed([{ id: 101, name: 'A', position: 1 }, { id: 102, name: 'B', position: 2 }]);
	state.players[0].eliminated = false;
	refreshSkillRatings(state, 1);
	assert.equal(state.skillHistory.length, 0);
	assert.deepEqual(Object.keys(state.skillRatings), []);
});

test('uncertainty falls and provisional status clears with repeated results', () => {
	const state = completed([{ id: 101, name: 'A', position: 1 }, { id: 102, name: 'B', position: 2 }]);
	for (let game = 2; game <= 5; game++) {
		state.tournamentId = `venue-1-event-${game}`;
		state.players[0].eliminatedAt += 10;
		state.players[1].eliminatedAt += 10;
		refreshSkillRatings(state, 1);
	}
	const winner = getSkillStandings(state).find((row) => row.redtoothId === 101);
	assert.equal(winner.games, 5);
	assert.equal(winner.provisional, false);
	assert.ok(winner.sigma < 25 / 3);
});

test('the single remaining active player is recorded as tournament winner', () => {
	const state = {
		tournamentId: 'venue-1-winner-active',
		tournamentStarted: true,
		players: [
			{ id: 1, name: 'Champion', redtoothId: 101, eliminated: false },
			{ id: 2, name: 'Runner-up', redtoothId: 102, eliminated: true, eliminatedAt: 200 },
			{ id: 3, name: 'Third', redtoothId: 103, eliminated: true, eliminatedAt: 100 }
		]
	};
	refreshSkillRatings(state, 1);
	assert.equal(state.skillHistory.length, 1);
	assert.deepEqual(state.skillHistory[0].placements.map((player) => [player.redtoothId, player.position]), [
		[101, 1], [102, 2], [103, 3]
	]);
	assert.ok(state.skillRatings['101'].mu > state.skillRatings['102'].mu);
});

test('one remaining player is not treated as a completed game before the tournament starts', () => {
	const state = {
		tournamentId: 'venue-1-not-started',
		players: [
			{ id: 1, name: 'A', redtoothId: 101, eliminated: false },
			{ id: 2, name: 'B', redtoothId: 102, eliminated: true, eliminatedAt: 100 }
		]
	};
	refreshSkillRatings(state, 1);
	assert.equal(state.skillHistory.length, 0);
});
