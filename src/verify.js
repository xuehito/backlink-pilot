// verify.js — Batch-verify whether submitted sites have indexed the product
// Usage: node src/cli.js verify [--days 5]
// Scans submissions.yaml for successful submissions within the last N days,
// opens each site's search page and checks for the product name/URL.

import { parse } from 'yaml';
import { readFileSync } from 'fs';
import { withBrowser, delay } from './browser.js';
import { loadConfig } from './config.js';

const DAY_MS = 24 * 3600 * 1000;

// site → search URL template. {q} is replaced with the URL-encoded product URL.
// Falls back to the site root + "/?s={q}" for WordPress-style sites.
function searchUrlFor(site, productUrl) {
  const host = new URL(site.startsWith('http') ? site : `https://${site}`).host;
  const q = encodeURIComponent(productUrl);
  const qName = encodeURIComponent('JSON Path Finder');
  const patterns = [
    `https://${host}/?s=${qName}`,
    `https://${host}/search?q=${qName}`,
    `https://${host}/tools?search=${qName}`,
  ];
  return patterns;
}

export async function verify(opts = {}) {
  const config = await loadConfig();
  const product = config.product;
  const productUrl = product.url;
  const name = product.name;

  const days = parseInt(opts.days || '5', 10);
  const since = Date.now() - days * DAY_MS;

  const raw = readFileSync('submissions.yaml', 'utf-8');
  const tracker = parse(raw) || { submissions: [] };

  const targets = tracker.submissions
    .filter(s => s.status === 'submitted' && new Date(s.timestamp).getTime() >= since)
    .filter((s, i, arr) => arr.findIndex(x => x.site === s.site) === i); // dedupe by site

  if (!targets.length) {
    console.log(`No successful submissions found in the last ${days} days.`);
    return;
  }

  console.log(`\n🔍 Verifying ${targets.length} sites (submitted within ${days} days)...\n`);

  const results = [];
  await withBrowser({ ...config, _engine: 'bb' }, async ({ page }) => {
    for (const t of targets) {
      const display = t.site.length > 60 ? t.site.slice(0, 57) + '...' : t.site;
      const urls = searchUrlFor(t.site, productUrl);
      let found = false;
      let note = '';

      for (const url of urls) {
        try {
          await page.goto(url);
          await delay(2500);
          // Reliable check: does any link on the page point to the product?
          // (Search-result pages echo the query text, so body-text matching
          //  would be a false positive — link hrefs don't lie.)
          const links = await page.evalLinks().catch(() => []);
          const hrefs = (Array.isArray(links) ? links.join('\n') : String(links || '')).toLowerCase();
          const foundByUrl = hrefs.includes(productUrl.toLowerCase())
            || (t.site_url && hrefs.includes(new URL(t.site_url).host.toLowerCase()));

          // Fallback: body contains the full product URL (not just the name)
          const body = await page.textContent('body').catch(() => '');
          const bodyLower = body.toLowerCase();
          const foundByBody = bodyLower.includes(productUrl.toLowerCase());

          if (foundByUrl || foundByBody) {
            found = true;
            note = url;
            break;
          }
          // login/payment wall detection
          if (/sign.?in|log.?in|create.?account/.test(bodyLower) && !/submit|add.*tool/.test(bodyLower)) {
            note = 'requires login';
            break;
          }
        } catch (e) {
          note = e.message.slice(0, 60);
        }
      }

      results.push({ site: t.site, url: t.site_url, found, note });
      console.log(`  ${found ? '✅' : '❌'} ${display} ${found ? '— FOUND' : note ? `— ${note}` : '— not found'}`);
    }
  });

  const foundCount = results.filter(r => r.found).length;
  console.log(`\n📊 Summary: ${foundCount}/${results.length} sites have indexed the product.`);

  return results;
}
