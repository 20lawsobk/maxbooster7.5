import type { Request } from "express";

export function getFullRequestPath(
  request: Pick<Request, "baseUrl" | "path">,
): string {
  return `${request.baseUrl}${request.path}`;
}
