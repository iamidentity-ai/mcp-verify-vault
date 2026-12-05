## Vault Deployment

HashiCorp Vault is the last-mile credential broker. When the MCP server presents an IBM Verify on-behalf-of (OBO) JWT to Vault, Vault validates the JWT against the Verify JWKS, works out who the human is (the clinician, from `sub`) and who the agent is (from `actor-token.sub`), checks the request against the agent's ceiling policy, the clinician's policies, and the Rich Authorization Request (RAR) inside the token, and only then lets Vault's stock database secrets engine issue a brand-new PostgreSQL role with a 5-minute lease and SELECT on the clinical schema. The agent never holds a long-lived database credential.

Everything in this chapter is a built-in Vault Enterprise feature: the OAuth resource server profile, the Agent Registry, identity entities and aliases, and the `database/` secrets engine. There is no custom plugin to obtain or build.

This chapter has two parts because Vault and IBM Verify depend on each other during setup. Part 1 brings up the containers. You then configure IBM Verify (the Verify bootstrap writes its client secrets into Vault, so Vault has to be running). Part 2 bootstraps Vault, which needs the client ids and user ids the Verify bootstrap produced.

## Prerequisites

*   **Vault Enterprise 2.1.1 or later.** The OAuth resource server profile (`sys/config/oauth-resource-server`), the Agent Registry (`agent-registry/`), and RAR evaluation of the `vault:path_access` type are Vault Enterprise features introduced in 2.1. The community (OSS) `hashicorp/vault` image does not have these endpoints, so the bootstrap refuses to run against it. HCP Vault Dedicated also has them; see [Deployment notes](#deployment-notes).
*   **A Vault Enterprise license string.** If you do not have one, request a trial at [hashicorp.com/products/vault/trial](https://www.hashicorp.com/products/vault/trial). You paste the license text itself into `infra/.env`, not a file path.
*   Docker, `curl`, and `jq` on your host. The bootstrap runs every Vault command inside the container, so you do not need the Vault CLI locally.

## Part 1: Bring up Vault Enterprise and PostgreSQL

### Configure infra/.env

The Docker compose stack and the bootstrap both read `infra/.env`. Copy the example:

```bash
cp infra/.env.example infra/.env
```

Open `infra/.env` and set the two values that have no safe default:

```bash
VERIFY_TENANT_HOST=<your-tenant>.verify.ibm.com
VAULT_LICENSE=<your Vault Enterprise license string>
```

The remaining values match the local containers; leave them alone unless you are pointing at a different stack:

```bash
POSTGRES_ADMIN_USER=vva_admin
POSTGRES_ADMIN_PASSWORD=vva_admin_local_dev_only
POSTGRES_DB=healthcare
VAULT_ADDR=http://127.0.0.1:8200
VAULT_DEV_ROOT_TOKEN=vva-dev-root-token
```

Two optional values exist for when the defaults do not fit:

*   `VAULT_IMAGE` overrides the container image. The default is `hashicorp/vault-enterprise:2.2.2-ent`. Any Vault Enterprise image at 2.1.1 or later works; set this if your registry mirror uses a different tag.
*   `VAULT_OAUTH_ACTOR_CLAIM` overrides the claim Vault reads to find the agent. The default, `actor-token.sub`, matches the token attribute mapping the Verify bootstrap puts on the Token Exchange app.

### Start the containers

The local stack runs Vault in dev mode inside a container. Dev mode auto-unseals on every start, keeps everything in memory, and uses the root token from `infra/.env`; this is intentional for a local-only walkthrough. Do not point production traffic at a dev-mode Vault.

```bash
cd infra
docker compose up -d
```

Expected: `Container vva-postgres Started` and `Container vva-vault Started`.

If instead you see `required variable VAULT_LICENSE is missing a value`, `infra/.env` has no license string. Compose refuses to start any service until it is set.

Wait a few seconds, then confirm Vault is up and is Enterprise:

```bash
curl -s http://127.0.0.1:8200/v1/sys/health | jq '{initialized, sealed, version, enterprise}'
```

Expected:

```json
{
  "initialized": true,
  "sealed": false,
  "version": "2.2.2+ent",
  "enterprise": true
}
```

The version string ends in `+ent` and `enterprise` is `true`. If `version` has no `+ent`, you are running the OSS image; check `VAULT_IMAGE`. If the container exits right after starting, run `docker logs vva-vault`; a missing or expired license is the usual cause.

Now go to [Configure IBM Verify](./verify-setup.md). Come back to Part 2 when its bootstrap has finished.

## Part 2: Run the bootstrap

The Verify bootstrap wrote `infra/verify/verify-output.json`. Vault's bootstrap reads two things from it: `agentSubject` (the `sub` of the agent's access token) and `clinicians` (each clinician's Verify username and user id). If you need to point at different identities, `VAULT_AGENT_SUBJECT` and `VAULT_CLINICIAN_USER_IDS` (comma-separated `<verify-user-id>:<name>` pairs) in `infra/.env` override the file.

```bash
bash infra/vault/bootstrap-vault.sh
```

Expected output (abridged):

```
[bootstrap] Vault Enterprise 2.2.2+ent: OK
[bootstrap] Agent subject: <agent sub>
[bootstrap] Clinicians:    <user id>:<username>
[bootstrap] Verify issuer: https://<your-tenant>.verify.ibm.com/oauth2
[bootstrap] Database secrets engine enabled at database/.
[bootstrap] Database connection database/config/healthcare written.
[bootstrap] Role database/roles/healthcare-records written (5-minute TTL).
[bootstrap] Role database/roles/healthcare-records-vip written (5-minute TTL).
[bootstrap] OAuth resource server profile verify written (actor_claim actor-token.sub).
[bootstrap] Policy healthcare-clinician written.
[bootstrap] Policy healthcare-agent-ceiling written.
[bootstrap] Policy healthcare-mcp written.
[bootstrap] Entity vva-healthcare-agent created (id <entity id>).
[bootstrap] Agent Registry record vva-healthcare-agent created (ceiling healthcare-agent-ceiling).
[bootstrap] Entity clinician-<username> created (id <entity id>).

===============================================================
 MCP server Vault token (24h TTL, policy healthcare-mcp):
   hvs.AAAA...
===============================================================
```

Copy the printed `hvs....` token. You will paste it into `mcp-server/.env` as `VAULT_TOKEN` in [Start the MCP server](./mcp-server-setup.md). The script is idempotent: run it again any time and it updates what exists and creates what is missing.

If the first line is an `ERROR` about the Vault edition or version, the container is not Vault Enterprise 2.1.1 or later. If it stops with `no agent subject found` or `no clinicians found`, re-run the Verify bootstrap with `VERIFY_CLINICIAN_USERNAMES` set in `infra/verify/.env`.

### Adding clinicians later

Each clinician who signs in needs a Vault entity bound to their Verify user id. To add one without re-running everything:

```bash
bash infra/vault/add-clinician.sh <verify-user-id> <name>
```

Expected: `[bootstrap] Clinician <name> (<verify-user-id>) is ready.` The user id is the `sub` of that clinician's access token (for example `643007LUAJ`), not their username or email.

## What the bootstrap just did

Read the list once; every item shows up again when something goes wrong.

1.  **Checked the edition and version.** It read `version` and `enterprise` from `sys/health` and stopped unless both say Vault Enterprise 2.1.1 or later.
2.  **Enabled the stock database secrets engine at `database/`** and wrote the connection `database/config/healthcare`. Vault connects to PostgreSQL as `vva_admin` (which has `CREATE ROLE`); the URL uses `{{username}}` and `{{password}}` templating so the admin password is not embedded in it. `allowed_roles` lists both roles.
3.  **Wrote two roles with identical SQL**: `healthcare-records` and `healthcare-records-vip`. Each creates a `LOGIN` role valid until the lease expires and grants it `healthcare_read_template` (SELECT on the `clinical` schema); revocation drops the role. Both have `default_ttl` and `max_ttl` of 300 seconds. The two roles differ only in their path, and the path is what the RAR names. IBM Verify only signs a RAR for the `-vip` path after the clinician approves a step-up MFA push, so the second role is the VIP gate.
4.  **Wrote the OAuth resource server profile `verify`.** It trusts JWTs whose `iss` matches your tenant's issuer, checks signatures against the tenant JWKS (`RS256`) with a 60 second clock skew leeway (Docker's VM clock drifts after the Mac sleeps), maps `sub` to the human, and maps `actor-token.sub` to the agent. It sets no `audiences`, as HashiCorp's IBM Verify guide specifies, and leaves RAR required.
5.  **Wrote three policies.**
    *   `healthcare-clinician`: `read` on both `database/creds/healthcare-records` and `database/creds/healthcare-records-vip`. This is the human baseline.
    *   `healthcare-agent-ceiling`: the same two paths. This is the most the agent can ever do, whoever it acts for.
    *   `healthcare-mcp`: for the MCP server's own service token. `read` on `secret/data/VERIFY_TE_CLIENT_SECRET` and `secret/data/VERIFY_AGENT_CLIENT_SECRET`, `update` on `sys/leases/revoke`. No database access at all.
6.  **Created the agent identity.** An entity `vva-healthcare-agent`, an entity alias binding it to the agent's token `sub` and the profile's issuer, and an Agent Registry record with `ceiling_policies` set to `healthcare-agent-ceiling`. Every entity an OBO resolves to needs a registry record, the clinician's as well as the agent's; without one Vault answers HTTP 400 `OAuth credentials require the entity to have an agent registration`.
7.  **Created one human identity per clinician.** An entity `clinician-<name>`, an alias binding it to the clinician's Verify user id and the issuer, a bare Agent Registry record (no ceiling), and the `healthcare-clinician` policy on the entity.
8.  **Minted a 24-hour `healthcare-mcp` token** for the MCP server.

The KV v2 engine at `secret/` (Vault dev mode mounts it by default; the bootstrap re-asserts it) already holds the Verify client secrets that the Verify bootstrap wrote.

## How Vault evaluates the request

On each tool call the MCP server sends:

```
GET /v1/database/creds/healthcare-records-vip
X-Vault-Token: <OBO JWT from IBM Verify>
```

Vault does the following, in order:

1.  **Validates the JWT** against the `verify` profile: issuer, signature from the Verify JWKS, `RS256`, expiry.
2.  **Resolves both parties.** `sub` resolves through an entity alias to the clinician's entity. `actor-token.sub` resolves through an entity alias to the agent's entity, which must have an Agent Registry record. A missing alias fails the request with a bare `permission denied`; the server log says `alias not found ... error looking up entity` (or `... actor entity`).
3.  **Intersects three things.** The request must be allowed by all of:
    *   the agent's ceiling policy (`healthcare-agent-ceiling`), else `CEILING_POLICY_DENIED`;
    *   the clinician's policies (`healthcare-clinician`), else permission denied;
    *   the token's `authorization_details`: an entry `{"type":"vault:path_access","path":"database/creds/healthcare-records-vip","capabilities":["read"]}`, else `RAR_NO_MATCH`.
4.  **Issues the credential.** The database engine runs the role's `creation_statements` and returns a username, password, and lease id.

Ceiling ∩ clinician policy ∩ RAR. The policies say what each party may ever do; the RAR says what this one call is for, and IBM Verify decided (with MFA where its policy demands it) whether to sign that RAR into the token. The MCP server's service token never touches the database path, so there is no way to read a credential without a Verify-issued OBO.

## Deployment notes

The bootstrap only uses public Vault APIs, so the same steps apply to any Vault Enterprise 2.1.1+ cluster.

**Self-managed Vault Enterprise (VM, Kubernetes, RHEL).** Run the same `vault write` sequence the bootstrap runs (it is plain shell; read it top to bottom). Replace the dev root token with a token that can write `sys/config/oauth-resource-server`, `identity/*`, `agent-registry/*`, `database/*`, and `sys/policies/acl/*`. Replace the `postgres` hostname in the connection URL with your database host, and use a dedicated management user rather than a superuser.

**HCP Vault Dedicated.** HashiCorp's agentic IAM documentation lists HCP Vault Dedicated as supported. The earlier version of this lab could not run there because it needed a custom plugin binary; this version uses only built-in features, so it can. Point `VAULT_ADDR` at the cluster, use an admin token, and make sure the cluster can reach your PostgreSQL host and your Verify tenant's JWKS.

**Namespaces.** If you run in a Vault Enterprise namespace, every path above is relative to it. Set `VAULT_NAMESPACE` for the CLI, and send the `X-Vault-Namespace` header from the MCP server (not wired up in this lab).

## What you just did

You brought up Vault Enterprise in dev mode, confirmed the edition and version, and ran a bootstrap that configured the native OBO chain: a database engine with a standard role and a VIP role, an OAuth resource server profile trusting IBM Verify, identities for the agent and each clinician, an Agent Registry record that caps the agent at its ceiling policy, and a 24-hour service token for the MCP server. You wrote down the `hvs.` token; [Start the MCP server](./mcp-server-setup.md) wants it.

## What you'll do next

Move on to [Configure PostgreSQL](./postgres-setup.md) to confirm the clinical database loaded its seeded patient data, then on to the MCP server itself.
