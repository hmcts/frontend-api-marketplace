import crypto from 'node:crypto';

import { JWTPayload, JWTVerifyGetKey, createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose';

import { entraConfig } from '../modules/entra/config';

// A slow Entra fails the request quickly, so the caller can ask the user to sign in again.
const ENTRA_TIMEOUT_MS = 5_000;

/**
 * Everything that talks to Microsoft Entra External ID, kept away from the routing.
 *
 * The browser carries a single-use authorization code, never
 * a token; this service swaps the code for an ID token server to server, with the client
 * secret and PKCE verifier; and nothing in that token is believed until its signature and
 * claims have been checked. Entra hosts the sign-in, create-account and password-reset pages,
 * so no password ever reaches this service.
 */

/** Who Entra says signed in. `oid` is the one to key our records on: it never changes. */
export interface EntraClaims {
  oid: string;
  email?: string;
  name?: string;
  /**
   * App roles this person holds on this app registration, assigned to them in the directory.
   * Absent when they hold none, which is every ordinary user.
   */
  roles?: string[];
}

/**
 * What a sign in may ask Entra for: `login` shows its form even when the browser already
 * has a session there, and `create` opens on the create-account form.
 */
export type EntraPrompt = 'login' | 'create';

export function isEntraPrompt(value: unknown): value is EntraPrompt {
  return value === 'login' || value === 'create';
}

/** PKCE (RFC 7636): the verifier stays in the session, only its SHA-256 goes to Entra. */
export interface Pkce {
  verifier: string;
  challenge: string;
}

export function newPkce(): Pkce {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: pkceChallenge(verifier) };
}

export function pkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

/**
 * The address to send the browser to. response_type=code is the whole security design:
 * the browser carries a single-use authorization code, never a token.
 */
export function authorizeUrl(state: string, nonce: string, codeChallenge: string, prompt?: EntraPrompt): string {
  const url = new URL(entraConfig.authorizeEndpoint);
  url.searchParams.set('client_id', entraConfig.clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', entraConfig.redirectUri);
  url.searchParams.set('response_mode', 'query');
  url.searchParams.set('scope', entraConfig.scope);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (prompt) {
    url.searchParams.set('prompt', prompt);
  }
  return url.toString();
}

/** The back channel: this service to Microsoft, with the client secret and PKCE verifier. */
export interface ExchangedTokens {
  idToken: string;
  /** Present when the tenant honoured offline_access. Rotated on every refresh. */
  refreshToken?: string;
}

export async function exchangeCodeForTokens(code: string, codeVerifier: string): Promise<ExchangedTokens> {
  return tokensFrom({
    code,
    code_verifier: codeVerifier,
    redirect_uri: entraConfig.redirectUri,
    grant_type: 'authorization_code',
  });
}

/**
 * Verifies the ID token and reads the claims out of it. Nothing in the token is believed
 * until all of this has passed:
 *
 *   signature  made by one of the tenant's published keys (looked up by the token's `kid`)
 *   alg        RS256 only - never what the token's own header asks for, which is how
 *              `alg: none` and HS256 key-confusion forgeries get through
 *   iss        this tenant, as its discovery document names it
 *   aud        this app's client ID - a token issued to some other app is not for us
 *   exp, nbf   in date, with a minute of clock skew allowed
 *   nonce      the one this browser was given when sign in started, so a token from
 *              another sign in cannot be replayed into this one
 *
 * It arrived over TLS from the token endpoint, so the signature is arguably belt and
 * braces here (OIDC Core 3.1.3.7 allows TLS in its place). It is checked anyway: it costs
 * nothing once the keys are cached, and it means this is safe wherever the token came from.
 */
export async function verifiedClaims(idToken: string, expectedNonce: string | undefined): Promise<EntraClaims> {
  const payload = await verifiedPayload(idToken);

  if (!expectedNonce || payload.nonce !== expectedNonce) {
    throw new Error('nonce does not match this sign in');
  }
  return claimsFrom(payload);
}

/**
 * A refreshed token, which no sign in is waiting for and so carries no nonce of ours. The nonce
 * guards against a token from another sign in being replayed into this browser; a refresh is a
 * server-to-server call made with our own client secret, so there is nothing to replay.
 */
export async function refreshedClaims(idToken: string): Promise<EntraClaims> {
  return claimsFrom(await verifiedPayload(idToken));
}

async function verifiedPayload(idToken: string): Promise<JWTPayload> {
  const { issuer, keys } = await tenant();
  const { payload } = await jwtVerify(idToken, keys, {
    algorithms: ['RS256'],
    issuer,
    audience: entraConfig.clientId,
    clockTolerance: 60,
  });
  return payload;
}

function claimsFrom(payload: JWTPayload): EntraClaims {
  if (typeof payload.oid !== 'string' || !payload.oid) {
    throw new Error('no oid claim');
  }

  const emails = payload.emails as string[] | undefined;
  return {
    oid: payload.oid,
    // External ID returns an array in some configurations.
    email: (payload.email as string | undefined) || emails?.[0],
    name: payload.name as string | undefined,
    roles: rolesIn(payload.roles),
  };
}

/** When a token already verified above stops being good for anything, in epoch seconds. */
export function expiryOf(idToken: string): number | undefined {
  try {
    return decodeJwt(idToken).exp;
  } catch {
    return undefined;
  }
}

/**
 * Trades the refresh token for a fresh ID token. Entra rotates refresh tokens, so the one that
 * comes back replaces the one spent - drop it and the next refresh has nothing to spend.
 */
export async function refreshTokens(refreshToken: string): Promise<ExchangedTokens> {
  return tokensFrom({ refresh_token: refreshToken, grant_type: 'refresh_token' });
}

/**
 * The tenant's token endpoint, for whichever grant is being spent. The client credentials and
 * the scope are the same either way, so only the grant and what it carries differ.
 */
async function tokensFrom(grant: Record<string, string>): Promise<ExchangedTokens> {
  const response = await fetch(entraConfig.tokenEndpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(ENTRA_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: entraConfig.clientId,
      client_secret: entraConfig.clientSecret ?? '',
      scope: entraConfig.scope,
      ...grant,
    }),
  });
  const body = (await response.json()) as {
    id_token?: string;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!response.ok || !body.id_token) {
    // Entra's error code and description, never the request: that carried the secret and the
    // credential being spent.
    throw new Error(`${response.status} ${body.error ?? 'no id_token'}: ${body.error_description ?? ''}`.trim());
  }
  return { idToken: body.id_token, refreshToken: body.refresh_token };
}

