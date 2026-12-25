# Facebook Page GitHub Auto-Poster — Setup & Operations Guide

This guide walks you through connecting your **Facebook Page** via the official **Meta Graph API** (with a **Never-Expiring Page Access Token**), previewing full posts with inline rendered macOS GitHub README screenshots in Discord (`FB_DRY_RUN=true`), and enabling 3x/day automated publishing.

---

## Architecture Overview

- **Schedule:** Triggers **3x/day PHT** (`9:00 AM`, `2:00 PM`, `7:00 PM Asia/Manila`) with random **1–90 min** jitter (`FB_RANDOM_WINDOW_MINUTES`).
- **Discovery Sources:** Parallel fault-tolerant discovery from:
  1. **GitHub Trending Daily** (`github.com/trending?since=daily`)
  2. **Hacker News Viral GitHub Stories** (Algolia API, `points > 50`, last 4 days)
  3. **GitHub Trending Weekly** (`github.com/trending?since=weekly` — zero GitHub API rate-limit exposure)
- **Deduplication:** Built-in n8n Workflow Static Data permanently tracks the last **300 posted repositories** so a project is never repeated.
- **2-Step Grounded Gemini Copywriting:**
  - Pass 1 picks the single most compelling real software/AI/systems/hardware repo (filtering out awesome-lists and interview guides).
  - Fetches live GitHub repo metadata + raw `README.md`.
  - Pass 2 writes a crisp, zero-hallucination Facebook breakdown:
    - Scroll-stopping `"What if..."` or contrarian hook
    - `"Meet [Project]"` intro
    - `"Here's what makes it interesting:"` (5–6 concrete `- Feature: detail.` bullets)
    - `"Why does this matter?"` + honest caveat/tradeoff + closing thought
    - `"GitHub link is in the comments."` (no outbound URL in the main caption!)
    - 6–8 topic hashtags + `FB_BRAND_HASHTAG`
- **Visual Renderer (`github-shot-renderer` on Railway):** Headless Playwright Chromium captures the live dark-mode GitHub README container (`#readme`), strips GitHub's navigation/sidebar chrome, and composites it inside an authentic **macOS dark window frame** over a rotating `1080×1350` dark blue/teal/indigo gradient canvas (with an automatic styled repo-card fallback).
- **Publishing + Auto First Comment:** Uploads the PNG + caption to `POST /{FB_PAGE_ID}/photos`, waits 3 seconds for Graph API indexing, and posts the canonical GitHub link (plus docs/demo URL) to `POST /{post_id}/comments`.

---

## Railway Environment Variables (`n8n` Service)

All variables are prefixed with `FB_` so they **never conflict** with your existing LinkedIn Auto-Poster variables (`DRY_RUN`, `CARD_RENDERER_URL`, etc.):

| Variable | Example / Default | Required | Notes |
|---|---|---|---|
| `FB_DRY_RUN` | `true` | Yes | Keep `true` for Discord image previews; flip to `false` when ready to publish live to Facebook. |
| `FB_README_RENDERER_URL` | `https://github-shot-renderer-....up.railway.app` | Yes | Auto-configured to your live Railway Playwright service. |
| `FB_README_RENDERER_SECRET` | `<48-char random hex>` | Yes | Must match `RENDERER_SECRET` on the `github-shot-renderer` Railway service. |
| `FB_BRAND_HASHTAG` | `#DevFinds` | Optional | Set to your Facebook Page's brand hashtag (e.g., `#YourPageName`) or `none` to omit. |
| `FB_RANDOM_WINDOW_MINUTES` | `90` | Optional | Random jitter window (1–240 min) after 9 AM, 2 PM, 7 PM PHT. |
| `FB_DISCORD_WEBHOOK_URL` | `https://discord.com/api/webhooks/...` | Recommended | Receives full `DRY_RUN` previews **with the rendered PNG inline**, publish receipts, and errors. Falls back to `DISCORD_WEBHOOK_URL` if unset. |
| `FB_PAGE_ID` | `123456789012345` | For LIVE | Your numeric Facebook Page ID (find in Page -> About -> Page Transparency). |
| `FB_PAGE_ACCESS_TOKEN` | `EAA...` | For LIVE | Never-expiring Facebook Page Access Token (see Step 1 below). |
| `FB_GRAPH_API_VERSION` | `v22.0` | Optional | Meta Graph API version (default `v22.0`). |

