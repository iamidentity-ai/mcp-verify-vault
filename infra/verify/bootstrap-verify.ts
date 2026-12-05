/**
 * Bootstrap script for IBM Verify SaaS -- mcp-verify-vault.
 *
 * Creates or updates these objects on the customer's tenant:
 *   1. A custom CELX attribute that returns "true" when the token request
 *      carries a vault:path_access authorization detail for the VIP database
 *      role (database/creds/healthcare-records-vip).
 *   2. An access policy that, when bound to the Token Exchange app, fires
 *      ACTION_MFA_ALWAYS whenever the attribute is true.
 *   3. An OIDC "Agent Identity" application (client_credentials only). The
 *      MCP server mints the actor token with it on every call.
 *   4. An OIDC "UI" application for the clinician sign-in (authorization_code
 *      + PKCE). Its introspect mapping adds a may_act claim naming the agent.
 *   5. An OIDC "Token Exchange" application that performs RFC 8693 token
 *      exchange with a required actor token (the access policy bound) and
 *      reissues an OBO JWT that carries the RAR and the actor through to Vault.
 *
 * Before the apps it upserts the vault:path_access authorization detail type
 * (create if missing, "unchanged" if the schema matches, otherwise it prints
 * the diff and leaves the tenant-wide type alone unless
 * VERIFY_UPDATE_AUTH_DETAIL_TYPE=true). See auth-detail-type.ts.
 *
 * It also resolves the Verify user id of each clinician username in
 * VERIFY_CLINICIAN_USERNAMES, mints one agent token to learn the agent's
 * token subject, and writes all of it to verify-output.json for
 * infra/vault/bootstrap-vault.sh.
 *
 * Idempotent: re-running this script is safe. Each object is looked up by
 * name first. Existing apps are updated in place (set
 * VERIFY_SKIP_APP_UPDATE=true to leave them untouched; then run
 * `npm run rollback` first if you need the new settings).
 *
 * Pre-requisite: an API client with entitlements to manage applications,
 * access policies, and attributes, plus read access to users (to resolve
 * clinician user ids). See docs/verify-setup.md for the exact list.
 */

import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadAdminCreds } from './admin-creds.js';
import { RAR_TYPE, upsertAuthDetailType, type Call } from './auth-detail-type.js';

const TENANT  = required('VERIFY_TENANT_HOST');
const UI_NAME = process.env.VERIFY_UI_APP_NAME || 'vva-healthcare-ui';
const TE_NAME = process.env.VERIFY_TE_APP_NAME || 'vva-healthcare-token-exchange';
const POLICY_NAME = process.env.VERIFY_POLICY_NAME || 'HealthcareStepUp';
const AGENT_NAME = process.env.VERIFY_AGENT_APP_NAME || 'vva-healthcare-agent';
const ATTR_NAME = process.env.VERIFY_ATTRIBUTE_NAME || 'healthcareRarPresent';
const BASE = `https://${TENANT}`;

// Vault native agentic IAM: the RAR type Vault evaluates, and the database
// role path that requires step-up MFA.
const VIP_PATH = process.env.VAULT_VIP_CREDS_PATH || 'database/creds/healthcare-records-vip';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

// Clinician usernames to resolve to Verify user ids (the "sub" Vault binds).
const CLINICIAN_USERNAMES = (process.env.VERIFY_CLINICIAN_USERNAMES || '')
  .split(',').map((u) => u.trim()).filter(Boolean);

// Update existing apps in place (default) so a re-run applies new settings.
const SKIP_APP_UPDATE = process.env.VERIFY_SKIP_APP_UPDATE === 'true';
// Escape hatch if Verify's default may_act validation rejects the
// client_credentials actor token on your tenant. Off by default.
const SKIP_MAY_ACT = process.env.VERIFY_TE_SKIP_MAY_ACT_VALIDATION === 'true';

const OUTPUT_PATH = fileURLToPath(new URL('./verify-output.json', import.meta.url));

// Vault is the canonical home for every secret in this cookbook. When VAULT_ADDR
// + VAULT_TOKEN are set in .env (defaults match the local Vault container), the
// admin client credentials are READ from Vault KV at secret/data/VERIFY_ADMIN_CREDS
// and the TE client secret is WRITTEN to Vault KV at secret/data/VERIFY_TE_CLIENT_SECRET.
// Env-var fallback exists for any customer adapting this pattern without Vault.
const VAULT_ADDR = process.env.VAULT_ADDR;
const VAULT_TOKEN = process.env.VAULT_TOKEN;

const ROLLBACK = process.argv.includes('--rollback');

function required(name: string): string {
  const v = process.env[name];
  if (!v) { console.error(`Missing required env var: ${name}`); process.exit(1); }
  return v;
}

const adminCreds = await loadAdminCreds();
const ADMIN_ID = adminCreds.clientId;
const ADMIN_SECRET = adminCreds.clientSecret;
console.log(`[verify] admin credentials loaded from ${adminCreds.source}`);

