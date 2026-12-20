import { json } from '@sveltejs/kit';
import { isAdminRequest } from '#lib/server/admin.js';
import { getNetworkScanStatus, startNetworkScan } from '#lib/server/network-scan.js';

export async function GET({ cookies }) {
	if (!isAdminRequest(cookies)) return json({ ok: false, error: 'Unauthorised.' }, { status: 401 });
	return json({ ok: true, ...getNetworkScanStatus() });
}

export async function POST({ cookies }) {
	if (!isAdminRequest(cookies)) return json({ ok: false, error: 'Unauthorised.' }, { status: 401 });
	return json({ ok: true, ...startNetworkScan(true) }, { status: 202 });
}
