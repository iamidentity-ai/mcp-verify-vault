# HANDOFF: finish and validate the native Vault conversion

You are local Claude Code picking up work started in a cloud session. Read this whole file before you change anything. Delete this file in the last commit before the PR is merged.

## Where things stand

- Repo: `iamidentity-ai/mcp-verify-vault`
- Branch: `vault-native-agentic-iam`
- PR: https://github.com/iamidentity-ai/mcp-verify-vault/pull/1 (open, not merged)
- Goal: the lab no longer uses the custom `vault-plugin-secrets-verify-rar` plugin. It now uses Vault Enterprise 2.1.1+ native agentic IAM: an OAuth resource server profile trusting IBM Verify, an Agent Registry record with a ceiling policy, Vault entities per clinician, `vault:path_access` RAR enforcement, and the stock database secrets engine with two roles (`healthcare-records`, `healthcare-records-vip`). Verify step-up MFA fires when the RAR path is the VIP role.
- Why: a lab user (Urvashi Aggarwal, Infoshare Systems) upgraded to Vault 2.2.2 and the lab still asked for the plugin binary. A reply to her is drafted in Robert's Gmail and is waiting for this work to merge.

What was checked in the cloud: `tsc --noEmit` clean in `mcp-server/` and `infra/verify/`, 25 unit tests pass (mocked fetch), all shell scripts pass `bash -n` and shellcheck, `docker compose config` resolves.

What was NOT checked: nothing has run against Vault Enterprise or a real Verify tenant. That is your job.

## Rules for this work

- Work on the existing branch. Commit in small, labeled steps and push to the same branch so the PR updates. Do not merge.
- No em dashes in any prose you write (docs, comments, commit messages). Use commas, colons or periods.
- Keep the docs voice: second person, concrete, with `Expected:` result markers.
- Never commit `.env` files, `verify-output.json`, licenses, tokens or client secrets.
- Use Robert's demo Verify tenant and a Vault Enterprise trial license. Ask Robert before touching anything shared with customers (for example `demos.securemytechnology.com`).
- If a fix changes behavior a reader would notice, update the matching doc chapter in the same commit.

## Task 1: register `vault:path_access` through the Verify API

Robert confirmed the Verify admin API can create authorization detail types. The cloud session only found GET template endpoints in its copy of the spec (`/v1.0/auth-detail-types/templates`), so it made this a manual Admin UI step.

1. Find the create, read and update endpoints for authorization detail types. Check the `anthropic-skills:ibm-verify-comprehensive` skill (merged OpenAPI spec and lookup script), the tenant's API docs, and the Admin UI's own network calls if needed.
2. In `infra/verify/bootstrap-verify.ts`:
   - Replace the manual path (around line 133, the call at line 138, `printAuthDetailTypeInstructions()` at line 845 and its call at line 908) with an idempotent upsert: look the type up by name, create it if missing, update it if the schema differs.
   - The type must match HashiCorp's Verify guide: name `vault:path_access`, an object schema with `additionalProperties: false`, required `type`, `path`, `capabilities`; `type` const `vault:path_access`; `path` a string matching `^[A-Za-z0-9._/:-]+$`; `capabilities` a unique-item array drawn from `read`, `create`, `update`, `delete`, `sudo`, `list`, `deny`. Include consent text that is not a placeholder.
   - It must run before the Token Exchange app is written, because that app restricts itself to this type (`authDetailTypes` at line 288).
   - Add it to `--rollback` only if deleting it is safe. It is tenant-wide, so the safer default is to leave it in place and say so.
3. Update `docs/verify-setup.md`: remove the manual section ("Register the vault:path_access authorization detail type", around line 112), the intro bullet that calls it manual (line 5), the "except the authorization detail type" wording (line 10), the printed MANUAL STEP block in the sample output (around line 154), and the rollback and recap lines that say it was created by hand (lines 233 and 237). Add the entitlement the admin API client needs for this endpoint to the pre-requisite list.

Done when: on a tenant without the type, `npm run bootstrap` in `infra/verify/` creates it; a second run reports it unchanged; the type shows in the Admin UI.

## Task 2: run the lab end to end and fix what breaks

Follow the docs as a new reader would, in order: `README.md`, `docs/postgres-setup.md`, `docs/vault-setup.md` (part 1), `docs/verify-setup.md`, `docs/vault-setup.md` (part 2), `docs/mcp-server-setup.md`, `docs/agent-setup.md`, `docs/smoke-test.md`. Or use `scripts/bootstrap-all.sh` once the manual path works. Note every place the docs were wrong or unclear, and fix them.

Set `MCP_DEBUG_OBO=1` on the MCP server while testing. It logs the decoded OBO claims (never the token). `docs/troubleshooting.md` sections 5a to 5f and 11 cover the native failure modes.

Validate these unconfirmed assumptions, most risky first. For each one, record what you found in the PR.

