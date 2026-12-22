import { json } from '@sveltejs/kit';
import { isAdminRequest } from '#lib/server/admin.js';
import { listNetworkRatings, listNetworkVenues } from '#lib/server/database.js';

export async function GET({ cookies, url }) {
	if (!isAdminRequest(cookies)) return json({ ok: false, error: 'Unauthorised.' }, { status: 401 });
	const query = (url.searchParams.get('q') || '').trim().slice(0, 100);
	const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
	const venueId = (url.searchParams.get('venueId') || '').trim().slice(0, 32);
	const result = listNetworkRatings({ query, limit, venueId });
	const venues = listNetworkVenues(10000, 0).map(({ venueId, venueName }) => ({ venueId, venueName }));
	return json({ ok: true, ...result, venueId, venues });
}
