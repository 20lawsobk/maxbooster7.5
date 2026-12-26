/**
 * SCIM 2.0 user provisioning for a workspace.
 *
 * The identity provider manages its own list of people and, through it, who
 * belongs to the workspace. It cannot create, rename or read a Max Booster
 * account: a person joins when an account with that address exists, either now
 * or at their first sign-in.
 */
import { inTransaction, sqlPool, type SqlClient } from "../lib/sqlTransaction.js";

const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const EMAIL = /^[^\s@]+@([^\s@]+)$/;

export class ScimError extends Error {
  constructor(readonly status: number, message: string, readonly scimType?: string) {
    super(message);
  }
}

interface ScimInput {
  userName?: unknown;
  externalId?: unknown;
  name?: { givenName?: unknown; familyName?: unknown };
  active?: unknown;
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, 255) : null;
/** Some providers send "True"/"False" as text. */
function bool(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && /^(true|false)$/i.test(value))
    return value.toLowerCase() === "true";
  throw new ScimError(400, "active must be true or false", "invalidValue");
}

function resource(row: any) {
  return {
    schemas: [USER_SCHEMA],
    id: row.id,
    externalId: row.external_id ?? undefined,
    userName: row.user_name,
    name: { givenName: row.given_name ?? undefined, familyName: row.family_name ?? undefined },
    emails: [{ value: row.user_name, primary: true }],
    active: row.active,
    meta: {
      resourceType: "User",
      created: new Date(row.created_at).toISOString(),
      lastModified: new Date(row.updated_at).toISOString(),
    },
  };
}

export class ScimService {
  constructor(
    private readonly database: SqlClient = sqlPool,
    private readonly transaction: typeof inTransaction = inTransaction,
  ) {}

  private userName(value: unknown, domains: string[]): string {
    const name = text(value)?.toLowerCase() ?? "";
    const domain = EMAIL.exec(name)?.[1];
    if (!domain) throw new ScimError(400, "userName must be an email address", "invalidValue");
    if (!domains.includes(domain))
      throw new ScimError(400, `${domain} is not a verified domain of this workspace`, "invalidValue");
    return name;
  }

  /** Makes workspace membership match the provider's record. */
  private async syncMembership(client: SqlClient, row: any): Promise<void> {
    const { rows } = await client.query(
      `SELECT u.id, w.owner_id FROM users u JOIN workspaces w ON w.id = $2
       WHERE lower(u.email) = $1`,
      [row.user_name, row.workspace_id],
    );
    if (rows.length === 1) {
      const [{ id: userId, owner_id: ownerId }] = rows;
      if (row.active) {
        await client.query(
          `INSERT INTO workspace_members (workspace_id, user_id, role, status)
           SELECT $1::varchar, $2::varchar, 'member', 'active' WHERE NOT EXISTS
             (SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2)`,
          [row.workspace_id, userId],
        );
      }
      // The owner stays in, or a provider mistake could orphan the workspace.
      if (userId !== ownerId)
        await client.query(
          "UPDATE workspace_members SET status = $3 WHERE workspace_id = $1 AND user_id = $2",
          [row.workspace_id, userId, row.active ? "active" : "inactive"],
        );
      await client.query("UPDATE workspace_scim_users SET user_id = $2 WHERE id = $1", [row.id, userId]);
    }
    await client.query(
      `INSERT INTO workspace_audit_log (workspace_id, user_id, action, resource_type, resource_id, new_values)
       VALUES ($1, 'system:scim', $2, 'scim_user', $3, $4)`,
      [row.workspace_id, row.active ? "scim.user_provisioned" : "scim.user_deactivated", row.id,
        JSON.stringify({ userName: row.user_name, linked: rows.length === 1 })],
    );
    await client.query(
      "UPDATE sso_configs SET last_sync_at = now() WHERE workspace_id = $1", [row.workspace_id],
    );
  }

