// ============================================================================
// modules/media/routes.ts - binary file transfer for the PRO modules.
//
//   POST /media/upload   multipart/form-data (fields: club_id, file). Stores
//                        the bytes under an opaque storage_key and returns the
//                        metadata the caller then posts to /gallery or
//                        /documents. Requires a coaching role AND an active
//                        PRO/Premium club licence (402 otherwise).
//   POST /me/photo       multipart/form-data (field: file, an image). Stores
//                        the bytes and sets the caller's OWN club_members
//                        avatar_key (every membership row of the caller). Any
//                        member may set their own photo - no club role needed.
//   DELETE /me/photo     Clears the caller's OWN avatar_key (every membership
//                        row of the caller) and best-effort removes the blob
//                        when no roster row references it any more. Self only.
//   GET  /media/{key}    Streams the bytes with their stored content_type.
//                        Access is RLS-enforced: the key must resolve to a
//                        gallery/document row VISIBLE to the caller (member +
//                        PRO) or a roster avatar of a club the caller belongs
//                        to, otherwise 404.
//
// These routes move raw bytes, so they are a PLAIN Hono router and are
// deliberately NOT part of the OpenAPI contract (like modules/billing/
// webhooks.ts). They are NOT in PUBLIC_PATHS (app.ts), so requireAuth still
// runs and c.get('claims') is present. The typed JSON CRUD lives in
// routes/gallery.ts and routes/documents.ts.
//
// PROD: replace upload+serve with object storage + signed URLs (see storage.ts).
// ============================================================================

