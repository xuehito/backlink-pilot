// submit.js — Dispatch submissions to site-specific or generic adapters

import { readdirSync, readFileSync } from 'fs';
import { parse } from 'yaml';
import { utmUrl } from './config.js';
import { recordSubmission, hasSubmitted } from './tracker.js';

/**
 * Resolve the full submit-page URL for a site name (e.g. "uneed" → its
 * submit_url from targets.yaml). Returns null if not found.
 */
export function resolveSiteUrl(site) {
  if (site.startsWith('http')) return site;
  try {
    const data = parse(readFileSync('targets.yaml', 'utf-8'));
    for (const [cat, list] of Object.entries(data)) {
      if (!Array.isArray(list)) continue;
      for (const s of list) {
        if (s.name && s.name.toLowerCase() === site.toLowerCase()) {
          return s.submit_url;
        }
      }
    }
  } catch {}
  return null;
}

// Dynamic import of site adapters
async function loadAdapter(site) {
  // URL as site → use generic bb-browser adapter
  if (site.startsWith('http')) {
    const generic = await import('./sites/generic.js');
    return { ...generic.default, _targetUrl: site };
  }

  try {
    const mod = await import(`./sites/${site}.js`);
    return mod.default || mod;
  } catch (e) {
    return null;
  }
}

export async function submit(site, opts) {
  const { config } = opts;

  const adapter = await loadAdapter(site);
  if (!adapter) {
    console.error(`❌ No adapter for "${site}".`);
    console.log('\nAvailable sites:');
    const files = readdirSync(new URL('./sites/', import.meta.url));
    for (const f of files) {
      if (f.endsWith('.js')) console.log(`  - ${f.replace('.js', '')}`);
    }
    console.log('\nOr pass a URL directly for generic submission:');
    console.log('  node src/cli.js submit https://example.com/submit --engine bb');
    process.exit(1);
  }

  // Adapter-level engine override
  if (adapter.engine) config._engine = adapter.engine;

  // Pass target URL for generic adapter
  if (adapter._targetUrl) config._targetUrl = adapter._targetUrl;

  const product = {
    ...config.product,
    utm_url: utmUrl(config, site),
  };

  console.log(`\n🚀 Submitting "${product.name}" to ${site}`);
  if (opts.dryRun) {
    console.log('  [DRY RUN] Would submit:', JSON.stringify(product, null, 2));
    return;
  }

  // Dedupe — never submit the same product to the same site twice
  if (!opts.force && hasSubmitted(site)) {
    console.log(`⏭️  Already submitted to ${site} — skipping (use --force to override).`);
    recordSubmission(site, 'skipped', { reason: 'already submitted' });
    return;
  }

  // Pre-flight HTTP check — catch dead sites before launching browser
  const checkUrl = adapter._targetUrl || adapter.url;
  if (checkUrl) {
    try {
      const res = await fetch(checkUrl, {
        method: 'HEAD',
        redirect: 'follow',
        signal: AbortSignal.timeout(10000),
      }).catch(() => null);
      if (res) {
        if (res.status === 404) {
          console.error(`❌ ${checkUrl} returned 404 — submit page no longer exists.`);
          console.log('   Try visiting the site root to find the new submit URL.');
          recordSubmission(site, 'failed', { error: '404 — submit page gone' });
          return;
        }
        if (res.status >= 500) {
          console.error(`❌ ${checkUrl} returned ${res.status} — site appears down.`);
          recordSubmission(site, 'failed', { error: `HTTP ${res.status}` });
          return;
        }
      }
    } catch {}
  }

  try {
    const result = await adapter.submit(product, config);
    const siteUrl = resolveSiteUrl(site) || adapter._targetUrl || adapter.url || site;
    recordSubmission(site, 'submitted', {
      url: result?.url,
      site_url: siteUrl,
      confirmation: result?.confirmation,
    });
    console.log(`✅ Submitted to ${site}!`);
    console.log(`  🔗 提交页: ${siteUrl}`);
    if (result?.url && result.url !== siteUrl) {
      console.log(`  🔗 提交后跳转: ${result.url}`);
    }
    if (result?.confirmation) console.log(`  📋 Confirmation: ${result.confirmation}`);
    console.log('  👉 打开上面的提交页即可验证（表单是否已填/是否进审核队列）');
  } catch (e) {
    const siteUrl = resolveSiteUrl(site) || adapter._targetUrl || adapter.url || site;
    recordSubmission(site, 'failed', { error: e.message, site_url: siteUrl });
    console.error(`❌ Failed: ${e.message}`);
    console.error(`  🔗 提交页: ${siteUrl}`);
  }
}
