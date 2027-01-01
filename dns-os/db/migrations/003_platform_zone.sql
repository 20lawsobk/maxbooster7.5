-- dns-os: Phase 3 — Seed the store domain's zone into the main app tables
--
-- The zone is named when the file is run; no domain is written in it. Run it
-- against the same PostgreSQL database as the main app, with the same domain
-- the app has in its BASE_DOMAIN setting and the public address of the machine
-- that runs the nameservers and the TLS proxy:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--        -v zone=stores.example -v address=203.0.113.10 \
--        -f 003_platform_zone.sql
--
-- It seeds the authoritative zone so that:
--   • dns-os reads SOA / NS / A / wildcard / TXT records from dns_zones + dns_zone_records
--   • ACME DNS-01 challenges (_acme-challenge TXT) written by acmeClient.ts are served
--   • the DNS-PERSIST-01 validation record is pre-created for Let's Encrypt
--   • the zone itself and every store address under it resolve to the TLS proxy
--
-- The zone may be a whole registered domain or a name under one (a subdomain
-- delegated to these nameservers). Uses user_id 'system' — no FK constraint on
-- dns_zones.user_id. Safe to re-run; running it with a new address moves the
-- zone to that address.

\if :{?zone}
\else
  \echo 'zone is required:    -v zone=<the BASE_DOMAIN of the main app>'
  DO $$ BEGIN RAISE EXCEPTION 'zone is required'; END $$;
  \quit
\endif
\if :{?address}
\else
  \echo 'address is required: -v address=<public IPv4 of the nameserver and TLS proxy machine>'
  DO $$ BEGIN RAISE EXCEPTION 'address is required'; END $$;
  \quit
\endif

SELECT lower(:'zone') ~ '^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$' AS zone_ok,
       :'address' ~ '^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$' AS address_ok \gset
\if :zone_ok
\else
  \echo 'zone is not a domain name'
  DO $$ BEGIN RAISE EXCEPTION 'zone is not a domain name'; END $$;
  \quit
\endif
\if :address_ok
\else
  \echo 'address is not an IPv4 address'
  DO $$ BEGIN RAISE EXCEPTION 'address is not an IPv4 address'; END $$;
  \quit
\endif

BEGIN;

-- One row that the statements below read: the zone, its machine and its ids.
CREATE TEMP TABLE platform_zone_seed ON COMMIT DROP AS
SELECT lower(:'zone')                            AS zone,
       :'address'                                AS address,
       'system-zone-' || md5(lower(:'zone'))     AS zone_id,
       'system-' || md5(lower(:'zone')) || '-'   AS record_prefix;

-- ─── 1. The zone ─────────────────────────────────────────────────────────────

INSERT INTO dns_zones (id, user_id, domain, status, is_verified, nameserver1, nameserver2, notes)
SELECT zone_id, 'system', zone, 'active', true, 'ns1.' || zone, 'ns2.' || zone,
       'Platform store zone — managed by Max Booster DNS infrastructure'
FROM platform_zone_seed
ON CONFLICT (domain) DO UPDATE
  SET status = 'active',
      is_verified = true,
      nameserver1 = EXCLUDED.nameserver1,
      nameserver2 = EXCLUDED.nameserver2,
      updated_at = now();

-- A zone of this name that already existed keeps its own id.
UPDATE platform_zone_seed
   SET zone_id = (SELECT id FROM dns_zones WHERE domain = platform_zone_seed.zone);

-- ─── 2. Its records ──────────────────────────────────────────────────────────
-- SOA (required for authoritative answers), the two nameservers and their
-- addresses, the zone itself and every name under it (→ the TLS proxy), the
-- certificate authority allowed to issue for it, and the DNS-PERSIST-01 record
-- (RFC draft-ietf-acme-dns-persist-01) with a placeholder account: run
-- activateAcmePersistValidation() in server/services/acmeClient.ts after the
-- first ACME account registration to fill in the real one.

INSERT INTO dns_zone_records (id, zone_id, user_id, domain, type, name, value, ttl, tag)
SELECT s.record_prefix || r.key, s.zone_id, 'system', s.zone, r.type, r.name, r.value, r.ttl, r.tag
FROM platform_zone_seed s
CROSS JOIN LATERAL (VALUES
  ('soa',      'SOA', '@',
   'ns1.' || s.zone || '. hostmaster.' || s.zone || '. ' || to_char(now(), 'YYYYMMDD') || '01 3600 900 604800 60',
   3600, NULL),
  ('ns1',      'NS',  '@',    'ns1.' || s.zone || '.', 3600, NULL),
  ('ns2',      'NS',  '@',    'ns2.' || s.zone || '.', 3600, NULL),
  ('a-ns1',    'A',   'ns1',  s.address, 3600, NULL),
  ('a-ns2',    'A',   'ns2',  s.address, 3600, NULL),
  ('a-root',   'A',   '@',    s.address, 60,   NULL),
  ('a-wild',   'A',   '*',    s.address, 60,   NULL),
  ('caa',      'CAA', '@',    '0 issue "letsencrypt.org"',     3600, 'issue'),
  ('caa-wild', 'CAA', '@',    '0 issuewild "letsencrypt.org"', 3600, 'issuewild'),
  ('persist',  'TXT', '_validation-persist',
   'letsencrypt.org; accounturi=PLACEHOLDER; policy=wildcard', 3600, NULL)
) AS r(key, type, name, value, ttl, tag)
ON CONFLICT (id) DO UPDATE
  SET value = CASE
        -- the account written by activateAcmePersistValidation() is kept
        WHEN dns_zone_records.type = 'TXT' THEN dns_zone_records.value
        ELSE EXCLUDED.value
      END,
      updated_at = now();

-- ─── 3. Hosts the ACME renewal issues certificates for ───────────────────────

INSERT INTO storefront_hosts (host, storefront_id, cert_status, created_at, updated_at)
SELECT '*.' || zone, 'platform-wildcard', 'pending', now(), now() FROM platform_zone_seed
UNION ALL
SELECT zone, 'platform-root', 'pending', now(), now() FROM platform_zone_seed
ON CONFLICT (host) DO NOTHING;

COMMIT;
