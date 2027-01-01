// @ts-nocheck
/**
 * Domain Registrar API — Max Booster Registrar
 *
 * Max Booster IS the registrar. All domain registrations are handled natively
 * by Max Booster's own DNS infrastructure (ns1/ns2/ns3 of BASE_DOMAIN).
 * No third-party EPP or reseller API is required.
 *
 * Endpoints:
 *   GET    /api/domain-registrar/config                  — registrar info + nameservers
 *   GET    /api/domain-registrar/whois/:domain           — public RDAP/WHOIS lookup
 *   GET    /api/domain-registrar/search?name=mybeats     — availability check
 *   POST   /api/domain-registrar/claim                   — register a domain
 *   GET    /api/domain-registrar/my-domains              — list user's domains
 *   GET    /api/domain-registrar/my-domains/:id          — single domain detail
 *   POST   /api/domain-registrar/my-domains/:id/release  — soft-release (frees quota)
 *   POST   /api/domain-registrar/my-domains/:id/renew    — manual renew
 *   GET    /api/domain-registrar/my-domains/:id/events   — lifecycle event history
 *   DELETE /api/domain-registrar/my-domains/:id          — hard remove record
 *   GET    /api/domain-registrar/contacts                — list contact profiles
 *   PUT    /api/domain-registrar/contacts                — upsert default contact
 */

import { Router } from "express";
import { eq, inArray } from "drizzle-orm";
import { db, pool } from "../db.js";
import { claimedDomains, domainContacts } from "@shared/schema";
import { logger } from "../logger.js";
import {
  DNS_SYSTEM_NOT_ANSWERING,
  DOMAIN_MACHINE_OFF,
  DOMAINS_OFF,
  REGISTRATION_OFF,
  domainRegistration,
  platformAddress,
  platformDomain,
} from "../config/appAddress.js";
import { refusedStoreName, storeNames } from "../services/storeName.js";
import { dnsSystem } from "../services/dnsSystem.js";
import {
  checkDomainAvailability,
  logClaim,
  SEARCH_TLDS,
  NS,
  NS1,
  NS2,
  NS3,
  ALL_NS,
  REGISTRAR_NAME,
  REGISTRAR_BRAND,
  REGISTRAR_URL,
  REGISTRAR_EMAIL,
  REGISTRAR_ABUSE,
} from "../services/domainRegistrarService.js";
import {
  getRegistrarProvider,
  MaxBoosterRegistrarProvider,
} from "../services/registrar/index.js";
import {
  enforceQuota,
  softReleaseDomain,
  buildContactProfile,
  emitDomainEvent,
  getDomainEvents,
  getDomainQuota,
} from "../services/domainPolicyEngine.js";

const router = Router();

// ── Auth gate ─────────────────────────────────────────────────────────────────
// /config and /search are intentionally public (availability checks, NS info).
// Every route defined below router.use(requireAuth) requires an active session —
// already guaranteed by Max Booster's protected-route wrapper on the frontend,
// but enforced here as well for direct API callers.
const requireAuth = (
  req: Record<string, unknown>,
  res: Record<string, unknown>,
  next: Record<string, unknown>,
) => {
  if (!(req.isAuthenticated as any)())
    return (res.status as any)(401).json({ ok: false, error: "Unauthorized." });
  next();
};

// ── Config / nameserver info (public) ────────────────────────────────────────

