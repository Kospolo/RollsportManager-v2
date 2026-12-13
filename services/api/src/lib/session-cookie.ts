// ============================================================================
// lib/session-cookie.ts — der httpOnly-Session-Cookie der WEB-App.
//
// Rein ADDITIV zum Bearer-Token: /auth/login, /auth/refresh, /auth/register und
// /dev/login geben den Token weiter unveraendert im JSON-Body zurueck (iOS/macOS
// und curl nutzen ihn als Bearer). ZUSAETZLICH legen sie denselben Token in ein
// httpOnly-Cookie, das JavaScript nicht lesen kann — so liegt die Web-Session
// nicht mehr im localStorage und ist bei XSS nicht entwendbar.
//
//   * HttpOnly         — kein Zugriff aus JS (das ist der ganze Zweck).
//   * SameSite=Lax     — ein fremder (cross-site) Angreifer kann den Cookie nicht
//                        mitschicken; app./api. sind dieselbe Site (registrable
//                        domain), der legitime Fetch traegt ihn also.
//   * Secure + Domain  — nur im gehaerteten Betrieb: Domain=.<apex> (z. B.
//                        .rollsportmanager.de), damit der Cookie von app. an api.
//                        gesendet wird. In dev (http, localhost) host-only und
//                        ohne Secure, sonst wuerde der Browser ihn verwerfen.
// ============================================================================

import type { Context } from 'hono';
import { setCookie, deleteCookie } from 'hono/cookie';
import { getConfig } from '../config.js';

export const SESSION_COOKIE = 'rsm_session';

/** Domain-Attribut im gehaerteten Betrieb: .<apex> (app. entfernt). null in dev. */
function cookieDomain(appBaseUrl: string): string | null {
  try {
    const apex = new URL(appBaseUrl).host.replace(/^app\./, '');
    // localhost o. Ae. (kein Punkt) → kein Domain-Attribut (host-only).
    return apex.includes('.') ? `.${apex}` : null;
  } catch {
    return null;
  }
}

/** Setzt den Session-Cookie (gleicher Token wie im Body), TTL in Sekunden. */
export function setSessionCookie(c: Context, token: string, maxAgeSeconds: number): void {
  const { auth, appBaseUrl } = getConfig();
  const hardened = auth.mode !== 'dev';
  const domain = hardened ? cookieDomain(appBaseUrl) : null;
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: maxAgeSeconds,
    secure: hardened,
    ...(domain ? { domain } : {}),
  });
}

/** Loescht den Session-Cookie (Logout) — gleiche Attribute wie beim Setzen. */
export function clearSessionCookie(c: Context): void {
  const { auth, appBaseUrl } = getConfig();
  const hardened = auth.mode !== 'dev';
  const domain = hardened ? cookieDomain(appBaseUrl) : null;
  deleteCookie(c, SESSION_COOKIE, {
    path: '/',
    secure: hardened,
    ...(domain ? { domain } : {}),
  });
}
