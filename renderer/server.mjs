import http from 'node:http';
import crypto from 'node:crypto';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.PORT || 3000);
const RENDERER_SECRET = String(process.env.RENDERER_SECRET || '').trim();
const MAX_RENDERS_BEFORE_RECYCLE = Number(process.env.MAX_RENDERS_BEFORE_RECYCLE || 40);
const GITHUB_CAPTURE_TIMEOUT_MS = Number(process.env.GITHUB_CAPTURE_TIMEOUT_MS || 24000);
const REPO_RX = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

const CANVAS_WIDTH = 1080;
const CANVAS_HEIGHT = 1350;
const WINDOW_MARGIN_X = 46;
const WINDOW_MARGIN_Y = 48;
const WINDOW_WIDTH = CANVAS_WIDTH - WINDOW_MARGIN_X * 2; // 988
const WINDOW_HEIGHT = CANVAS_HEIGHT - WINDOW_MARGIN_Y * 2; // 1254
const TITLEBAR_HEIGHT = 42;
const VIEWPORT_INNER_HEIGHT = WINDOW_HEIGHT - TITLEBAR_HEIGHT; // 1212

const PALETTES = {
  ocean: {
    base: '#061326',
    gradient:
      'radial-gradient(ellipse 85% 65% at 18% 12%, rgba(14, 116, 144, 0.62) 0%, rgba(6, 19, 38, 0) 62%), ' +
      'radial-gradient(ellipse 80% 70% at 86% 84%, rgba(29, 78, 216, 0.56) 0%, rgba(6, 19, 38, 0) 65%), ' +
      'radial-gradient(ellipse 65% 55% at 82% 16%, rgba(56, 189, 248, 0.28) 0%, rgba(6, 19, 38, 0) 58%), ' +
      'linear-gradient(155deg, #07192f 0%, #09213e 48%, #051121 100%)',
    accent: '#38bdf8',
  },
  cobalt: {
    base: '#070e24',
    gradient:
      'radial-gradient(ellipse 85% 65% at 82% 14%, rgba(37, 99, 235, 0.58) 0%, rgba(7, 14, 36, 0) 62%), ' +
      'radial-gradient(ellipse 80% 70% at 15% 86%, rgba(2, 132, 199, 0.54) 0%, rgba(7, 14, 36, 0) 64%), ' +
      'radial-gradient(ellipse 60% 50% at 22% 18%, rgba(99, 102, 241, 0.30) 0%, rgba(7, 14, 36, 0) 55%), ' +
      'linear-gradient(155deg, #08122d 0%, #0c1b44 50%, #050a1b 100%)',
    accent: '#60a5fa',
  },
  teal: {
    base: '#04191e',
    gradient:
      'radial-gradient(ellipse 85% 65% at 16% 16%, rgba(13, 148, 136, 0.58) 0%, rgba(4, 25, 30, 0) 62%), ' +
      'radial-gradient(ellipse 80% 70% at 86% 85%, rgba(3, 105, 161, 0.56) 0%, rgba(4, 25, 30, 0) 64%), ' +
      'radial-gradient(ellipse 60% 50% at 84% 18%, rgba(45, 212, 191, 0.24) 0%, rgba(4, 25, 30, 0) 55%), ' +
      'linear-gradient(155deg, #051f26 0%, #082b36 48%, #041319 100%)',
    accent: '#2dd4bf',
  },
  indigo: {
    base: '#0a0b22',
    gradient:
      'radial-gradient(ellipse 85% 65% at 80% 14%, rgba(79, 70, 229, 0.56) 0%, rgba(10, 11, 34, 0) 62%), ' +
      'radial-gradient(ellipse 80% 70% at 18% 86%, rgba(14, 165, 233, 0.48) 0%, rgba(10, 11, 34, 0) 64%), ' +
      'radial-gradient(ellipse 60% 50% at 16% 18%, rgba(139, 92, 246, 0.28) 0%, rgba(10, 11, 34, 0) 55%), ' +
      'linear-gradient(155deg, #0c0e2c 0%, #141744 50%, #07081a 100%)',
    accent: '#818cf8',
  },
};