// -- Step 1: mint a tenant-admin access token via client_credentials ----------
async function getAdminToken(): Promise<string> {
  const res = await fetch(`${BASE}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: ADMIN_ID,
      client_secret: ADMIN_SECRET,
    }),
  });
  if (!res.ok) {
    console.error(`Admin token request failed: ${res.status} ${await res.text()}`);
    process.exit(1);
  }
  const json = await res.json() as { access_token: string };
  return json.access_token;
}

async function api(method: string, path: string, token: string, body?: unknown) {
  if (body && path.includes('/applications')) {
    // Redact client secrets: the in-place update PUTs the full app record.
    const redacted = JSON.stringify(body, (k, v) => (k === 'clientSecret' ? '<redacted>' : v), 2);
    console.log(`[DEBUG] Request body: ${redacted}`);
  }
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`${method} ${path} failed: ${res.status}`);
    console.error(`Response: ${text}`);
    hintOnError(text);
    process.exit(1);
  }
  return text ? JSON.parse(text) : null;
}

// If an app write is rejected because the authorization detail type does not
// exist yet, say so (the upsert in auth-detail-type.ts creates it).
function hintOnError(text: string): void {
  if (/auth.?detail|path_access/i.test(text)) {
    console.error('');
    console.error(`[verify] HINT: this looks like the ${RAR_TYPE} authorization detail type is missing.`);
    console.error('[verify]   The admin API client needs the manageAuthDetailTypes entitlement so the bootstrap can create it.');
  }
}

// -- Step 2: custom CELX attribute --------------------------------------------
// The CEL rule reads requestContext.getValue("authz") (populated by the TE
// app's tokenRequestMap below) as a JSON-stringified RAR array, and returns
// "true" ONLY when an entry asks for the VIP database role:
//   { "type": "vault:path_access", "path": "database/creds/healthcare-records-vip", ... }
// Non-VIP reads ask for database/creds/healthcare-records, which deliberately
// does NOT match: the policy stays at ACTION_ALLOW for those calls so the MCP
// server gets a real OBO without an MFA challenge.
const CELX_RULE = `statements:
  - context: >
      authz := requestContext.getValue("authz") != ""
                ? stringToJson(requestContext.getValue("authz"))
                : []
  - context: >
      isHealthcareVipRead := context.authz.exists(ad,
        ad.type == "${RAR_TYPE}" &&
        ad.path == "${VIP_PATH}")
  - return: context.isHealthcareVipRead`;

async function findAttribute(token: string): Promise<string | undefined> {
  const existing = await api('GET', `/v1.0/attributes`, token).catch(() => null);
  const allAttrs = (existing as Array<{ id: string; name: string }>) || [];
  return allAttrs.find(a => a.name === ATTR_NAME)?.id;
}

async function upsertAttribute(token: string): Promise<string> {
  const existingId = await findAttribute(token);
  const body = {
    name: ATTR_NAME,
    description: `Returns "true" when the request carries a ${RAR_TYPE} RAR for ${VIP_PATH}`,
    sourceType: 'static',
    datatype: 'string',
    tags: ['sso'],
    multiValued: false,
    function: {
      custom: CELX_RULE
    },
  };
  if (existingId) {
    await api('PUT', `/v1.0/attributes/${existingId}`, token, body);
    console.log(`[verify] attribute ${ATTR_NAME} updated (id ${existingId})`);
    return existingId;
  }
  const created = await api('POST', '/v1.0/attributes', token, body) as { id: string };
  console.log(`[verify] attribute ${ATTR_NAME} created (id ${created.id})`);
  return created.id;
}

// -- Step 3: access policy ----------------------------------------------------
// Two rules in priority order:
//   1. <attribute> IN ["true"]  ->  ACTION_MFA_ALWAYS, factor macotp
//   2. default                  ->  ACTION_ALLOW
async function findPolicies(token: string): Promise<Array<{ id: string }>> {
  const existing = await api('GET', `/v5.0/policyvault/accesspolicy?search=name="${POLICY_NAME}"`, token).catch(() => null);
  return (existing as { policies?: Array<{ id: string }> })?.policies || [];
}

async function upsertAccessPolicy(token: string, attrId: string): Promise<string> {
  const list = await findPolicies(token);
  const body = {
    name: POLICY_NAME,
    description: `Fire step-up MFA when the request carries a ${RAR_TYPE} RAR for ${VIP_PATH}`,
    enforcementType: 'fedSSO',
    rules: [
      {
        name: 'Healthcare step-up',
        result: {
          action: 'ACTION_MFA_ALWAYS',
          authnMethods: ['urn:ibm:security:authentication:asf:macotp']
        },
        conditions: [{
          type: 'customAttributes',
          customAttributes: [
            {
              name: attrId,
              opCode: 'EQ',
              values: ['true']
            }
          ]
        }],
      },
      {
        name: 'Default allow',
        result: { action: 'ACTION_ALLOW' }
      },
    ],
  };
  if (list[0]?.id) {
    await api('PUT', `/v5.0/policyvault/accesspolicy/${list[0].id}`, token, body);
    console.log(`[verify] policy ${POLICY_NAME} updated (id ${list[0].id})`);
    return list[0].id;
  }
  const created = await api('POST', '/v5.0/policyvault/accesspolicy', token, body) as { id: string };
  console.log(`[verify] policy ${POLICY_NAME} created (id ${created.id})`);
  console.log(`[verify] NOTE: API-created policies start in IDLE state. Open the policy in the Verify Admin UI, click Save, then Publish, so it transitions to ACTIVE before binding it to the TE app.`);
  return created.id;
}

// -- Step 4: Agent, UI, and Token Exchange OIDC apps --------------------------
// Body shape mirrors the canonical Verify admin API. Works on any Verify
// SaaS tenant; the tenant host is read from VERIFY_TENANT_HOST at runtime.
//
// Notable design choices for this cookbook:
//   - Three apps. The Agent Identity app (client_credentials only) is the
//     actor: the MCP server mints an access token with it and sends it as
//     actor_token on every Token Exchange. The TE app requires that actor
//     token (actorTokenRequired:true) and copies the actor's sub into the
//     OBO JWT at "actor-token" (a token.attributeMappings entry; see
//     TE_TOKEN_MAPPINGS). Vault reads it with actor_claim "actor-token.sub"
//     and resolves it to the agent's entity and Agent Registry record.
//
//   - The settings Vault depends on live in two small override objects
//     (uiAdditionalConfig, teAdditionalConfig) that are applied both when an
//     app is created and when an existing app is updated in place.
//
//   - No tenant-specific UUIDs. We do not set customization.themeId,
//     identitySources, or attributeMappings sourceIds, because those are
//     tenant-specific GUIDs that will not exist on a fresh tenant.

// UI app: add a may_act claim to the clinician's access token naming the
// agent client. HashiCorp's IBM Verify guide adds the same kind of introspect
// mapping ({"client_id": ...} -> may_act) so Verify's default may_act check
// accepts the actor on Token Exchange.
function uiAdditionalConfig(agentClientId: string): Record<string, unknown> {
  return {
    introspectResponseMap: [
      { name: 'may_act', custom: `{"client_id":"${agentClientId}"}` },
    ],
  };
}

// TE app: JWT claim that carries the actor. Verified live: an
// introspectResponseMap entry only changes introspection output, so the OBO
// JWT had no actor and Vault resolved the clinician alone (the agent ceiling
// was never applied). A token.attributeMappings entry puts it in the JWT.
const TE_TOKEN_MAPPINGS = [
  {
    targetName: 'actor-token',
    function: { custom: 'statements:\n- return: >-\n    {\n       "sub": requestContext["actor_token"].sub\n    }' },
  },
];

// TE app: delegation (actor) settings + the RAR type Vault evaluates.
function teAdditionalConfig(): Record<string, unknown> {
  return {
    actorTokenRequired: true,
    actorTokenTypes: [ACCESS_TOKEN_TYPE],
    subjectTokenTypes: [ACCESS_TOKEN_TYPE],
    requestedTokenTypes: [ACCESS_TOKEN_TYPE],
    skipDefaultMayActValidation: SKIP_MAY_ACT,
    // Only vault:path_access authorization details are accepted.
    restrictAuthDetailTypes: true,
    authDetailTypes: [{ type: RAR_TYPE }],
  };
}

const COMPANY_NAME = process.env.VERIFY_COMPANY_NAME || 'Acme Healthcare';

function buildUiBody(redirectUri: string, agentClientId: string): Record<string, unknown> {
  // applicationUrl is required by Verify on UI apps (CSIAD0006 if missing).
  // We derive it from redirectUri so the customer does not have to set it
  // separately. For redirectUri='http://localhost:5176/callback' the
  // applicationUrl becomes 'http://localhost:5176'.
  const applicationUrl = new URL(redirectUri).origin;
  // Two redirect URIs are registered so the cookbook works out of the box:
  //   1. The 'redirectUri' arg (defaults to the UI-app placeholder) is for
  //      any web UI the customer wires up in front of the agent.
  //   2. http://localhost:8765/cb is the address the smoke-test script
  //      spins up to capture the PKCE callback. Without it the smoke-test
  //      flow fails with CSIAQ0167E (redirect_uri not registered).
  const redirectUris = Array.from(new Set([redirectUri, 'http://localhost:8765/cb']));
  return {
    name: UI_NAME,
    templateId: '998',
    description: 'mcp-verify-vault UI app',
    // saml.properties.companyName is required even on OIDC-only apps. The
    // Admin UI marks it with a red asterisk. generateUniqueID:false lets
    // Verify pick the saml unique id; we never use it.
    providers: {
      saml: {
        properties: {
          companyName: COMPANY_NAME,
          generateUniqueID: false,
        },
      },
      sso: { userOptions: 'oidc' },
      oidc: {
        applicationUrl,
        properties: {
          grantTypes: {
            authorizationCode: 'true',
            implicit: 'false',
            deviceFlow: 'false',
            ropc: 'false',
            jwtBearer: 'false',
            policyAuth: 'false',
            clientCredentials: 'false',
            tokenExchange: 'false',
          },
          redirectUris,
          idTokenSigningAlg: 'RS256',
          accessTokenExpiry: 3600,
          refreshTokenExpiry: 86400,
          doNotGenerateClientSecret: 'false',
          // Canonical healthcare register-verify-apps.ts uses 'false' here
          // on ALL three apps. Setting 'true' + refreshTokenExpiry triggers
          // CSIAQ0229 even though the expiry value is in the stated range.
          // The MCP server does not rely on OIDC refresh tokens (it re-mints
          // via Token Exchange each tool call), so 'false' is also semantically
          // correct.
          generateRefreshToken: 'false',
          renewRefreshToken: 'true',
          sendAllKnownUserAttributes: 'true',
          consentType: 'dpcm',
          additionalConfig: {
            responseTypes: ['code'],
            responseModes: ['query', 'fragment', 'form_post'],
            logoutOption: 'none',
            exchangeForSSOSessionOption: 'default',
            clientAuthMethod: 'default',
            actorTokenRequired: false,
            requestObjectParametersOnly: false,
            useUserDefaultEntitlements: true,
            dpopBoundAccessTokens: false,
            oidcv3: true,
            requirePushAuthorize: false,
            validateDPoPProofJti: false,
            certificateBoundAccessTokens: false,
            requestObjectSigningAlg: 'RS256',
            authorizeRspSigningAlg: 'RS256',
            authorizeRspEncryptionEnc: 'none',
            authorizeRspEncryptionAlg: 'none',
            dpopProofSigningAlg: 'RS256',
            requestObjectMaxExpFromNbf: 1800,
            requestObjectRequireExp: true,
            suppressDefaultClaims: false,
            ...uiAdditionalConfig(agentClientId),
          },
          idTokenEncryptAlg: 'none',
          idTokenEncryptEnc: 'none',
        },
        entitlements: [],
        restrictEntitlements: true,
        grantProperties: { generateDeviceFlowQRCode: 'false' },
        token: { accessTokenType: 'jwt' },
        consentAction: 'always_prompt',
        requirePkceVerification: 'true',
      },
    },
    applicationState: true,
    approvalRequired: false,
    signonState: true,
    visibleOnLaunchpad: true,
    // 'default' is a Verify-provided built-in theme; valid on every tenant.
    customization: { themeId: 'default' },
  };
}

function buildTokenExchangeBody(policyId: string): Record<string, unknown> {
  return {
    name: TE_NAME,
    templateId: '998',
    description: 'mcp-verify-vault Token Exchange app',
    providers: {
      saml: {
        properties: {
          companyName: COMPANY_NAME,
          generateUniqueID: false,
        },
      },
      sso: { userOptions: 'oidc' },
      oidc: {
        properties: {
          grantTypes: {
            authorizationCode: 'false',
            implicit: 'false',
            deviceFlow: 'false',
            ropc: 'false',
            jwtBearer: 'true',
            policyAuth: 'false',
            clientCredentials: 'false',
            tokenExchange: 'true',
          },
          redirectUris: [],
          idTokenSigningAlg: 'RS256',
          accessTokenExpiry: 3600,
          refreshTokenExpiry: 86400,
          doNotGenerateClientSecret: 'false',
          generateRefreshToken: 'false',
          renewRefreshToken: 'true',
          sendAllKnownUserAttributes: 'true',
          consentType: 'dpcm',
          additionalConfig: {
            // RFC 9396 authorization_details plumbing. The TE app pulls the
            // RAR from the request, exposes it as a CEL context variable
            // named "authz" (read by the custom CELX attribute), and writes
            // it back out as a top-level "authorization_details" claim on
            // the OBO response so the MCP server has Verify-attested RAR.
            authorizeRequestMap: [
              {
                name: 'context',
                custom: 'statements:\n- return: requestContext.authorization_details',
              },
            ],
            tokenRequestMap: [
              {
                name: 'context',
                custom:
                  '{ "authz": has(requestContext.authorization_details) ? jsonToString(requestContext.authorization_details) : "" }',
              },
            ],
            tokenResponseMap: [
              {
                name: 'authorization_details',
                type: 'parameter',
                custom: 'statements:\n- return: requestContext.authorization_details',
              },
            ],
            responseTypes: [],
            responseModes: [],
            logoutOption: 'none',
            exchangeForSSOSessionOption: 'default',
            clientAuthMethod: 'default',
            requestObjectParametersOnly: false,
            useUserDefaultEntitlements: true,
            dpopBoundAccessTokens: false,
            oidcv3: true,
            requirePushAuthorize: false,
            validateDPoPProofJti: false,
            certificateBoundAccessTokens: false,
            requestObjectSigningAlg: 'RS256',
            authorizeRspSigningAlg: 'RS256',
            authorizeRspEncryptionEnc: 'none',
            authorizeRspEncryptionAlg: 'none',
            dpopProofSigningAlg: 'RS256',
            requestObjectMaxExpFromNbf: 1800,
            requestObjectRequireExp: true,
            suppressDefaultClaims: false,
            // Actor + RAR settings Vault depends on (see teAdditionalConfig).
            ...teAdditionalConfig(),
          },
          idTokenEncryptAlg: 'none',
          idTokenEncryptEnc: 'none',
        },
        // Custom scopes the MCP server requests on Token Exchange. The
        // mcp-server/src/vault/vault-client.ts asks for
        // 'healthcare:patient:read' on every call; without the scope defined
        // here, Verify rejects the TE with 'invalid_grant'.
        scopes: [
          { name: 'healthcare:patient:read', description: 'Read a patient record' },
        ],
        restrictScopes: 'true',
        entitlements: [],
        restrictEntitlements: false,
        grantProperties: { generateDeviceFlowQRCode: 'false' },
        token: { accessTokenType: 'jwt', attributeMappings: TE_TOKEN_MAPPINGS },
        consentAction: 'always_prompt',
        requirePkceVerification: 'true',
      },
    },
    applicationState: true,
    approvalRequired: false,
    signonState: true,
    visibleOnLaunchpad: false,
    customization: { themeId: 'default' },
    // Bind the access policy created in Step 3 so MFA fires on RARs matching
    // the healthcareRarPresent attribute (the VIP database role path). Verify accepts authPolicy at the
    // application TOP LEVEL (not under providers.oidc.properties.additionalConfig
    // as some older docs suggest); the top-level location is what the Admin
    // UI's PUT writes when you bind a policy via the UI.
    authPolicy: {
      id: policyId,
      name: POLICY_NAME,
      grantTypes: [{ tokenExchange: true }],
    },
  };
}

// Agent Identity app: client_credentials only, JWT access tokens. The MCP
// server uses it to mint the actor token for every Token Exchange. No users
// sign in to it, so it gets no entitlements and no access policy.
function buildAgentBody(): Record<string, unknown> {
  return {
    name: AGENT_NAME,
    templateId: '998',
    description: 'mcp-verify-vault agent identity (actor for Token Exchange)',
    providers: {
      saml: {
        properties: {
          companyName: COMPANY_NAME,
          generateUniqueID: false,
        },
      },
      sso: { userOptions: 'oidc' },
      oidc: {
        properties: {
          grantTypes: {
            authorizationCode: 'false',
            implicit: 'false',
            deviceFlow: 'false',
            ropc: 'false',
            jwtBearer: 'false',
            policyAuth: 'false',
            clientCredentials: 'true',
            tokenExchange: 'false',
          },
          redirectUris: [],
          idTokenSigningAlg: 'RS256',
          accessTokenExpiry: 3600,
          refreshTokenExpiry: 86400,
          doNotGenerateClientSecret: 'false',
          generateRefreshToken: 'false',
          renewRefreshToken: 'true',
          sendAllKnownUserAttributes: 'false',
          consentType: 'dpcm',
          additionalConfig: {
            responseTypes: [],
            responseModes: [],
            logoutOption: 'none',
            exchangeForSSOSessionOption: 'default',
            clientAuthMethod: 'default',
            actorTokenRequired: false,
            requestObjectParametersOnly: false,
            useUserDefaultEntitlements: true,
            dpopBoundAccessTokens: false,
            oidcv3: true,
            requirePushAuthorize: false,
            validateDPoPProofJti: false,
            certificateBoundAccessTokens: false,
            requestObjectSigningAlg: 'RS256',
            authorizeRspSigningAlg: 'RS256',
            authorizeRspEncryptionEnc: 'none',
            authorizeRspEncryptionAlg: 'none',
            dpopProofSigningAlg: 'RS256',
            requestObjectMaxExpFromNbf: 1800,
            requestObjectRequireExp: true,
            suppressDefaultClaims: false,
          },
          idTokenEncryptAlg: 'none',
          idTokenEncryptEnc: 'none',
        },
        entitlements: [],
        restrictEntitlements: true,
        grantProperties: { generateDeviceFlowQRCode: 'false' },
        token: { accessTokenType: 'jwt' },
        consentAction: 'never_prompt',
        requirePkceVerification: 'false',
      },
    },
    applicationState: true,
    approvalRequired: false,
    signonState: true,
    visibleOnLaunchpad: false,
    customization: { themeId: 'default' },
  };
}

// After app creation Verify defaults the Entitlements tab to "Select users and
// groups" with no users selected -> no one can sign in. The Admin UI exposes
// this as a radio group ("Automatic access" / "Approval required" / "Select").
// The API equivalent is POST /v1.0/owner/applications/{id}/entitlements with
// birthRightAccess:true, which is the "Automatic access for all users and
// groups" radio. Without this call the customer hits a sign-in failure that
// is hard to diagnose because Verify just silently denies.
async function setAutomaticAccess(token: string, appId: string): Promise<void> {
  const res = await fetch(`${BASE}/v1.0/owner/applications/${appId}/entitlements`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify({
      birthRightAccess: true,
      requestAccess: false,
      additions: [],
      deletions: [],
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    console.error(`[verify] WARNING: failed to set automatic access on app ${appId}: ${res.status} ${text}`);
    console.error('[verify] You can fix this in the Admin UI: Applications -> <app> -> Entitlements -> "Automatic access for all users and groups"');
  }
}

interface AppResult { id: string; clientId: string; clientSecret?: string }

// Verify returns the new app's id only in the Location header (or _links.self.href);
// the response body itself does NOT carry the clientId. We follow up with a GET
// to fetch the full record, which includes clientId + clientSecret. This matches
// canonical scripts that have been working against Verify SaaS for over a year.
async function createApp(token: string, body: Record<string, unknown>): Promise<AppResult> {
  const res = await fetch(`${BASE}/v1.0/applications`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`POST /v1.0/applications failed: ${res.status}`);
    console.error(`Response: ${text}`);
    hintOnError(text);
    process.exit(1);
  }
  const created = text ? JSON.parse(text) : {};
  // Extract id from _links.self.href or Location header
  const href: string = created._links?.self?.href || res.headers.get('location') || '';
  const match = href.match(/\/applications\/(\d+)/);
  const id = match ? match[1] : '';
  if (!id) {
    console.error('Could not extract app id from POST response.');
    console.error('Body:', JSON.stringify(created, null, 2));
    console.error('Location header:', res.headers.get('location'));
    process.exit(1);
  }
  // Fetch the full app to retrieve clientId + clientSecret
  const full = await api('GET', `/v1.0/applications/${id}`, token) as {
    providers?: { oidc?: { clientId?: string; clientSecret?: string; properties?: { clientId?: string; clientSecret?: string } } };
  };
  const clientId =
    full.providers?.oidc?.clientId ||
    full.providers?.oidc?.properties?.clientId || '';
  const clientSecret =
    full.providers?.oidc?.clientSecret ||
    full.providers?.oidc?.properties?.clientSecret || undefined;
  return { id, clientId, clientSecret };
}

async function findApp(token: string, name: string): Promise<AppResult | null> {
  const data = await api('GET', `/v1.0/applications`, token) as { _embedded?: { applications?: Array<{ _links?: { self?: { href?: string } }; name: string }> } };
  const apps = data._embedded?.applications || [];
  const hit = apps.find((a) => a.name === name);
  if (!hit) return null;
  const href = hit._links?.self?.href || '';
  const match = href.match(/\/applications\/(\d+)/);
  if (!match) return null;
  const id = match[1];
  const full = await api('GET', `/v1.0/applications/${id}`, token) as {
    providers?: { oidc?: { clientId?: string; clientSecret?: string; properties?: { clientId?: string; clientSecret?: string } } };
  };
  const clientId =
    full.providers?.oidc?.clientId ||
    full.providers?.oidc?.properties?.clientId || '';
  // Confidential OIDC apps expose clientSecret on the authenticated GET so
  // re-runs can still land the secret in Vault without re-creating the app.
  const clientSecret =
    full.providers?.oidc?.clientSecret ||
    full.providers?.oidc?.properties?.clientSecret || undefined;
  return { id, clientId, clientSecret };
}

type AppKind = 'ui' | 'te' | 'agent';

// Apply the Vault-relevant settings to an app that already exists. GET the
// full record, merge the overrides into additionalConfig (and, for the TE
// app, re-bind the access policy and scopes), PUT it back. Everything else on
// the app (client id, secret, redirect URIs you added by hand) is preserved.
async function updateAppInPlace(token: string, id: string, kind: AppKind, opts: {
  agentClientId?: string;
  policyId?: string;
}): Promise<void> {
  type FullApp = {
    _links?: unknown;
    authPolicy?: unknown;
    providers?: { oidc?: { scopes?: unknown; restrictScopes?: unknown; properties?: { additionalConfig?: Record<string, unknown> } } };
  };
  const full = await api('GET', `/v1.0/applications/${id}`, token) as FullApp;
  delete full._links;
  const props = full.providers?.oidc?.properties;
  if (!props) {
    console.error(`[verify] app ${id} has no providers.oidc.properties; cannot update in place.`);
    console.error('[verify] Run `npm run rollback` and then `npm run bootstrap` to recreate the apps.');
    process.exit(1);
  }
  const overrides = kind === 'te' ? teAdditionalConfig()
    : kind === 'ui' ? uiAdditionalConfig(opts.agentClientId!)
    : {};
  props.additionalConfig = { ...(props.additionalConfig ?? {}), ...overrides };
  if (kind === 'te') {
    // Earlier versions put the actor mapping here; it never reached the JWT.
    delete props.additionalConfig.introspectResponseMap;
    const desired = buildTokenExchangeBody(opts.policyId!) as { authPolicy: unknown; providers: { oidc: { scopes: unknown; restrictScopes: unknown } } };
    full.authPolicy = desired.authPolicy;
    full.providers!.oidc!.scopes = desired.providers.oidc.scopes;
    full.providers!.oidc!.restrictScopes = desired.providers.oidc.restrictScopes;
    (full.providers!.oidc as { token?: Record<string, unknown> }).token = {
      ...((full.providers!.oidc as { token?: Record<string, unknown> }).token ?? {}),
      attributeMappings: TE_TOKEN_MAPPINGS,
    };
  }
  await api('PUT', `/v1.0/applications/${id}`, token, full);
}

async function upsertOidcApp(token: string, opts: {
  name: string;
  kind: AppKind;
  redirectUri?: string;
  policyId?: string;
  agentClientId?: string;
}): Promise<AppResult> {
  const existing = await findApp(token, opts.name);
  if (existing) {
    if (SKIP_APP_UPDATE || opts.kind === 'agent') {
      console.log(`[verify] app ${opts.name} already exists (id ${existing.id}, clientId ${existing.clientId}); leaving in place`);
      if (SKIP_APP_UPDATE && opts.kind !== 'agent') {
        console.log(`[verify]   VERIFY_SKIP_APP_UPDATE=true: if this app predates the Vault-native settings, run \`npm run rollback\` and re-run the bootstrap.`);
      }
    } else {
      await updateAppInPlace(token, existing.id, opts.kind, opts);
      console.log(`[verify] app ${opts.name} updated in place (id ${existing.id}, clientId ${existing.clientId})`);
    }
    // Idempotency: ensure automatic access is set even on a re-run. The
    // workflow POST is safe to call repeatedly (returns 409 on conflict).
    if (opts.kind !== 'agent') await setAutomaticAccess(token, existing.id);
    return existing;
  }
  const body = opts.kind === 'te' ? buildTokenExchangeBody(opts.policyId!)
    : opts.kind === 'ui' ? buildUiBody(opts.redirectUri!, opts.agentClientId!)
    : buildAgentBody();
  const result = await createApp(token, body);
  console.log(`[verify] app ${opts.name} created (id ${result.id}, clientId ${result.clientId})`);
  if (opts.kind !== 'agent') {
    // Without this, the new app has no users assigned and sign-in silently fails.
    await setAutomaticAccess(token, result.id);
    console.log(`[verify] app ${opts.name} entitlements set to automatic access for all users`);
  }
  return result;
}

