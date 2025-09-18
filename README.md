# Experts API (SEO • AEO • GEO)
Node/Express service met endpoints:
- `POST /analyze/seo`
- `POST /analyze/aeo`
- `POST /analyze/geo`
- `GET /health`

## Run lokaal
```bash
npm install
cp .env.example .env  # vul variabelen
node index.js
```

Test:
```bash
curl -s http://localhost:3000/health
```

Auth: zet `AUTH_TOKEN` en stuur `Authorization: Bearer <token>` vanuit n8n.
