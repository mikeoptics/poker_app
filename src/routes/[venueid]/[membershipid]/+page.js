/** @type {import('./$types').PageLoad} */
export function load({ params }) {
	return {
		venueId: String(params.venueid ?? ''),
		membershipId: String(params.membershipid ?? '')
	};
}
