import crypto from "node:crypto";
import dns from "node:dns/promises";
import { Request, Response } from "express";
import { eq, and } from "drizzle-orm";
import { db } from "../../db.js";
import {
  storefrontDomains,
  storefronts,
  storefrontHosts,
} from "@shared/schema";
import { validateDomain } from "./dnsValidators.js";
import { logger } from "../../logger.js";
import { platformAddress, platformZone } from "../../config/appAddress.js";
import { refusedStoreName, storeNames } from "../../services/storeName.js";

const BASE_DOMAIN = platformZone();
// The address domains are pointed at is a setting; null when it is not set.
const PLATFORM_IP = platformAddress();

// ─── Managed subdomains ────────────────────────────────────────────────────

export async function checkManaged(req: Request, res: Response) {
  try {
    const { desiredLabel, storefrontId } = req.body as { desiredLabel?: string; storefrontId?: string };
    const answer = await storeNames.available(desiredLabel, storefrontId);
    // A name that breaks the rules is a wrong request; a name another store has is a plain "no".
    if (!answer.available && !answer.address)
      return res.status(400).json({ ok: false, available: false, error: answer.error });
    return res.json({ ok: true, available: answer.available, domain: answer.address, error: answer.error });
  } catch (err) {
    logger.warn({ err }, "[domains] checkManaged error");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
}

export async function reserveManaged(req: Request, res: Response) {
  try {
    if (!req.isAuthenticated())
      return res.status(401).json({ ok: false, error: "Unauthorized." });

    const { storefrontId, desiredLabel } = req.body as {
      storefrontId?: string;
      desiredLabel?: string;
    };
    // One rule for every screen: the store must be this account's, the name
    // free, and the store's link follows the name it was just given.
    const change = await storeNames.change({
      userId: (req.user as unknown as Record<string, unknown>).id,
      storefrontId,
      name: desiredLabel,
    });
    return res.status(201).json({
      ok: true,
      domain: change.address.replace(/^https:\/\//, ""),
      publicUrl: change.link,
      label: change.name,
      live: change.live,
    });
  } catch (err) {
    if (refusedStoreName(err, res)) return;
    // Use pino's (object, message) signature so the full error is captured in logs.
    logger.warn({ err }, "[domains] reserveManaged error");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
}

// ─── Custom domains ────────────────────────────────────────────────────────

export async function requestCustomDomain(req: Request, res: Response) {
  try {
    if (!req.isAuthenticated())
      return res.status(401).json({ ok: false, error: "Unauthorized." });

    const { storefrontId, domain: rawDomain } = req.body as {
      storefrontId?: string;
      domain?: string;
    };
    if (!storefrontId)
      return res
        .status(400)
        .json({ ok: false, error: "storefrontId required." });

    const domResult = validateDomain(rawDomain || "");
    if (!domResult.ok) return res.status(400).json(domResult);

    const [sf] = await db
      .select({ id: storefronts.id, userId: storefronts.userId })
      .from(storefronts)
      .where(eq(storefronts.id, storefrontId))
      .limit(1);

    if (!sf)
      return res
        .status(404)
        .json({ ok: false, error: "Storefront not found." });
    if (sf.userId !== (req.user as unknown as Record<string, unknown>).id)
      return res.status(403).json({ ok: false, error: "Unauthorized." });

    const domain = domResult.normalized;
    const token = `mb-${crypto.randomUUID()}`;

    const existing = await db
      .select({ id: storefrontDomains.id })
      .from(storefrontDomains)
      .where(eq(storefrontDomains.domain, domain))
      .limit(1);

    if (existing.length > 0)
      return res
        .status(409)
        .json({ ok: false, error: "Domain already registered." });

    const [record] = await db
      .insert(storefrontDomains)
      .values({
        storefrontId,
        domain,
        type: "custom_domain",
        status: "pending",
        verificationToken: token,
      })
      .returning();

    return res.status(201).json({
      ok: true,
      domain: record.domain,
      verificationToken: token,
      platformIp: PLATFORM_IP,
      instructions: {
        txt: {
          name: `_maxbooster.${domain}`,
          value: token,
        },
        cname: {
          name: `www.${domain}`,
          value: `${storefrontId}.${BASE_DOMAIN}`,
          note: "Use this if your registrar supports CNAME at the root or for the www subdomain",
        },
        // Offered only while the address to point at is known.
        ...(PLATFORM_IP !== null
          ? {
              a: {
                name: `@`,
                value: PLATFORM_IP,
                note: "Point your root domain A record to this IP address",
              },
            }
          : {}),
      },
    });
  } catch (err) {
    logger.warn({ err: err }, "[domains] requestCustomDomain error:");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
}

export async function verifyCustomDomain(req: Request, res: Response) {
  try {
    if (!req.isAuthenticated())
      return res.status(401).json({ ok: false, error: "Unauthorized." });

    const { domain } = req.body as { domain?: string };
    if (!domain)
      return res.status(400).json({ ok: false, error: "domain required." });

    const [record] = await db
      .select()
      .from(storefrontDomains)
      .where(
        and(
          eq(storefrontDomains.domain, domain.toLowerCase()),
          eq(storefrontDomains.type, "custom_domain"),
        ),
      )
      .limit(1);

    if (!record)
      return res.status(404).json({ ok: false, error: "Domain not found." });

    const [sf] = await db
      .select({ userId: storefronts.userId })
      .from(storefronts)
      .where(eq(storefronts.id, record.storefrontId))
      .limit(1);

    if (sf.userId !== (req.user as unknown as Record<string, unknown>).id)
      return res.status(403).json({ ok: false, error: "Unauthorized." });

    const txtName = `_maxbooster.${domain}`;
    let verified = false;

    try {
      const txtRecords = await dns.resolveTxt(txtName);
      const flat = txtRecords.flat().map((v) => v.toString());
      if (flat.includes(record.verificationToken!)) verified = true;
    } catch {
      // no TXT record found — verification failed
    }

    if (!verified) {
      await db
        .update(storefrontDomains)
        .set({ status: "verification_failed", updatedAt: new Date() })
        .where(eq(storefrontDomains.id, record.id));
      return res.json({ ok: true, verified: false });
    }

    await db
      .update(storefrontDomains)
      .set({ status: "active", updatedAt: new Date() })
      .where(eq(storefrontDomains.id, record.id));

    // Write storefront_hosts so edge routing + lookupStorefrontByHost pick this up
    await db
      .insert(storefrontHosts)
      .values({
        host: domain,
        storefrontId: record.storefrontId,
        certStatus: "pending",
      })
      .onConflictDoUpdate({
        target: storefrontHosts.host,
        set: { storefrontId: record.storefrontId, updatedAt: new Date() },
      });

    // Also add www variant for root domains
    if (!domain.startsWith("www.") && domain.split(".").length === 2) {
      await db
        .insert(storefrontHosts)
        .values({
          host: `www.${domain}`,
          storefrontId: record.storefrontId,
          certStatus: "pending",
        })
        .onConflictDoUpdate({
          target: storefrontHosts.host,
          set: { storefrontId: record.storefrontId, updatedAt: new Date() },
        });
    }

    // Update storefront's customDomain tracking fields
    await db
      .update(storefronts)
      .set({
        customDomain: domain,
        isCustomDomainActive: true,
        updatedAt: new Date(),
      })
      .where(eq(storefronts.id, record?.storefrontId));

    logger.info(`[domains] Custom domain verified and activated: ${domain}`);
    return res.json({ ok: true, verified: true, domain });
  } catch (err) {
    logger.warn({ err: err }, "[domains] verifyCustomDomain error:");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
}

// ─── Domain list for a storefront ─────────────────────────────────────────

export async function listDomains(req: Request, res: Response) {
  try {
    if (!req.isAuthenticated())
      return res.status(401).json({ ok: false, error: "Unauthorized." });

    const { storefrontId } = req.params as Record<string, string>;
    const [sf] = await db
      .select({ userId: storefronts.userId })
      .from(storefronts)
      .where(eq(storefronts.id, storefrontId))
      .limit(1);

    if (!sf)
      return res
        .status(404)
        .json({ ok: false, error: "Storefront not found." });
    if (sf?.userId !== (req.user as unknown as Record<string, unknown>).id)
      return res.status(403).json({ ok: false, error: "Unauthorized." });

    const domains = await db
      .select()
      .from(storefrontDomains)
      .where(eq(storefrontDomains.storefrontId, storefrontId));

    return res.json({ ok: true, domains });
  } catch (err) {
    logger.warn({ err: err }, "[domains] listDomains error:");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
}

export async function deleteDomain(req: Request, res: Response) {
  try {
    if (!req.isAuthenticated())
      return res.status(401).json({ ok: false, error: "Unauthorized." });

    const { domainId } = req.params as Record<string, string>;
    const [record] = await db
      .select()
      .from(storefrontDomains)
      .where(eq(storefrontDomains.id, domainId))
      .limit(1);

    if (!record)
      return res.status(404).json({ ok: false, error: "Domain not found." });

    const [sf] = await db
      .select({ userId: storefronts.userId })
      .from(storefronts)
      .where(eq(storefronts.id, record?.storefrontId))
      .limit(1);

    if (sf?.userId !== (req.user as unknown as Record<string, unknown>).id)
      return res.status(403).json({ ok: false, error: "Unauthorized." });

    await db
      .delete(storefrontDomains)
      .where(eq(storefrontDomains.id, domainId));

    // Clean up storefront_hosts so edge routing stops serving this domain
    await db
      .delete(storefrontHosts)
      .where(eq(storefrontHosts.host, record?.domain));
    if (
      !record?.domain.startsWith("www.") &&
      record?.domain.split(".").length === 2
    ) {
      await db
        .delete(storefrontHosts)
        .where(eq(storefrontHosts.host, `www.${record?.domain}`));
    }

    return res.json({ ok: true });
  } catch (err) {
    logger.warn({ err: err }, "[domains] deleteDomain error:");
    return res.status(500).json({ ok: false, error: "Internal error." });
  }
}