---

## Step 1: Deploy `github-shot-renderer` on Railway (~2 Minutes)

This repository includes a root `railway.json` pointing to `renderer/Dockerfile`, so Railway deploys the Playwright Chromium microservice with **zero manual build configuration**:

1. Open your existing **`n8n-linkedin-tech-poster`** project in [Railway](https://railway.com/).
2. Click **+ New** -> **GitHub Repo** -> select **`franco0354/n8n-facebook-github-poster`** (rename the service to `github-shot-renderer`).
3. Generate a 48-char shared secret (PowerShell):
   ```powershell
   node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
   ```
4. In **`github-shot-renderer` -> Variables**, add:
   - `RENDERER_SECRET=<paste_generated_secret>`
5. In **`github-shot-renderer` -> Settings -> Networking**, click **Generate Domain** (port `3000`), copy the `https://github-shot-renderer-....up.railway.app` URL, and confirm `GET https://<domain>/health` returns `{"status":"ok","browserReady":true}`.
6. In your existing **`n8n` service -> Variables**, add these isolated `FB_*` variables (without touching any LinkedIn variables):
   - `FB_DRY_RUN=true`
   - `FB_README_RENDERER_URL=https://<your-github-shot-renderer-domain>`
   - `FB_README_RENDERER_SECRET=<same_secret_as_RENDERER_SECRET>`
   - `FB_BRAND_HASHTAG=#DevFinds` *(change to your Facebook Page's brand tag or `none`)*
   - `FB_RANDOM_WINDOW_MINUTES=90`
   - `FB_GRAPH_API_VERSION=v22.0`
   - `FB_DISCORD_WEBHOOK_URL=<your_discord_webhook_url>` *(or leave unset to reuse `DISCORD_WEBHOOK_URL`)*

---

## Step 2: Import & Wire Both Workflows in Railway n8n

1. Open your Railway n8n dashboard (`https://n8n-production-0ee8f6f1.up.railway.app`).
2. **Import Alert Workflow first:** Click **+ -> Import from File** and upload `workflows/facebook-error-and-token-alerts.json`. Save and toggle **Active (ON)**.
3. **Import Main Poster Workflow:** Click **+ -> Import from File** and upload `workflows/facebook-github-auto-poster.json`.
   - Open **`Call Gemini (Pick Repo)`** and select your existing **`Gemini API Key (Header Auth)`** credential.
   - Open **`Call Gemini (Write FB Post)`** and select your existing **`Gemini API Key (Header Auth)`** credential.
   - Click **... (Menu) -> Settings -> Error Workflow** -> select **`Facebook Error & Page Token Health Alerts (Discord Webhook)`**.
   - Click **Save**.

---

## Step 3: Generate a Never-Expiring Facebook Page Access Token (~5 Minutes)

### 1. Create a Meta Developer App
1. Go to [Meta for Developers -> My Apps](https://developers.facebook.com/apps/) and click **Create App**.
2. Choose **Other** -> **Business** (recommended) and name it e.g. `Tech Page Auto-Poster`.
3. Add the **Facebook Login for Business** (or **Pages API**) product if prompted.

### 2. Request Required Permissions in Graph API Explorer
1. Open the [Meta Graph API Explorer](https://developers.facebook.com/tools/explorer/).
2. Select your newly created **Meta App** in the top-right dropdown.
3. Under **Permissions**, add:
   - `pages_show_list`
   - `pages_read_engagement`
   - `pages_manage_posts` *(publishes photos and captions to your Page)*
   - `pages_manage_engagement` *(posts the GitHub URL in the first comment)*
4. Click **Generate Access Token**, log into Facebook, and select the Facebook Page you want to automate.

### 3. Convert to a Never-Expiring Page Access Token
1. Copy the short-lived **User Access Token** from Graph API Explorer and open the [Access Token Debugger](https://developers.facebook.com/tools/debug/accesstoken/).
2. Paste the token -> click **Debug** -> click **Extend Access Token** at the bottom to get a **60-day Long-Lived User Token**.
3. Return to [Graph API Explorer](https://developers.facebook.com/tools/explorer/), paste your **Long-Lived User Token** into the Access Token box, and run:
   ```text
   GET /me/accounts?fields=id,name,access_token
   ```
4. Copy your Page's `id` (`FB_PAGE_ID`) and `access_token` (`FB_PAGE_ACCESS_TOKEN`).
5. Verify in the [Access Token Debugger](https://developers.facebook.com/tools/debug/accesstoken/) that **Expires** shows **`Never`** and Scopes include `pages_manage_posts` and `pages_manage_engagement`.

> **CRITICAL — App Mode Visibility:** While a Meta App is in **Development Mode**, posts created via the Graph API are visible only to App Admins/Testers. To make posts publicly visible to all Facebook followers, either switch your Meta App to **Live Mode** (after completing Meta Business Verification / App Review for `pages_manage_posts` and `pages_manage_engagement`) or generate a **Business System User** token inside Meta Business Suite assigned to your Page.

---

## Step 4: Test Safely in `FB_DRY_RUN=true` Mode

1. Ensure `FB_DRY_RUN=true` and `FB_DISCORD_WEBHOOK_URL` are set on your Railway `n8n` service.
2. Open **Facebook Page GitHub Auto-Poster** in your Railway n8n dashboard (`https://n8n-production-0ee8f6f1.up.railway.app`).
3. Confirm both Gemini nodes (`Call Gemini (Pick Repo)` and `Call Gemini (Write FB Post)`) use your existing **`Gemini API Key (Header Auth)`** credential.
4. Click **Execute workflow** (uses `Manual Test Run`, bypassing the random Wait timer).
5. Check your Discord channel: you will receive a rich preview embed containing:
   - The full Pinoyfreecoder-style caption
   - The exact planned **First Comment** with the verified GitHub URL
   - The actual **`1080×1350` macOS dark-mode GitHub README PNG** rendered live by Playwright!

---

## Step 5: Go Live (3x/Day Automated Posting)

1. In Railway -> `n8n` service -> **Variables**, set:
   - `FB_PAGE_ID=<your_numeric_page_id>`
   - `FB_PAGE_ACCESS_TOKEN=<your_never_expiring_page_token>`
   - `FB_BRAND_HASHTAG=#YourPageName` *(optional)*
   - `FB_DRY_RUN=false`
2. Run **one** manual test in n8n and verify the photo post + automatic first comment appear on your Facebook Page.
3. Toggle **Active (ON)** on both:
   - `Facebook Error & Page Token Health Alerts (Discord Webhook)`
   - `Facebook Page GitHub Auto-Poster (Pinoyfreecoder Style + Playwright README Shots)`

---

## Troubleshooting Meta Graph API Errors

- **`(#190) Error validating access token`:** Token expired or user changed Facebook password. Regenerate via Step 3 and update `FB_PAGE_ACCESS_TOKEN`.
- **`(#200) Requires pages_manage_posts` / `pages_manage_engagement`:** Re-generate the token in Graph API Explorer ensuring both scopes are checked and your Facebook account has Full Control (`CREATE_CONTENT` & `MODERATE`) on the Page.
- **`(#324) Missing or invalid image file`:** Already prevented by `Validate Image Binary` enforcing PNG magic bytes and `github-readme.png` filename metadata.
- **Posts only visible to you (not public):** Switch your Meta Developer App from **Development** to **Live** mode.
