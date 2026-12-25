# n8n Facebook Page GitHub Auto-Poster (`Pinoyfreecoder` Style)

Production-ready **n8n** workflow + **Playwright Chromium** microservice that automatically discovers trending open-source GitHub repositories **3x/day PHT**, reads each repo's live `README.md`, drafts high-engagement developer posts in the signature `Pinoyfreecoder` format via **Google Gemini**, captures a **dark-mode GitHub README screenshot inside a macOS window over a dark glowing gradient backdrop (`1080×1350` PNG)**, publishes the photo to your **Facebook Page** via the official **Meta Graph API**, and automatically posts the **GitHub repository URL as the first comment**.

## Repository Structure

```text
n8n-facebook-github-poster/
├── railway.json                               # Root Railway config-as-code (points to renderer/Dockerfile)
├── renderer/
│   ├── Dockerfile                             # Official Playwright Chromium Noble container
│   ├── package.json                           # Node 22 + playwright-core
│   └── server.mjs                             # Live GitHub dark-mode README capture + macOS frame compositor
├── workflows/
│   ├── facebook-github-auto-poster.json       # Main 3x/day poster (Discovery -> Gemini -> Playwright -> Meta Graph API)
│   └── facebook-error-and-token-alerts.json   # Error classifier + weekly Meta Page Token health monitor
├── scripts/
│   └── validate-workflows.mjs                 # Workflow graph, sandboxed Code-node unit tests & live smoke checks
└── docs/
    └── SETUP_GUIDE.md                         # Railway deploy, n8n import & Meta Page Access Token guide
```

## Quick Validation

```powershell
# Run offline structural + embedded Code-node unit tests
node scripts/validate-workflows.mjs --offline

# Run full suite including live GitHub Trending, HN Algolia, GitHub Search & Railway Renderer checks
node scripts/validate-workflows.mjs
```

See **[docs/SETUP_GUIDE.md](docs/SETUP_GUIDE.md)** for the 5-minute Meta Page Access Token guide and Railway variable reference.
