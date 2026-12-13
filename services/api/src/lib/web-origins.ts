// ============================================================================
// lib/web-origins.ts — welche Browser-Origins die Web-App stellen darf.
//
// EINE Quelle fuer zwei Stellen, die exakt dieselbe Entscheidung treffen muessen:
//   * CORS (app.ts/appCors): welcher Origin einen Access-Control-Allow-Origin
//     bekommt.
//   * Cookie-Auth (middleware/auth.ts): der httpOnly-Session-Cookie wird NUR als
//     Identitaet akzeptiert, wenn der Request von einer erlaubten Web-Origin
//     kommt (CSRF-Abwehr — der Bearer-Pfad fuer iOS/macOS bleibt ohne Origin).
// Beide duerfen nie auseinanderlaufen, deshalb hier gebuendelt.
// ============================================================================

import { getConfig } from '../config.js';

/**
 * Erlaubte Web-Origins im gehaerteten Betrieb (selfhosted/prod): die
 * konfigurierte Web-App (appBaseUrl, z. B. https://app.rollsportmanager.de) UND
 * die Haupt-/www-Domain, unter der dieselbe App zusaetzlich ausgeliefert wird
 * (rollsportmanager.de, www.rollsportmanager.de). Web und API liegen auf
 * verschiedenen Subdomains (app./api.) → Browser-Fetch ist cross-origin.
 */
export function allowedWebOrigins(appBaseUrl: string): Set<string> {
  const set = new Set<string>();
  if (!appBaseUrl) return set;
  set.add(appBaseUrl);
  try {
    const u = new URL(appBaseUrl);
    // apex = fuehrendes "app." entfernen (app.rollsportmanager.de → rollsportmanager.de)
    const apex = u.host.replace(/^app\./, '');
    set.add(`${u.protocol}//${apex}`);
    set.add(`${u.protocol}//www.${apex}`);
  } catch {
    /* appBaseUrl ist keine gueltige URL → nur der exakte Wert bleibt erlaubt. */
  }
  return set;
}

/**
 * Darf dieser Origin die Web-App stellen? Liest die Config pro Aufruf, damit kein
 * falscher Modus haengenbleibt:
 *   * dev        → nur das lokale Portal (http://localhost:3021).
 *   * selfhosted/prod → allowedWebOrigins(appBaseUrl).
 * Ein leerer/fehlender Origin ist NIE erlaubt.
 */
export function isWebOriginAllowed(origin: string): boolean {
  if (origin === '') return false;
  const { auth, appBaseUrl } = getConfig();
  if (auth.mode === 'dev') return origin === 'http://localhost:3021';
  return allowedWebOrigins(appBaseUrl).has(origin);
}
