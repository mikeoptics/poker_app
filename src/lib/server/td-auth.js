import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const REDTOOTH_LOGIN_URL = 'https://www.redtoothpoker.com/venue_admin/loginTournamentDirector/';
const COOKIE_NAME = 'stacks_td';
const SESSION_MAX_AGE = 60 * 60 * 12;

function key() {
  const secret = process.env.TD_SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error('TD_SESSION_SECRET must be set to a random value of at least 32 characters.');
  return createHash('sha256').update(secret).digest();
}
function seal(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}
function unseal(value) {
  try {
    const raw = Buffer.from(value || '', 'base64url');
    if (raw.length < 29) return null;
    const decipher = createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const data = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
    const session = JSON.parse(data.toString('utf8'));
    if (!/^\\d{1,12}$/.test(String(session.venueId)) || !session.cookie || session.exp < Date.now()) return null;
    return session;
  } catch { return null; }
}
function sessionCookie(setCookie) {
  const value = String(setCookie || '').split(';', 1)[0];
  return value.includes('=') ? value : '';
}
export function getTdSession(cookies) {
  return unseal(cookies.get(COOKIE_NAME));
}
export function requireTdSession(cookies, venueId) {
  const session = getTdSession(cookies);
  return session && (venueId == null || String(session.venueId) === String(venueId)) ? session : null;
}
export function setTdSession(cookies, session) {
  cookies.set(COOKIE_NAME, seal({ ...session, exp: Date.now() + SESSION_MAX_AGE * 1000 }), {
    path: '/', httpOnly: true, secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax', maxAge: SESSION_MAX_AGE
  });
}
export function clearTdSession(cookies) {
  cookies.delete(COOKIE_NAME, { path: '/' });
}
export async function loginTd(username, password) {
  if (!username || !password) return { ok: false, error: 'Enter your Redtooth username and password.' };
  const loginPage = await fetch(REDTOOTH_LOGIN_URL, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!loginPage.ok) throw new Error('Could not start a Redtooth login session.');
  const cookie = sessionCookie(loginPage.headers.get('set-cookie'));
  if (!cookie) throw new Error('Redtooth did not issue a session cookie.');
  const response = await fetch(REDTOOTH_LOGIN_URL, {
    method: 'POST', redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Mozilla/5.0', Cookie: cookie,
      Origin: 'https://www.redtoothpoker.com', Referer: REDTOOTH_LOGIN_URL
    },
    body: new URLSearchParams({ username, password, Login: 'Login' })
  });
  const location = response.headers.get('location') || '';
  if (response.status !== 302 || !location.includes('/venue_admin/home')) {
    return { ok: false, error: 'Redtooth did not accept those login details.' };
  }
  const home = await fetch(new URL(location, REDTOOTH_LOGIN_URL), {
    headers: { 'User-Agent': 'Mozilla/5.0', Cookie: cookie, Referer: REDTOOTH_LOGIN_URL }
  });
  if (!home.ok) throw new Error('Redtooth dashboard could not be loaded.');
  const html = await home.text();
  const match = html.match(/GetLeagueTable\\(\\s*['"]?(\\d{1,12})['"]?\\s*,/i);
  if (!match) throw new Error('The Redtooth account is authenticated, but no venue was found on its dashboard.');
  const venueId = match[1];
  const title = html.match(/<title[^>]*>([^<]+)<\\/title>/i)?.[1]?.trim() || '';
  return { ok: true, session: { venueId, venueName: title, cookie } };
}
