/**
 * OpenID Connect authorization-code sign-in with PKCE, for identity providers
 * that a workspace configures. Every URL here is customer-supplied, so all
 * requests go through the public-address guard and must use https.
 */
import crypto, { type webcrypto } from "node:crypto";
import { assertPublicHttpUrl, safeRequestJson } from "./safeUrlFetch.js";

export interface OidcProvider {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

export interface OidcClaims {
  sub: string;
  email: string;
  givenName?: string;
  familyName?: string;
}

export type JsonRequest = (
  url: string,
  form?: Record<string, string>,
) => Promise<{ status: number; body: any }>;

const ALGORITHMS: Record<
  string,
  { hash: string; kty: string; options?: object; crv?: string }
> = {
  RS256: { hash: "RSA-SHA256", kty: "RSA" },
  RS384: { hash: "RSA-SHA384", kty: "RSA" },
  RS512: { hash: "RSA-SHA512", kty: "RSA" },
  PS256: {
    hash: "RSA-SHA256",
    kty: "RSA",
    options: { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
  },
  ES256: {
    hash: "SHA256",
    kty: "EC",
    crv: "P-256",
    options: { dsaEncoding: "ieee-p1363" },
  },
};
const CLOCK_SKEW_SECONDS = 60;

export function assertHttpsEndpoint(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`Provider is missing ${name}`);
  const url = assertPublicHttpUrl(value);
  if (url.protocol !== "https:") throw new Error(`${name} must use https`);
  return url.href;
}

/** Reads the provider's own metadata, so an admin only enters the issuer. */
export async function discoverProvider(
  issuer: string,
  request: JsonRequest = safeRequestJson,
): Promise<OidcProvider> {
  const base = issuer.replace(/\/+$/, "");
  assertHttpsEndpoint(base, "issuer");
  const { status, body } = await request(
    `${base}/.well-known/openid-configuration`,
  );
  if (status !== 200 || !body)
    throw new Error(`Provider discovery returned HTTP ${status}`);
  if (String(body.issuer).replace(/\/+$/, "") !== base)
    throw new Error("Provider metadata names a different issuer");
  return {
    issuer: String(body.issuer),
    authorizationEndpoint: assertHttpsEndpoint(
      body.authorization_endpoint,
      "authorization_endpoint",
    ),
    tokenEndpoint: assertHttpsEndpoint(body.token_endpoint, "token_endpoint"),
    jwksUri: assertHttpsEndpoint(body.jwks_uri, "jwks_uri"),
  };
}

export function createAuthorization(
  provider: OidcProvider,
  clientId: string,
  redirectUri: string,
  loginHint?: string,
): { url: string; state: string; nonce: string; verifier: string } {
  const state = crypto.randomBytes(32).toString("base64url");
  const nonce = crypto.randomBytes(32).toString("base64url");
  const verifier = crypto.randomBytes(48).toString("base64url");
  const url = new URL(provider.authorizationEndpoint);
  const parameters: Record<string, string> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: crypto
      .createHash("sha256")
      .update(verifier)
      .digest("base64url"),
    code_challenge_method: "S256",
  };
  if (loginHint) parameters.login_hint = loginHint;
  for (const [key, value] of Object.entries(parameters))
    url.searchParams.set(key, value);
  return { url: url.href, state, nonce, verifier };
}

export function verifyIdToken(
  token: string,
  keys: Array<webcrypto.JsonWebKey & { kid?: string; use?: string; alg?: string }>,
  expected: { issuer: string; clientId: string; nonce: string; now?: number },
): OidcClaims {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("ID token is not a signed JWT");
  const decode = (part: string) =>
    JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  const header = decode(parts[0]);
  const algorithm = Object.hasOwn(ALGORITHMS, header.alg)
    ? ALGORITHMS[header.alg]
    : undefined;
  if (!algorithm) throw new Error("ID token algorithm is not allowed");
  const candidates = keys.filter(
    (key) =>
      key.kty === algorithm.kty &&
      (!algorithm.crv || key.crv === algorithm.crv) &&
      (!key.use || key.use === "sig") &&
      (!key.alg || key.alg === header.alg) &&
      (!header.kid || key.kid === header.kid),
  );
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2], "base64url");
  const valid = candidates.some((jwk) =>
    crypto.verify(
      algorithm.hash,
      signed,
      {
        key: crypto.createPublicKey({ key: jwk, format: "jwk" }),
        ...algorithm.options,
      },
      signature,
    ),
  );
  if (!valid) throw new Error("ID token signature is not valid");

  const claims = decode(parts[1]);
  const now = expected.now ?? Math.floor(Date.now() / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== expected.issuer) throw new Error("ID token issuer mismatch");
  if (!audiences.includes(expected.clientId))
    throw new Error("ID token audience mismatch");
  if (
    (audiences.length > 1 || claims.azp !== undefined) &&
    claims.azp !== expected.clientId
  )
    throw new Error("ID token was issued to another application");
  if (claims.nonce !== expected.nonce) throw new Error("ID token nonce mismatch");
  if (!Number.isFinite(claims.exp) || claims.exp <= now - CLOCK_SKEW_SECONDS)
    throw new Error("ID token has expired");
  if (!Number.isFinite(claims.iat) || claims.iat > now + CLOCK_SKEW_SECONDS)
    throw new Error("ID token issue time is not valid");
  if (typeof claims.nbf === "number" && claims.nbf > now + CLOCK_SKEW_SECONDS)
    throw new Error("ID token is not valid yet");
  if (typeof claims.sub !== "string" || !claims.sub)
    throw new Error("ID token has no subject");
  if (typeof claims.email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(claims.email))
    throw new Error("ID token has no email");
  if (claims.email_verified === false || claims.email_verified === "false")
    throw new Error("The provider has not verified this email");
  const text = (value: unknown) =>
    typeof value === "string" && value ? value : undefined;
  return {
    sub: claims.sub,
    email: claims.email.toLowerCase(),
    givenName: text(claims.given_name),
    familyName: text(claims.family_name),
  };
}

export async function exchangeCode(
  provider: OidcProvider,
  client: { id: string; secret: string | null },
  input: { code: string; verifier: string; nonce: string; redirectUri: string },
  request: JsonRequest = safeRequestJson,
): Promise<OidcClaims> {
  const token = await request(provider.tokenEndpoint, {
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: client.id,
    code_verifier: input.verifier,
    ...(client.secret ? { client_secret: client.secret } : {}),
  });
  if (token.status !== 200 || typeof token.body?.id_token !== "string")
    throw new Error(`Token exchange returned HTTP ${token.status}`);
  const jwks = await request(provider.jwksUri);
  if (jwks.status !== 200 || !Array.isArray(jwks.body?.keys))
    throw new Error("Provider signing keys are unavailable");
  return verifyIdToken(token.body.id_token, jwks.body.keys, {
    issuer: provider.issuer,
    clientId: client.id,
    nonce: input.nonce,
  });
}