const PALETTE_KEYS = Object.keys(PALETTES);

let browserPromise = null;
let renderCount = 0;
let queueTail = Promise.resolve();
const startedAt = Date.now();

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatStars(num) {
  const n = Number(num);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 1 : 1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function launchBrowser() {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}),
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-first-run',
    ],
  });
  browser.on('disconnected', () => {
    browserPromise = null;
  });
  return browser;
}

async function getBrowser() {
  if (!browserPromise) {
    browserPromise = launchBrowser().catch((err) => {
      browserPromise = null;
      throw err;
    });
  }
  const browser = await browserPromise;
  if (!browser.isConnected()) {
    browserPromise = launchBrowser().catch((err) => {
      browserPromise = null;
      throw err;
    });
    return browserPromise;
  }
  return browser;
}

async function recycleBrowserIfNeeded() {
  if (renderCount > 0 && renderCount % MAX_RENDERS_BEFORE_RECYCLE === 0 && browserPromise) {
    const oldPromise = browserPromise;
    browserPromise = null;
    try {
      const b = await oldPromise;
      await b.close();
    } catch (_) {}
  }
}

function enqueue(task) {
  const run = queueTail.then(task, task);
  queueTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * Captures the live GitHub dark-mode README container (including the native
 * README | License tab bar, hero logo, architecture diagrams, badges, and tables)
 * stripped of GitHub's navigation chrome and right sidebar.
 */
async function captureGitHubReadme(browser, repoFullName) {
  const CAPTURE_WIDTH = 1060;
  const context = await browser.newContext({
    viewport: { width: CAPTURE_WIDTH, height: 1560 },
    deviceScaleFactor: 2,
    colorScheme: 'dark',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    extraHTTPHeaders: {
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });

  try {
    // Force GitHub dark theme natively so #gh-dark-mode-only images & dark syntax highlighting load
    await context.addCookies([
      {
        name: 'color_mode',
        value: encodeURIComponent(
          JSON.stringify({
            color_mode: 'dark',
            light_theme: { name: 'light', color_mode: 'light' },
            dark_theme: { name: 'dark', color_mode: 'dark' },
          })
        ),
        domain: '.github.com',
        path: '/',
      },
    ]);

    const page = await context.newPage();

    // Block heavy trackers / video payloads to keep captures fast and reliable
    await page.route('**/*', (route) => {
      const url = route.request().url();
      const type = route.request().resourceType();
      if (type === 'media' || url.includes('collector.github.com') || url.includes('api.github.com/_private')) {
        return route.abort();
      }
      return route.continue();
    });

    const targetUrl = `https://github.com/${repoFullName}`;
    let response;
    try {
      response = await page.goto(targetUrl, {
        waitUntil: 'load',
        timeout: GITHUB_CAPTURE_TIMEOUT_MS,
      });
    } catch (navErr) {
      // If a slow third-party shield badge delays window.load, continue if the README DOM is ready
      const hasArticle = await page.$('article.markdown-body').catch(() => null);
      if (!hasArticle) throw navErr;
    }

    if (response && response.status() >= 400) {
      throw new Error(`GitHub returned HTTP ${response.status()} for ${repoFullName}`);
    }

    // Wait for README markdown body to render and give redirected user-attachment images time to finish
    await page.waitForSelector('article.markdown-body', { timeout: 12000 });
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});

    // Force dark mode attributes & isolate the clean README container
    const box = await page.evaluate(async () => {
      document.documentElement.setAttribute('data-color-mode', 'dark');
      document.documentElement.setAttribute('data-dark-theme', 'dark');
      document.documentElement.setAttribute('data-light-theme', 'dark');
      document.documentElement.style.colorScheme = 'dark';

      // Inject CSS that isolates the README card cleanly (matching Pinoyfreecoder screenshots)
      const style = document.createElement('style');
      style.id = 'shot-isolator-css';
      style.textContent = `
        html, body {
          background: #0d1117 !important;
          color: #e6edf3 !important;
          margin: 0 !important;
          padding: 0 !important;
          overflow-x: hidden !important;
        }
        header,
        .AppHeader,
        .Header,
        .js-header-wrapper,
        footer,
        .footer,
        .Layout-sidebar,
        [data-testid="cookie-consent-banner"],
        .js-notice,
        .flash-banner,
        #repository-container-header,
        .repository-content > div:not(:has(article.markdown-body)),
        [class*="StickyHeader"],
        .js-sticky-offset-scroll {
          display: none !important;
        }
        .Layout, .Layout-main, .container-xl, .container-lg, main, .repository-content {
          max-width: 1060px !important;
          width: 100% !important;
          margin: 0 auto !important;
          padding: 0 !important;
          grid-template-columns: 1fr !important;
          display: block !important;
        }
        /* Hide file tree & repo chrome siblings before the README box */
        .react-directory-truncate,
        [aria-labelledby="folders-and-files"],
        .OverviewContent-module__Box--*,
        .js-details-container.Details:not(:has(article.markdown-body)) {
          display: none !important;
        }
        #readme,
        [data-testid="readme"],
        .Box:has(article.markdown-body) {
          border: none !important;
          border-radius: 0 !important;
          margin: 0 !important;
          background: #0d1117 !important;
          box-shadow: none !important;
        }
        article.markdown-body {
          background: #0d1117 !important;
          padding: 24px 32px 32px 32px !important;
          font-size: 15px !important;
        }
        /* Prevent giant full-screen images inside READMEs from pushing all text out of view */
        article.markdown-body img {
          max-height: 460px !important;
          object-fit: contain !important;
        }
      `;
      document.head.appendChild(style);

      // Find the cleanest README container: prefer the wrapper that includes the
      // native GitHub "README | License" tab bar WITHOUT including the file tree above it.
      const article = document.querySelector('article.markdown-body');
      if (!article) return null;

      let container =
        article.closest('#readme') ||
        article.closest('[data-testid="readme"]') ||
        article.closest('.Box') ||
        article.parentElement;

      // Walk up at most 4 ancestors to pick up the README tab strip if it sits on a wrapper
      // (stop immediately if an ancestor contains the repo file table / branch selector).
      let probe = container;
      for (let depth = 0; depth < 4 && probe && probe.parentElement && probe.parentElement !== document.body; depth++) {
        const parent = probe.parentElement;
        const hasFileTree = Boolean(
          parent.querySelector(
            '[aria-labelledby="folders-and-files"], .react-directory-truncate, [data-testid="latest-commit"], #branch-picker-repos-header-ref-selector'
          )
        );
        if (hasFileTree) break;
        const parentHead = (parent.innerText || '').slice(0, 140);
        const selfHead = (container.innerText || '').slice(0, 140);
        if (!/\bREADME\b/i.test(selfHead) && /\bREADME\b/i.test(parentHead)) {
          container = parent;
        }
        probe = parent;
      }

      // Hide every sibling in ancestor chain outside our target README container
      let cur = container;
      while (cur && cur !== document.body) {
        const parent = cur.parentElement;
        if (parent) {
          for (const sib of Array.from(parent.children)) {
            if (sib !== cur && sib.tagName !== 'STYLE' && sib.tagName !== 'LINK') {
              sib.style.display = 'none';
            }
          }
          parent.style.margin = '0';
          parent.style.padding = '0';
          parent.style.maxWidth = '1060px';
          parent.style.width = '1060px';
          parent.style.background = '#0d1117';
        }
        cur = parent;
      }

      // Ensure sticky README tab bar isn't weirdly positioned
      const stickyEls = container.querySelectorAll('[style*="sticky"], .position-sticky');
      for (const el of stickyEls) {
        el.style.position = 'static';
      }

      container.style.width = '1060px';
      container.style.maxWidth = '1060px';
      container.style.margin = '0';
      container.style.background = '#0d1117';
      container.style.border = 'none';
      container.style.borderRadius = '0';

      // Force eager loading and wait for every README image (logos, diagrams, shields)
      // to finish downloading AND decoding before capture so progressive images never tear.
      const imgs = Array.from(container.querySelectorAll('img')).slice(0, 40);
      for (const img of imgs) {
        try {
          img.loading = 'eager';
          img.decoding = 'sync';
        } catch (_) {}
      }
      await Promise.race([
        Promise.all(
          imgs.map(async (img) => {
            if (!img.complete || img.naturalWidth === 0) {
              await new Promise((resolve) => {
                const done = () => resolve();
                img.addEventListener('load', done, { once: true });
                img.addEventListener('error', done, { once: true });
                setTimeout(done, 7000);
              });
            }
            if (typeof img.decode === 'function') {
              try {
                await Promise.race([img.decode(), new Promise((r) => setTimeout(r, 3000))]);
              } catch (_) {}
            }
          })
        ),
        new Promise((resolve) => setTimeout(resolve, 9000)),
      ]);

      // Settle frame so Chromium finishes painting all decoded bitmaps & web fonts
      await new Promise((r) => setTimeout(r, 300));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      window.scrollTo(0, 0);
      const rect = container.getBoundingClientRect();
      const textLen = (article.innerText || '').trim().length;
      return {
        x: Math.max(0, Math.floor(rect.x)),
        y: Math.max(0, Math.floor(rect.y)),
        width: Math.min(1060, Math.max(400, Math.ceil(rect.width))),
        height: Math.ceil(rect.height),
        textLen,
      };
    });

    if (!box || (box.textLen < 40 && box.height < 180)) {
      throw new Error(`README content too sparse for ${repoFullName} (textLen=${box?.textLen || 0})`);
    }

    // Clip height to match macOS window inner aspect ratio cleanly
    const targetClipHeight = Math.min(Math.max(box.height, 640), Math.round((box.width / WINDOW_WIDTH) * VIEWPORT_INNER_HEIGHT));

    // Ensure viewport is tall enough for the clip region
    if (box.y + targetClipHeight > 1560) {
      await page.setViewportSize({ width: CAPTURE_WIDTH, height: Math.min(2600, box.y + targetClipHeight + 40) });
    }

    const screenshotBuf = await page.screenshot({
      type: 'png',
      clip: {
        x: box.x,
        y: box.y,
        width: box.width,
        height: targetClipHeight,
      },
    });

    return {
      readmePngBase64: screenshotBuf.toString('base64'),
      capturedWidth: box.width,
      capturedHeight: targetClipHeight,
    };
  } finally {
    await context.close();
  }
}

