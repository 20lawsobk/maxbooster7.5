/**
 * Workspace single sign-on (OpenID Connect) and SCIM credentials.
 *
 * A workspace admin chooses the identity provider, so the provider alone is
 * never trusted to say who someone is. It may only vouch for addresses on a
 * domain the workspace has proved it controls with a DNS record. Sign-in never
 * creates an account: age and consent are collected at registration.
 *
 * SAML is not offered: verifying signed XML needs a vetted library that this
 * project does not include, and an unverified assertion is an open door.
 */
import crypto from "node:crypto";
import dns from "node:dns/promises";
import { sqlPool, type SqlClient } from "../lib/sqlTransaction.js";
import { logger } from "../logger.js";
import {
  decryptSocialCredential,
  encryptSocialCredential,
} from "./socialCredentialCodec.js";
import {
  createAuthorization,
  discoverProvider,
  exchangeCode,
  type JsonRequest,
  type OidcProvider,
} from "./oidcClient.js";

export const DOMAIN_RECORD_PREFIX = "_maxbooster-sso";
const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A problem the workspace admin or the person signing in can act on. */
export class SsoError extends Error {}

export interface PublicSsoConfig {
  provider: "oidc";
  issuer: string;
  clientId: string;
  hasClientSecret: boolean;
  isActive: boolean;
  autoJoin: boolean;
  verifiedDomains: string[];
  domainVerification: { recordPrefix: string; recordType: "TXT"; value: string };
  scimEnabled: boolean;
  lastSyncAt: string | null;
}

export interface SsoSignInRequest {
  workspaceId: string;
  state: string;
  nonce: string;
  verifier: string;
  expiresAt: number;
}

const hash = (value: string) =>
  crypto.createHash("sha256").update(value).digest("hex");
const secretContext = (workspaceId: string) => `workspace-sso:${workspaceId}`;

export class SSOService {
  constructor(
    private readonly database: SqlClient = sqlPool,
    private readonly request?: JsonRequest,
    private readonly resolveTxt: (name: string) => Promise<string[][]> = (name) =>
      dns.resolveTxt(name),
  ) {}

  private async row(workspaceId: string): Promise<any | null> {
    const { rows } = await this.database.query(
      `SELECT * FROM sso_configs WHERE workspace_id = $1 AND provider = 'oidc'
       ORDER BY created_at DESC LIMIT 1`,
      [workspaceId],
    );
    return rows[0] ?? null;
  }

  private async requireRow(workspaceId: string): Promise<any> {
    const row = await this.row(workspaceId);
    if (!row) throw new SsoError("Single sign-on is not configured");
    return row;
  }

  /** Never returns the client secret or the SCIM token hash. */
  async getConfig(workspaceId: string): Promise<PublicSsoConfig | null> {
    const row = await this.row(workspaceId);
    return row && this.present(row);
  }

  private present(row: any): PublicSsoConfig {
    return {
      provider: "oidc",
      issuer: row.oidc_issuer,
      clientId: row.oidc_client_id,
      hasClientSecret: Boolean(row.metadata?.clientSecret),
      isActive: row.is_active === true,
      autoJoin: row.auto_join === true,
      verifiedDomains: row.verified_domains ?? [],
      domainVerification: {
        recordPrefix: DOMAIN_RECORD_PREFIX,
        recordType: "TXT",
        value: `maxbooster-sso=${row.domain_verification_token}`,
      },
      scimEnabled: Boolean(row.scim_token_hash),
      lastSyncAt: row.last_sync_at ? new Date(row.last_sync_at).toISOString() : null,
    };
  }

