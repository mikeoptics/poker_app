import { json } from '@sveltejs/kit';
import { isAdminRequest } from '#lib/server/admin.js';
import { getNetworkPlayerHistory } from '#lib/server/network-diagnostics.js';
import { getNetworkRatingEvents } from '#lib/server/database.js';

export async function GET({ cookies, url }) {
	if (!isAdminRequest(cookies)) return json({ ok: false, error: 'Unauthorised.' }, { status: 401 });
	const id = Number(url.searchParams.get('id'));
	if (!Number.isSafeInteger(id) || id <= 0) return json({ ok: false, error: 'A valid Redtooth player ID is required.' }, { status: 400 });
	const history = getNetworkPlayerHistory(id);
	const venueId = (url.searchParams.get('venueId') || '').trim();
	const now = Date.now();
	const windowStart = now - 52 * 7 * 24 * 60 * 60 * 1000;
	const mmarkHistory = getNetworkRatingEvents()
		.filter((event) => (!venueId || event.venueId === venueId) && event.completedAt >= windowStart && event.completedAt <= now)
		.flatMap((event) => event.placements
			.filter((player) => Number(player.redtoothId) === id && Number(player.points) > 0)
			.map((player) => {
				const ageWeeks = Math.floor((now - event.completedAt) / (7 * 24 * 60 * 60 * 1000));
				return { venueId: event.venueId, yearId: event.yearId, season: event.season, weekNumber: event.weekNumber,
					completedAt: event.completedAt, points: Number(player.points), ageWeeks,
						decayedScore: Number(player.points) * Math.pow(0.98, ageWeeks) };
			})
		).sort((a, b) => a.completedAt - b.completedAt || a.venueId.localeCompare(b.venueId));
	if (!history) return json({ ok: false, error: 'Player not found in the network database.' }, { status: 404 });
	return json({ ok: true, ...history, mmarkHistory });
}
