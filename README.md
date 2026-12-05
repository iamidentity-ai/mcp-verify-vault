# Securing Your MCP Server End-to-End: IBM Verify + HashiCorp Vault

> A 30-minute hands-on walkthrough that lands a working MCP server on your laptop where every tool call is authorized by IBM Verify policy (with step-up MFA where the policy demands it) and runs under a 5-minute PostgreSQL credential that HashiCorp Vault mints fresh per call. No AWS account required.

> **Cookbook 1 of 4 in the series.** Cookbook 2: [`mcp-ssf-verify-vault`](https://github.com/iamidentity-ai/mcp-ssf-verify-vault) (tenant-wide session revocation via Shared Signals). Cookbook 3: [`mcp-dpop-verify-vault`](https://github.com/iamidentity-ai/mcp-dpop-verify-vault) (DPoP-bound tokens per RFC 9449). Cookbook 4: [`mcp-tunnels-verify-vault`](https://github.com/iamidentity-ai/mcp-tunnels-verify-vault) (Anthropic-hosted Managed Agent + MCP Tunnel — no public hostname for your MCP server).

## Start here

Read the chapters under [`docs/`](docs/) in this order:

1. [`architecture.md`](docs/architecture.md): the seven-step flow
2. [`identity-chain.md`](docs/identity-chain.md): the security story up front
3. [`vault-setup.md`](docs/vault-setup.md), Part 1: bring up Vault Enterprise and PostgreSQL
4. [`verify-setup.md`](docs/verify-setup.md): configure your IBM Verify tenant
5. [`vault-setup.md`](docs/vault-setup.md#part-2-run-the-bootstrap), Part 2: bootstrap Vault (database roles, OAuth profile, agent and clinician identities)
6. [`postgres-setup.md`](docs/postgres-setup.md): confirm the clinical database
7. [`mcp-server-setup.md`](docs/mcp-server-setup.md): start the MCP server
8. [`agent-setup.md`](docs/agent-setup.md): start the Python + Strands agent
9. [`smoke-test.md`](docs/smoke-test.md): exercise the full chain end-to-end
10. [`llm-options.md`](docs/llm-options.md): swap the LLM provider
11. [`mcp-anatomy.md`](docs/mcp-anatomy.md): verbatim code walkthrough of the security gates
12. [`troubleshooting.md`](docs/troubleshooting.md): the common gotchas
13. [`siem-logging.md`](docs/siem-logging.md): audit surfaces and the `jti` join key

## What you'll build

A healthcare MCP server that exposes two tools to an AI agent — `list_patients_for_clinician` and `get_patient_record` — where every call passes through this chain:

1. An agent (any agent — the cookbook ships a Python + Strands + FastAPI reference) forwards the clinician's IBM Verify access token to the MCP server.
2. The MCP server runs an RFC 8693 Token Exchange, with the agent's own token as the actor, and an RFC 9396 Rich Authorization Request (`vault:path_access`) naming exactly the Vault path it is about to read.
3. IBM Verify evaluates the request against an access policy. For VIP reads the policy fires `ACTION_MFA_ALWAYS` and a push lands on the clinician's phone; once approved, Verify signs the authorization details into a short-lived on-behalf-of JWT.
4. The MCP server presents the OBO directly to HashiCorp Vault Enterprise as the Vault token. Vault validates the JWT against the Verify JWKS, identifies the clinician and the agent, allows the read only where the agent's ceiling policy, the clinician's policy, and the RAR all agree, and its built-in database secrets engine mints a brand-new PostgreSQL credential with a 5-minute lease.
5. The MCP server runs one `SELECT` as that ephemeral role, returns the row, and revokes the lease.

The MCP server never makes a local authorization decision. The agent has no security responsibilities at all. The agent is a transport; the MCP server is the security perimeter; Verify is the policy decision point; Vault is the credential broker.

## What's in this repo

| Path | What it is |
|---|---|
| `docs/MCP-COOKBOOK-V1.pdf` | The earlier cookbook PDF. It describes the retired custom-plugin version of this lab; the markdown in `docs/` is current. |
| `infra/` | Docker compose for the local PostgreSQL + HashiCorp Vault Enterprise stack, the Vault bootstrap (`infra/vault/`), and the IBM Verify tenant bootstrap (`infra/verify/`). |
| `mcp-server/` | TypeScript MCP server. Two transports (`/tool` REST and `/mcp` Streamable HTTP), the RFC 8693 + RAR + actor token + `mfa_challenge` two-leg Token Exchange handler, the Vault client that reads database credentials with the OBO, and the ephemeral-role Postgres pool. |
| `agent/` | Python + Strands + FastAPI agent. `uvicorn healthcare_agent.main:app` runs it on a laptop or any host that runs Python. Four pluggable LLM providers via `LLM_PROVIDER` (Anthropic direct by default, plus Bedrock, OpenAI, Gemini as opt-in extras). |
| `docs/` | Per-chapter markdown sources for the cookbook (the source of truth for the PDF). |
| `scripts/` | One-shot helpers: `install-prereqs.sh` (macOS toolchain via Colima), `bootstrap-all.sh` (Docker stack), `get-clinician-token.sh` (PKCE token grabber), `smoke-test.sh` (exercise the chain). |

## Prerequisites

Docker, Node 22+, Python 3.11+, `jq`, a **HashiCorp Vault Enterprise license** (the lab runs Vault Enterprise 2.1.1 or later; the OSS image does not have the agentic IAM endpoints it uses; trial at [hashicorp.com/products/vault/trial](https://www.hashicorp.com/products/vault/trial)), an IBM Verify tenant where you can create OIDC applications, access policies, and an authorization detail type, an Anthropic API key (or another LLM provider's key if you swap), and the IBM Verify mobile app installed on a phone with a push factor enrolled for the clinician test account. No AWS account is required.

**On macOS**, you can install Docker (via Colima, no Docker Desktop), Node, Python, and the rest with a single command:

```bash
bash scripts/install-prereqs.sh
```

That installs Colima as the Docker daemon, then `colima start`, then sanity-checks `docker info`. Idempotent.

## Migrating from the plugin version

Earlier versions of this lab used a custom Vault plugin (`vault-plugin-secrets-verify-rar`, mounted at `verify-rar/`) on Vault OSS. That plugin is retired. The lab now uses only built-in Vault Enterprise 2.1.1+ features: an OAuth resource server profile, identity entities and aliases, the Agent Registry, and the stock `database/` secrets engine. If you ran the old version:

1.  Add `VAULT_LICENSE` to `infra/.env` and recreate the Vault container (`cd infra && docker compose up -d --force-recreate vault`). The image is now `hashicorp/vault-enterprise`. Delete any `infra/vault/plugins/` directory you created; nothing mounts it any more.
2.  Register the `vault:path_access` authorization detail type in IBM Verify ([verify-setup.md](docs/verify-setup.md#register-the-vaultpath_access-authorization-detail-type)), add `VERIFY_CLINICIAN_USERNAMES` to `infra/verify/.env`, and re-run `npm run bootstrap` in `infra/verify/`. It creates the new agent identity app and updates the existing UI and Token Exchange apps in place (or run `npm run rollback` first for a clean start).
3.  Run `bash infra/vault/bootstrap-vault.sh`, then copy `VERIFY_AGENT_CLIENT_ID` and the new Vault token into `mcp-server/.env`. Remove `VAULT_ROLE` values that pointed at the plugin; the defaults (`healthcare-records`, `healthcare-records-vip`) match the new roles.
4.  Mint a fresh clinician token (`bash scripts/get-clinician-token.sh`) so it carries the new `may_act` claim.

What changed in behavior: the RAR is now `{"type":"vault:path_access","path":"database/creds/<role>","capabilities":["read"]}` instead of `urn:smt:agent:healthcare` with a `patient_read` or `patient_read_vip` action; step-up MFA keys on the `-vip` role path; the patient MRN no longer travels in the RAR and is logged by the MCP server instead; the MCP server's service token can no longer read database credentials. `docs/MCP-COOKBOOK-V1.pdf` still describes the plugin version.

## For contributors

The per-chapter markdown in `docs/` is the source of truth. `docs/MCP-COOKBOOK-V1.pdf` describes the retired plugin version of this lab. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the prose-style rules that apply to any PR.

## License

See [`LICENSE`](LICENSE).
