import { redirect } from '@sveltejs/kit';
import { getTdSession } from '#lib/server/td-auth.js';

export function load({ cookies }) {
  const session = getTdSession(cookies);
  if (session) redirect(303, '/' + session.venueId);
  return {};
}