router.get("/config", async (_req, res) => {
  const system = dnsSystem.state();
  const provider = getRegistrarProvider();
  const health = await provider.healthCheck().catch(() => ({ ok: false }));
  return res.json({
    ok: true,
    registrar: `${REGISTRAR_NAME} d/b/a ${REGISTRAR_BRAND}`,
    registrarLegalName: REGISTRAR_NAME,
    registrarBrand: REGISTRAR_BRAND,
    registrarUrl: REGISTRAR_URL,
    registrarEmail: REGISTRAR_EMAIL,
    abuseEmail: REGISTRAR_ABUSE,
    ns: NS,
    ns1: NS1,
    ns2: NS2,
    ns3: NS3,
    nameservers: ALL_NS,
    platformDomain: platformDomain(),
    // Connecting an artist's own domain needs Max Booster's own DNS system to
    // be answering: measured from outside, never taken from a setting.
    machineConnected: system.live,
    // Which parts answer (yes/no only), for whoever runs the platform.
    dnsSystem: {
      addressSet: system.addressSet,
      nameserver: system.nameserver,
      names: system.names,
      handedOver: system.handedOver,
      front: system.front,
      inApp: system.inApp,
      webEntrance: system.webEntrance,
      checkedAt: system.checkedAt,
    },
    // A new domain is offered only when it would really be registered.
    registration: system.live && domainRegistration(),
    available: system.live,
    message: !platformDomain() ? DOMAINS_OFF : !platformAddress() ? DOMAIN_MACHINE_OFF
      : !system.live ? DNS_SYSTEM_NOT_ANSWERING : null,
    supportedTlds: SEARCH_TLDS,
    builtIn: true,
    provider: provider.name,
    providerHealthy: health.ok,
  });
});

// ── WHOIS / RDAP lookup (public, RFC 7483) ────────────────────────────────

router.get("/whois/:domain", async (req, res) => {
  const domain = (req.params.domain || "").toLowerCase().trim();
  if (!domain || !domain.includes(".")) {
    return res.status(400).json({ ok: false, error: "Invalid domain name." });
  }

  try {
    const provider = getRegistrarProvider();

    if (provider instanceof MaxBoosterRegistrarProvider) {
      const rdap = await provider.getRdapResponse(domain, true);
      if (!rdap) {
        return res
          .status(404)
          .set("Content-Type", "application/rdap+json")
          .json({
            errorCode: 404,
            title: "Not Found",
            description: [
              `${domain} is not registered with ${REGISTRAR_NAME}.`,
            ],
            rdapConformance: ["rdap_level_0"],
          });
      }
      return res.set("Content-Type", "application/rdap+json").json(rdap);
    }

    // Fallback for EPP or other providers — basic DB lookup
    const { rows } = await pool.query(
      "SELECT domain, status, expires_at, nameserver1, nameserver2 FROM claimed_domains WHERE domain = $1 LIMIT 1",
      [domain],
    );
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: `${domain} not found.` });
    }
    return res.json({
      ok: true,
      domain: rows[0].domain,
      status: rows[0].status,
    });
  } catch (err) {
    logger.error({ err: (err as Error).message, domain }, "[WHOIS] lookup error");
    return res.status(500).json({ ok: false, error: "WHOIS lookup failed." });
  }
});

// ── Domain availability search ────────────────────────────────────────────────

router.get("/search", async (req, res) => {
  try {
    const raw = ((req.query.name as string) || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9-]/g, "");
    if (!raw || raw.length < 2 || raw.length > 63) {
      return res
        .status(400)
        .json({ ok: false, error: "Name must be 2–63 characters." });
    }

    // With no registry connected, or Max Booster's DNS system not answering,
    // nothing here could be registered and served, so nothing is offered.
    if (!dnsSystem.state().live || !domainRegistration()) {
      return res.json({ ok: true, name: raw, results: [], registration: false, ns: NS });
    }

    const dnsResults = await checkDomainAvailability(raw, SEARCH_TLDS);

    const candidateDomains = dnsResults.map((r) => r.domain);
    const alreadyClaimed = await db
      .select({ domain: claimedDomains.domain })
      .from(claimedDomains)
      .where(inArray(claimedDomains.domain, candidateDomains));

    const claimedSet = new Set(alreadyClaimed.map((r) => r.domain));

    const results = dnsResults.map((r) => ({
      ...r,
      available: r.available && !claimedSet.has(r.domain),
      claimedByPlatform: claimedSet.has(r.domain),
    }));

    const tldOrder = [
      ".com",
      ".io",
      ".music",
      ".band",
      ".studio",
      ".net",
      ".co",
      ".org",
    ];
    results.sort((a, b) => {
      if (a.available !== b.available) return a.available ? -1 : 1;
      const ai = tldOrder.indexOf(a.tld);
      const bi = tldOrder.indexOf(b.tld);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });

    return res.json({ ok: true, name: raw, results, registration: true, ns: NS });
  } catch (err) {
    logger.warn({ err }, "[domainRegistrar] search error");
    return res
      .status(500)
      .json({ ok: false, error: "Search temporarily unavailable." });
  }
});