/**
 * Composites either the live captured GitHub README PNG or a clean styled fallback card
 * inside an authentic macOS dark window over a 1080x1350 dark glowing gradient canvas.
 */
async function compositeMacOsCard(browser, opts) {
  const {
    repoFullName,
    paletteKey,
    readmePngBase64,
    fallbackTitle,
    fallbackDesc,
    fallbackStars,
    fallbackLanguage,
    fallbackTopics,
    fallbackHighlights,
  } = opts;

  const palette = PALETTES[paletteKey] || PALETTES.ocean;
  const starsText = formatStars(fallbackStars);
  const safeRepo = escapeHtml(repoFullName);
  const [owner, repo] = repoFullName.split('/');

  let innerContentHtml = '';
  if (readmePngBase64) {
    innerContentHtml = `
      <div class="readme-viewport">
        <img class="readme-shot" src="data:image/png;base64,${readmePngBase64}" alt="${safeRepo} README" />
        <div class="bottom-fade"></div>
      </div>
    `;
  } else {
    const title = escapeHtml(fallbackTitle || repo || repoFullName);
    const desc = escapeHtml(
      fallbackDesc || 'Trending open-source developer repository on GitHub.'
    );
    const lang = escapeHtml(fallbackLanguage || 'Open Source');
    const topics = (Array.isArray(fallbackTopics) ? fallbackTopics : [])
      .slice(0, 6)
      .map((t) => `<span class="topic-pill">${escapeHtml(t)}</span>`)
      .join('');
    const highlights = (Array.isArray(fallbackHighlights) ? fallbackHighlights : [])
      .slice(0, 5)
      .map((h) => `<li><span class="bullet-dot"></span><span>${escapeHtml(h)}</span></li>`)
      .join('');

    innerContentHtml = `
      <div class="fallback-readme">
        <div class="gh-tabbar">
          <div class="gh-tab active">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="#e6edf3"><path d="M0 1.75A.75.75 0 0 1 .75 1h4.253c1.227 0 2.317.59 3 1.501A3.743 3.743 0 0 1 11.006 1h4.245a.75.75 0 0 1 .75.75v10.5a.75.75 0 0 1-.75.75h-4.507a2.25 2.25 0 0 0-1.591.659l-.622.621a.75.75 0 0 1-1.06 0l-.622-.621a2.25 2.25 0 0 0-1.591-.659H.75a.75.75 0 0 1-.75-.75Z"></path></svg>
            <span>README</span>
          </div>
          <div class="gh-tab"><span>Open Source</span></div>
          <div class="gh-tab"><span>${lang}</span></div>
        </div>
        <div class="fallback-body">
          <div class="repo-crumb">${escapeHtml(owner)} / <strong>${escapeHtml(repo)}</strong></div>
          <h1 class="repo-hero-title">${title}</h1>
          <p class="repo-hero-desc">${desc}</p>
          <div class="meta-row">
            ${starsText ? `<span class="meta-chip star-chip">★ ${escapeHtml(starsText)} stars</span>` : ''}
            <span class="meta-chip lang-chip">${lang}</span>
            <span class="meta-chip url-chip">github.com/${safeRepo}</span>
          </div>
          ${topics ? `<div class="topics-wrap">${topics}</div>` : ''}
          ${
            highlights
              ? `<div class="highlights-box">
                  <div class="highlights-heading">KEY HIGHLIGHTS</div>
                  <ul class="highlights-list">${highlights}</ul>
                </div>`
              : ''
          }
          <div class="clone-box">
            <div class="clone-label">QUICK START</div>
            <code>git clone https://github.com/${safeRepo}.git</code>
          </div>
        </div>
      </div>
    `;
  }

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${CANVAS_WIDTH}px;
    height: ${CANVAS_HEIGHT}px;
    overflow: hidden;
    background-color: ${palette.base};
    background-image: ${palette.gradient};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .macos-window {
    width: ${WINDOW_WIDTH}px;
    height: ${WINDOW_HEIGHT}px;
    background: #0d1117;
    border-radius: 16px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow:
      0 34px 86px rgba(0, 0, 0, 0.74),
      0 12px 28px rgba(0, 0, 0, 0.5),
      inset 0 1px 0 rgba(255, 255, 255, 0.09);
  }
  .macos-titlebar {
    height: ${TITLEBAR_HEIGHT}px;
    min-height: ${TITLEBAR_HEIGHT}px;
    background: linear-gradient(180deg, #1b222c 0%, #161b22 100%);
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 18px;
    position: relative;
  }
  .traffic-lights {
    display: flex;
    align-items: center;
    gap: 8px;
    z-index: 2;
  }
  .dot {
    width: 12px;
    height: 12px;
    border-radius: 50%;
  }
  .dot-red { background: #ff5f56; box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.25); }
  .dot-yellow { background: #ffbd2e; box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.25); }
  .dot-green { background: #27c93f; box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.25); }
  .url-pill {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    background: rgba(13, 17, 23, 0.72);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 7px;
    padding: 4px 16px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 13px;
    color: #9ca3af;
    max-width: 560px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .titlebar-stars {
    z-index: 2;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12.5px;
    font-weight: 600;
    color: #e3b341;
    background: rgba(227, 179, 65, 0.12);
    border: 1px solid rgba(227, 179, 65, 0.25);
    padding: 3px 10px;
    border-radius: 999px;
  }
  .readme-viewport {
    position: relative;
    width: 100%;
    height: ${VIEWPORT_INNER_HEIGHT}px;
    background: #0d1117;
    overflow: hidden;
  }
  .readme-shot {
    width: 100%;
    height: auto;
    display: block;
  }
  .bottom-fade {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 76px;
    background: linear-gradient(to bottom, rgba(13, 17, 23, 0) 0%, rgba(13, 17, 23, 0.92) 85%, #0d1117 100%);
    pointer-events: none;
  }

  /* Fallback Styled GitHub Card */
  .fallback-readme {
    display: flex;
    flex-direction: column;
    height: ${VIEWPORT_INNER_HEIGHT}px;
    background: #0d1117;
    color: #e6edf3;
  }
  .gh-tabbar {
    display: flex;
    gap: 20px;
    padding: 14px 28px 0 28px;
    border-bottom: 1px solid #30363d;
    background: #0d1117;
  }
  .gh-tab {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-bottom: 12px;
    font-size: 14px;
    font-weight: 600;
    color: #8b949e;
    border-bottom: 2px solid transparent;
  }
  .gh-tab.active {
    color: #e6edf3;
    border-bottom-color: #f78166;
  }
  .fallback-body {
    padding: 52px 54px 46px 54px;
    display: flex;
    flex-direction: column;
    gap: 28px;
    flex: 1;
  }
  .repo-crumb {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 18px;
    color: #8b949e;
  }
  .repo-crumb strong { color: ${palette.accent}; }
  .repo-hero-title {
    font-size: 54px;
    font-weight: 700;
    letter-spacing: -0.025em;
    line-height: 1.1;
    color: #f0f6fc;
  }
  .repo-hero-desc {
    font-size: 22px;
    line-height: 1.5;
    color: #b1bac4;
  }
  .meta-row {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
  }
  .meta-chip {
    padding: 8px 16px;
    border-radius: 999px;
    font-size: 15px;
    font-weight: 600;
    background: #161b22;
    border: 1px solid #30363d;
    color: #e6edf3;
  }
  .star-chip { color: #e3b341; border-color: rgba(227, 179, 65, 0.35); background: rgba(227, 179, 65, 0.08); }
  .lang-chip { color: ${palette.accent}; border-color: rgba(56, 189, 248, 0.35); background: rgba(56, 189, 248, 0.08); }
  .url-chip { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #8b949e; }
  .topics-wrap {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }
  .topic-pill {
    padding: 6px 14px;
    border-radius: 999px;
    font-size: 14px;
    font-weight: 500;
    background: rgba(56, 139, 253, 0.14);
    color: #79c0ff;
    border: 1px solid rgba(56, 139, 253, 0.25);
  }
  .highlights-box {
    background: #161b22;
    border: 1px solid #30363d;
    border-radius: 14px;
    padding: 26px 30px;
  }
  .highlights-heading {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 0.12em;
    color: ${palette.accent};
    margin-bottom: 16px;
  }
  .highlights-list {
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .highlights-list li {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    font-size: 19px;
    line-height: 1.4;
    color: #d0d7de;
  }
  .bullet-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: ${palette.accent};
    margin-top: 9px;
    flex-shrink: 0;
  }
  .clone-box {
    margin-top: auto;
    background: #090d13;
    border: 1px solid #30363d;
    border-radius: 12px;
    padding: 18px 22px;
  }
  .clone-label {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    letter-spacing: 0.12em;
    color: #8b949e;
    margin-bottom: 8px;
  }
  .clone-box code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 17px;
    color: #7ee787;
  }
</style>
</head>
<body>
  <div class="macos-window">
    <div class="macos-titlebar">
      <div class="traffic-lights">
        <span class="dot dot-red"></span>
        <span class="dot dot-yellow"></span>
        <span class="dot dot-green"></span>
      </div>
      <div class="url-pill">github.com/${safeRepo}</div>
      ${starsText ? `<div class="titlebar-stars">★ ${escapeHtml(starsText)}</div>` : '<div></div>'}
    </div>
    ${innerContentHtml}
  </div>
</body>
</html>`;

  const context = await browser.newContext({
    viewport: { width: CANVAS_WIDTH, height: CANVAS_HEIGHT },
    deviceScaleFactor: 1,
    colorScheme: 'dark',
  });
  try {
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    const pngBuf = await page.screenshot({
      type: 'png',
      clip: { x: 0, y: 0, width: CANVAS_WIDTH, height: CANVAS_HEIGHT },
    });
    return pngBuf;
  } finally {
    await context.close();
  }
}

async function renderRepoScreenshot(payload) {
  const repoFullName = String(payload.repoFullName || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
  if (!REPO_RX.test(repoFullName)) {
    const err = new Error('Invalid repoFullName. Expected "owner/repo".');
    err.statusCode = 400;
    throw err;
  }

  const paletteKey = PALETTE_KEYS.includes(String(payload.palette || '').toLowerCase())
    ? String(payload.palette).toLowerCase()
    : PALETTE_KEYS[renderCount % PALETTE_KEYS.length];

  const forceFallback = Boolean(payload.forceFallback);

  return enqueue(async () => {
    const browser = await getBrowser();
    let mode = 'github-live';
    let fallbackReason = null;
    let readmePngBase64 = null;

    if (!forceFallback) {
      try {
        const cap = await captureGitHubReadme(browser, repoFullName);
        readmePngBase64 = cap.readmePngBase64;
      } catch (err) {
        mode = 'fallback';
        fallbackReason = err.message;
        console.warn(`[render-readme] Live capture failed for ${repoFullName}, using fallback: ${err.message}`);
      }
    } else {
      mode = 'fallback';
      fallbackReason = 'forceFallback requested';
    }

    const finalPng = await compositeMacOsCard(browser, {
      repoFullName,
      paletteKey,
      readmePngBase64,
      fallbackTitle: payload.fallbackTitle,
      fallbackDesc: payload.fallbackDesc,
      fallbackStars: payload.fallbackStars,
      fallbackLanguage: payload.fallbackLanguage,
      fallbackTopics: payload.fallbackTopics,
      fallbackHighlights: payload.fallbackHighlights,
    });

    renderCount++;
    await recycleBrowserIfNeeded();

    return { png: finalPng, mode, paletteKey, fallbackReason };
  });
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        const err = new Error('Request payload too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (_) {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && (urlPath === '/' || urlPath === '/health')) {
    let browserReady = false;
    try {
      const b = await getBrowser();
      browserReady = b.isConnected();
    } catch (_) {
      browserReady = false;
    }
    return sendJson(res, 200, {
      status: 'ok',
      service: 'github-shot-renderer',
      browserReady,
      canvas: `${CANVAS_WIDTH}x${CANVAS_HEIGHT}`,
      palettes: PALETTE_KEYS,
      renderCount,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    });
  }

  if (req.method === 'POST' && urlPath === '/render-readme') {
    if (RENDERER_SECRET) {
      const provided = req.headers['x-renderer-secret'] || '';
      if (!safeEqual(provided, RENDERER_SECRET)) {
        return sendJson(res, 401, { error: 'Unauthorized: invalid x-renderer-secret' });
      }
    }

    try {
      const payload = await readJsonBody(req);
      const result = await renderRepoScreenshot(payload);
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': result.png.length,
        'cache-control': 'no-store',
        'x-render-mode': result.mode,
        'x-palette': result.paletteKey,
        ...(result.fallbackReason ? { 'x-fallback-reason': result.fallbackReason.slice(0, 200) } : {}),
      });
      res.end(result.png);
    } catch (err) {
      const status = err.statusCode || 500;
      console.error(`[render-readme] Error (${status}):`, err.message);
      sendJson(res, status, { error: err.message });
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[github-shot-renderer] Listening on http://0.0.0.0:${PORT} (secret=${RENDERER_SECRET ? 'enabled' : 'disabled'})`);
  // Warm up Chromium asynchronously on startup so first render is fast
  getBrowser()
    .then(() => console.log('[github-shot-renderer] Chromium warmed up and ready'))
    .catch((err) => console.error('[github-shot-renderer] Chromium warm-up error:', err.message));
});

async function shutdown(signal) {
  console.log(`[github-shot-renderer] Received ${signal}, shutting down...`);
  server.close();
  if (browserPromise) {
    try {
      const b = await browserPromise;
      await b.close();
    } catch (_) {}
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
