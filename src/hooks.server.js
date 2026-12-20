import { ensureNetworkScheduler } from '#lib/server/network-scan.js';

/** Start the persistent Redtooth network updater when the Node server receives its first request. */
export async function handle({ event, resolve }) {
	ensureNetworkScheduler();
	return resolve(event);
}
