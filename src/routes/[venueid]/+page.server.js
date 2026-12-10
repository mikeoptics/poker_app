import { redirect } from '@sveltejs/kit';
import { requireTdSession } from '$lib/server/td-auth.js';

export function load({ cookies, params }) {
  if (!requireTdSession(cookies, params.venueid)) redirect(303, '/');
  return {};
}
