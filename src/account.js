import { readJson } from './readJson';

// The player's token is their only credential; it lives in this browser.
const TOKEN_KEY = 'fantasy-token';
const LOGIN_PREFIX = '#/login/';

export function readToken() {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function writeToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // storage blocked: the player stays signed in until the page reloads
  }
}

export async function request(url, { token, headers, ...options } = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { ...headers, ...(token ? { 'X-Fantasy-Token': token } : {}) },
  });
  return readJson(res);
}

export const jsonBody = (body) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** A link that signs another device in as the token's player. */
export function loginLink(token) {
  const { origin, pathname } = window.location;
  return `${origin}${pathname}${LOGIN_PREFIX}${encodeURIComponent(token)}`;
}

/** The token in a login link (or a bare token pasted as is). */
export function tokenFromText(text) {
  const value = (text || '').trim();
  const at = value.indexOf(LOGIN_PREFIX);
  return at >= 0 ? decodeURIComponent(value.slice(at + LOGIN_PREFIX.length)) : value;
}

/**
 * If the URL is a login link, keep its token and swap the URL for the Fantasy page,
 * so the token isn't left in the address bar or history. Returns true when it did.
 */
export function consumeLoginLink() {
  const { hash } = window.location;
  if (!hash.startsWith(LOGIN_PREFIX)) return false;
  const token = tokenFromText(hash);
  if (token) writeToken(token);
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/fantasy`);
  return true;
}

export const profileHref = (name) => `#/profile/${encodeURIComponent(name)}`;