/**
 * App roles arrive as an array of strings, or not at all. Anything else is treated as nothing
 * rather than coerced: this claim decides who may use the admin screens, and it has come out of a
 * token verified above, so the only sensible answer to a surprising shape is no roles.
 */
function rolesIn(claim: unknown): string[] | undefined {
  if (!Array.isArray(claim)) {
    return undefined;
  }
  const roles = claim.filter((role): role is string => typeof role === 'string');
  return roles.length ? roles : undefined;
}

/**
 * Where to send the browser to sign out of Entra too. Destroying our session alone would
 * leave the Entra one in place, and the next "Sign in" would go straight through as the
 * same person without asking.
 *
 * Falls back to the home page if the tenant cannot be reached, or sign in is switched off:
 * the user is signed out of this service regardless, which is the part that matters most.
 */
export async function logoutUrl(): Promise<string> {
  if (!entraConfig.enabled) {
    return '/';
  }
  try {
    const { endSessionEndpoint } = await tenant();
    if (!endSessionEndpoint) {
      return '/';
    }
    const url = new URL(endSessionEndpoint);
    url.searchParams.set('post_logout_redirect_uri', entraConfig.postLogoutRedirectUri);
    return url.toString();
  } catch {
    return '/';
  }
}

interface Tenant {
  issuer: string;
  keys: JWTVerifyGetKey;
  endSessionEndpoint?: string;
}

/**
 * The tenant's issuer, signing keys and sign-out address, fetched once from its discovery
 * document. The key set is jose's remote JWKS, which caches the keys and refetches when a
 * token names a `kid` it has not seen - which is what happens when Entra rotates them. A
 * failed fetch is not cached, so the next sign in tries again.
 */
let tenantPromise: Promise<Tenant> | undefined;
let tenantFrom: string | undefined;

function tenant(): Promise<Tenant> {
  // A different discovery address means a different tenant, so what was cached is not it.
  if (tenantFrom !== entraConfig.discoveryEndpoint) {
    tenantPromise = undefined;
    tenantFrom = entraConfig.discoveryEndpoint;
  }
  tenantPromise ??= fetchTenant().catch(error => {
    tenantPromise = undefined;
    throw error;
  });
  return tenantPromise;
}

async function fetchTenant(): Promise<Tenant> {
  const endpoint = entraConfig.discoveryEndpoint;
  const response = await fetch(endpoint, { signal: AbortSignal.timeout(ENTRA_TIMEOUT_MS) });

  if (!response.ok) {
    throw new Error(`discovery failed: ${response.status} from ${endpoint}`);
  }
  const document = (await response.json()) as { issuer: string; jwks_uri: string; end_session_endpoint?: string };
  return {
    issuer: document.issuer,
    keys: createRemoteJWKSet(new URL(document.jwks_uri)),
    endSessionEndpoint: document.end_session_endpoint,
  };
}