  async configure(
    workspaceId: string,
    input: {
      issuer: string;
      clientId: string;
      clientSecret?: string;
      autoJoin?: boolean;
    },
    actorId: string,
  ): Promise<PublicSsoConfig> {
    let provider: OidcProvider;
    try {
      provider = await discoverProvider(input.issuer, this.request);
    } catch (error) {
      throw new SsoError(
        `Could not read the identity provider: ${(error as Error).message}`,
      );
    }
    const existing = await this.row(workspaceId);
    const sameClient =
      existing?.oidc_issuer === provider.issuer &&
      existing?.oidc_client_id === input.clientId;
    const metadata = {
      authorizationEndpoint: provider.authorizationEndpoint,
      tokenEndpoint: provider.tokenEndpoint,
      jwksUri: provider.jwksUri,
      clientSecret: input.clientSecret
        ? encryptSocialCredential(input.clientSecret, secretContext(workspaceId))
        : sameClient
          ? (existing.metadata?.clientSecret ?? null)
          : null,
    };
    if (existing) {
      // A different provider has to be switched on deliberately.
      await this.database.query(
        `UPDATE sso_configs SET oidc_issuer = $2, oidc_client_id = $3, metadata = $4,
           auto_join = COALESCE($5, auto_join), is_active = is_active AND $6,
           updated_at = now() WHERE id = $1`,
        [existing.id, provider.issuer, input.clientId, JSON.stringify(metadata),
          input.autoJoin ?? null, sameClient],
      );
    } else {
      await this.database.query(
        `INSERT INTO sso_configs (workspace_id, provider, oidc_issuer, oidc_client_id,
           metadata, auto_join, is_active, domain_verification_token)
         VALUES ($1, 'oidc', $2, $3, $4, $5, false, $6)`,
        [workspaceId, provider.issuer, input.clientId, JSON.stringify(metadata),
          input.autoJoin ?? false, crypto.randomBytes(24).toString("hex")],
      );
    }
    await this.audit(workspaceId, actorId, "sso.configured", { issuer: provider.issuer });
    return this.present(await this.requireRow(workspaceId));
  }

  /** Proves control of a domain through its DNS TXT record. */
  async verifyDomain(
    workspaceId: string,
    rawDomain: string,
    actorId: string,
  ): Promise<PublicSsoConfig> {
    const row = await this.requireRow(workspaceId);
    const domain = rawDomain.trim().toLowerCase();
    if (!DOMAIN.test(domain)) throw new SsoError("Enter a domain such as example.com");
    const name = `${DOMAIN_RECORD_PREFIX}.${domain}`;
    const expected = `maxbooster-sso=${row.domain_verification_token}`;
    let records: string[][] = [];
    try {
      records = await this.resolveTxt(name);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOTFOUND" && code !== "ENODATA") throw error;
    }
    if (!records.some((chunks) => chunks.join("") === expected))
      throw new SsoError(`Add a TXT record at ${name} with the value ${expected}`);
    await this.database.query(
      `UPDATE sso_configs SET verified_domains = array_append(verified_domains, $2),
         updated_at = now() WHERE id = $1 AND NOT ($2 = ANY(verified_domains))`,
      [row.id, domain],
    );
    await this.audit(workspaceId, actorId, "sso.domain_verified", { domain });
    return this.present(await this.requireRow(workspaceId));
  }

  async setActive(
    workspaceId: string,
    active: boolean,
    actorId: string,
  ): Promise<PublicSsoConfig> {
    const row = await this.requireRow(workspaceId);
    if (active && !(row.verified_domains?.length > 0))
      throw new SsoError("Verify at least one email domain first");
    await this.database.query(
      "UPDATE sso_configs SET is_active = $2, updated_at = now() WHERE id = $1",
      [row.id, active],
    );
    await this.audit(workspaceId, actorId, active ? "sso.enabled" : "sso.disabled");
    return this.present(await this.requireRow(workspaceId));
  }

  /** Contacts the provider again, so the result reflects it as it is now. */
  async testConnection(workspaceId: string): Promise<{ issuer: string }> {
    const row = await this.requireRow(workspaceId);
    try {
      const provider = await discoverProvider(row.oidc_issuer, this.request);
      return { issuer: provider.issuer };
    } catch (error) {
      throw new SsoError(`Provider check failed: ${(error as Error).message}`);
    }
  }

  /** The workspace whose verified domain matches this email, if SSO is on. */
  async findWorkspaceForEmail(email: string): Promise<string | null> {
    const domain = email.trim().toLowerCase().split("@")[1] ?? "";
    if (!DOMAIN.test(domain)) return null;
    const { rows } = await this.database.query(
      `SELECT workspace_id FROM sso_configs
       WHERE provider = 'oidc' AND is_active AND $1 = ANY(verified_domains)
       ORDER BY created_at LIMIT 2`,
      [domain],
    );
    return rows.length === 1 ? rows[0].workspace_id : null;
  }

  private provider(row: any): OidcProvider {
    return {
      issuer: row.oidc_issuer,
      authorizationEndpoint: row.metadata.authorizationEndpoint,
      tokenEndpoint: row.metadata.tokenEndpoint,
      jwksUri: row.metadata.jwksUri,
    };
  }

  private async activeRow(workspaceId: string): Promise<any> {
    const row = await this.row(workspaceId);
    if (!row?.is_active) throw new SsoError("Single sign-on is not enabled");
    return row;
  }