// -- Step 5: the agent's token subject ----------------------------------------
// Vault binds the agent entity to the value the OBO JWT carries at
// actor-token.sub, which is the sub of the agent's own access token. The
// admin API does not say what Verify puts in sub for a client_credentials
// token, so mint one and read it. Retries cover a freshly created app that
// is not active yet.
function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function resolveAgentSubject(agent: AppResult): Promise<string | undefined> {
  if (!agent.clientSecret) {
    console.log('[verify] WARNING: agent client secret not available; cannot mint an agent token to read its sub.');
    return undefined;
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(`${BASE}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: agent.clientId,
        client_secret: agent.clientSecret,
      }),
    });
    if (res.ok) {
      const json = await res.json() as { access_token?: string };
      const claims = json.access_token ? decodeJwtPayload(json.access_token) : null;
      if (claims && typeof claims['sub'] === 'string') {
        console.log(`[verify] agent token sub: ${claims['sub']}`);
        return claims['sub'];
      }
      console.log('[verify] WARNING: agent access token is not a JWT with a sub claim. Check that the agent app issues JWT access tokens.');
      return undefined;
    }
    const text = await res.text();
    if (attempt === 3) {
      console.log(`[verify] WARNING: could not mint an agent token (${res.status}: ${text}).`);
      return undefined;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return undefined;
}

// -- Step 6: clinician user ids -----------------------------------------------
// Vault binds each clinician entity to the Verify user id, which is the sub
// of the clinician's access token. Look it up from the username with SCIM.
interface Clinician { username: string; userId: string }

async function resolveClinicians(token: string): Promise<Clinician[]> {
  const out: Clinician[] = [];
  for (const username of CLINICIAN_USERNAMES) {
    const filter = encodeURIComponent(`userName eq "${username}"`);
    const res = await fetch(`${BASE}/v2.0/Users?filter=${filter}&attributes=userName`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/scim+json' },
    });
    if (!res.ok) {
      console.log(`[verify] WARNING: user lookup for ${username} failed (${res.status}: ${await res.text()}).`);
      console.log('[verify]   The admin API client needs a read-users entitlement (see docs/verify-setup.md).');
      continue;
    }
    const json = await res.json() as { Resources?: Array<{ id: string; userName: string }> };
    const hit = json.Resources?.[0];
    if (!hit) {
      console.log(`[verify] WARNING: no Verify user with userName "${username}".`);
      continue;
    }
    console.log(`[verify] clinician ${username} -> user id ${hit.id}`);
    out.push({ username, userId: hit.id });
  }
  return out;
}

// -- Step 0: the vault:path_access authorization detail type -----------------
// Non-fatal call wrapper: the upsert decides what a 403 or 404 means.
const adtCall: Call = async (method, path, body) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${await adminTokenPromise}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
  return { status: res.status, json, text };
};

async function ensureAuthDetailType(): Promise<void> {
  const r = await upsertAuthDetailType(adtCall, process.env.VERIFY_UPDATE_AUTH_DETAIL_TYPE === 'true');
  if (r.action === 'skipped') {
    console.log(`[verify] WARNING: could not read authorization detail types (${r.reason}).`);
    console.log(`[verify]   The admin API client needs the manageAuthDetailTypes entitlement to create ${RAR_TYPE}.`);
    console.log('[verify]   Continuing: the Token Exchange app only needs the type NAME in its allow list, but');
    console.log('[verify]   without the type object Verify does not validate the RAR shape.');
  } else if (r.action === 'differs') {
    console.log(`[verify] authorization detail type ${RAR_TYPE} exists with a DIFFERENT schema; left unchanged.`);
    console.log('[verify]   It is tenant-wide and other apps may rely on it. Live:');
    console.log(JSON.stringify(r.live, null, 2));
    console.log('[verify]   This lab wants:');
    console.log(JSON.stringify(r.wanted, null, 2));
    console.log('[verify]   Set VERIFY_UPDATE_AUTH_DETAIL_TYPE=true to replace it.');
  } else {
    console.log(`[verify] authorization detail type ${RAR_TYPE}: ${r.action}`);
  }
}

// -- Rollback (delete) --------------------------------------------------------
async function rollback(token: string) {
  for (const name of [TE_NAME, UI_NAME, AGENT_NAME]) {
    const app = await findApp(token, name);
    if (app) {
      await api('DELETE', `/v1.0/applications/${app.id}`, token);
      console.log(`[rollback] OIDC app ${name}: DELETED`);
    } else {
      console.log(`[rollback] OIDC app ${name}: not found`);
    }
  }
  for (const p of await findPolicies(token)) {
    await api('DELETE', `/v5.0/policyvault/accesspolicy/${p.id}`, token);
    console.log(`[rollback] Access policy ${POLICY_NAME}: DELETED`);
  }
  const attrId = await findAttribute(token);
  if (attrId) {
    await api('DELETE', `/v1.0/attributes/${attrId}`, token);
    console.log(`[rollback] Custom attribute ${ATTR_NAME}: DELETED`);
  }
  console.log('[rollback] The vault:path_access authorization detail type is tenant-wide and shared; it is left in place.');
  console.log('[verify] rollback complete');
}

// -- main ---------------------------------------------------------------------
const adminTokenPromise = getAdminToken();
const token = await adminTokenPromise;
if (ROLLBACK) {
  await rollback(token);
  process.exit(0);
}

await ensureAuthDetailType();

const attrId = await upsertAttribute(token);
// Small delay to allow attribute to propagate/index
await new Promise(resolve => setTimeout(resolve, 2000));
const policyId = await upsertAccessPolicy(token, attrId);
const agentApp = await upsertOidcApp(token, { name: AGENT_NAME, kind: 'agent' });
const uiApp = await upsertOidcApp(token, {
  name: UI_NAME,
  kind: 'ui',
  redirectUri: 'http://localhost:5176/callback',
  agentClientId: agentApp.clientId,
});
const teApp = await upsertOidcApp(token, {
  name: TE_NAME,
  kind: 'te',
  policyId,
});

const agentSubject = await resolveAgentSubject(agentApp);
if (CLINICIAN_USERNAMES.length === 0) {
  console.log('[verify] WARNING: VERIFY_CLINICIAN_USERNAMES is empty; no clinician user ids resolved.');
  console.log('[verify]   Set it in .env (comma separated Verify usernames) and re-run, or add');
  console.log('[verify]   clinicians later with infra/vault/add-clinician.sh <verify-user-id> <name>.');
}
const clinicians = await resolveClinicians(token);

// verify-output.json carries non-secret identifiers. Secrets (TE, UI, and
// agent client_secret) live in Vault KV, written below. The smoke test, the
// get-clinician-token script, and infra/vault/bootstrap-vault.sh read
// identifiers from this file; secrets come from Vault.
const out = {
  tenantHost: TENANT,
  uiClientId: uiApp.clientId,
  teClientId: teApp.clientId,
  agentClientId: agentApp.clientId,
  agentSubject: agentSubject ?? null,
  clinicians,
  policyId,
  attributeName: ATTR_NAME,
  rarType: RAR_TYPE,
};
writeFileSync(OUTPUT_PATH, JSON.stringify(out, null, 2));

// Helper to write a KV v2 secret. Returns true on success, false otherwise.
async function writeVaultKv(path: string, fields: Record<string, string>): Promise<boolean> {
  if (!VAULT_ADDR || !VAULT_TOKEN) return false;
  const url = `${VAULT_ADDR.replace(/\/$/, '')}/v1/${path}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Vault-Token': VAULT_TOKEN },
    body: JSON.stringify({ data: fields }),
  });
  if (!res.ok) {
    console.log(`[verify] WARNING: failed to write ${path} (HTTP ${res.status}: ${await res.text()})`);
    return false;
  }
  console.log(`[verify] wrote ${path}`);
  return true;
}

