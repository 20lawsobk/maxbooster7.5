/**
 * A store's name: the first part of its own address, name.<store domain>.
 *
 * Every screen that lets an artist pick or change that name goes through this
 * one place, so the rules are the same everywhere: the store must be the
 * artist's own, the name must be one a store may have, and no name ever leads
 * to two stores. The name lives on the store itself (storefronts.subdomain);
 * the tables the router reads (storefront_domains, storefront_hosts) follow
 * it, and a store's earlier name is let go when it takes a new one.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { claimedDomains, storefrontDomains, storefrontHosts, storefronts } from "@shared/schema";
import { platformDomain } from "../config/appAddress.js";
import { db } from "../db.js";
import { logger } from "../logger.js";
import { storefrontPublicUrl } from "./storeAddress.js";
import { StoreNameError, storeNameOf, storeNameProblem } from "./storeNameRules.js";

export {
  STORE_NAME_MAX,
  STORE_NAME_MIN,
  StoreNameError,
  refusedStoreName,
  storeNameOf,
  storeNameProblem,
} from "./storeNameRules.js";

export interface NamedStore {
  id: string;
  userId: string;
  slug: string;
  subdomain: string | null;
  isSubdomainActive: boolean | null;
}

/** Where names are kept. The app uses the database; tests use a plain list. */
export interface StoreNameBook {
  store(storefrontId: string): Promise<NamedStore | null>;
  /** The stores this name or address already leads to, in every table a visitor can be sent from. */
  holders(name: string, address: string): Promise<string[]>;
  /** The account that claimed this address in the domain list, if any. */
  claimant(address: string): Promise<string | null>;
  /** Gives the store the name and lets go of the names it had before, as one step. */
  rename(store: NamedStore, name: string, address: string, earlier: string[]): Promise<void>;
}

export interface StoreNameChange {
  name: string;
  /** The store's own address, whether or not it is connected yet. */
  address: string;
  /** The link to hand out right now. */
  link: string;
  /** True when that link is the store's own address. */
  live: boolean;
}

const TAKEN = "That name is already taken.";

export class StoreNames {
  constructor(
    private readonly book: StoreNameBook,
    private readonly domain: () => string | null = platformDomain,
    private readonly linkFor: (store: { slug: string; subdomain: string; isSubdomainActive: true }) => string = storefrontPublicUrl,
  ) {}

  /**
   * True when the name may be a store's and no other store holds it. Works
   * with store addresses switched off too: a new store still gets its name.
   */
  async free(raw: unknown, storefrontId?: string): Promise<boolean> {
    const name = storeNameOf(raw);
    if (storeNameProblem(name)) return false;
    const domain = this.domain();
    const holders = await this.book.holders(name, domain ? `${name}.${domain}` : "");
    return holders.every((id) => id === storefrontId);
  }

  /** Whether a store (or, with no store given, any store) could take this name. */
  async available(raw: unknown, storefrontId?: string): Promise<{ available: boolean; name: string; address: string | null; error?: string }> {
    const name = storeNameOf(raw);
    const domain = this.domain();
    const problem = storeNameProblem(name);
    if (problem) return { available: false, name, address: null, error: problem };
    if (!domain) return { available: false, name, address: null, error: "Store addresses are switched off right now." };
    const address = `${name}.${domain}`;
    return (await this.free(name, storefrontId))
      ? { available: true, name, address }
      : { available: false, name, address, error: TAKEN };
  }

  /** Gives one of the account's own stores this name. */
  async change(input: { userId: unknown; storefrontId: unknown; name: unknown }): Promise<StoreNameChange> {
    const userId = String(input.userId ?? "");
    const storefrontId = String(input.storefrontId ?? "");
    const name = storeNameOf(input.name);
    const domain = this.domain();
    if (!domain) throw new StoreNameError(503, "PLATFORM_DOMAIN_OFF", "Store addresses are switched off right now. Your store link still works.");
    if (!userId) throw new StoreNameError(403, "NOT_SIGNED_IN", "Sign in to change a store's name.");
    if (!storefrontId) throw new StoreNameError(400, "STORE_REQUIRED", "Choose the store this name is for.");
    const problem = storeNameProblem(name);
    if (problem) throw new StoreNameError(400, "NAME_NOT_ALLOWED", problem);

    const store = await this.book.store(storefrontId);
    if (!store) throw new StoreNameError(404, "STORE_NOT_FOUND", "Store not found.");
    if (store.userId !== userId) throw new StoreNameError(403, "NOT_YOUR_STORE", "That store belongs to another account.");

    const address = `${name}.${domain}`;
    const others = (await this.book.holders(name, address)).filter((id) => id !== store.id);
    if (others.length > 0) throw new StoreNameError(409, "NAME_TAKEN", TAKEN);
    const claimant = await this.book.claimant(address);
    if (claimant && claimant !== userId) throw new StoreNameError(409, "NAME_TAKEN", TAKEN);

    const before = storeNameOf(store.subdomain);
    const earlier = before && before !== name ? [`${before}.${domain}`] : [];
    try {
      await this.book.rename(store, name, address, earlier);
    } catch (error) {
      // Two artists asking for the same name at the same moment: the database lets one through.
      if ((error as { code?: string })?.code === "23505") throw new StoreNameError(409, "NAME_TAKEN", TAKEN);
      throw error;
    }
    const link = this.linkFor({ slug: store.slug, subdomain: name, isSubdomainActive: true });
    return { name, address: `https://${address}`, link, live: link === `https://${address}` };
  }
}

