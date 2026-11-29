# Flagsmith v2 CLI Token-Efficient Cheatsheet

## Self-Hosted Authentication Rule
The Flagsmith Go v2 CLI scopes `FLAGSMITH_API_KEY` to `api.flagsmith.com`. When targeting `--api-url http://localhost:8000`, export the host-scoped variable:
```bash
export FLAGSMITH_API_KEY_localhost_8000="<your_org_api_key>"
```

## Token-Efficient Reads (`--json` + `--jq`)
```bash
# List projects (IDs + names only)
flagsmith --api-url http://localhost:8000 --json --jq '[.[] | {id, name}]' project list

# List flags in Development with minimal fields
flagsmith --api-url http://localhost:8000 -p 1 -e "$FLAGSMITH_DEV_ENVIRONMENT_KEY" \
  --json --jq '[.[] | {feature, type, enabled, value}]' flag list

# Inspect single flag & variants in Development
flagsmith --api-url http://localhost:8000 -p 1 -e "$FLAGSMITH_DEV_ENVIRONMENT_KEY" \
  --json flag get checkout_experience

# Read-only Production inspection (NEVER mutate Production)
flagsmith --api-url http://localhost:8000 -p 1 -e "$FLAGSMITH_PROD_ENVIRONMENT_KEY" \
  --json --jq '[.[] | {feature, enabled, value}]' flag list
```

## Post-Completion Identity Evaluation Verification
```bash
# Evaluate resulting flag state for a stable test identity against self-hosted SDK API
flagsmith eval checkout_experience \
  --api-url http://localhost:8000 \
  --sdk-api-url http://localhost:8000 \
  -p 1 -e "$FLAGSMITH_DEV_ENVIRONMENT_KEY" \
  --identity stable_smoke_user_01 \
  --json
```

## Development-Only Mutations (Explicit Human Approval Required)
> **Safety Rule:** Never run mutations against `Production`, even with human approval.

```bash
# Create flag with control default + keyed variant (Development)
flagsmith --api-url http://localhost:8000 -p 1 feature create checkout_experience \
  --value "control" --enabled --description "Checkout flow A/B experiment"
flagsmith --api-url http://localhost:8000 -p 1 feature variant add checkout_experience \
  --key express_one_click --value express_one_click --weight 50

# Roll back weight to 0% in Development (control takes 100%)
flagsmith --api-url http://localhost:8000 -p 1 -e "$FLAGSMITH_DEV_ENVIRONMENT_KEY" \
  flag update checkout_experience --enable --value control --weight express_one_click=0

# Emergency kill switch in Development
flagsmith --api-url http://localhost:8000 -p 1 -e "$FLAGSMITH_DEV_ENVIRONMENT_KEY" \
  flag disable checkout_experience
```

## Raw Authenticated API Calls
```bash
flagsmith --api-url http://localhost:8000 --json api \
  /api/v1/environments/"$FLAGSMITH_DEV_ENVIRONMENT_KEY"/experiments/
```
