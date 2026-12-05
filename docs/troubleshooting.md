## Troubleshooting

The entries below are ordered roughly by the order in which you encounter them during a fresh setup. Each one has the symptom you actually see, the diagnosis (what is really happening), and the fix.

## Table of contents

1.  [`pip install -e .` fails with `error: Microsoft Visual C++ ...` on Windows](#1-pip-install--e--fails-with-c-compiler-required)
2.  [`uvicorn` command not found after `pip install -e .`](#2-uvicorn-command-not-found-after-pip-install--e-)
3.  [Agent returns `401 missing_bearer`](#3-agent-returns-401-missing_bearer)
4.  [Agent returns `500` with `mcp.client.streamable_http: ConnectError`](#4-agent-returns-500-with-mcp-clientstreamable_http-connecterror)
5.  [HashiCorp Vault refuses the OBO on `database/creds/<role>`](#5-hashicorp-vault-refuses-the-obo-on-databasecredsrole)
    *   [5a. Vault is the OSS image, or the license is missing](#5a-vault-is-the-oss-image-or-the-license-is-missing)
    *   [5b. `no alias found`](#5b-no-alias-found)
    *   [5c. The agent is not in the Agent Registry](#5c-the-agent-is-not-in-the-agent-registry)
    *   [5d. `RAR_NO_MATCH`](#5d-rar_no_match)
    *   [5e. `CEILING_POLICY_DENIED`](#5e-ceiling_policy_denied)
    *   [5f. Actor claim mismatch, and how to inspect the OBO claims](#5f-actor-claim-mismatch-and-how-to-inspect-the-obo-claims)
6.  [IBM Verify Token Exchange returns `scope: mfa_challenge` instead of an OBO](#6-ibm-verify-token-exchange-returns-scope-mfa_challenge-instead-of-an-obo)
7.  [Token Exchange returns CSIAQ0158E "authorization_grant of type user_code does not exist or is invalid"](#7-token-exchange-returns-csiaq0158e-authorization_grant-of-type-user_code-does-not-exist-or-is-invalid)
8.  [VIP read fails with `mfa_no_factor`](#8-vip-read-fails-with-mfa_no_factor-user-has-no-registered-userpresence-factor)
9.  [VIP read fails with `mfa_denied`](#9-vip-read-fails-with-mfa_denied)
10. [VIP read fails with `mfa_timeout`](#10-vip-read-fails-with-mfa_timeout)
11. [Token Exchange rejects the actor token](#11-token-exchange-rejects-the-actor-token)

* * *

## 1\. `pip install -e .` fails with C-compiler required

**Symptom.** Running `pip install -e .` in the agent's virtual environment fails partway through with an error mentioning a missing C compiler (typical on Windows: `error: Microsoft Visual C++ 14.0 or greater is required`).

**Diagnosis.** A transitive dependency in the agent's chain (usually `httpx`'s native h11 or one of Strands' SDK extras) needs to build a small C extension if no pre-built wheel matches your Python version and platform.

**Fix.** Easiest path is to install Python 3.11 or 3.12 (not 3.13+) — these have full wheel coverage for everything in this dependency tree on Mac, Linux, and Windows. If you must use an unreleased Python, install the build toolchain (`apt install build-essential` on Linux, Xcode CLI tools on Mac, the Visual Studio Build Tools on Windows) and retry.

* * *

## 2\. `uvicorn` command not found after `pip install -e .`

**Symptom.** `pip install -e .` reports success, but `uvicorn healthcare_agent.main:app ...` returns `command not found` (or `uvicorn: not found`).

**Diagnosis.** Either you forgot to `source .venv/bin/activate` (the venv's `bin/` directory is not on your PATH) or you ran `pip install` in a venv but `uvicorn` from your shell.

**Fix.**

```bash
cd agent
source .venv/bin/activate
which uvicorn   # should print .../agent/.venv/bin/uvicorn
uvicorn healthcare_agent.main:app --host 127.0.0.1 --port 8080
```

If `which uvicorn` still does not return the venv path after activation, the install failed silently — re-run `pip install -e .` and check for errors.

* * *

## 3\. Agent returns `401 missing_bearer`

**Symptom.** `POST /invoke` returns:

```json
{"detail":"missing_bearer"}
```

**Diagnosis.** The request did not carry a `Authorization: Bearer <token>` header, or the header was empty after stripping the `Bearer ` prefix. The agent rejects unauthenticated requests at the front door — it does not look up tools or call the MCP server until the bearer is present.

**Fix.** Pass the clinician token (mint it with `bash scripts/get-clinician-token.sh && source .clinician-token.env`):

```bash
curl -N -X POST http://127.0.0.1:8080/invoke \
  -H "Authorization: Bearer ${CLINICIAN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "List my patients"}'
```

* * *

## 4\. Agent returns `500` with `mcp.client.streamable_http: ConnectError`

**Symptom.** The agent log shows a Python traceback ending in `httpx.ConnectError: All connection attempts failed` against `127.0.0.1:3012`.

**Diagnosis.** The agent is reaching for the MCP server at `HEALTHCARE_MCP_URL` (default `http://127.0.0.1:3012/mcp`), but nothing is listening there. Either the MCP server is not running, it is running on a different port, or your `agent/.env` points at the wrong URL.

**Fix.** In a second terminal:

```bash
curl -s http://127.0.0.1:3012/healthz
```

Should return `{"status":"ok","service":"vva-mcp-server"}`. If you get connection refused, start the MCP server (`cd mcp-server && npm run dev`). If the MCP server is on a non-default port, update `HEALTHCARE_MCP_URL` in `agent/.env` and restart `uvicorn`.

* * *

## 5\. HashiCorp Vault refuses the OBO on `database/creds/<role>`

**Symptom.** A tool call fails and the MCP server log shows a `vault_creds_denied` line, with an error from `src/vault/vault-client.ts` such as `Vault RAR_NO_MATCH on database/creds/healthcare-records`, `Vault CEILING_POLICY_DENIED`, `Vault could not map the OBO JWT to an entity ("no alias found")`, or `Vault denied ... (403)`.

**Diagnosis.** For most JWT failures Vault answers with a bare `permission denied` and the reason exists only in the Vault server log. Read it first:

```bash
docker logs vva-vault 2>&1 | grep -A6 "failed to validate jwt"
```

The MCP server reads the credential with a plain `GET /v1/database/creds/<role>` and the OBO JWT as `X-Vault-Token`. Vault validates the JWT against the `verify` OAuth resource server profile, resolves the clinician from `sub` and the agent from `actor-token.sub`, and then requires the agent's ceiling policy, the clinician's policy, and the token's RAR to all allow the read. Each failure below breaks one link of that chain. The MCP server maps the error codes it recognizes to the messages above; the subsections tell you which link and how to fix it.

**Fix.** Find the subsection that matches the message. If none does, turn on claim logging ([5f](#5f-actor-claim-mismatch-and-how-to-inspect-the-obo-claims)) and compare the claims against what the Vault bootstrap configured.

### 5a. Vault is the OSS image, or the license is missing

**Symptom.** `bash infra/vault/bootstrap-vault.sh` stops at its first check with `ERROR: Vault ... is not Vault Enterprise` or `... is too old`. Or `docker compose up` prints `required variable VAULT_LICENSE is missing a value`. Or the `vva-vault` container exits seconds after it starts.

**Diagnosis.** OAuth resource server profiles, the Agent Registry, and RAR evaluation exist only in Vault Enterprise 2.1.0 and later (this lab requires 2.1.1+). The community `hashicorp/vault` image answers those paths with 404, and an Enterprise image without a valid license will not start.

**Fix.** Put your license string in `infra/.env` as `VAULT_LICENSE=...`. Leave `VAULT_IMAGE` unset, or point it at a `hashicorp/vault-enterprise` tag at 2.1.1 or later. Then recreate the container and confirm the edition:

```bash
cd infra && docker compose up -d --force-recreate vault
curl -s http://127.0.0.1:8200/v1/sys/health | jq '{version, enterprise}'
```

Expected: a `version` ending in `+ent` and `"enterprise": true`. `docker logs vva-vault` shows license errors if the string is wrong or expired. Dev mode is in-memory, so after a recreate re-run the KV step from [Configure IBM Verify](./verify-setup.md), the Verify bootstrap, and the Vault bootstrap.

### 5b. `no alias found`

**Symptom.** The MCP server reports `Vault denied ... (403)` and the response body is only `permission denied`. The Vault server log has `failed to validate jwt` with `alias not found for issuer="...", external_id="<id>"` followed by `error looking up entity` (the clinician, `sub`) or `error looking up actor entity` (the agent, `actor-token.sub`). Vault 2.2.2 does not put the words `no alias found` in the response.

**Diagnosis.** Vault found no entity alias for the JWT's `sub` (the clinician) or for its `actor-token.sub` (the agent), on the profile's issuer. Three causes, most common first:

1.  You signed in as a clinician whose Verify user id has no Vault entity. Only the usernames in `VERIFY_CLINICIAN_USERNAMES` got one.
2.  The agent's token `sub` changed (for example after `npm run rollback` and a fresh Verify bootstrap), and the Vault alias still points at the old one.
3.  An alias was written without `issuer`, or with an issuer that does not match the profile's `issuer_id`. HashiCorp documents that a missing `issuer` fails exactly this way.

**Fix.** For cause 1, add the clinician:

```bash
bash infra/vault/add-clinician.sh <verify-user-id> <name>
```

For cause 2, re-run `cd infra/verify && npm run bootstrap` (it re-reads the agent's `sub` into `verify-output.json`), then `bash infra/vault/bootstrap-vault.sh`. For cause 3, compare the issuer on the profile with the aliases:

```bash
docker exec -e VAULT_TOKEN=vva-dev-root-token vva-vault \
  vault read -format=json sys/config/oauth-resource-server/verify | jq -r .data.issuer_id
docker exec -e VAULT_TOKEN=vva-dev-root-token vva-vault \
  vault read -format=json identity/entity/name/vva-healthcare-agent | jq .data.aliases
```

Expected: every alias the bootstrap created is bound to the same issuer as the profile, and the alias names match the `sub` and `actor-token.sub` values you see with [5f](#5f-actor-claim-mismatch-and-how-to-inspect-the-obo-claims).

### 5c. The agent is not in the Agent Registry

**Symptom.** Vault returns HTTP 400 (the MCP server reports `agent_not_registered`) with the body `OAuth credentials require the entity to have an agent registration; please register the entity via the agent-registry path permission denied`, even though the aliases exist. It applies to the clinician's entity as well as the agent's.

**Diagnosis.** An entity with no Agent Registry record cannot authenticate with an OAuth JWT. The agent's record is also where the ceiling policy is attached. `infra/vault/add-clinician.sh` registers each clinician too; a clinician added with an older copy of the script has an entity and alias but no record.

**Fix.** Check the record, and re-run the bootstrap (or `add-clinician.sh` for a clinician) if it is missing or points at a different entity id:

```bash
docker exec -e VAULT_TOKEN=vva-dev-root-token vva-vault \
  vault read agent-registry/registration/display-name/vva-healthcare-agent
```

Expected: a record whose `entity_id` matches `vault read -field=id identity/entity/name/vva-healthcare-agent` and whose `ceiling_policies` include `healthcare-agent-ceiling`.

### 5d. `RAR_NO_MATCH`

**Symptom.** `Vault RAR_NO_MATCH on database/creds/<role>`. The response is HTTP 403 with this body:

```
{"errors":["2 errors occurred:\n\t* RAR_NO_MATCH: No valid authorization_details claim found matching this request.\n\t* permission denied\n\n"]}
```

**Diagnosis.** The OBO carries no `authorization_details` entry of type `vault:path_access` whose `path` and `capabilities` cover this read. Causes:

*   The `vault:path_access` authorization detail type is not registered in IBM Verify, so Verify dropped the RAR. Re-run `npm run bootstrap` in `infra/verify/` (it creates the type) and check that the admin API client has the Manage authorization detail types entitlement (see [Configure IBM Verify](./verify-setup.md#pre-requisite-create-the-admin-api-client)).
*   The Token Exchange app does not allow that type. Re-run the Verify bootstrap; it updates the app in place.
*   On the VIP path, the second-leg `jwt_bearer` call did not re-send `authorization_details` (see [#6](#6-ibm-verify-token-exchange-returns-scope-mfa_challenge-instead-of-an-obo)). The included code does this; check it if you forked it.
*   You changed `VAULT_DB_MOUNT`, `VAULT_ROLE`, or `VAULT_VIP_ROLE` in `mcp-server/.env` so the RAR names a different path from the one the MCP server reads.

**Fix.** Turn on claim logging ([5f](#5f-actor-claim-mismatch-and-how-to-inspect-the-obo-claims)) and look at `authorization_details`. Expected: one entry, `{"type":"vault:path_access","path":"database/creds/healthcare-records","capabilities":["read"]}` (or the `-vip` path). Fix whichever side does not match.

### 5e. `CEILING_POLICY_DENIED`

**Symptom.** `Vault CEILING_POLICY_DENIED on database/creds/<role>`. The response is HTTP 403 with this body:

```
{"errors":["2 errors occurred:\n\t* CEILING_POLICY_DENIED: actor ceiling policy denied permission\n\t* permission denied\n\n"]}
```

**Diagnosis.** The agent's ceiling policy does not allow the path. In this lab `healthcare-agent-ceiling` allows `read` on both database roles, so this means the policy was edited, the registry record lists a different ceiling, or the MCP server asked for a path outside the two roles.

**Fix.** Re-run `bash infra/vault/bootstrap-vault.sh`; it rewrites the policy and the registry record. Then check:

```bash
docker exec -e VAULT_TOKEN=vva-dev-root-token vva-vault vault policy read healthcare-agent-ceiling
```

Expected: `read` on `database/creds/healthcare-records` and `database/creds/healthcare-records-vip`.

### 5f. Actor claim mismatch, and how to inspect the OBO claims

**Symptom.** A 403 (server log `error looking up actor entity`) even though the agent alias, the registry record, and the clinician alias all look right.

**Diagnosis.** Vault reads the actor from the claim named by the profile's `actor_claim`, which this lab sets to `actor-token.sub` (from `VAULT_OAUTH_ACTOR_CLAIM`, following HashiCorp's IBM Verify guide). If your tenant puts the actor somewhere else, for example the RFC 8693 `act.sub`, Vault sees no actor. The mapping that writes `actor-token.sub` must be a Token Exchange app token attribute mapping; an `introspectResponseMap` entry never reaches the JWT (the OBO then has no actor claim at all and the agent ceiling is silently not applied). This is also the claim to check first if only the VIP path fails: that OBO comes from the second-leg `jwt_bearer` call, and the actor has to survive that leg too.

**Fix.** Log the claims of each OBO. In `mcp-server/.env` set:

```bash
MCP_DEBUG_OBO=1
```

Restart the MCP server and repeat the call. Each call logs one line with `"event":"obo_claims_debug"` holding the decoded claims (never the token). Expected: `sub` is the clinician's Verify user id, `actor-token.sub` (or wherever your tenant put it) is the agent's `sub` from `verify-output.json`, `iss` equals the profile's `issuer_id`, and `authorization_details` holds the `vault:path_access` entry. If the actor sits under a different claim, set `VAULT_OAUTH_ACTOR_CLAIM` in `infra/.env` (for example `act.sub`) and re-run `bash infra/vault/bootstrap-vault.sh`. Turn `MCP_DEBUG_OBO` off again when you are done.

* * *

## 6\. IBM Verify Token Exchange returns `scope: mfa_challenge` instead of an OBO

**Symptom.** The MCP server log shows `Token Exchange returned scope=mfa_challenge`. The clinician's phone rings but the MCP server appears to do nothing with the resulting assertion.

**Diagnosis.** This is not an error. This is the normal IBM Verify pattern for an access policy that fires `ACTION_MFA_ALWAYS`. The first leg of the exchange returns a 200 OK with a `mfa_challenge` token (not a real OBO) and a transaction URI for polling. The MCP server is expected to:

1.  Use the challenge token to call `/v2.0/factors` for the user.
2.  Trigger a push at `/v1.0/authenticators/{factor_id}/verifications`.
3.  Poll the transaction URI until the user approves.
4.  Submit a second exchange using `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` with the assertion JWT as the `assertion` parameter, re-sending the original `authorization_details`.

The result of that second leg is a real OBO with the RAR baked in.

**Fix.** The included `mcp-server/src/verify/token-exchange.ts` already implements this two-leg flow. If you see the `mfa_challenge` log line, the next several lines should show `polling MFA assertion (attempt 1)... (attempt 2)... approved`. If you do not see those, the polling helper is not being invoked; the most likely cause is a mismatched code copy from an earlier reference that lacked the helper. Pull from the cookbook's `main` branch.

A common related symptom: if you forget to re-send `authorization_details` on the second-leg `jwt_bearer` call, the OBO comes back without a RAR and HashiCorp Vault answers `RAR_NO_MATCH` on the next step ([5d](#5d-rar_no_match)). The cookbook handles this; flag it if you ever fork the code.

* * *

## 7\. Token Exchange returns CSIAQ0158E "authorization_grant of type user_code does not exist or is invalid"

**Symptom.** The MCP server log (or a direct curl to `/mcp` with a `tools/call`) returns:

```
Leg 1 token exchange failed: 400 {"error":"invalid_request","error_description":"CSIAQ0158E The authorization_grant of type user_code does not exist or is invalid."}
```

The agent's chat reply surfaces this as a generic "authentication issue" or "authorization problem".

**Diagnosis.** The error message mentions `user_code` but that is misleading. `CSIAQ0158E` is IBM Verify's general "the subject_token presented to Token Exchange is no longer valid" error. The user's access token has either:

- Expired (default Verify access token TTL is 1 hour),
- Been explicitly revoked by Verify (Continuous Access Evaluation, manual revocation, or session-end), or
- Was minted for a different OIDC application than the one the Token Exchange app trusts.

The most common cause is "I got the token an hour ago and forgot to refresh."

**Fix.** Re-mint the clinician token and retry:

```bash
bash scripts/get-clinician-token.sh
source .clinician-token.env

# Retry your call
curl -N -X POST http://127.0.0.1:8080/invoke \
  -H "Authorization: Bearer $CLINICIAN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "List my patients"}'
```

If you minted a brand-new token and still see CSIAQ0158E, the issue is configuration rather than expiry. Check that the Token Exchange app's `clientGroups.tokenExchange` (in the Verify Admin UI under the TE app's Sign-on tab) lists the UI app's clientId as a trusted subject. Verify rejects subject_tokens minted by clients not in that list with CSIAQ0158E. The cookbook bootstrap does not set this explicitly because in the default flow the same UI app issues the subject_token and is implicitly trusted; if you swap in a different UI app you may need to add it.

* * *

## 8\. VIP read fails with `mfa_no_factor` ("user has no registered userPresence factor")

**Symptom.** Asking the agent to read a VIP patient (e.g. `A0042`) returns an error message mentioning `mfa_no_factor`. The MCP server log shows `triggerOAuthMfaPush: user has no registered userPresence factor`.

**Diagnosis.** The clinician account you signed in as does not have an IBM Verify mobile-app push factor enrolled on the Verify tenant. The VIP step-up flow requires one; the policy demands MFA, the MCP server tries to trigger a push, and no enrolled push factor means there is nothing to push to.

**Fix.** Enroll the IBM Verify mobile app for the clinician account:

1. Install the IBM Verify app on your phone (iOS App Store / Google Play).
2. In the Verify Admin UI: Identity -> Users -> select your clinician account -> Authentication factors -> Add factor -> IBM Verify mobile.
3. Scan the resulting QR code with the IBM Verify app.
4. Re-run the VIP read prompt. The push should fire.

* * *

## 9\. VIP read fails with `mfa_denied`

**Symptom.** Push notification appears on the clinician's phone, the clinician taps Deny (or the verification is rejected), the agent's reply mentions `mfa_denied` or `User denied push`.

**Diagnosis.** This is the policy working as intended — the clinician chose not to authorize the action. No fix needed. The MCP returned 4xx-equivalent, the agent surfaced the denial, and Verify recorded the event in its audit log.

**Fix.** None required. If the clinician intended to approve, ask them to retry: re-run the prompt and approve the next push within the 120-second window.

* * *

## 10\. VIP read fails with `mfa_timeout`

**Symptom.** Push notification appears on the clinician's phone, the clinician does not approve or deny within ~120 seconds, the agent's reply mentions `mfa_timeout`.

**Diagnosis.** The cookbook's default MFA poll timeout is `MFA_POLL_TIMEOUT_MS=120000` (two minutes). If the clinician was away from their phone or the push notification was missed, the MCP server stops polling and returns the timeout.

**Fix.** Re-run the prompt and respond to the push promptly. If the customer's environment legitimately needs a longer window (slow networks, controlled environments where the user must walk to a secured device), raise the timeout in `mcp-server/.env`:

```bash
MFA_POLL_TIMEOUT_MS=300000   # 5 minutes
```

Restart the MCP server (`npm run dev`) for the new value to take effect.

* * *

## 11\. Token Exchange rejects the actor token

**Symptom.** Every tool call fails with `Leg 1 token exchange failed: 400 ...` and the Verify error mentions the actor token, `may_act`, or delegation. Or the MCP server log shows `Agent actor token (client_credentials) failed`.

**Diagnosis.** The Token Exchange app requires an actor token (`actorTokenRequired: true`). The MCP server mints it with `client_credentials` on the `vva-healthcare-agent` app and sends it with `actor_token_type` set to the access token URN. Three things can break: the agent credentials (`VERIFY_AGENT_CLIENT_ID` in `mcp-server/.env`, the secret at `secret/data/VERIFY_AGENT_CLIENT_SECRET`), the TE app's allowed actor token types, or Verify's default `may_act` check. That check compares the actor with the `may_act` claim the UI app puts in the clinician's token, which names the agent's client id; a clinician token minted before the UI app was updated has no `may_act`.

**Fix.** Confirm `VERIFY_AGENT_CLIENT_ID` matches `agentClientId` in `infra/verify/verify-output.json`. Mint a fresh clinician token (`bash scripts/get-clinician-token.sh`) so it carries `may_act`. If the error persists, re-run the Verify bootstrap so the apps are updated in place. As a last resort for a tenant whose `may_act` check does not accept a client_credentials actor, set `VERIFY_TE_SKIP_MAY_ACT_VALIDATION=true` in `infra/verify/.env` and re-run the Verify bootstrap; that sets `skipDefaultMayActValidation` on the TE app, and Vault's Agent Registry and ceiling policy still bound what the agent can do.

* * *

## What you just did

You read the common gotchas and you know how to diagnose each one from its first observed symptom. Most of these took someone an hour to discover the first time and ten minutes to fix once they knew where to look. Save yourself the hour.

## What you'll do next

If you have not run [End-to-end smoke test](./smoke-test.md) yet, do that. If you have, move on to [Anatomy of an MCP Call](./mcp-anatomy.md) to walk the code that implements the security chain, or [Logging for an enterprise SIEM](./siem-logging.md) to see how the audit surfaces in this stack join on a single `jti`.
