## Verify Deployment

IBM Verify is the policy decision point for every action the agent takes. Before any of the other pieces work you need these things on your tenant:

*   an **authorization detail type** named `vault:path_access`, the Rich Authorization Request (RAR) shape Vault evaluates (one manual step in the Admin UI);
*   a **custom attribute** that recognizes a RAR asking for the VIP database role;
*   an **access policy** that triggers step-up MFA when that attribute is true;
*   **three OIDC applications**: an agent identity app (client_credentials) whose token is the actor in every exchange, a UI app for clinician sign-in, and a Token Exchange app that issues the on-behalf-of (OBO) JWT Vault accepts.

A small bootstrap script in `infra/verify/` creates everything except the authorization detail type once you give it admin credentials. It also looks up the Verify user id of each clinician and the token subject of the agent, which the Vault bootstrap needs next.

This chapter assumes the Vault container is running ([Vault Deployment, Part 1](./vault-setup.md#part-1-bring-up-vault-enterprise-and-postgresql)); the bootstrap writes client secrets into Vault KV.

## Pre-requisite: create the admin API client

The bootstrap script calls the IBM Verify admin API. That API needs its own API client with the right entitlements. Create it once in the Admin UI; the rest of this chapter is scripted.

1.  Sign in to your IBM Verify Admin UI at `https://<your-tenant>.verify.ibm.com`.
2.  Open **Security** -> **API**, click **Create API client**, and name it something like `mcp-verify-vault-admin`.
3.  Under **Entitlements**, grant all six of the following. The bootstrap script touches custom attributes, access policies, OIDC apps, and per-app entitlement assignments, and looks up clinician user ids; each of those operations needs its own entitlement.
    *   Manage access policies
    *   Manage application entitlements
    *   Manage application lifecycle
    *   Manage attribute sources
    *   Manage entitlements
    *   Read users and groups (any entitlement that allows reading users works; the bootstrap only searches by username)
4.  Save the API client. On the resulting page, copy the **Client ID** and **Client Secret**. 

Keep both values handy. You will write them to Vault in the next step.

## Land the admin credentials in Vault

This is a privileged credential. It can modify any application, policy, or custom attribute on your tenant. Vault is already running from the previous chapter, so the credential goes straight there. It never sits in a file on disk.

```bash
docker exec -e VAULT_TOKEN=vva-dev-root-token vva-vault \
  vault kv put secret/VERIFY_ADMIN_CREDS \
    client_id=<the client id you just copied> \
    client_secret=<the client secret you just copied>
```

Expected:

```
=== Secret Path ===
secret/data/VERIFY_ADMIN_CREDS

======= Metadata =======
Key                Value
---                -----
created_time       <timestamp>
custom_metadata    <nil>
deletion_time      n/a
destroyed          false
version            1
```

The bootstrap script reads `client_id` and `client_secret` from this path on every run. If you ever rotate the admin credential in the Verify Admin UI, re-run the `vault kv put` command above; the next bootstrap run picks up the new value.

## Configure your `.env`

Move into `infra/verify/` and copy the example file:

```bash
cd infra/verify
cp .env.example .env
```

Open `.env` in your editor. Two values need your input:

```bash
VERIFY_TENANT_HOST=<your-tenant>.verify.ibm.com
VERIFY_CLINICIAN_USERNAMES=<the Verify username you sign in with as the clinician>
```

The tenant host is just the hostname, not a URL; do not include `https://` and do not include a trailing slash. `VERIFY_CLINICIAN_USERNAMES` is a comma-separated list of the Verify usernames that will sign in as clinicians. The bootstrap resolves each to its Verify user id, which is the `sub` claim Vault uses to find the clinician's entity. You can add clinicians later with `infra/vault/add-clinician.sh`.

The remaining variables are pre-filled with local-dev defaults that match the Vault container you brought up in the previous chapter:

```bash
VAULT_ADDR=http://127.0.0.1:8200
VAULT_TOKEN=vva-dev-root-token
```

When both are set, the bootstrap script writes the Token Exchange app's `client_secret` to Vault KV at `secret/data/VERIFY_TE_CLIENT_SECRET` and the agent app's to `secret/data/VERIFY_AGENT_CLIENT_SECRET`. The MCP server reads them from there at runtime, so they never have to live in `mcp-server/.env`. If you blank these out, the bootstrap prints the secret to your terminal for manual paste; that fallback exists for any customer who wants to adopt this pattern without standing up Vault first.

## Run the probe

A small read-only check confirms your tenant is reachable and your admin credentials work. Run it first so you do not waste time debugging the bootstrap with bad creds.

```bash
npm install
npm run probe
```

Expected:

```
Verify reachable: OK
  Tenant: <your-tenant>.verify.ibm.com
  Admin client id: a1b2c3d4... (from vault)
```

The first line is the success signal. The two indented lines echo back the tenant host, the first eight characters of your admin client id, and where the script loaded the credential from. `from vault` confirms that the `vault kv put` step landed cleanly; `from env` means the script fell back to reading `VERIFY_ADMIN_CLIENT_*` out of `.env`.

If the probe fails, three things to check, in order:

1.  Did you copy the client secret correctly? Open the admin application in the UI, regenerate the secret if you are not sure, and put the new value into `.env`.
2.  Is your tenant host correct? Run `curl -s https://<your-tenant>.verify.ibm.com/oauth2/.well-known/openid-configuration | head` and confirm you see a JSON document.
3.  Does the admin client actually have the six entitlements (Manage access policies, Manage application entitlements, Manage application lifecycle, Manage attribute sources, Manage entitlements, Read users and groups)? Open the app in the UI, scroll to **Entitlements**, verify the list.

## Register the vault:path_access authorization detail type

Vault reads one RAR shape: `{"type":"vault:path_access","path":"<vault path>","capabilities":["read"]}`. IBM Verify only accepts and signs authorization details whose type is registered on the tenant, so register this one once. The Verify admin API spec this lab was checked against has no endpoint to create authorization detail types, so this is a manual step; the bootstrap prints the same instructions every time it runs.

1.  In the Admin UI, open the page for **authorization detail types** (search the Admin UI for "authorization detail"; the menu location varies between tenant releases) and click **Add** (or **Create**).
2.  Set **Type** to `vault:path_access`. The type name cannot be changed later.
3.  Paste this JSON schema. It matches the schema in HashiCorp's IBM Verify guide, including `additionalProperties: false`, so no other fields can ride along:

    ```json
    {
      "type": "object",
      "required": ["type", "path", "capabilities"],
      "additionalProperties": false,
      "properties": {
        "type": { "const": "vault:path_access" },
        "path": { "type": "string", "pattern": "^[A-Za-z0-9._/:-]+$" },
        "capabilities": {
          "type": "array",
          "uniqueItems": true,
          "items": { "enum": ["read", "create", "update", "delete", "sudo", "list", "deny"] }
        }
      }
    }
    ```

4.  For consent display choose **Inline HTML** and enter any short text, for example `Vault {ad.path}`.
5.  Save.

Expected: `vault:path_access` appears in the list of authorization detail types. The Token Exchange app the bootstrap creates allows only this type; if you skip this step, the app write fails (the bootstrap prints a hint) or Vault later answers `RAR_NO_MATCH`.

## Run the bootstrap

The bootstrap is idempotent. It checks for each object before creating it; running twice does not duplicate anything.

```bash
npm run bootstrap
```

Expected output (abridged):

```
--------------------------------------------------------------
 MANUAL STEP (once per tenant): authorization detail type vault:path_access
--------------------------------------------------------------
 ...
[verify] attribute healthcareRarPresent created (id <attr-id>)
[verify] policy HealthcareStepUp created (id <policy-id>)
[verify] NOTE: API-created policies start in IDLE state. Open the policy in the Verify Admin UI, click Save, then Publish, so it transitions to ACTIVE before binding it to the TE app.
[verify] app vva-healthcare-agent created (id <app-id>, clientId <agent-client-id>)
[verify] app vva-healthcare-ui created (id <app-id>, clientId <ui-client-id>)
[verify] app vva-healthcare-token-exchange created (id <app-id>, clientId <te-client-id>)
[verify] agent token sub: <agent-sub>
[verify] clinician <username> -> user id <user-id>
[verify] wrote secret/data/VERIFY_TE_CLIENT_SECRET
[verify] wrote secret/data/VERIFY_UI_CLIENT_SECRET
[verify] wrote secret/data/VERIFY_AGENT_CLIENT_SECRET

--------------------------------------------------------------
 Verify bootstrap complete. Wrote .../infra/verify/verify-output.json

 Copy these into mcp-server/.env:
   VERIFY_TENANT_HOST=<your-tenant>.verify.ibm.com
   VERIFY_TE_CLIENT_ID=<te-client-id>
   VERIFY_AGENT_CLIENT_ID=<agent-client-id>
 ...
--------------------------------------------------------------
```

Three values to copy into `mcp-server/.env` later: `VERIFY_TENANT_HOST`, `VERIFY_TE_CLIENT_ID`, `VERIFY_AGENT_CLIENT_ID`. **The client secrets are in Vault now**, not in any `.env` file. The MCP server fetches them from `secret/data/VERIFY_TE_CLIENT_SECRET` and `secret/data/VERIFY_AGENT_CLIENT_SECRET` on first use and caches them in process for five minutes. This is the design promise of the cookbook: the MCP server's `.env` holds one static credential (its Vault token), and Vault holds everything else.

If `agent token sub` or a clinician line is missing and you see a `WARNING` instead, fix the cause it names before moving on: the Vault bootstrap needs both.

The script writes `infra/verify/verify-output.json` with the client ids, `agentSubject`, and `clinicians: [{username, userId}]`. Keep it: the Vault bootstrap reads the identities from it, and the smoke-test chapter reads `uiClientId` from it to drive the PKCE token grab.

### What the three apps are configured to do

*   **`vva-healthcare-agent`** allows only `client_credentials` and issues JWT access tokens. The MCP server mints one (cached until shortly before expiry) and sends it as `actor_token`. Its `sub` is the value Vault binds the agent entity to.
*   **`vva-healthcare-ui`** is the clinician sign-in app. An introspect mapping adds `may_act: {"client_id": "<agent client id>"}` to the clinician's access token, the same pattern HashiCorp's IBM Verify guide uses to declare who may act for the user.
*   **`vva-healthcare-token-exchange`** requires an actor token (`actorTokenRequired: true`, actor token type access token), allows only the `vault:path_access` authorization detail type, issues JWT access tokens, and has the access policy bound. An introspect mapping from HashiCorp's guide, `{"sub":requestContext["actor_token"].sub}` to target attribute `actor-token`, puts the agent's `sub` into the OBO at `actor-token.sub`, which is where Vault's OAuth profile looks for the actor. The token request and response mappings that carry `authorization_details` through, and expose them to the step-up attribute, are unchanged from earlier versions of this lab.

The step-up attribute fires only when an authorization detail has `type == "vault:path_access"` and `path == "database/creds/healthcare-records-vip"`. Reads on `database/creds/healthcare-records` get `ACTION_ALLOW` with no push.

### Re-running against apps from an earlier version

If the three apps already exist, the bootstrap updates them in place: it reads each app, merges the settings above into it, and writes it back, keeping its client id and secret. The output says `updated in place`. If you would rather start clean, run `npm run rollback` first; rollback now removes all three apps. Setting `VERIFY_SKIP_APP_UPDATE=true` in `.env` leaves existing apps untouched.

### If you blank out VAULT_ADDR and VAULT_TOKEN

The bootstrap reads `VAULT_ADDR` + `VAULT_TOKEN` from this directory's `.env`. When both are blank, it skips the KV writes and prints the client secrets in a fallback block instead (`VERIFY_TE_CLIENT_SECRET=...`, `VERIFY_AGENT_CLIENT_SECRET=...`, `VERIFY_UI_CLIENT_SECRET=...`). You would then paste the TE and agent secrets into `mcp-server/.env`; the MCP server's secret loader falls back to those env vars when it cannot read Vault KV. The rest of the chain still needs Vault Enterprise for the credential mint, so this only moves where the secrets live.

## Publish the access policy in the UI

This is the step that catches first-time users. **Access policies created via the IBM Verify admin API land in state `DRAFT`. They do not evaluate.** You have to open the policy in the Admin UI and click Save and Publish to move it to `PUBLISHED`. Until you do, the Token Exchange will allow the VIP read with no step-up MFA, which is the opposite of what you want.

1.  In the Admin UI, open **Security** then **Policies**.
2.  Find **HealthcareStepUp** in the list.
3.  Click it to open the policy editor.
4.  Without changing anything, click **Save** at the bottom right.
5.  Click **Publish**.
6.  Refresh the policy list. The state column should now read **PUBLISHED**.

Verify the change in the Admin UI: the **State** column for `HealthcareStepUp` should now read **PUBLISHED**. (The probe script does a tenant reachability check only and does not inspect policy state, so it is not the right tool for this verification.)

## Rollback

If you want to undo the bootstrap (for instance, you want a clean tenant before re-running with a different name), the rollback script removes everything the bootstrap created.

```bash
npm run rollback
```

Expected:

```
[rollback] OIDC app vva-healthcare-token-exchange: DELETED
[rollback] OIDC app vva-healthcare-ui: DELETED
[rollback] OIDC app vva-healthcare-agent: DELETED
[rollback] Access policy HealthcareStepUp: DELETED
[rollback] Custom attribute healthcareRarPresent: DELETED
```

Rollback does not delete your admin API client or the `vault:path_access` authorization detail type; you created both by hand and you keep using them. After a rollback and a fresh bootstrap the agent app has a new client id and its token a new `sub`, so re-run `bash infra/vault/bootstrap-vault.sh` too.

## What you just did

You created one admin client and the `vault:path_access` authorization detail type by hand, ran a probe that confirmed your credentials work, ran a bootstrap that created the custom attribute, the access policy, and the three OIDC applications, and you published the policy so it actually evaluates. You have a `verify-output.json` file holding the client ids, the agent's token subject, and your clinicians' user ids, and the Token Exchange and agent client secrets are in Vault KV (the MCP server fetches them from there at runtime).

## What you'll do next

Go back to [Vault Deployment, Part 2](./vault-setup.md#part-2-run-the-bootstrap) to bootstrap Vault: the database roles, the OAuth resource server profile that trusts this tenant, and the Vault identities for the agent and your clinicians.