  async list(workspaceId: string, filter: unknown, startIndex: number, count: number) {
    const values: unknown[] = [workspaceId];
    let where = "workspace_id = $1";
    if (typeof filter === "string" && filter) {
      const match = /^\s*(userName|externalId)\s+eq\s+"([^"]*)"\s*$/i.exec(filter);
      if (!match) throw new ScimError(400, "Only userName eq and externalId eq are supported", "invalidFilter");
      const byName = match[1].toLowerCase() === "username";
      values.push(byName ? match[2].toLowerCase() : match[2]);
      where += byName ? " AND user_name = $2" : " AND external_id = $2";
    }
    const start = Math.max(1, Math.trunc(startIndex) || 1);
    const size = Math.min(200, Math.max(0, Number.isFinite(count) ? Math.trunc(count) : 100));
    const total = await this.database.query(
      `SELECT count(*)::int AS n FROM workspace_scim_users WHERE ${where}`, values);
    const page = await this.database.query(
      `SELECT * FROM workspace_scim_users WHERE ${where} ORDER BY created_at, id
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, size, start - 1]);
    return {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
      totalResults: total.rows[0].n,
      startIndex: start,
      itemsPerPage: page.rows.length,
      Resources: page.rows.map(resource),
    };
  }

  async get(workspaceId: string, id: string) {
    const { rows } = await this.database.query(
      "SELECT * FROM workspace_scim_users WHERE workspace_id = $1 AND id = $2", [workspaceId, id]);
    if (!rows[0]) throw new ScimError(404, "User not found");
    return resource(rows[0]);
  }

  async create(workspaceId: string, domains: string[], input: ScimInput) {
    const userName = this.userName(input.userName, domains);
    return this.transaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO workspace_scim_users (workspace_id, user_name, external_id, given_name, family_name, active)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (workspace_id, user_name) DO NOTHING RETURNING *`,
        [workspaceId, userName, text(input.externalId), text(input.name?.givenName),
          text(input.name?.familyName), input.active === undefined ? true : bool(input.active)]);
      if (!rows[0]) throw new ScimError(409, "User already exists", "uniqueness");
      await this.syncMembership(client, rows[0]);
      return resource(rows[0]);
    });
  }

  private async change(
    workspaceId: string, id: string, edit: (current: any) => ScimInput,
  ) {
    return this.transaction(async (client) => {
      const found = await client.query(
        "SELECT * FROM workspace_scim_users WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [workspaceId, id]);
      const current = found.rows[0];
      if (!current) throw new ScimError(404, "User not found");
      const next = edit(current);
      if (next.userName !== undefined && text(next.userName)?.toLowerCase() !== current.user_name)
        throw new ScimError(400, "userName cannot change; remove the user and add the new address", "mutability");
      const { rows } = await client.query(
        `UPDATE workspace_scim_users SET external_id = $2, given_name = $3, family_name = $4,
           active = $5, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, text(next.externalId), text(next.name?.givenName), text(next.name?.familyName),
          next.active === undefined ? true : bool(next.active)]);
      await this.syncMembership(client, rows[0]);
      return resource(rows[0]);
    });
  }

  replace(workspaceId: string, id: string, input: ScimInput) {
    return this.change(workspaceId, id, () => input);
  }

  patch(workspaceId: string, id: string, body: { Operations?: unknown }) {
    const operations = body?.Operations;
    if (!Array.isArray(operations) || !operations.length)
      throw new ScimError(400, "Operations is required", "invalidSyntax");
    return this.change(workspaceId, id, (current) => {
      const next: Record<string, any> = {
        externalId: current.external_id,
        active: current.active,
        name: { givenName: current.given_name, familyName: current.family_name },
      };
      const assign = (path: string, value: unknown) => {
        switch (path.toLowerCase()) {
          case "active": next.active = value; break;
          case "externalid": next.externalId = value; break;
          case "username": next.userName = value; break;
          case "name.givenname": next.name.givenName = value; break;
          case "name.familyname": next.name.familyName = value; break;
          case "name":
            for (const [key, inner] of Object.entries(value ?? {})) assign(`name.${key}`, inner);
            break;
          // Attributes this service does not hold are ignored, as SCIM allows.
        }
      };
      for (const operation of operations) {
        if (!/^(add|replace)$/i.test(String(operation?.op)))
          throw new ScimError(400, "Only add and replace are supported", "invalidSyntax");
        if (typeof operation.path === "string") assign(operation.path, operation.value);
        else for (const [key, value] of Object.entries(operation.value ?? {})) assign(key, value);
      }
      return next;
    });
  }

  async remove(workspaceId: string, id: string): Promise<void> {
    await this.transaction(async (client) => {
      const { rows } = await client.query(
        "DELETE FROM workspace_scim_users WHERE workspace_id = $1 AND id = $2 RETURNING *", [workspaceId, id]);
      if (!rows[0]) throw new ScimError(404, "User not found");
      await this.syncMembership(client, { ...rows[0], active: false });
    });
  }
}

export const scimService = new ScimService();
