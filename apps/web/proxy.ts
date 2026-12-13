import { NextResponse, type NextRequest } from "next/server";

/**
 * Content-Security-Policy mit Nonce (Next-16-Konvention: diese Datei heisst
 * `proxy.ts`, nicht `middleware.ts`).
 *
 * ZWECK: strikte `script-src`. Ohne CSP koennte ein eingeschleustes Inline-Skript
 * (XSS) einfach laufen. Mit `script-src 'self' 'nonce-<n>' 'strict-dynamic'`
 * laeuft nur noch, was den pro Request neu erzeugten Nonce traegt — Next setzt
 * ihn automatisch an seine eigenen Framework-/Bundle-Skripte (es liest den Nonce
 * aus dem Request-CSP-Header), und die beiden Inline-Boot-Skripte (Theme/Marke)
 * bekommen ihn in app/layout.tsx. `strict-dynamic` laesst von diesen Skripten
 * nachgeladene Chunks zu und ignoriert Host-Allowlisten fuer Skripte.
 *
 * BEWUSST GELOCKERT: `style-src 'unsafe-inline'`. Der Marken-/Theme-Override
 * injiziert zur Laufzeit ein <style>-Element ohne Nonce; Zielvorgabe dieses
 * Schritts ist allein `script-src`. `img-src`/`media-src`/`connect-src` lassen
 * zusaetzlich die API-Origin zu (Avatare, Galerie-Medien, Datenaufrufe).
 *
 * FOLGE: Der Nonce erzwingt dynamisches Rendering (kein Static/ISR-Caching) —
 * fuer ein ueberwiegend eingeloggtes Portal vertretbar.
 */

const isDev = process.env.NODE_ENV === "development";

/** Origin der API aus NEXT_PUBLIC_API_URL (z. B. https://api.rollsportmanager.de). */
function apiOrigin(): string {
  const raw = process.env.NEXT_PUBLIC_API_URL ?? (isDev ? "http://localhost:3022" : "");
  try {
    return raw ? new URL(raw).origin : "";
  } catch {
    return "";
  }
}

function buildCsp(nonce: string): string {
  const api = apiOrigin();
  const connect = ["'self'", api, isDev ? "ws: http://localhost:*" : ""].filter(Boolean).join(" ");
  const media = ["'self'", "blob:", "data:", api].filter(Boolean).join(" ");
  const img = ["'self'", "blob:", "data:", api].filter(Boolean).join(" ");
  const script = [
    "'self'",
    `'nonce-${nonce}'`,
    "'strict-dynamic'",
    isDev ? "'unsafe-eval'" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const directives = [
    `default-src 'self'`,
    `script-src ${script}`,
    // Nur script-src ist strikt — Theme/Marke injizieren Inline-<style>.
    `style-src 'self' 'unsafe-inline'`,
    `img-src ${img}`,
    `media-src ${media}`,
    `connect-src ${connect}`,
    `font-src 'self' data:`,
    `frame-ancestors 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `object-src 'none'`,
    // In Produktion jede http-Subressource auf https heben (in dev wuerde das
    // localhost-http brechen).
    isDev ? "" : `upgrade-insecure-requests`,
  ].filter(Boolean);
  return directives.join("; ");
}

export function proxy(request: NextRequest): NextResponse {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = buildCsp(nonce);

  // Nonce + CSP in die REQUEST-Header: daran erkennt Next den Nonce und setzt ihn
  // an seine eigenen Skripte; x-nonce liest app/layout.tsx fuer die Inline-Skripte.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: [
    // Alles ausser statischen Assets und Bild-Optimierung; Prefetches (next/link)
    // brauchen keinen CSP-Header und wuerden sonst unnoetig dynamisch.
    {
      source: "/((?!_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