/** True for a row whose store has been deleted. */
const storeIsGone = (storefrontId: typeof storefrontHosts.storefrontId | typeof storefrontDomains.storefrontId) =>
  sql`not exists (select 1 from ${storefronts} where ${storefronts.id} = ${storefrontId})`;

/**
 * Lets go of everything that leads a visitor to a store, as part of deleting
 * it (pass the transaction), so its name and domains are free again.
 */
export async function releaseStoreAddresses(
  tx: Pick<typeof db, "delete">,
  storefrontId: string,
): Promise<void> {
  await tx.delete(storefrontHosts).where(eq(storefrontHosts.storefrontId, storefrontId));
  await tx.delete(storefrontDomains).where(eq(storefrontDomains.storefrontId, storefrontId));
}

/** The database's side of the book. */
export const databaseStoreNameBook: StoreNameBook = {
  async store(storefrontId) {
    const [row] = await db
      .select({
        id: storefronts.id,
        userId: storefronts.userId,
        slug: storefronts.slug,
        subdomain: storefronts.subdomain,
        isSubdomainActive: storefronts.isSubdomainActive,
      })
      .from(storefronts)
      .where(eq(storefronts.id, storefrontId))
      .limit(1);
    return row ?? null;
  },

  async holders(name, address) {
    const [named, listed, routed] = await Promise.all([
      db.select({ id: storefronts.id }).from(storefronts).where(eq(storefronts.subdomain, name)),
      address
        ? db.select({ id: storefrontDomains.storefrontId }).from(storefrontDomains).where(eq(storefrontDomains.domain, address))
        : [],
      address
        ? db.select({ id: storefrontHosts.storefrontId }).from(storefrontHosts).where(eq(storefrontHosts.host, address))
        : [],
    ]);
    const ids = [...new Set([...named, ...listed, ...routed].map((row) => String(row.id)))];
    if (ids.length === 0) return [];
    // A row left behind by a store that no longer exists holds nothing.
    const living = await db.select({ id: storefronts.id }).from(storefronts).where(inArray(storefronts.id, ids));
    return living.map((row) => String(row.id));
  },

  async claimant(address) {
    const [row] = await db
      .select({ userId: claimedDomains.userId })
      .from(claimedDomains)
      .where(eq(claimedDomains.domain, address))
      .limit(1);
    return row?.userId ? String(row.userId) : null;
  },

  async rename(store, name, address, earlier) {
    await db.transaction(async (tx) => {
      const listed = await tx
        .select({ domain: storefrontDomains.domain })
        .from(storefrontDomains)
        .where(and(eq(storefrontDomains.storefrontId, store.id), eq(storefrontDomains.type, "managed_subdomain")));
      const gone = [...new Set([...earlier, ...listed.map((row) => row.domain), address])];
      // Only this store's own rows are removed; a row another store holds makes the insert below fail instead.
      await tx.delete(storefrontHosts).where(and(eq(storefrontHosts.storefrontId, store.id), inArray(storefrontHosts.host, gone)));
      await tx.delete(storefrontDomains).where(
        and(
          eq(storefrontDomains.storefrontId, store.id),
          eq(storefrontDomains.type, "managed_subdomain"),
          inArray(storefrontDomains.domain, gone),
        ),
      );
      // Rows for this address left behind by a store that no longer exists.
      await tx.delete(storefrontHosts).where(and(eq(storefrontHosts.host, address), storeIsGone(storefrontHosts.storefrontId)));
      await tx.delete(storefrontDomains).where(and(eq(storefrontDomains.domain, address), storeIsGone(storefrontDomains.storefrontId)));
      await tx
        .update(storefronts)
        .set({ subdomain: name, isSubdomainActive: true, updatedAt: new Date() })
        .where(eq(storefronts.id, store.id));
      await tx.insert(storefrontDomains).values({
        storefrontId: store.id,
        domain: address,
        type: "managed_subdomain",
        status: "active",
        isPrimary: true,
      });
      await tx.insert(storefrontHosts).values({ host: address, storefrontId: store.id, certStatus: "pending" });
    });
    logger.info({ storefrontId: store.id, name }, "[storeName] store name changed");
  },
};

export const storeNames = new StoreNames(databaseStoreNameBook);
