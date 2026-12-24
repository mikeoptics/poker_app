import { createHash, randomBytes } from 'node:crypto';
import { createTdSession, deleteTdSession, readTdSession } from './database.js';

const REDTOOTH_LOGIN_URL = 'https://www.redtoothpoker.com/venue_admin/loginTournamentDirector/';
const COOKIE_NAME = 'stacks_td';
const SESSION_MAX_AGE = 60 * 60 * 12;
const SESSION_MAX_AGE_MS = SESSION_MAX_AGE * 1000;

function hashSessionId(value) {
  return createHash('sha256').update(value).digest('hex');
}

function readSetCookies(headers) {
  const values = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers.get('set-cookie') || ''];
  return values.map((value) => String(value).split(';', 1)[0].trim()).filter(Boolean);
}

function mergeCookieHeader(current, headers) {
  const jar = new Map(String(current || '').split(';').map((part) => part.trim()).filter(Boolean)
    .map((pair) => [pair.split('=', 1)[0], pair]));
  for (const pair of readSetCookies(headers)) {
    const name = pair.split('=', 1)[0];
    if (name) jar.set(name, pair);
  }
  return [...jar.values()].join('; ');
}

function readCookie(headers, name) {
  return readSetCookies(headers).find((pair) =>
    pair.toLowerCase().startsWith(name.toLowerCase() + '=')
  ) || '';
}

export function getTdSession(cookies) {
  const sessionId = cookies.get(COOKIE_NAME);
  if (!sessionId || !/^[A-Za-z0-9_-]{40,60}$/.test(sessionId)) return null;
  const session = readTdSession(hashSessionId(sessionId));
  if (!session) {
    cookies.delete(COOKIE_NAME, { path: '/' });
    return null;
  }
  return session;
}

export function requireTdSession(cookies, venueId) {
  const session = getTdSession(cookies);
  return session && (venueId == null || String(session.venueId) === String(venueId)) ? session : null;
}

export function setTdSession(cookies, session) {
  const sessionId = randomBytes(32).toString('base64url');
  createTdSession(hashSessionId(sessionId), { ...session, maxAgeMs: SESSION_MAX_AGE_MS });
  cookies.set(COOKIE_NAME, sessionId, {
    path: '/', httpOnly: true, secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax', maxAge: SESSION_MAX_AGE
  });
}

export function clearTdSession(cookies) {
  const sessionId = cookies.get(COOKIE_NAME);
  if (sessionId && /^[A-Za-z0-9_-]{40,60}$/.test(sessionId)) deleteTdSession(hashSessionId(sessionId));
  cookies.delete(COOKIE_NAME, { path: '/' });
}

export async function loginTd(username, password) {
  if (!username || !password) return { ok: false, error: 'Enter your Redtooth username and password.' };
  const options = { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0' } };
  const loginPage = await fetch(REDTOOTH_LOGIN_URL, options);
  if (!loginPage.ok) throw new Error('Could not start a Redtooth login session.');
  let cookie = mergeCookieHeader('', loginPage.headers);
  if (!readCookie(loginPage.headers, 'PHPSESSID')) throw new Error('Redtooth did not issue a session cookie.');

  const response = await fetch(REDTOOTH_LOGIN_URL, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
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
  cookie = mergeCookieHeader(cookie, response.headers);

  const home = await fetch(new URL(location, REDTOOTH_LOGIN_URL), {
    signal: AbortSignal.timeout(15000),
    headers: { 'User-Agent': 'Mozilla/5.0', Cookie: cookie, Referer: REDTOOTH_LOGIN_URL }
  });
  if (!home.ok) throw new Error('Redtooth dashboard could not be loaded.');
  cookie = mergeCookieHeader(cookie, home.headers);
  const html = await home.text();
  const match = html.match(/GetLeagueTable\(\s*['"]?(\d{1,12})['"]?\s*,/i);
  if (!match) throw new Error('The Redtooth account is authenticated, but no venue was found on its dashboard.');
  const venueId = match[1];
  const title = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() || '';
  return { ok: true, session: { venueId, venueName: title, cookie } };
}
