import { json } from '@sveltejs/kit';
import { isAdminRequest } from '#lib/server/admin.js';
import { getNetworkPlayerHistory } from '#lib/server/network-diagnostics.js';

export async function GET({ cookies, url }) {
	if (!isAdminRequest(cookies)) return json({ ok: false, error: 'Unauthorised.' }, { status: 401 });
	const id = Number(url.searchParams.get('id'));
	if (!Number.isSafeInteger(id) || id <= 0) return json({ ok: false, error: 'A valid Redtooth player ID is required.' }, { status: 400 });
	const history = getNetworkPlayerHistory(id);
	if (!history) return json({ ok: false, error: 'Player not found in the network database.' }, { status: 404 });
	return json({ ok: true, ...history });
}
