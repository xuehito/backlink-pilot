// generic.js — Universal directory submission adapter using bb-browser
// Works with any directory site by auto-detecting form fields via snapshot

import { withBrowser, delay } from '../browser.js';

// Field detection patterns (reused from batch-submit.js proven selectors)
const FIELD_PATTERNS = {
  name: /name|title|product|app.?name|tool.?name/i,
  url: /url|website|link|homepage|site/i,
  email: /email|mail|e-mail/i,
  description: /desc|description|about|summary|detail|intro/i,
};

const SUBMIT_PATTERNS = /submit|send|add|post|create|list|suggest|save/i;

// Cookie banner buttons — click these before scanning the form
const COOKIE_PATTERNS = /accept|reject|agree|allow|got it|i agree|cookie/i;
const COOKIE_SKIP = /customize|settings|more options/i;

/**
 * Find a cookie banner dismiss button in snap output.
 * Returns a ref like "@19" or null.
 */
function findCookieButton(snapshot) {
  for (const line of snapshot.split('\n')) {
    let m = line.match(/^(\w+)\s+\[ref=(\d+)\]\s*(.*)$/);
    let role, ref, label;
    if (m) {
      [, role, ref, label] = m;
      ref = '@' + ref;
    } else {
      m = line.match(/^.*?(@\d+)\s+\[(\w+)\]\s*(.*)$/);
      if (!m) continue;
      [, ref, role, label] = m;
    }
    if (role !== 'button' && role !== 'link') continue;
    if (!COOKIE_PATTERNS.test(label)) continue;
    if (COOKIE_SKIP.test(label)) continue;
    // Prefer "Accept/Agree/Allow" over "Reject"
    if (/reject/i.test(label) && /accept|agree|allow/i.test(snapshot)) continue;
    return ref;
  }
  return null;
}

/**
 * Parse bb-browser snap output to find interactive elements.
 *
 * Supported formats:
 *   New (bb-browser >= 0.13): "textbox [ref=9] \"Name\"" / "button [ref=20] \"Submit\""
 *   Legacy:                   "@3 [textbox] Name"
 *
 * Field assignment is priority-based so "Tool Name" wins over a generic
 * "Name" field, and label context (a preceding `label` element) is merged
 * into the field's label for matching.
 */
function parseSnapshot(snapshot) {
  const fields = { name: null, url: null, email: null, description: null, submit: null };
  const inputs = []; // { ref, label, ctx }
  let lastLabel = '';

  for (const line of snapshot.split('\n')) {
    // New format: role [ref=N] "label"
    let m = line.match(/^(\w+)\s+\[ref=(\d+)\]\s*(.*)$/);
    let role, ref, label;
    if (m) {
      [, role, ref, label] = m;
      ref = '@' + ref;
    } else {
      // Legacy format: @N [role] label
      m = line.match(/^.*?(@\d+)\s+\[(\w+)\]\s*(.*)$/);
      if (!m) continue;
      [, ref, role, label] = m;
    }
    const labelLower = label.toLowerCase();

    if (role === 'label') {
      lastLabel = labelLower;
      continue;
    }

    if (role === 'textbox' || role === 'combobox') {
      inputs.push({ ref, label: labelLower, ctx: lastLabel });
      lastLabel = '';
      continue;
    }

    if ((role === 'button' || role === 'link') && SUBMIT_PATTERNS.test(labelLower)) {
      if (!fields.submit) fields.submit = ref;
    }
  }

  const matchField = (re) => inputs.find(i => re.test(`${i.ctx} ${i.label}`));

  // Product name: prefer explicit tool/product name fields over a generic "Name"
  fields.name = (matchField(/tool.?name|product.?name|app.?name|software.?name/)
    || matchField(/name|title/))?.ref || null;

  // URL: prefer tool/product url, else any url/website/site/link field
  fields.url = (matchField(/tool.?url|product.?url|website.?url/)
    || matchField(FIELD_PATTERNS.url))?.ref || null;

  fields.email = matchField(FIELD_PATTERNS.email)?.ref || null;

  // Description: prefer tool description, else description/about/summary
  fields.description = (matchField(/tool.?desc/)
    || matchField(FIELD_PATTERNS.description))?.ref || null;

  return fields;
}