// Write the client secrets to Vault. The TE and agent secrets are read by the
// MCP server on every Token Exchange; the UI secret is read by
// scripts/get-clinician-token.sh for the dev OIDC code-exchange flow.
//
// Safety guard: ONLY write when we actually have a non-empty secret. Verify's
// authenticated GET on an existing app may or may not include clientSecret
// depending on tenant version; writing undefined would clobber a working
// secret already in Vault. The guard makes re-runs safe.
type Landed = 'env' | 'vault' | 'vault-existing';
async function landSecret(label: string, path: string, secret: string | undefined): Promise<Landed> {
  if (!VAULT_ADDR || !VAULT_TOKEN) return 'env';
  if (!secret) {
    console.log(`[verify] ${label} clientSecret not exposed on existing-app GET; leaving Vault entry unchanged`);
    return 'vault-existing';   // assume the previous bootstrap wrote it
  }
  return (await writeVaultKv(path, { value: secret })) ? 'vault' : 'env';
}
const teLanded = await landSecret('TE', 'secret/data/VERIFY_TE_CLIENT_SECRET', teApp.clientSecret);
const uiLanded = await landSecret('UI', 'secret/data/VERIFY_UI_CLIENT_SECRET', uiApp.clientSecret);
const agentLanded = await landSecret('Agent', 'secret/data/VERIFY_AGENT_CLIENT_SECRET', agentApp.clientSecret);
const inVault = (l: Landed) => l === 'vault' || l === 'vault-existing';

