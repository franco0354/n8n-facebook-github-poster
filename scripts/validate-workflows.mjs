#!/usr/bin/env node
/**
 * Automated validation, n8n v3 restricted-sandbox Code-node unit test suite,
 * and live GitHub Trending / HN Algolia / GitHub API / Playwright Renderer smoke checks.
 *
 * Usage:
 *   node scripts/validate-workflows.mjs                  # Runs all offline + live checks
 *   node scripts/validate-workflows.mjs --offline        # Runs structural + unit tests only
 *   FB_README_RENDERER_URL=https://... node scripts/validate-workflows.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const OFFLINE_ONLY = process.argv.includes('--offline');

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}\n         ${err.message}`);
  }
}

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
}

function getNode(workflow, nodeName) {
  const node = workflow.nodes.find((n) => n.name === nodeName);
  assert.ok(node, `Missing expected node "${nodeName}" in workflow "${workflow.name}"`);
  return node;
}

async function runCodeNode(workflow, nodeName, ctx = {}) {
  const node = getNode(workflow, nodeName);
  assert.equal(node.type, 'n8n-nodes-base.code', `Node "${nodeName}" is not a Code node`);

  const inputItems = ctx.inputItems ?? [{ json: {} }];
  const nodeOutputs = ctx.nodeOutputs ?? {};
  const staticData = ctx.staticData ?? {};
  const env = ctx.env ?? {};
  const helpers = ctx.helpers ?? {
    getBinaryDataBuffer: async (itemIndex, propName) => {
      const bin = inputItems[itemIndex]?.binary?.[propName];
      if (!bin || !bin.data) throw new Error('Binary data not found');
      return Buffer.isBuffer(bin.data) ? bin.data : Buffer.from(bin.data, 'base64');
    },
  };

  const $input = {
    all: () => inputItems,
    first: () => inputItems[0],
  };

  const $ = (refName) => ({
    all: () => nodeOutputs[refName] ?? [],
    first: () => (nodeOutputs[refName] ?? [])[0],
  });

  const $getWorkflowStaticData = (_scope) => staticData;

  const fn = new AsyncFunction(
    '$input',
    '$',
    '$getWorkflowStaticData',
    '$env',
    'Buffer',
    'URL',
    node.parameters.jsCode
  );

  // Pass URL=undefined to simulate n8n v3's restricted JS Task Runner sandbox
  return await fn.call({ helpers }, $input, $, $getWorkflowStaticData, env, Buffer, undefined);
}

const mainWorkflow = readJson('workflows/facebook-github-auto-poster.json');
const alertWorkflow = readJson('workflows/facebook-error-and-token-alerts.json');

console.log('\n=== 1. Workflow Structural & Graph Integrity ===');

for (const [label, wf] of [
  ['Main Facebook GitHub Poster Workflow', mainWorkflow],
  ['Facebook Error & Token Health Workflow', alertWorkflow],
]) {
  await test(`${label}: unique IDs, names, positions, and Asia/Manila timezone`, () => {
    assert.ok(Array.isArray(wf.nodes) && wf.nodes.length > 0);
    const ids = new Set();
    const names = new Set();
    for (const node of wf.nodes) {
      assert.ok(node.id && !ids.has(node.id), `Duplicate or missing id: ${node.id}`);
      assert.ok(node.name && !names.has(node.name), `Duplicate or missing name: ${node.name}`);
      ids.add(node.id);
      names.add(node.name);
      assert.ok(typeof node.type === 'string' && node.type.startsWith('n8n-nodes-base.'));
      assert.ok(typeof node.typeVersion === 'number' && node.typeVersion >= 1);
      assert.ok(Array.isArray(node.position) && node.position.length === 2);
    }
    assert.equal(wf.settings?.timezone, 'Asia/Manila');
  });

  await test(`${label}: connection graph has no dangling edges or orphan worker nodes`, () => {
    const nodeMap = new Map(wf.nodes.map((n) => [n.name, n]));
    const incomingCount = new Map(wf.nodes.map((n) => [n.name, 0]));

    for (const [sourceName, connObj] of Object.entries(wf.connections || {})) {
      assert.ok(nodeMap.has(sourceName), `Connection source "${sourceName}" does not exist`);
      for (const branch of connObj.main || []) {
        for (const edge of branch) {
          assert.ok(nodeMap.has(edge.node), `Connection target "${edge.node}" from "${sourceName}" does not exist`);
          incomingCount.set(edge.node, (incomingCount.get(edge.node) || 0) + 1);
        }
      }
    }

    const triggerTypes = new Set([
      'n8n-nodes-base.scheduleTrigger',
      'n8n-nodes-base.manualTrigger',
      'n8n-nodes-base.errorTrigger',
      'n8n-nodes-base.stickyNote',
    ]);

    for (const node of wf.nodes) {
      if (!triggerTypes.has(node.type)) {
        assert.ok(
          (incomingCount.get(node.name) || 0) >= 1,
          `Orphaned node "${node.name}" has zero incoming connections`
        );
      }
    }
  });

  await test(`${label}: all embedded Code nodes compile cleanly without syntax errors`, () => {
    const codeNodes = wf.nodes.filter((n) => n.type === 'n8n-nodes-base.code');
    assert.ok(codeNodes.length > 0);
    for (const node of codeNodes) {
      assert.doesNotThrow(
        () => new AsyncFunction('$input', '$', '$getWorkflowStaticData', '$env', node.parameters.jsCode),
        `Syntax error in Code node "${node.name}"`
      );
    }
  });
}

await test('Main Workflow: uses isolated FB_* env vars and never depends on LinkedIn DRY_RUN', () => {
  const cfgCode = getNode(mainWorkflow, 'Load Workflow Config').parameters.jsCode;
  assert.ok(cfgCode.includes("getEnv('FB_DRY_RUN'"), 'Must read FB_DRY_RUN instead of LinkedIn DRY_RUN');
  assert.ok(!cfgCode.includes("getEnv('DRY_RUN'"), 'Must NOT read LinkedIn DRY_RUN');
  assert.ok(cfgCode.includes('FB_README_RENDERER_URL'), 'Must read FB_README_RENDERER_URL');
});

console.log('\n=== 2. Embedded Code-Node Unit Tests (Main Workflow) ===');

await test('Compute Random Delay: stays within [1, 90] mins across 500 samples', async () => {
  let minSeen = Infinity;
  let maxSeen = -Infinity;
  for (let i = 0; i < 500; i++) {
    const [out] = await runCodeNode(mainWorkflow, 'Compute Random Delay');
    const d = out.json.delayMinutes;
    assert.ok(Number.isInteger(d) && d >= 1 && d <= 90, `Out-of-range delayMinutes=${d}`);
    if (d < minSeen) minSeen = d;
    if (d > maxSeen) maxSeen = d;
  }
  assert.ok(minSeen <= 10 && maxSeen >= 80, `Poor spread: min=${minSeen}, max=${maxSeen}`);
});

await test('Load Workflow Config: defaults to FB_DRY_RUN=true, formats brand hashtag, builds discovery URLs', async () => {
  const [def] = await runCodeNode(mainWorkflow, 'Load Workflow Config', {
    inputItems: [{ json: { triggerSource: 'manual' } }],
  });
  assert.equal(def.json.config.dryRun, true);
  assert.equal(def.json.config.fbBrandHashtag, '#DevFinds');
  assert.ok(def.json.trendingUrl.includes('github.com/trending?since=daily'));
  assert.ok(def.json.hnUrl.includes('hn.algolia.com'));
  assert.ok(def.json.trendingWeeklyUrl.includes('github.com/trending?since=weekly'));

  const [custom] = await runCodeNode(mainWorkflow, 'Load Workflow Config', {
    env: { FB_DRY_RUN: 'false', FB_BRAND_HASHTAG: 'Pinoyfreecoder', FB_PALETTE_OVERRIDE: 'teal' },
  });
  assert.equal(custom.json.config.dryRun, false);
  assert.equal(custom.json.config.fbBrandHashtag, '#Pinoyfreecoder');
  assert.equal(custom.json.config.nextPalette, 'teal');

  const [noTag] = await runCodeNode(mainWorkflow, 'Load Workflow Config', {
    env: { FB_BRAND_HASHTAG: 'none' },
  });
  assert.equal(noTag.json.config.fbBrandHashtag, '');
});

await test('Parse, Deduplicate & Rank Repos: parses Trending HTML + HN + Rising API, blocks noise & already-posted', async () => {
  const sampleTrendingHtml = `
    <article class="Box-row">
      <h2 class="h3 lh-condensed"><a href="/BerriAI/litellm">BerriAI / litellm</a></h2>
      <p class="col-9 color-fg-muted my-1 pr-4">Python SDK, Proxy Server (AI Gateway) to call 100+ LLM APIs in OpenAI format.</p>
      <span itemprop="programmingLanguage">Python</span>
      <a href="/BerriAI/litellm/stargazers">24,500</a>
      <span>482 stars today</span>
    </article>
    <article class="Box-row">
      <h2 class="h3 lh-condensed"><a href="/sindresorhus/awesome-nodejs">sindresorhus / awesome-nodejs</a></h2>
      <p>Delightful Node.js packages and resources</p>
      <span>300 stars today</span>
    </article>
    <article class="Box-row">
      <h2 class="h3 lh-condensed"><a href="/posted/already-done">posted / already-done</a></h2>
      <p>Should be blocked by static data deduplication</p>
      <span>900 stars today</span>
    </article>
  `;

  const sampleHn = {
    hits: [
      { title: 'Show HN: LiteLLM – Unified AI Gateway', url: 'https://github.com/BerriAI/litellm', points: 320 },
      { title: 'Kimi K3 in C: 2.78T model on one CPU with 8GB RAM', url: 'https://github.com/example/kimi-k3-in-c/', points: 610 },
      { title: 'GitHub issue link should be ignored', url: 'https://github.com/org/repo/issues/123', points: 400 },
    ],
  };

  const sampleWeeklyHtml = `
    <article class="Box-row">
      <h2 class="h3 lh-condensed"><a href="/blood-lang/blood">blood-lang / blood</a></h2>
      <p>Experimental memory-safe systems language compiling to native and WebAssembly</p>
      <span itemprop="programmingLanguage">Rust</span>
      <a href="/blood-lang/blood/stargazers">1,850</a>
      <span>1,420 stars this week</span>
    </article>
    <article class="Box-row">
      <h2 class="h3 lh-condensed"><a href="/0x0funky/agent-sprite-forge">0x0funky / agent-sprite-forge</a></h2>
      <p>Agent Skills for turning prompts into 2D GIFs & sprite sheets</p>
      <span itemprop="programmingLanguage">TypeScript</span>
      <a href="/0x0funky/agent-sprite-forge/stargazers">3,200</a>
      <span>900 stars this week</span>
    </article>
  `;

  // Simulate live Facebook Page history blocking 0x0funky/agent-sprite-forge even when staticData is empty!
  const sampleFbHistory = {
    data: [
      {
        id: '107454894324141_999',
        message: 'What if your natural language request could turn into 2D games?\n\nMeet Agent Sprite Forge, an open-source tool...',
        comments: {
          data: [
            { message: 'GitHub Repository: https://github.com/0x0funky/agent-sprite-forge\n\nWhat game will you build?' },
          ],
        },
      },
    ],
  };

  const [out] = await runCodeNode(mainWorkflow, 'Parse, Deduplicate & Rank Repos', {
    inputItems: [
      { json: { trendingHtml: sampleTrendingHtml } },
      { json: sampleHn },
      { json: { trendingWeeklyHtml: sampleWeeklyHtml } },
      { json: sampleFbHistory },
    ],
    nodeOutputs: { 'Load Workflow Config': [{ json: { config: { maxCandidates: 8 } } }] },
    staticData: { postedRepos: [{ repoFullName: 'posted/already-done' }] },
  });

  assert.equal(out.json.hasCandidates, true);
  assert.equal(out.json.candidateCount, 3);
  assert.equal(out.json.debugStats.fbHistoryReposFound, 1);
  assert.ok(!out.json.candidates.some((c) => c.repoFullName.includes('agent-sprite-forge')), 'Repos found in live FB Page posts/comments must be blocked even if staticData resets');
  // BerriAI/litellm appears in BOTH Trending & HN so it should get the multi-source boost and rank #1
  assert.equal(out.json.candidates[0].repoFullName, 'BerriAI/litellm');
  assert.deepEqual(out.json.candidates[0].sources.sort(), ['github_trending', 'hacker_news']);
  assert.ok(!out.json.candidates.some((c) => c.repoFullName.includes('awesome-nodejs')), 'Awesome lists must be filtered out');
  assert.ok(!out.json.candidates.some((c) => c.repoFullName.includes('already-done')), 'Previously posted repos must be skipped');
});

await test('Parse & Validate FB Post: strips Markdown & stray URLs, enforces CTA & brand tag, formats firstCommentText', async () => {
  const sampleGeminiResp = {
    candidates: [
      {
        content: {
          parts: [
            {
              text: JSON.stringify({
                projectDisplayName: 'LiteLLM',
                postText: [
                  'What if you could switch between **100+ AI models** without rewriting your entire integration?',
                  '',
                  'Meet LiteLLM, an open-source AI Gateway that gives developers one unified interface to connect with more than 100 LLM providers.',
                  'Check https://github.com/BerriAI/litellm for details.',
                  '',
                  "Here's what makes it interesting:",
                  '- 100+ AI Providers: Connect OpenAI, Anthropic, Gemini, Bedrock, and Vertex AI through `one API`.',
                  '- OpenAI-Compatible API: Switch models with minimal code changes.',
                  '- Cost Tracking: Monitor token spend per project or user.',
                  '- Load Balancing: Route across deployments with automatic fallbacks.',
                  '- MCP Gateway: Expose MCP tools consistently across LLMs.',
                  '',
                  'Why does this matter?',
                  'Teams rarely stick to one model provider forever. LiteLLM gives you one control plane instead of vendor lock-in.',
                  'One important caveat: running the proxy gateway adds an extra service to host and monitor in production.',
                  '',
                  '#OpenSource #ArtificialIntelligence #LLM #Python #DeveloperTools',
                ].join('\n'),
                commentQuestion: 'Which LLM providers are you running in production right now?',
                fallbackHighlights: ['Unified API for 100+ LLM providers', 'Built-in cost tracking & load balancing'],
              }),
            },
          ],
        },
      },
    ],
  };

  const [out] = await runCodeNode(mainWorkflow, 'Parse & Validate FB Post', {
    inputItems: [{ json: sampleGeminiResp }],
    nodeOutputs: {
      'Build Gemini Post Request': [
        {
          json: {
            repoMeta: {
              repoFullName: 'BerriAI/litellm',
              repoName: 'litellm',
              repoUrl: 'https://github.com/BerriAI/litellm',
              homepage: 'https://docs.litellm.ai',
              description: 'AI Gateway for 100+ LLM providers',
              language: 'Python',
              stars: 24500,
              topics: ['llm', 'ai-gateway'],
              hasReadme: true,
            },
            selectionReason: 'Massive developer utility.',
            config: { fbBrandHashtag: '#DevFinds', nextPalette: 'ocean', dryRun: true },
            debugStats: {},
          },
        },
      ],
    },
  });

  assert.ok(!out.json.postText.includes('**'), 'Markdown bold must be stripped');
  assert.ok(!out.json.postText.includes('`'), 'Markdown backticks must be stripped');
  assert.ok(!/https?:\/\//i.test(out.json.postText), 'Stray URLs must be stripped from main Facebook caption');
  assert.ok(/GitHub link is in the comments\./i.test(out.json.postText), 'Must guarantee link-in-comments CTA');
  assert.ok(out.json.postText.includes('#DevFinds'), 'Must append configured brand hashtag');
  assert.ok(out.json.firstCommentText.includes('https://github.com/BerriAI/litellm'), 'First comment must contain canonical GitHub URL');
  assert.ok(out.json.firstCommentText.includes('https://docs.litellm.ai'), 'First comment must include official docs homepage');
  assert.equal(out.json.renderPayload.repoFullName, 'BerriAI/litellm');
});

await test('Validate Image Binary & Build DRY_RUN Discord Preview: preserves binary attachment & embed image ref', async () => {
  const pngBuf = Buffer.alloc(42 * 1024, 0x00);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBuf, 0);
  const validHook = 'https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz_123456';

  const postStub = {
    projectDisplayName: 'LiteLLM',
    postText: 'Sample validated Facebook caption.',
    firstCommentText: 'GitHub Repository: https://github.com/BerriAI/litellm',
    renderPayload: { palette: 'ocean' },
    repoMeta: { repoFullName: 'BerriAI/litellm', repoUrl: 'https://github.com/BerriAI/litellm', stars: 24500, language: 'Python' },
    qualityAudit: { wordCount: 250, charCount: 1500, hasReadmeContext: true, clicheWarnings: [] },
    config: { discordWebhookUrl: validHook },
  };

  const [imgOut] = await runCodeNode(mainWorkflow, 'Validate Image Binary', {
    inputItems: [{ json: {}, binary: { data: { mimeType: 'image/png', data: pngBuf.toString('base64') } } }],
    nodeOutputs: { 'Parse & Validate FB Post': [{ json: postStub }] },
  });
  assert.equal(imgOut.json.hasValidImage, true);
  assert.equal(imgOut.binary.data.fileName, 'github-readme.png');

  const [dryOut] = await runCodeNode(mainWorkflow, 'Build DRY_RUN Discord Preview', {
    inputItems: [imgOut],
  });
  assert.equal(dryOut.json.hasDiscordWebhook, true);
  assert.equal(dryOut.json.hasAttachableImage, true);
  assert.equal(dryOut.json.discordPayload.embeds[0].image.url, 'attachment://github-readme.png');
  assert.ok(dryOut.binary?.data, 'DRY_RUN Discord preview must forward binary.data for multipart upload');
});

await test('Extract Facebook Post ID & Save Posted Repo to Static Data: tracks comment status & caps history at 300', async () => {
  const postStub = {
    projectDisplayName: 'LiteLLM',
    postText: 'Caption text',
    firstCommentText: 'GitHub Repository: https://github.com/BerriAI/litellm',
    repoMeta: { repoFullName: 'BerriAI/litellm', repoUrl: 'https://github.com/BerriAI/litellm', stars: 24500, language: 'Python' },
    qualityAudit: { wordCount: 240, charCount: 1400 },
    config: { historyLimit: 300, discordWebhookUrl: '' },
  };

  const [ext] = await runCodeNode(mainWorkflow, 'Extract Facebook Post ID', {
    inputItems: [{ json: { id: '555111', post_id: '999000_555111' } }],
    nodeOutputs: {
      'Parse & Validate FB Post': [{ json: postStub }],
      'Validate Image Binary': [{ json: { hasValidImage: true, imageMeta: { sizeKB: 410.2, palette: 'ocean' } } }],
    },
  });
  assert.equal(ext.json.fbPostId, '999000_555111');
  assert.equal(ext.json.fbPhotoId, '555111');

  const staticData = {
    postedRepos: Array.from({ length: 300 }, (_, i) => ({ repoFullName: `old/repo-${i}` })),
  };
  const [saved] = await runCodeNode(mainWorkflow, 'Save Posted Repo to Static Data', {
    inputItems: [{ json: { id: '999000_777888' } }],
    nodeOutputs: { 'Extract Facebook Post ID': [ext] },
    staticData,
  });
  assert.equal(saved.json.status, 'published');
  assert.equal(saved.json.commentSucceeded, true);
  assert.equal(saved.json.fbCommentId, '999000_777888');
  assert.equal(saved.json.historyCount, 300);
  assert.equal(staticData.postedRepos.at(-1).repoFullName, 'BerriAI/litellm');
});

console.log('\n=== 3. Embedded Code-Node Unit Tests (Error & Token Health Workflow) ===');

await test('Classify & Format FB Error: detects Meta OAuth #190, GitHub API, Gemini, and Renderer errors', async () => {
  const validHook = 'https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz_123456';

  const [fbErr] = await runCodeNode(alertWorkflow, 'Classify & Format FB Error', {
    inputItems: [{ json: { execution: { id: '101', lastNodeExecuted: 'Publish FB Photo Post', error: { message: 'OAuthException (#190) Error validating access token' } } } }],
    env: { FB_DISCORD_WEBHOOK_URL: validHook },
  });
  assert.equal(fbErr.json.category, 'FACEBOOK_AUTH_OR_PERMISSION_ERROR');
  assert.equal(fbErr.json.hasDiscordWebhook, true);

  const [renErr] = await runCodeNode(alertWorkflow, 'Classify & Format FB Error', {
    inputItems: [{ json: { execution: { id: '102', lastNodeExecuted: 'Render macOS README PNG', error: { message: '502 Bad Gateway' } } } }],
    env: { FB_DISCORD_WEBHOOK_URL: validHook },
  });
  assert.equal(renErr.json.category, 'README_RENDERER_ERROR');

  const [healthy] = await runCodeNode(alertWorkflow, 'Evaluate Token Health', {
    inputItems: [{ json: { id: '100012345', name: 'My Tech Page' } }],
    env: { FB_DISCORD_WEBHOOK_URL: validHook },
  });
  assert.equal(healthy.json.shouldAlert, false);

  const [expired] = await runCodeNode(alertWorkflow, 'Evaluate Token Health', {
    inputItems: [{ json: { error: { message: 'Session has expired', code: 190 } } }],
    env: { FB_DISCORD_WEBHOOK_URL: validHook },
  });
  assert.equal(expired.json.shouldAlert, true);
});

if (!OFFLINE_ONLY) {
  console.log('\n=== 4. Live Discovery & Renderer Smoke Tests ===');

  const [cfg] = await runCodeNode(mainWorkflow, 'Load Workflow Config');

  await test('Live GitHub Trending Daily HTML fetches and parses >= 5 repos', async () => {
    const res = await fetch(cfg.json.trendingUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; n8n-facebook-github-poster/1.0)' },
    });
    assert.equal(res.status, 200, `Expected 200, got ${res.status}`);
    const html = await res.text();
    const [parsed] = await runCodeNode(mainWorkflow, 'Parse, Deduplicate & Rank Repos', {
      inputItems: [{ json: { trendingHtml: html } }],
      nodeOutputs: { 'Load Workflow Config': [cfg] },
      staticData: { postedRepos: [] },
    });
    assert.ok(parsed.json.debugStats.trendingParsed >= 5, `Parsed only ${parsed.json.debugStats.trendingParsed} trending repos`);
    console.log(`         (Parsed ${parsed.json.debugStats.trendingParsed} trending repos; top: ${parsed.json.candidates[0]?.repoFullName})`);
  });

  await test('Live Hacker News Algolia GitHub stories API returns valid hits', async () => {
    const res = await fetch(cfg.json.hnUrl, { headers: { 'User-Agent': 'n8n-facebook-github-poster/1.0' } });
    assert.equal(res.status, 200, `Expected 200, got ${res.status}`);
    const body = await res.json();
    assert.ok(Array.isArray(body.hits));
    console.log(`         (Fetched ${body.hits.length} recent HN GitHub stories)`);
  });

  await test('Live GitHub Trending Weekly HTML fetches and parses >= 5 repos', async () => {
    const res = await fetch(cfg.json.trendingWeeklyUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; n8n-facebook-github-poster/1.0)' },
    });
    assert.equal(res.status, 200, `Expected 200, got ${res.status}`);
    const html = await res.text();
    const [parsed] = await runCodeNode(mainWorkflow, 'Parse, Deduplicate & Rank Repos', {
      inputItems: [{ json: { trendingWeeklyHtml: html } }],
      nodeOutputs: { 'Load Workflow Config': [cfg] },
      staticData: { postedRepos: [] },
    });
    assert.ok(parsed.json.debugStats.weeklyParsed >= 5, `Parsed only ${parsed.json.debugStats.weeklyParsed} weekly repos`);
    console.log(`         (Parsed ${parsed.json.debugStats.weeklyParsed} weekly trending repos; top: ${parsed.json.candidates[0]?.repoFullName})`);
  });

  await test('Live GitHub Raw README CDN fetches README without REST API quota', async () => {
    const res = await fetch('https://raw.githubusercontent.com/BerriAI/litellm/HEAD/README.md', {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; n8n-facebook-github-poster/1.0)' },
    });
    assert.equal(res.status, 200, `Expected 200, got ${res.status}`);
    const text = await res.text();
    assert.ok(text.length > 500, 'Expected substantial README markdown');
    console.log(`         (Fetched ${text.length} chars from raw.githubusercontent.com)`);
  });

  const rendererUrl = String(process.env.FB_README_RENDERER_URL || cfg.json.config.readmeRendererUrl || '').trim();
  if (rendererUrl && !rendererUrl.includes('REPLACE_WITH_')) {
    await test(`Live Railway Playwright Renderer /health (${rendererUrl}) returns 200 OK`, async () => {
      const res = await fetch(`${rendererUrl}/health`);
      assert.equal(res.status, 200, `Expected 200, got ${res.status}`);
      const body = await res.json();
      assert.equal(body.status, 'ok');
      assert.equal(body.browserReady, true);
      console.log(`         (Canvas: ${body.canvas}, Palettes: ${body.palettes.join(', ')})`);
    });
  }
}

console.log(`\n========================================`);
console.log(`Validation Summary: ${passed} passed, ${failed} failed`);
console.log(`========================================\n`);

if (failed > 0) process.exit(1);
