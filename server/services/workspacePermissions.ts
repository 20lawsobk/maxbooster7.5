/**
 * Workspace permissions are stored in `workspace_roles.permissions`, a Postgres
 * text[] column, as "resource:action" strings. The rest of the app works with
 * `{ resource, actions[] }` objects. Every read and write goes through here:
 * writing the objects directly stored the literal text "[object Object]".
 */
export const WORKSPACE_RESOURCES = [
  "releases",
  "analytics",
  "royalties",
  "social",
  "settings",
  "team",
  "catalog",
  "billing",
] as const;
export const WORKSPACE_ACTIONS = [
  "create",
  "read",
  "update",
  "delete",
  "approve",
  "publish",
  "export",
] as const;

export type ResourceType = (typeof WORKSPACE_RESOURCES)[number];
export type ActionType = (typeof WORKSPACE_ACTIONS)[number];

export interface Permission {
  resource: ResourceType;
  actions: ActionType[];
}

const isResource = (value: string): value is ResourceType =>
  (WORKSPACE_RESOURCES as readonly string[]).includes(value);
const isAction = (value: string): value is ActionType =>
  (WORKSPACE_ACTIONS as readonly string[]).includes(value);

export function encodePermissions(permissions: readonly Permission[]): string[] {
  const encoded = new Set<string>();
  for (const permission of permissions ?? []) {
    for (const action of permission?.actions ?? []) {
      if (isResource(permission.resource) && isAction(action)) {
        encoded.add(`${permission.resource}:${action}`);
      }
    }
  }
  return [...encoded];
}

/** Unknown entries are dropped, so unreadable data can only ever deny access. */
export function decodePermissions(stored: unknown): Permission[] {
  if (!Array.isArray(stored)) return [];
  const byResource = new Map<ResourceType, Set<ActionType>>();
  for (const entry of stored) {
    if (typeof entry !== "string") continue;
    const [resource, action, ...rest] = entry.split(":");
    if (rest.length || !resource || !action) continue;
    if (!isResource(resource) || !isAction(action)) continue;
    const actions = byResource.get(resource) ?? new Set<ActionType>();
    actions.add(action);
    byResource.set(resource, actions);
  }
  return [...byResource].map(([resource, actions]) => ({
    resource,
    actions: [...actions],
  }));
}

/** True for rows written before permissions were encoded. */
export function hasUnreadablePermissions(stored: unknown): boolean {
  return (
    Array.isArray(stored) &&
    stored.length > 0 &&
    decodePermissions(stored).length === 0
  );
}