// All routes below this line require an authenticated session.
router.use(requireAuth);

// ── Claim a domain ────────────────────────────────────────────────────────────

router.post("/claim", async (req, res) => {
  try {
    const userId = (req.user as Record<string, unknown>).id;
    const { domain, storefrontId } = req.body;

    if (!domain || typeof domain !== "string") {
      return res.status(400).json({ ok: false, error: "domain is required." });
    }

    const domainLower = domain.toLowerCase().trim();
    const storeDomain = platformDomain();
    if (!storeDomain) {
      return res.status(503).json({ ok: false, error: DOMAINS_OFF, code: "PLATFORM_DOMAIN_OFF" });
    }

    if (domainLower === storeDomain) {
      return res.status(400).json({ ok: false, error: "That is the store domain itself. Pick a name on it." });
    }

    // A name on the store domain is the store's own address. It needs only the
    // store domain, it is the store's to change (not a bought domain, so it
    // uses none of the account's domain allowance), and the store's link
    // follows it.
    if (domainLower.endsWith(`.${storeDomain}`)) {
      const name = domainLower.slice(0, -(storeDomain.length + 1));
      try {
        const change = await storeNames.change({ userId, storefrontId, name });
        return res.status(201).json({
          ok: true,
          domain: change.address.replace(/^https:\/\//, ""),
          status: "active",
          storeName: true,
          publicUrl: change.link,
          live: change.live,
          message: change.live
            ? "Your store now opens at this address."
            : "This is now your store's address. Your store link stays as it is until the address is connected.",
        });
      } catch (nameError) {
        if (refusedStoreName(nameError, res)) return;
        throw nameError;
      }
    }

    // Anything else is a domain of its own: it needs the address domains are
    // pointed at, and a registry that really registers it.
    if (!platformAddress()) {
      return res.status(503).json({ ok: false, error: DOMAIN_MACHINE_OFF, code: "PLATFORM_ADDRESS_OFF" });
    }
    // A domain registered with nameservers that do not answer would not work.
    if (!dnsSystem.state().live) {
      return res.status(503).json({ ok: false, error: DNS_SYSTEM_NOT_ANSWERING, code: "DNS_SYSTEM_NOT_ANSWERING" });
    }
    if (!domainRegistration()) {
      return res.status(503).json({ ok: false, error: REGISTRATION_OFF, code: "REGISTRATION_OFF" });
    }

    // Each DNS label: starts/ends with alnum, may contain hyphens internally.
    // Full domain: two or more labels separated by dots.
    const labelRe = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
    const labels = domainLower.split(".");
    const validFqdn =
      labels.length >= 2 &&
      labels.every((l) => l.length > 0 && labelRe.test(l));
    if (!validFqdn) {
      return res
        .status(400)
        .json({ ok: false, error: "Invalid domain format." });
    }

    // Already owned by this user?
    const [existing] = await db
      .select({
        id: claimedDomains.id,
        userId: claimedDomains.userId,
        status: claimedDomains.status,
      })
      .from(claimedDomains)
      .where(eq(claimedDomains.domain, domainLower))
      .limit(1);

    if (existing) {
      if (existing.userId === userId) {
        return res.json({
          ok: true,
          domain: domainLower,
          status: "already_owned",
          alreadyOwned: true,
        });
      }
      return res
        .status(409)
        .json({
          ok: false,
          error: "This domain is already registered by another user.",
        });
    }

    // Enforce quota + subscription (throws on violation)
    try {
      await enforceQuota((userId as string));
    } catch (e) {
      return res
        .status(403)
        .json({ ok: false, error: (e as Error).message, code: ((e as Error) as any).code });
    }

    // Build contact profile from user account data
    const contact = await buildContactProfile((userId as string));

    // Register via RegistrarService
    const registrar = getRegistrarProvider();
    const result = await registrar.registerDomain({
      fqdn: domainLower,
      userId,
      contact,
      nameservers: [NS1, NS2],
      years: 1,
      privacyEnabled: true,
    });

    // Fetch the newly created record
    const [record] = await db
      .select()
      .from(claimedDomains)
      .where(eq(claimedDomains.domain, domainLower))
      .limit(1);

    // Emit event
    if (record) {
      await emitDomainEvent(
        "DomainRegistered",
        record.id,
        (userId as string),
        domainLower,
        {
          years: 1,
          expiresAt: result.expiresAt,
          provider: registrar.name,
        },
      );
    }

    logClaim(domainLower, (userId as string));

    return res.status(201).json({
      ok: true,
      domain: domainLower,
      status: result.status,
      expiresAt: result.expiresAt,
      ns: NS,
      message: result.message,
    });
  } catch (err) {
    logger.warn({ err }, "[domainRegistrar] claim error");
    const httpStatus = (err as Error).message.includes("already") ? 409 : 500;
    return res
      .status(httpStatus)
      .json({ ok: false, error: (err as Error).message || "Registration failed." });
  }
});

// ── List user's domains ───────────────────────────────────────────────────────

router.get("/my-domains", async (req, res) => {
  try {
    const userId = (req.user as Record<string, unknown>).id;
    const domains = await db
      .select()
      .from(claimedDomains)
      .where(eq(claimedDomains.userId, userId))
      .orderBy(claimedDomains.createdAt);

    const quota = await getDomainQuota((userId as string));

    return res.json({ ok: true, domains, quota });
  } catch (err) {
    logger.warn({ err }, "[domainRegistrar] my-domains error");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
});

// ── Single domain detail ──────────────────────────────────────────────────────

router.get("/my-domains/:id", async (req, res) => {
  try {
    const userId = (req.user as Record<string, unknown>).id;
    const [row] = await db
      .select()
      .from(claimedDomains)
      .where(eq(claimedDomains.id, req.params.id))
      .limit(1);

    if (!row)
      return res.status(404).json({ ok: false, error: "Domain not found." });
    if (row?.userId !== userId)
      return res.status(403).json({ ok: false, error: "Forbidden." });

    return res.json({ ok: true, domain: row });
  } catch (err) {
    logger.warn({ err }, "[domainRegistrar] get-domain error");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
});

// ── Soft-release a domain (frees quota slot) ──────────────────────────────────

router.post("/my-domains/:id/release", async (req, res) => {
  try {
    const userId = (req.user as Record<string, unknown>).id;
    await softReleaseDomain(req.params.id, (userId as string));

    return res.json({
      ok: true,
      message:
        "Domain released. It will remain registered until natural expiry but no longer counts toward your quota.",
    });
  } catch (err) {
    logger.warn({ err }, "[domainRegistrar] release error");
    const status = (err as any)?.message?.includes("Forbidden")
      ? 403
      : (err as any)?.message?.includes("not found")
        ? 404
        : (err as any)?.message?.includes("already released")
          ? 409
          : 500;
    return res.status(status).json({ ok: false, error: (err as Error).message });
  }
});

// ── Manual domain renewal ─────────────────────────────────────────────────────

router.post("/my-domains/:id/renew", async (req, res) => {
  try {
    const userId = (req.user as Record<string, unknown>).id;
    const years = Math.max(1, Math.min(10, Number(req.body.years ?? 1)));

    const [row] = await db
      .select({
        userId: claimedDomains.userId,
        domain: claimedDomains.domain,
        status: claimedDomains.status,
      })
      .from(claimedDomains)
      .where(eq(claimedDomains.id, req.params.id))
      .limit(1);

    if (!row)
      return res.status(404).json({ ok: false, error: "Domain not found." });
    if (row?.userId !== userId)
      return res.status(403).json({ ok: false, error: "Forbidden." });
    if (row?.status === "released" || row?.status === "expired") {
      return res
        .status(409)
        .json({ ok: false, error: `Cannot renew a ${row?.status} domain.` });
    }

    const result = await getRegistrarProvider().renewDomain(row?.domain, years);

    await emitDomainEvent("DomainRenewed", req.params.id, userId, row?.domain, {
      years,
      newExpiresAt: result.expiresAt,
      manual: true,
    });

    return res.json({ ok: true, expiresAt: result.expiresAt, years });
  } catch (err) {
    logger.warn({ err }, "[domainRegistrar] renew error");
    return res
      .status(500)
      .json({ ok: false, error: (err as Error).message || "Renewal failed." });
  }
});

// ── Domain event history ──────────────────────────────────────────────────────

router.get("/my-domains/:id/events", async (req, res) => {
  try {
    const userId = (req.user as Record<string, unknown>).id;

    // Verify ownership
    const [row] = await db
      .select({ userId: claimedDomains.userId })
      .from(claimedDomains)
      .where(eq(claimedDomains.id, req.params.id))
      .limit(1);

    if (!row)
      return res.status(404).json({ ok: false, error: "Domain not found." });
    if (row?.userId !== userId)
      return res.status(403).json({ ok: false, error: "Forbidden." });

    const events = await getDomainEvents(req.params.id, userId);
    return res.json({ ok: true, events });
  } catch (err) {
    logger.warn({ err }, "[domainRegistrar] events error");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
});

// ── Hard remove a claimed domain record ───────────────────────────────────────

router.delete("/my-domains/:id", async (req, res) => {
  try {
    const userId = (req.user as Record<string, unknown>).id;
    const [row] = await db
      .select({ userId: claimedDomains.userId, domain: claimedDomains.domain })
      .from(claimedDomains)
      .where(eq(claimedDomains.id, req.params.id))
      .limit(1);

    if (!row)
      return res.status(404).json({ ok: false, error: "Domain not found." });
    if (row?.userId !== userId)
      return res.status(403).json({ ok: false, error: "Forbidden." });

    await emitDomainEvent("DomainReleased", req.params.id, userId, row?.domain, {
      hardDelete: true,
    });
    await db.delete(claimedDomains).where(eq(claimedDomains.id, req.params.id));

    try {
      await pool?.query(
        "DELETE FROM dns_zones WHERE domain = $1 AND user_id = $2",
        [row?.domain, userId],
      );
    } catch (zoneErr: any) {
      logger.warn(
        { err: zoneErr },
        "[domainRegistrar] DNS zone cleanup failed (non-fatal)",
      );
    }

    return res.json({ ok: true });
  } catch (err) {
    logger.warn({ err }, "[domainRegistrar] delete error");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
});

// ── Contact profiles ──────────────────────────────────────────────────────────

router.get("/contacts", async (req, res) => {
  try {
    const userId = (req.user as Record<string, unknown>).id;
    const contacts = await db
      .select()
      .from(domainContacts)
      .where(eq(domainContacts.userId, userId))
      .orderBy(domainContacts.createdAt);

    // If none exist, derive one from the user account
    if (contacts?.length === 0) {
      const derived = await buildContactProfile((userId as string));
      return res.json({ ok: true, contacts: [], derived });
    }

    return res.json({ ok: true, contacts });
  } catch (err) {
    logger.warn({ err }, "[domainRegistrar] contacts error");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
});

router.put("/contacts", async (req, res) => {
  try {
    const userId = (req.user as Record<string, unknown>).id;
    const { name, org, email, phone, address } = req.body;

    if (!name || !email) {
      return res
        .status(400)
        .json({ ok: false, error: "name and email are required." });
    }

    // Upsert default registrant contact
    const existing = await db
      .select({ id: domainContacts.id })
      .from(domainContacts)
      .where(eq(domainContacts.userId, userId))
      .limit(1);

    if (existing?.length > 0) {
      await db
        .update(domainContacts)
        .set({
          name,
          org,
          email,
          phone,
          address,
          isDefault: true,
          updatedAt: new Date(),
        })
        .where(eq(domainContacts.id, existing[0].id));
    } else {
      await db.insert(domainContacts).values({
        userId,
        contactType: "registrant",
        name,
        org,
        email,
        phone,
        address,
        isDefault: true,
      });
    }

    await emitDomainEvent(
      "DomainContactUpdated",
      "contact",
      (userId as string),
      "_profile",
      { name, email },
    );

    return res.json({ ok: true });
  } catch (err) {
    logger.warn({ err }, "[domainRegistrar] contacts update error");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
});

export default router;
