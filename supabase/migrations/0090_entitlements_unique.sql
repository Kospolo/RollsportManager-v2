-- ============================================================================
-- 0090_entitlements_unique.sql — die Entitlement-Race strukturell schliessen.
--
-- DAS LECK (Lesen-dann-Schreiben ohne Sperre).
-- app.entitlements ist laut ADR-E6 die EINZIGE Lizenz-Wahrheit, geschrieben
-- ausschliesslich ueber applyEntitlementChange(): erst getEntitlement() (lesen),
-- dann je nach Ergebnis INSERT (neu) oder UPDATE (Zustandswechsel). Zwischen
-- Lesen und Schreiben lag KEINE Sperre und auf (subject_type, subject_id,
-- entitlement) nur ein NICHT-eindeutiger Index (0006:79). Treffen zwei
-- Ereignisse fuer dasselbe Subjekt gleichzeitig ein — z. B. Stripes
-- checkout.session.completed und customer.subscription.created, jedes in einer
-- eigenen withServiceRole()-Transaktion —, lesen beide "nichts da" und fuehren
-- beide den INSERT-Zweig aus: ZWEI Zeilen fuer dieselbe Lizenz. getEntitlement()
-- liest danach nur die juengste (order by created_at desc limit 1) — die andere
-- verwaist, ihr Audit-Faden reisst ab, und kuenftige Zustandspruefungen sehen
-- nur noch die halbe Wahrheit.
--
-- DIE GARANTIE (ein eindeutiger Index).
-- Ein Unique-Index auf (subject_type, subject_id, entitlement) macht die
-- Doppelzeile strukturell unmoeglich: der zweite gleichzeitige INSERT blockiert
-- auf dem Index, bis der erste committet, und greift dann ins Leere. Die
-- API-Schicht nutzt den Index zusaetzlich als ON-CONFLICT-Ziel (store.ts), um
-- den Verlierer des Rennens im selben Durchlauf als regulaeren, vom
-- Zustandsautomaten geprueften UPDATE einzufalten — kein Ereignis geht verloren,
-- kein 500 noetig. Das ist die DB-seitige Haelfte dieses Fixes.
--
-- Diese Migration ist reines Schema (kein Client-sichtbares Verhalten), laeuft
-- in EINER Transaktion und ist auf einer sauberen DB ein No-op bei den Daten.
-- ============================================================================

begin;

-- 1) Altlasten deduplizieren, FALLS die Race in einer Umgebung schon zugeschlagen
--    hat (Prod ist sauber geprueft; dev/test koennen Reste tragen). Behalten wird
--    je (subject_type, subject_id, entitlement) GENAU die Zeile, die die API
--    heute als Wahrheit liest: die juengste nach created_at (Gleichstand -> id).
--    Ohne diesen Schritt scheitert der folgende CREATE UNIQUE INDEX an Duplikaten.
with ranked as (
  select id,
         row_number() over (
           partition by subject_type, subject_id, entitlement
           order by created_at desc, id desc
         ) as rn
  from app.entitlements
)
delete from app.entitlements e
using ranked r
where e.id = r.id
  and r.rn > 1;

-- 2) Die eigentliche Garantie: ein Subjekt hat je Entitlement hoechstens EINE
--    Zeile. Dient zugleich als Prefix-Index fuer (subject_type, subject_id),
--    deshalb wird der alte, nicht-eindeutige Index (0006:79) ueberfluessig.
create unique index entitlements_subject_entitlement_uq
  on app.entitlements (subject_type, subject_id, entitlement);

drop index if exists app.entitlements_subject_idx;

commit;