export default {
  name: 'generic',
  url: null,
  auth: 'none',
  captcha: 'none',
  engine: 'bb', // forces bb-browser

  async submit(product, config) {
    const targetUrl = config._genericUrl || config._targetUrl;
    if (!targetUrl) throw new Error('No target URL provided for generic submission');

    return withBrowser({ ...config, _engine: 'bb' }, async ({ page }) => {
      // 1. Navigate to submission page
      console.log(`  📄 Opening ${targetUrl}`);
      await page.goto(targetUrl);
      await delay(2000);

      // 1.5. Validate page — check for dead/login/paid pages
      const pageUrl = typeof page.url === 'function' ? page.url() : '';
      const pageTitle = await page.textContent('title').catch(() => '');
      const bodyText = await page.textContent('body').catch(() => '');
      const bodySnippet = bodyText.substring(0, 500).toLowerCase();

      if (/404|not found|page not found/.test(bodySnippet) || /404/.test(pageTitle)) {
        throw new Error(`Page returned 404 — submit URL may have changed. Check the site root.`);
      }
      if (/500|server error|internal error/.test(bodySnippet)) {
        throw new Error(`Page returned 500 Server Error — site may be down.`);
      }
      if (/login|sign.?in|log.?in|create.?account/.test(pageUrl.toLowerCase()) ||
          (/login|sign.?in/.test(bodySnippet) && !/submit|add.*tool|description/.test(bodySnippet))) {
        throw new Error(`Page redirected to login — this site now requires an account.`);
      }
      if (/stripe\.com|checkout|payment|pricing|buy now|\$\d+/.test(bodySnippet) &&
          !/free/.test(bodySnippet)) {
        throw new Error(`Page appears to be a payment page — this site may no longer be free.`);
      }

      // 2. Take interactive snapshot (dismiss cookie banners first)
      console.log('  🔍 Scanning form fields...');
      // Scroll page to bottom first so below-fold form fields are visible to snap
      await page.evalScrollToBottom();
      await delay(800);
      let snapshot = await page.snapshot();
      for (let i = 0; i < 2; i++) {
        const cookieBtn = findCookieButton(snapshot);
        if (!cookieBtn) break;
        console.log(`  🍪 Dismissing cookie banner (${cookieBtn})`);
        await page.click(cookieBtn);
        await delay(1500);
        snapshot = await page.snapshot();
      }
      const fields = parseSnapshot(snapshot);

      // CSS fallback: snap accessibility tree misses React/SPA forms —
      // scan visible inputs directly and map them by name/id/placeholder
      if (!fields.name && !fields.url && !fields.description && !fields.email) {
        console.log('  🔄 Snap missed fields, trying CSS fallback...');
        // Wait for late-rendering React/SPA forms (retry a few times)
        let inputs = [];
        for (let attempt = 0; attempt < 3 && inputs.length === 0; attempt++) {
          await delay(1500);
          inputs = await page.evalFields();
        }
        const pick = (re) => inputs.find(i => re.test(`${i.name} ${i.placeholder} ${i.id}`));
        const cssSel = (i) => i.name ? `[name="${i.name}"]` : (i.id ? `#${i.id}` : `[placeholder="${i.placeholder}"]`);
        const nameF = pick(/tool.?name|product.?name|app.?name|software.?name/) || pick(/name|title/);
        const urlF = pick(/tool.?url|product.?url|website.?url/) || pick(/url|website|link|homepage|site/);
        const emailF = pick(/email|mail/);
        const descF = pick(/tool.?desc/) || pick(/desc|description|about|summary|detail|intro/);
        if (nameF) fields.name = cssSel(nameF);
        if (urlF) fields.url = cssSel(urlF);
        if (emailF) fields.email = cssSel(emailF);
        if (descF) fields.description = cssSel(descF);
      }

      const detected = Object.entries(fields)
        .filter(([, v]) => v)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      console.log(`  📋 Detected: ${detected || 'none'}`);

      if (!fields.name && !fields.url && !fields.description && !fields.email) {
        throw new Error('No recognizable form fields found. Use scout first.');
      }

      // 3. Fill detected fields
      if (fields.name) {
        console.log(`  ✏️  Filling name: ${product.name}`);
        await page.fill(fields.name, product.name);
        await delay(300);
      }

      if (fields.url) {
        const url = product.utm_url || product.url;
        console.log(`  ✏️  Filling URL: ${url}`);
        await page.fill(fields.url, url);
        await delay(300);
      }

      if (fields.email) {
        console.log(`  ✏️  Filling email: ${product.email}`);
        await page.fill(fields.email, product.email);
        await delay(300);
      }

      if (fields.description) {
        const desc = product.long_description || product.description;
        console.log(`  ✏️  Filling description`);
        await page.fill(fields.description, desc);
        await delay(300);
      }

      // 4. Screenshot before submit
      try {
        const screenshotDir = config.browser?.screenshot_dir || './screenshots';
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        await page.screenshot(`${screenshotDir}/generic-${timestamp}.png`);
      } catch {}

      // 5. Submit
      if (fields.submit) {
        console.log(`  🚀 Clicking submit (${fields.submit})`);
        await page.click(fields.submit);
        await delay(3000);
      } else if (fields.name || fields.url || fields.description) {
        // CSS fallback: click the first button matching submit patterns
        console.log('  🚀 Clicking submit (CSS fallback)');
        await page.evalClickByText('button', 'Submit')
          .catch(() => {});
        await page.evalClickByText('button', 'Add')
          .catch(() => {});
        await page.evalClickReal('button[type="submit"]')
          .catch(() => {});
        await delay(3000);
        const afterUrl = page.url();
        if (afterUrl && !afterUrl.includes('submit')) {
          fields.submit = 'css'; // assume navigation happened
        }
      } else {
        console.log('  ⚠️  No submit button found — form filled but not submitted');
      }

      const currentUrl = page.url();
      return {
        url: currentUrl,
        confirmation: fields.submit
          ? 'Generic submission completed — verify manually'
          : 'Form filled but no submit button found',
      };
    });
  },
};