console.log('\n--------------------------------------------------------------');
console.log(` Verify bootstrap complete. Wrote ${OUTPUT_PATH}`);
console.log('');
console.log(' Copy these into mcp-server/.env:');
console.log(`   VERIFY_TENANT_HOST=${TENANT}`);
console.log(`   VERIFY_TE_CLIENT_ID=${teApp.clientId}`);
console.log(`   VERIFY_AGENT_CLIENT_ID=${agentApp.clientId}`);
console.log(` (VERIFY_UI_CLIENT_ID=${uiApp.clientId} is read from verify-output.json by the scripts.)`);
console.log('');
console.log(` Agent token subject (Vault binds the agent entity to it): ${agentSubject ?? '<unknown>'}`);
console.log(` Clinicians resolved: ${clinicians.map((c) => `${c.username}=${c.userId}`).join(', ') || '<none>'}`);
console.log('');
if (inVault(teLanded) && inVault(uiLanded) && inVault(agentLanded)) {
  console.log(' Secrets in Vault:');
  console.log('   VERIFY_TE_CLIENT_SECRET    -> secret/data/VERIFY_TE_CLIENT_SECRET');
  console.log('   VERIFY_AGENT_CLIENT_SECRET -> secret/data/VERIFY_AGENT_CLIENT_SECRET');
  console.log('   VERIFY_UI_CLIENT_SECRET    -> secret/data/VERIFY_UI_CLIENT_SECRET');
  console.log('');
  console.log(' The MCP server reads the TE and agent secrets from Vault on demand.');
  console.log(' scripts/get-clinician-token.sh reads the UI secret for the dev');
  console.log(' sign-in flow. None of the secrets land on disk.');
} else {
  console.log(' (No Vault KV write happened for some secrets. Set VAULT_ADDR + VAULT_TOKEN');
  console.log('  in this directory\'s .env to land the secrets in Vault automatically.)');
  console.log('');
  console.log(' Fallback values (paste-on-demand only; never commit):');
  if (!inVault(teLanded)) console.log(`   VERIFY_TE_CLIENT_SECRET=${teApp.clientSecret}`);
  if (!inVault(agentLanded)) console.log(`   VERIFY_AGENT_CLIENT_SECRET=${agentApp.clientSecret}`);
  if (!inVault(uiLanded)) console.log(`   VERIFY_UI_CLIENT_SECRET=${uiApp.clientSecret}`);
}
console.log('');
console.log(' IMPORTANT: open the access policy in the Verify Admin UI, click');
console.log(' Save then Publish so it goes ACTIVE. API-created policies sit in');
console.log(' IDLE state until you do this once.');
console.log('');
console.log(' Next: bash infra/vault/bootstrap-vault.sh');
console.log('--------------------------------------------------------------');
