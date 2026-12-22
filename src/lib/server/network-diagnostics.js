import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const database = new DatabaseSync(path.join(PROJECT_ROOT, '.data', 'poker.sqlite'), { readOnly: true });

export function getNetworkPlayerHistory(membershipId) {
	const id = Number(membershipId);
	if (!Number.isSafeInteger(id) || id <= 0) return null;
	const player = database.prepare('SELECT membership_id AS redtoothId, name FROM network_players WHERE membership_id = ?').get(id);
	if (!player) return null;
	const finishes = database.prepare(`
		SELECT f.venue_id AS venueId, COALESCE(v.venue_name, f.venue_id) AS venueName,
			f.year_id AS yearId, f.season, f.week_number AS weekNumber,
			f.points, f.position, f.updated_at AS updatedAt
		FROM network_finishes f
		LEFT JOIN network_venues v ON v.venue_id = f.venue_id
		WHERE f.membership_id = ?
		ORDER BY f.year_id DESC, f.season DESC, f.week_number DESC, f.venue_id
	`).all(id);
	const graphs = database.prepare(`
		SELECT g.venue_id AS venueId, COALESCE(v.venue_name, g.venue_id) AS venueName,
			g.year_id AS yearId, g.season, g.graph_json AS graphJson, g.updated_at AS updatedAt
		FROM network_player_graphs g
		LEFT JOIN network_venues v ON v.venue_id = g.venue_id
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
		else item.finishes.push({ weekNumber: Number(row.weekNumber), points: Number(row.points),
			position: Number(row.position) });
	}
	return {
		player: { redtoothId: Number(player.redtoothId), name: String(player.name) },
		summary: { finishRecords: finishes.length, graphSeasons: graphs.length,
			venues: new Set([...graphs, ...finishes].map((item) => item.venueId)).size,
			firstFinish: finishes.length ? Math.min(...finishes.map((item) => Number(item.updatedAt))) : null },
		seasons: [...seasons.values()].sort((a, b) => b.yearId - a.yearId || b.season - a.season ||
			a.venueName.localeCompare(b.venueName)).map((item) => ({
				...item,
				finishes: item.finishes.sort((a, b) => a.weekNumber - b.weekNumber),
				graphWeeks: item.graphWeeks.sort((a, b) => a.weekNumber - b.weekNumber)
			}))
	};
}
