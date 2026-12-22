import { json } from '@sveltejs/kit';
import { isAdminRequest } from '#lib/server/admin.js';
import { listNetworkVenues } from '#lib/server/database.js';
import { getNetworkScanStatus } from '#lib/server/network-scan.js';

export async function GET({ cookies }) {
	if (!isAdminRequest(cookies)) return json({ ok: false, error: 'Unauthorised.' }, { status: 401 });
	const network = getNetworkScanStatus();
	const venues = listNetworkVenues(10000, 0).map((venue) => ({
		...venue,
		eventDay: 'Not listed',
		latestWeek: null,
		uploadStatus: venue.lastError ? 'error' : venue.lastScannedAt ? 'scanned' : 'pending'
	}));
	return json({ ok: true, ...network, checked: network.venueCount, venues });
}

export async function POST({ cookies }) {
	return GET({ cookies });
}
