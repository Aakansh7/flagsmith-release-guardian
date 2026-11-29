# Self-Hosted Flagsmith Stack

Runs open-source Flagsmith locally with PostgreSQL as both the primary state store and local analytics/experimentation warehouse.

## Start / Stop

```bash
docker compose -f infra/flagsmith/docker-compose.yml up -d
docker compose -f infra/flagsmith/docker-compose.yml ps
```

Dashboard & API:
- UI: `http://localhost:8000`
- REST API v1: `http://localhost:8000/api/v1/`
- Swagger Docs: `http://localhost:8000/api/v1/docs/`

## Initial Setup
1. Open `http://localhost:8000` and create your admin account + organisation.
2. Under **Environment Settings -> Warehouse**, select **Flagsmith database** (local PostgreSQL warehouse for experimentation).
3. Copy your Organisation API Key and Environment Keys into `.env` (never commit `.env`).
