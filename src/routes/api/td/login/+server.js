import { json } from '@sveltejs/kit';
import { clearTdSession, loginTd, setTdSession } from '#lib/server/td-auth.js';

export async function POST({ request, cookies, fetch }) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid request.' }, { status: 400 }); }
  if (body?.logout === true) { clearTdSession(cookies); return json({ ok: true }); }
  if (typeof body?.username !== 'string' || typeof body?.password !== 'string') {
    return json({ ok: false, error: 'Enter your Redtooth username and password.' }, { status: 400 });
  }
  try {
    const result = await loginTd(body.username.trim(), body.password, fetch);
    if (!result.ok) return json(result, { status: 401 });
    setTdSession(cookies, result.session);
    return json({ ok: true, venueId: result.session.venueId, venueName: result.session.venueName });
  } catch (error) {
    console.error('TD authentication failed:', error);
    return json({ ok: false, error: 'Unable to sign in to Redtooth at the moment. Try again shortly.' }, { status: 502 });
  }
}
