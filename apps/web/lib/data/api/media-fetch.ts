import { ApiError } from "@/lib/api/generated";
import type { Club as WireClub, Routine as WireRoutine } from "@/lib/api/generated";
import type { MediaUploadResult } from "@/lib/types";
import { API_BASE_URL } from "../config";
import { ClubProRequiredError } from "../errors";

/**
 * Geteilte Fetch-Helfer für die NICHT im OpenAPI-Contract enthaltenen
 * Media-Routen (POST /media/upload, GET /media/{key}, DELETE /me/photo).
 * Genutzt von Galerie/Dokumenten (Batch 5), Chat-Bild (Batch 4) und dem
 * Profilfoto-Entfernen (Me).
 *
 * AUTH: Die Web-Session liegt NICHT mehr als Token im JS (XSS-Haertung), sondern
 * im httpOnly-Cookie rsm_session. Jeder Roh-Fetch an die API muss deshalb das
 * Cookie mitschicken — dafuer `rawApiFetch` (credentials: "include") statt des
 * nackten fetch. Ein Authorization-Header wird nicht mehr gesetzt; `authHeaders`
 * bleibt als leeres Objekt erhalten, damit bestehende Aufrufstellen weiter
 * kompilieren.
 */

/** Roh-Fetch an die API, der den httpOnly-Session-Cookie mitschickt. */
export function rawApiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, credentials: "include" });
}

/** Historisch: Bearer-Header. Heute leer — die Session traegt der Cookie. */
export function authHeaders(): Record<string, string> {
  return {};
}

/** Fehler einer nicht-typisierten Media-Antwort: 402 → PRO-Hinweis, sonst ApiError. */
export async function mediaError(res: Response, feature: string): Promise<Error> {
  let problem: { detail?: string; title?: string } | null = null;
  try {
    problem = (await res.json()) as { detail?: string; title?: string };
  } catch {
    // non-JSON body — problem bleibt null
  }
  if (res.status === 402 && (problem?.detail ?? "").startsWith("club_pro_required")) {
    return new ClubProRequiredError(feature);
  }
  const detail = problem?.detail ?? problem?.title ?? res.statusText;
  return new ApiError(res.status, null, `Media ${feature} -> ${res.status}: ${detail}`);
}

/** 402 club_pro_required aus einem typisierten Call → ClubProRequiredError. */
export async function proGuard<T>(p: Promise<T>, feature: string): Promise<T> {
  try {
    return await p;
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.status === 402 &&
      (error.problem?.detail ?? "").startsWith("club_pro_required")
    ) {
      throw new ClubProRequiredError(feature);
    }
    throw error;
  }
}

/**
 * Stufe 1 des Uploads: Datei per multipart an POST /media/upload. KEIN
 * content-type-Header setzen — der Browser setzt multipart/form-data inkl.
 * boundary selbst.
 */
export async function uploadMedia(
  clubId: string,
  file: File,
  feature: string,
): Promise<MediaUploadResult> {
  const form = new FormData();
  form.set("club_id", clubId);
  form.set("file", file);
  const res = await rawApiFetch(`${API_BASE_URL}/media/upload`, {
    method: "POST",
    headers: { ...authHeaders() },
    body: form,
  });
  if (!res.ok) throw await mediaError(res, feature);
  const j = (await res.json()) as {
    storage_key: string;
    content_type: string;
    size_bytes: number;
    kind: MediaUploadResult["kind"];
  };
  return {
    storageKey: j.storage_key,
    contentType: j.content_type,
    sizeBytes: j.size_bytes,
    kind: j.kind,
  };
}

/** Absolute, Bearer-auflösbare URL zu einem opaken Storage-Key. */
export function mediaKeyUrl(storageKey: string): string {
  return `${API_BASE_URL}/media/${encodeURIComponent(storageKey)}`;
}

/**
 * Kür-Medien anhängen — EIN Schritt, multipart DIREKT an /routines/{id}/audio
 * bzw. /image (KEIN vorheriges /media/upload, KEIN client-gelieferter
 * storage_key: den erzeugt der Server, das war das Mandanten-Leck). Der Browser
 * setzt den multipart/form-data-Header inkl. boundary selbst — NICHT von Hand
 * setzen. Diese Route steht (wie /media/upload) NICHT im OpenAPI-Contract,
 * deshalb roher fetch mit Bearer-Header.
 */
export async function attachRoutineMedia(
  routineId: string,
  kind: "audio" | "image",
  file: File,
  feature: string,
): Promise<WireRoutine> {
  const form = new FormData();
  form.set("file", file);
  const res = await rawApiFetch(`${API_BASE_URL}/routines/${encodeURIComponent(routineId)}/${kind}`, {
    method: "POST",
    headers: { ...authHeaders() },
    body: form,
  });
  if (!res.ok) throw await mediaError(res, feature);
  return (await res.json()) as WireRoutine;
}

/**
 * Vereinslogo setzen/ersetzen — EIN Schritt, multipart DIREKT an
 * POST /clubs/{id}/logo (KEIN client-gelieferter storage_key; den erzeugt der
 * Server — dieselbe Lehre wie bei den Kür-Medien). Nur owner/admin (der Server
 * setzt das durch, sonst 403). Nicht im OpenAPI-Contract -> roher fetch.
 * Liefert den aktualisierten Verein.
 */
export async function uploadClubLogo(clubId: string, file: File): Promise<WireClub> {
  const form = new FormData();
  form.set("file", file);
  const res = await rawApiFetch(`${API_BASE_URL}/clubs/${encodeURIComponent(clubId)}/logo`, {
    method: "POST",
    headers: { ...authHeaders() },
    body: form,
  });
  if (!res.ok) throw await mediaError(res, "club logo upload");
  return (await res.json()) as WireClub;
}

/** Vereinslogo entfernen — DELETE /clubs/{id}/logo (nicht im Contract). */
export async function deleteClubLogo(clubId: string): Promise<WireClub> {
  const res = await rawApiFetch(`${API_BASE_URL}/clubs/${encodeURIComponent(clubId)}/logo`, {
    method: "DELETE",
    headers: { ...authHeaders() },
  });
  if (!res.ok) throw await mediaError(res, "club logo remove");
  return (await res.json()) as WireClub;
}

/** Kür-Medien lösen — DELETE /routines/{id}/audio|image (nicht im Contract). */
export async function detachRoutineMedia(
  routineId: string,
  kind: "audio" | "image",
  feature: string,
): Promise<WireRoutine> {
  const res = await rawApiFetch(`${API_BASE_URL}/routines/${encodeURIComponent(routineId)}/${kind}`, {
    method: "DELETE",
    headers: { ...authHeaders() },
  });
  if (!res.ok) throw await mediaError(res, feature);
  return (await res.json()) as WireRoutine;
}