1. **VIP second leg keeps the actor.** The post-MFA OBO comes from the `jwt_bearer` grant. The code also sends `actor_token` on that leg (`mcp-server/src/verify/token-exchange.ts` lines 329-330), but nothing confirms Verify honors it. If the VIP OBO has no `actor-token.sub`, Vault answers `no alias found` on VIP reads only. Fix in Verify config or code, whichever is supported.
2. **Client-credentials agent as the actor.** HashiCorp's guide uses a signed-in agent user. This lab uses a client-credentials app (`vva-healthcare-agent`). Check that Verify's default `may_act` validation accepts it (UI app mapping at `bootstrap-verify.ts` lines 261-268; escape hatch `VERIFY_TE_SKIP_MAY_ACT_VALIDATION`), and that the agent's `sub` lands at `actor-token.sub` (mapping at line 283). If the claim path differs, change the default `VAULT_OAUTH_ACTOR_CLAIM` in `infra/vault/bootstrap-vault.sh` (line 39) and the docs.
3. **Token Exchange app fields take effect on an OIDC application.** `actorTokenRequired`, `actorTokenTypes`, `skipDefaultMayActValidation`, `restrictAuthDetailTypes`, `authDetailTypes` and `introspectResponseMap` are in the spec, but were not seen working on a `/v1.0/applications` app (lines 274-290). HashiCorp's guide uses an STS client instead. The OIDC app was kept because the MFA challenge flow and the token request and response maps the step-up attribute depends on live there. Only switch to an STS client if the OIDC app cannot do it.
4. **Update in place.** Existing apps are updated with GET, strip `_links`, merge, PUT (around lines 700-740). Confirm the PUT accepts that shape and keeps the client secret. `VERIFY_SKIP_APP_UPDATE=true` skips it.
5. **Agent token endpoint and subject.** The agent token is minted at `/oauth2/token` (`actor-token.ts` line 43, `resolveAgentSubject` at line 780). Confirm that is right for an oidcv3 client-credentials app and that the `sub` matches what Vault sees.
6. **Clinician lookup.** SCIM `/v2.0/Users?filter=userName eq "..."` (line 824) needs a read-users entitlement on the admin API client. Clinicians are set with `VERIFY_CLINICIAN_USERNAMES`. Confirm the entitlement list in `docs/verify-setup.md` is complete.
7. **Docker tag.** `hashicorp/vault-enterprise:2.2.2-ent` in `infra/docker-compose.yml` (line 37) and `infra/.env.example`. Confirm it pulls; fix the default if not.
8. **Vault identity and registry calls** in `infra/vault/lib.sh` and `bootstrap-vault.sh`: entity and alias creation with `issuer` and no `mount_accessor`; the Agent Registry upsert (reads `agent-registry/registration/entity-id/<id>`, then `agent-registry/register` with `id` to update); whether `agent-registry/` needs enabling. `docs/troubleshooting.md` line 153 uses `agent-registry/registration/display-name/...`; check that read works or change it to the entity-id form.
9. **Version gate** reads `version` and `enterprise` from `sys/health`. Confirm it passes on 2.2.2+ent.
10. **Database role SQL** (`bootstrap-vault.sh` around lines 160-175): role creation with `VALID UNTIL`, `GRANT healthcare_read_template`, `DROP ROLE IF EXISTS` on revoke, 300s TTL. Confirm a revoke after the SQL finishes really drops the role.
11. **Issuer match.** The profile takes `issuer` and `jwks_uri` from the tenant's discovery document. Confirm Vault accepts the OBO's `iss`.
12. **Lease revoke.** The 24h service token (policy `healthcare-mcp`) revokes leases created by OBO requests. Confirm it works and that the lease is not cut short by the OBO token's own lifetime.
13. **Vault error text.** `explainVaultError` in `mcp-server/src/vault/vault-client.ts` matches `RAR_NO_MATCH`, `CEILING_POLICY_DENIED` and `no alias found`. Capture the real error bodies for an unregistered agent and an actor mismatch and add matches for them.
14. **Audit log.** `docs/siem-logging.md` says it is unverified whether the OBO `jti` appears in Vault's audit entry. Enable a file audit device, check, and make the doc state what is true.

Done when: `scripts/smoke-test.sh` passes, a non-VIP read succeeds with no MFA, a VIP read succeeds after the push, and each of these fails with the documented error: a RAR for a path outside the ceiling (`CEILING_POLICY_DENIED`), a RAR for a path the OBO does not name (`RAR_NO_MATCH`), and a clinician with no Vault entity (`no alias found`).

## Task 3: update the PR

Push your commits to `vault-native-agentic-iam`. Edit the PR description: replace the "Validate before merging" list with what you found for each item, mark the lab as integration tested against Vault Enterprise <version> and a Verify SaaS tenant, and remove this `HANDOFF.md` in the final commit. Tell Robert when it is ready to merge.

## After merge (Robert)

- Send the drafted reply to Urvashi. It is in Gmail drafts, in the thread "Re: Request for verify-RAR Vault Plugin Binary – Linux AMD64". It is addressed to rgraham@us.ibm.com as a safety; change the To line to Urvashi and add Satish on CC. Adjust it if the setup steps changed during validation.
- The sibling labs still use the plugin: `mcp-ssf-verify-vault`, and likely `mcp-refund-verify-vault`, `mcp-refund-tsc-verify-vault`, `mcp-refund-entra-verify-vault` and `mcp-dpop-verify-vault`. Port this change to each once this PR is proven.