  async beginSignIn(
    workspaceId: string,
    redirectUri: string,
    email?: string,
  ): Promise<{ url: string; pending: SsoSignInRequest }> {
    const row = await this.activeRow(workspaceId);
    const { url, state, nonce, verifier } = createAuthorization(
      this.provider(row), row.oidc_client_id, redirectUri, email,
    );
    return {
      url,
      pending: { workspaceId, state, nonce, verifier, expiresAt: Date.now() + 600_000 },
    };
  }

  /** Returns the account to sign in. Throws SsoError with the reason if none. */
  async completeSignIn(
    pending: SsoSignInRequest,
    response: { state: unknown; code: unknown },
    redirectUri: string,
  ): Promise<{ userId: string; joined: boolean }> {
    const { state, code } = response;
    if (
      typeof state !== "string" || typeof code !== "string" || !code ||
      state.length !== pending.state.length ||
      !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(pending.state)) ||
      pending.expiresAt < Date.now()
    )
      throw new SsoError("invalid_state");
    const row = await this.activeRow(pending.workspaceId);
    const claims = await exchangeCode(
      this.provider(row),
      {
        id: row.oidc_client_id,
        secret: decryptSocialCredential(
          row.metadata.clientSecret, secretContext(pending.workspaceId),
        ),
      },
      { code, verifier: pending.verifier, nonce: pending.nonce, redirectUri },
      this.request,
    );
    if (!(row.verified_domains ?? []).includes(claims.email.split("@")[1]))
      throw new SsoError("domain_not_allowed");

    const { rows } = await this.database.query(
      `SELECT u.id, u.role, m.status AS member_status, s.active AS provisioned
       FROM users u
       LEFT JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = $2
       LEFT JOIN workspace_scim_users s
         ON s.workspace_id = $2 AND s.user_name = lower(u.email)
       WHERE lower(u.email) = $1`,
      [claims.email, pending.workspaceId],
    );
    if (rows.length !== 1) throw new SsoError("account_required");
    const [account] = rows;
    // A customer's provider must never open a platform administrator account.
    if (/admin/i.test(account.role ?? ""))
      throw new SsoError("not_available_for_this_account");
    if (account.provisioned === false) throw new SsoError("access_removed");
    if (account.member_status === "active") return { userId: account.id, joined: false };
    if (account.member_status || !(row.auto_join || account.provisioned === true))
      throw new SsoError("not_a_member");
    await this.database.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role, status)
       SELECT $1::varchar, $2::varchar, 'member', 'active' WHERE NOT EXISTS
         (SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2)`,
      [pending.workspaceId, account.id],
    );
    await this.audit(pending.workspaceId, account.id, "sso.member_joined");
    return { userId: account.id, joined: true };
  }

  /** The token is shown once; only its hash is stored. */
  async issueScimToken(workspaceId: string, actorId: string): Promise<string> {
    const row = await this.requireRow(workspaceId);
    if (!(row.verified_domains?.length > 0))
      throw new SsoError("Verify at least one email domain first");
    const token = `scim_${crypto.randomBytes(32).toString("hex")}`;
    await this.database.query(
      "UPDATE sso_configs SET scim_token_hash = $2, updated_at = now() WHERE id = $1",
      [row.id, hash(token)],
    );
    await this.audit(workspaceId, actorId,
      row.scim_token_hash ? "scim.token_rotated" : "scim.enabled");
    return token;
  }

  async disableScim(workspaceId: string, actorId: string): Promise<void> {
    const row = await this.requireRow(workspaceId);
    await this.database.query(
      "UPDATE sso_configs SET scim_token_hash = NULL, updated_at = now() WHERE id = $1",
      [row.id],
    );
    await this.audit(workspaceId, actorId, "scim.disabled");
  }

  /** Verified domains when the token is right, otherwise null. */
  async authenticateScim(workspaceId: string, token: string): Promise<string[] | null> {
    const row = await this.row(workspaceId);
    if (!row?.scim_token_hash) return null;
    const given = Buffer.from(hash(token)), stored = Buffer.from(row.scim_token_hash);
    return given.length === stored.length && crypto.timingSafeEqual(given, stored)
      ? (row.verified_domains ?? [])
      : null;
  }

  private async audit(
    workspaceId: string, userId: string, action: string, values: object = {},
  ): Promise<void> {
    try {
      await this.database.query(
        `INSERT INTO workspace_audit_log (workspace_id, user_id, action, resource_type, new_values)
         VALUES ($1, $2, $3, 'sso_config', $4)`,
        [workspaceId, userId, action, JSON.stringify(values)],
      );
    } catch (err) {
      logger.error({ err, workspaceId, action }, "Could not write the SSO audit record");
    }
  }
}

export const ssoService = new SSOService();
