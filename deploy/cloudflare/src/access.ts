// Verifies the Cloudflare Access token on every request, so the backend is reachable only by people the
// Access policy lets in, even through a URL Access does not cover (a preview or version URL, for example).
// Follows Cloudflare's guide: RS256, keys from <team>/cdn-cgi/access/certs, iss = team domain, aud = AUD tag.

export type AccessConfig = {teamDomain: string; audience: string};
export type Claims = {iss?: string; aud?: string | string[]; exp?: number; nbf?: number; email?: string};
type Jwk = JsonWebKey & {kid?: string};
export type KeyFetcher = (url: string) => Promise<{keys: Jwk[]}>;

export class AccessError extends Error {}

const KEY_TTL_SECONDS = 3600;
const LEEWAY_SECONDS = 60;
let cached: {url: string; keys: Jwk[]; until: number} | undefined;

const defaultFetcher: KeyFetcher = async url => {
  const response = await fetch(url);
  if (!response.ok) throw new AccessError("Could not load Access signing keys");
  return response.json();
};

function decode(part: string): Uint8Array<ArrayBuffer> {
  const base64 = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - part.length % 4) % 4);
  return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
}
const json = (part: string) => JSON.parse(new TextDecoder().decode(decode(part)));

async function keysFor(url: string, kid: string, fetchKeys: KeyFetcher, now: number): Promise<Jwk[]> {
  // Keys rotate about every six weeks; refetch early when a token names a key we haven't seen.
  if (!cached || cached.url !== url || cached.until < now || !cached.keys.some(key => key.kid === kid)) {
    cached = {url, keys: (await fetchKeys(url)).keys ?? [], until: now + KEY_TTL_SECONDS};
  }
  return cached.keys;
}

export function normaliseTeamDomain(value: string): string {
  const url = new URL(value.includes("://") ? value : "https://" + value);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".cloudflareaccess.com")) {
    throw new AccessError("TEAM_DOMAIN must look like https://<team>.cloudflareaccess.com");
  }
  return url.origin;
}

export async function verifyAccessJwt(token: string, config: AccessConfig, fetchKeys: KeyFetcher = defaultFetcher,
                                      now = Math.floor(Date.now() / 1000)): Promise<Claims> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new AccessError("Malformed token");
  let header: {alg?: string; kid?: string};
  let claims: Claims;
  try {
    header = json(parts[0]);
    claims = json(parts[1]);
  } catch {
    throw new AccessError("Malformed token");
  }
  if (header.alg !== "RS256" || !header.kid) throw new AccessError("Unexpected token algorithm");
  const teamDomain = normaliseTeamDomain(config.teamDomain);
  const jwk = (await keysFor(teamDomain + "/cdn-cgi/access/certs", header.kid, fetchKeys, now))
    .find(key => key.kid === header.kid);
  if (!jwk || jwk.kty !== "RSA" || !jwk.n || !jwk.e) throw new AccessError("Unknown signing key");
  const key = await crypto.subtle.importKey("jwk", {kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true},
    {name: "RSASSA-PKCS1-v1_5", hash: "SHA-256"}, false, ["verify"]);
  const signed = new TextEncoder().encode(parts[0] + "." + parts[1]);
  if (!await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decode(parts[2]), signed)) {
    throw new AccessError("Bad signature");
  }
  if (claims.iss !== teamDomain) throw new AccessError("Wrong issuer");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!config.audience || !audiences.includes(config.audience)) throw new AccessError("Wrong audience");
  if (typeof claims.exp !== "number" || claims.exp < now - LEEWAY_SECONDS) throw new AccessError("Expired");
  if (typeof claims.nbf === "number" && claims.nbf > now + LEEWAY_SECONDS) throw new AccessError("Not yet valid");
  return claims;
}

export function forgetKeys(): void {
  cached = undefined;
}