import { Hono } from 'hono';
import type { AuthEnv } from '../../middleware/auth.js';
import { problem } from '../../middleware/error.js';
import { withUser } from '../../db.js';
import { COACH_ROLES, requireClubRole } from '../../lib/guards.js';
import { assertClubPro } from '../../lib/pro-gate.js';
import {
  MAX_UPLOAD_BYTES,
  assertValidKey,
  contentTypeFromKey,
  deleteBytes,
  galleryKindFor,
  isAudioContentType,
  generateStorageKey,
  isAllowedContentType,
  readBytes,
  saveBytes,
} from './storage.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createMediaRouter(): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  // --- Upload ----------------------------------------------------------------
  router.post('/media/upload', async (c) => {
    const claims = c.get('claims');

    const form = await c.req.parseBody();
    const clubId = form['club_id'];
    if (typeof clubId !== 'string' || !UUID_RE.test(clubId)) {
      throw problem(400, 'Bad Request', 'club_id (uuid) is required');
    }
    const file = form['file'];
    if (!(file instanceof File)) {
      throw problem(400, 'Bad Request', 'file (multipart) is required');
    }

    // Rights: coaching role (API guard) — mirrored by RLS on the metadata insert.
    requireClubRole(claims, clubId, COACH_ROLES);

    const contentType = file.type;
    if (!isAllowedContentType(contentType)) {
      throw problem(
        415,
        'Unsupported Media Type',
        `content type '${contentType || 'unknown'}' is not allowed (images, videos, audio and common document types only)`,
      );
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength === 0) {
      throw problem(400, 'Bad Request', 'file is empty');
    }
    if (bytes.byteLength > MAX_UPLOAD_BYTES) {
      throw problem(413, 'Payload Too Large', `file exceeds the ${MAX_UPLOAD_BYTES} byte limit`);
    }

    // PRO gate: only clubs with an active pro/premium licence may upload.
    await withUser(claims, (tx) => assertClubPro(tx, clubId));

    const storageKey = generateStorageKey(contentType);
    await saveBytes(storageKey, bytes);

    return c.json(
      {
        storage_key: storageKey,
        content_type: contentType,
        size_bytes: bytes.byteLength,
        kind: isAudioContentType(contentType) ? 'audio' : galleryKindFor(contentType),
      },
      201,
    );
  });

  // --- Profile photo ---------------------------------------------------------
  // Any member may set their OWN avatar (no club role needed). Images only.
  // The bytes are stored like any media asset; the key is written to every
  // club_members row of the caller (club_members_update_self RLS, migration
  // 0016 - the protect_club_membership trigger does not guard avatar_key).
  router.post('/me/photo', async (c) => {
    const claims = c.get('claims');

    const form = await c.req.parseBody();
    const file = form['file'];
    if (!(file instanceof File)) {
      throw problem(400, 'Bad Request', 'file (multipart) is required');
    }

    const contentType = file.type;
    if (!isAllowedContentType(contentType) || !contentType.toLowerCase().startsWith('image/')) {
      throw problem(415, 'Unsupported Media Type', 'profile photos must be an image (jpeg/png/gif/webp/heic)');
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength === 0) throw problem(400, 'Bad Request', 'file is empty');
    if (bytes.byteLength > MAX_UPLOAD_BYTES) {
      throw problem(413, 'Payload Too Large', `file exceeds the ${MAX_UPLOAD_BYTES} byte limit`);
    }

    const storageKey = generateStorageKey(contentType);
    await saveBytes(storageKey, bytes);

    // Set avatar_key on every membership row of the caller (self only: the
    // WHERE profile_id = auth.uid() + RLS both pin it to the caller).
    const rows = await withUser(claims, (tx) => tx`
      update app.club_members set avatar_key = ${storageKey}
      where profile_id = ${claims.sub} and deleted_at is null
      returning id`);
    if (rows.length === 0) {
      throw problem(404, 'Not Found', 'No membership row for the current user');
    }

    return c.json(
      {
        avatar_key: storageKey,
        avatar_url: `/media/${storageKey}`,
        content_type: contentType,
        size_bytes: bytes.byteLength,
        updated_members: rows.length,
      },
      201,
    );
  });

  // --- Remove profile photo --------------------------------------------------
  // Any member may clear their OWN avatar (self only: WHERE profile_id =
  // auth.uid() + club_members_update_self RLS both pin it to the caller; a
  // foreign row is filtered to 0 rows). Idempotent: clearing when no photo is
  // set still succeeds as long as the caller has a membership row. The blob is
  // removed best-effort, but only once NO roster row references the key any
  // more (guards against a shared/seed key) and never from the seed dir.
  router.delete('/me/photo', async (c) => {
    const claims = c.get('claims');

    const outcome = await withUser(claims, async (tx) => {
      // Keys currently on the caller's own rows, captured BEFORE clearing.
      const before = await tx`
        select distinct avatar_key from app.club_members
        where profile_id = ${claims.sub} and deleted_at is null and avatar_key is not null`;

      const rows = await tx`
        update app.club_members set avatar_key = null
        where profile_id = ${claims.sub} and deleted_at is null
        returning id`;
      if (rows.length === 0) return null; // no membership row for the caller

      // Only orphan blobs (no remaining reference in any roster row) are safe
      // to delete. RLS narrows this SELECT to rows the caller may see, which is
      // fine: in practice an avatar key is unique to the caller's own rows.
      const orphanKeys: string[] = [];
      for (const r of before) {
        const key = r['avatar_key'] as string;
        const still = await tx`
          select 1 from app.club_members
          where avatar_key = ${key} and deleted_at is null limit 1`;
        if (still.length === 0) orphanKeys.push(key);
      }
      return { cleared: rows.length, orphanKeys };
    });

    if (!outcome) {
      throw problem(404, 'Not Found', 'No membership row for the current user');
    }

    // Best-effort blob removal outside the DB tx (never fails the request).
    let removedBlobs = 0;
    for (const key of outcome.orphanKeys) {
      if (await deleteBytes(key)) removedBlobs += 1;
    }

    return c.json(
      {
        avatar_key: null,
        avatar_url: null,
        updated_members: outcome.cleared,
        removed_blobs: removedBlobs,
      },
      200,
    );
  });

  // --- Serve -----------------------------------------------------------------
  router.get('/media/:key', async (c) => {
    const claims = c.get('claims');
    const key = c.req.param('key');
    try {
      assertValidKey(key);
    } catch {
      throw problem(400, 'Bad Request', 'invalid storage key');
    }

    // Access = the key must resolve to a row VISIBLE to the caller under RLS
    // (gallery/document main asset or a gallery thumbnail). A non-member or a
    // non-PRO club sees nothing here -> 404. content_type comes from the row;
    // a thumbnail has none stored, so we infer it from the key extension.
    const rows = await withUser(claims, (tx) => tx`
      select content_type from app.gallery_items
        where storage_key = ${key} and deleted_at is null
      union all
      select content_type from app.documents
        where storage_key = ${key} and deleted_at is null
      union all
      select null::text as content_type from app.gallery_items
        where thumbnail_key = ${key} and deleted_at is null
      union all
      -- ⚠️ KINDERSCHUTZ: das Profilfoto (avatar) darf — rollenunabhaengig, wie
      -- die avatar_url-Wache gateAvatarConsent (members.ts) — NUR bei wirksamer
      -- 'photos_internal'-Einwilligung ausgeliefert werden; Ausnahme: die Person
      -- selbst und ihre Vormuende. Ohne diese Bedingung zoege jedes Mitglied, das
      -- den opaken avatar_key kennt, die Bytes direkt — die Consent-Durchsetzung
      -- in der JSON-Projektion waere dann umgehbar.
      select null::text as content_type from app.club_members
        where avatar_key = ${key} and deleted_at is null
          and (app.has_internal_photo_consent(id) or app.can_act_for_member(id))
      union all
      select null::text as content_type from app.chat_messages
        where image_url like ${'%/media/' + key} and deleted_at is null
      union all
      -- Kueren-Medien (Musik/Bild): der SERVERSEITIG erzeugte, flache storage_key
      -- ist als media_assets.storage_path abgelegt.
      --
      -- ⚠️ RECHTE (Kinderdaten!): media_assets_select allein haengt nur an
      -- is_club_member — das ist BREITER als die Kuer selbst, die unter
      -- can_read_routine steht (ein einfaches Mitglied sieht in /routines nur
      -- die EIGENE Kuer). Ohne den Join unten koennte jedes Vereinsmitglied die
      -- Musik JEDER Kuer ziehen, auch der fremder Kinder. Der Join auf
      -- app.routines erzwingt daher dieselbe Sichtbarkeit wie die Kuer selbst:
      -- WER DIE KUER LESEN DARF, DARF IHRE MUSIK HOEREN — sonst 404.
      -- (Das Vereinslogo laeuft NICHT hier durch, sondern ueber
      -- GET /public/clubs/:clubId/logo in club-logo.ts.)
      select ma.mime_type as content_type
        from app.media_assets ma
        join app.routines r
          on (r.audio_asset_id = ma.id or r.image_asset_id = ma.id)
         and r.deleted_at is null
       where ma.storage_path = ${key} and ma.deleted_at is null
      limit 1`);
    if (rows.length === 0) {
      throw problem(404, 'Not Found', 'No accessible media for this key');
    }
    const contentType = (rows[0]?.['content_type'] as string | null) ?? contentTypeFromKey(key);

    const bytes = await readBytes(key);
    if (!bytes) {
      // Metadata exists but the blob is gone (e.g. non-seeded key on a fresh
      // MEDIA_DIR). Treat as not found rather than a server error.
      throw problem(404, 'Not Found', 'Stored bytes are unavailable');
    }

    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'content-type': contentType,
        'content-length': String(bytes.byteLength),
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
      },
    });
  });

  return router;
}
