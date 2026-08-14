// bb.js — bb-browser execution layer
// Wraps bb-browser CLI as subprocess calls, exposes Playwright-like page API

import { execFileSync } from 'child_process';

let _bbTimeout = 30000;

function setBbTimeout(ms) {
  if (ms && ms > 0) _bbTimeout = ms;
}

function bb(...args) {
  try {
    return execFileSync('bb-browser', args, {
      encoding: 'utf-8',
      timeout: _bbTimeout,
    }).trim();
  } catch (e) {
    const msg = e.stderr?.trim() || e.message;
    if (msg.includes('ECONNREFUSED') || msg.includes('No page target') || msg.includes('connect')) {
      throw new Error(
        `bb-browser cannot connect to Chrome. Make sure it is running:\n` +
        `  1. Run: bb-browser status\n` +
        `  2. If no Chrome is running: bb-browser open about:blank\n` +
        `  3. Try again`
      );
    }
    if (msg.includes('超时') || msg.includes('timeout') || msg.includes('ETIMEDOUT') || e.killed) {
      throw new Error(
        `bb-browser command timed out (${args.join(' ')}). Chrome may be unresponsive.\n` +
        `  Try: kill the Chrome process and restart with bb-browser open about:blank`
      );
    }
    throw new Error(`bb-browser ${args[0]}: ${msg}`);
  }
}

function escapeJs(str) {
  return str.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n');
}

/**
 * Check if bb-browser is available on the system
 */
export function isBbAvailable() {
  try {
    execFileSync('which', ['bb-browser'], { encoding: 'utf-8' });
    return true;
  } catch { return false; }
}

/**
 * Playwright-like page wrapper around bb-browser CLI
 *
 * bb-browser >= 0.13 requires every page command to carry `--tab <id>`.
 * We auto-inject the tab id on all commands that need it.
 */
export class BbPage {
  constructor(config = {}) {
    this._config = config;
    this._tabId = null;
    this._openedTabs = []; // track tabs for cleanup

    // Apply timeout from config
    if (config.browser?.timeout) setBbTimeout(config.browser.timeout);

    // Verify Chrome is reachable — use 'tab list' instead of 'status'
    // because 'status' can return "running" even when commands timeout
    try {
      bb('tab', 'list');
    } catch (e) {
      const msg = e.message || '';
      if (msg.includes('No page target') || msg.includes('page target')) {
        // Daemon is up but has no page target yet (fresh start) —
        // open a blank page to bootstrap, then re-check
        try {
          bb('open', 'about:blank', '--tab');
          bb('tab', 'list');
        } catch (e2) {
          throw new Error(
            `bb-browser Chrome is not running.\n` +
            `  Start it with: bb-browser open about:blank\n` +
            `  Then retry your command.`
          );
        }
        return;
      }
      if (msg.includes('超时') || msg.includes('timeout') || msg.includes('Timeout')) {
        throw new Error(
          `bb-browser Chrome is not responding (commands timeout).\n` +
          `  Try restarting Chrome:\n` +
          `    1. Kill the managed Chrome: kill $(cat ~/.bb-browser/browser/cdp-port 2>/dev/null && lsof -ti :19825)\n` +
          `    2. Relaunch: bb-browser open about:blank\n` +
          `    3. Retry your command.`
        );
      }
      throw new Error(
        `bb-browser Chrome is not running.\n` +
        `  Start it with: bb-browser open about:blank\n` +
        `  Then retry your command.`
      );
    }
  }

  /**
   * Run a page-scoped command with --tab auto-injected.
   * Commands that manage tabs themselves (tab list/close) must NOT use this.
   */
  _cmd(...args) {
    if (!this._tabId) throw new Error('No tab open — call goto() first');
    return bb(...args, '--tab', this._tabId);
  }

  async goto(url, _opts = {}) {
    const result = bb('open', url, '--tab');
    // New format: "tab: e586" / legacy: "Tab ID: XXXX"
    const tabMatch = result.match(/tab(?:\s*id)?:\s*(\S+)/i);
    if (tabMatch) {
      this._tabId = tabMatch[1];
      this._openedTabs.push(this._tabId);
    }
    // Wait for page to settle (no networkidle equivalent)
    await new Promise(r => setTimeout(r, 2000));
  }

  /**
   * Close all tabs opened during this session
   * bb-browser >= 0.13: tab management is `tab [list|new]`, closing is `close --tab <id>`
   */
  async cleanup() {
    for (const tabId of this._openedTabs) {
      try { bb('close', '--tab', tabId); } catch {}
    }
    this._openedTabs = [];
    this._tabId = null;
  }

  async fill(selectorOrRef, value) {
    if (selectorOrRef.startsWith('@')) {
      this._cmd('fill', selectorOrRef, value);
    } else {
      // CSS selector — use eval-based fill (works with React/Vue, no snapshot ref needed)
      await this.evalFill(selectorOrRef, value);
    }
  }

  async click(selectorOrRef) {
    if (selectorOrRef.startsWith('@')) {
      this._cmd('click', selectorOrRef);
    } else {
      // CSS selector — use evalClick with full user-event simulation
      // This dispatches mousedown/mouseup/click to work with React/Vue components
      await this.evalClickReal(selectorOrRef);
    }
  }

  async type(selectorOrRef, text, _opts = {}) {
    // bb-browser fill handles typing in real browser
    await this.fill(selectorOrRef, text);
  }

  async textContent(selector) {
    return this._cmd('eval', `document.querySelector('${escapeJs(selector)}')?.textContent || ''`);
  }

  async content() {
    return this._cmd('eval', 'document.documentElement.outerHTML');
  }

  url() {
    return this._cmd('eval', 'window.location.href');
  }

  async screenshot(path) {
    if (path) this._cmd('screenshot', path);
    else this._cmd('screenshot');
  }

  /**
   * Get interactive snapshot — returns parsed accessibility tree text
   * Note: bb-browser >= 0.13 renamed `snapshot` to `snap`
   */
  async snapshot() {
    return this._cmd('snap', '-i');
  }

  /**
   * Playwright-compatible $(selector) — returns BbElementHandle or null
   */
  async $(selector) {
    // Handle Playwright-specific :has-text() selector
    if (selector.includes(':has-text(')) {
      return this._queryHasText(selector);
    }
    const exists = this._cmd('eval',
      `!!document.querySelector('${escapeJs(selector)}')`);
    if (exists === 'true') return new BbElementHandle(this, selector);
    return null;
  }

  /**
   * Playwright-compatible locator(selector)
   */
  locator(selector) {
    return new BbLocator(this, selector);
  }

  // --- Internal helpers ---

  async _queryHasText(selector) {
    // Parse "button:has-text("Submit")" → tag=button, text=Submit
    const match = selector.match(/^([\w-]+):has-text\(["'](.+?)["']\)$/);
    if (!match) return null;
    const [, tag, text] = match;
    const exists = this._cmd('eval',
      `!!Array.from(document.querySelectorAll('${tag}')).find(el => el.textContent.includes('${escapeJs(text)}'))`);
    if (exists === 'true') return new BbElementHandle(this, selector, { tag, text });
    return null;
  }

  /**
   * Build a JS expression that resolves a selector to an element (or null).
   * Handles Playwright-style `:has-text("...")` which native querySelector rejects.
   * Supports comma-separated fallbacks: `button[type="submit"], button:has-text("Submit")`
   */
  _resolveQuery(selector) {
    if (!selector.includes(':has-text(')) {
      return `document.querySelector('${escapeJs(selector)}')`;
    }
    const parts = selector.split(',').map(p => p.trim()).filter(Boolean);
    const exprs = parts.map(part => {
      const m = part.match(/^([\w-]+)((?:\[[^\]]*\])*):has-text\(["'](.+?)["']\)$/);
      if (m) {
        const [, tag, attrs, text] = m;
        return `Array.from(document.querySelectorAll('${tag}${attrs}')).find(el => el.textContent.includes('${escapeJs(text)}'))`;
      }
      return `document.querySelector('${escapeJs(part)}')`;
    });
    return `[${exprs.join(',')}].find(el => el)`;
  }

  /**
   * Execute JS directly in page and fill/click by CSS selector
   */
  async evalFill(selector, value) {
    const expr = this._resolveQuery(selector);
    this._cmd('eval', `(() => {
      const el = ${expr};
      if (!el) return;
      el.focus();
      el.value = '${escapeJs(value)}';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      el.dispatchEvent(new Event('change', {bubbles: true}));
    })()`);
  }

  async evalClick(selector) {
    const expr = this._resolveQuery(selector);
    this._cmd('eval', `(() => { const el = ${expr}; if (el) el.click(); })()`);
  }

  /**
   * Click with full user-event simulation (mousedown → mouseup → click)
   * Required for React/Vue components that don't respond to .click()
   */
  async evalClickReal(selector) {
    const expr = this._resolveQuery(selector);
    this._cmd('eval', `(() => {
      const el = ${expr};
      if (!el) return;
      el.dispatchEvent(new MouseEvent('mousedown', {bubbles:true,cancelable:true}));
      el.dispatchEvent(new MouseEvent('mouseup', {bubbles:true,cancelable:true}));
      el.dispatchEvent(new MouseEvent('click', {bubbles:true,cancelable:true}));
      if (el.type === 'radio' || el.type === 'checkbox') {
        el.checked = el.type === 'radio' ? true : !el.checked;
        el.dispatchEvent(new Event('change', {bubbles:true}));
        el.dispatchEvent(new Event('input', {bubbles:true}));
      }
    })()`);
  }

  async evalClickByText(tag, text) {
    this._cmd('eval', `Array.from(document.querySelectorAll('${tag}')).find(el => el.textContent.includes('${escapeJs(text)}'))?.click()`);
  }

  /**
   * Scroll page to bottom so below-fold content is visible to snap
   */
  async evalScrollToBottom() {
    this._cmd('eval', `(() => {
      if (!document.body) return;
      window.scrollTo(0, document.body.scrollHeight);
    })()`);
  }

  /**
   * Scan visible form fields via direct DOM query (bypasses snap accessibility tree).
   * Returns array of { name, id, type, placeholder } for non-hidden inputs.
   */
  async evalFields() {
    const raw = this._cmd('eval', `JSON.stringify(
      Array.from(document.querySelectorAll('input,textarea,select'))
        .filter(el => {
          const r = el.getBoundingClientRect();
          return el.type !== 'hidden' && r.width > 0 && r.height > 0;
        })
        .map(el => ({ name: el.name||'', id: el.id||'', type: el.type||'', placeholder: el.placeholder||'' }))
    )`);
    try {
      return JSON.parse(raw.replace(/^.*?(\[)/s, '$1'));
    } catch {
      return [];
    }
  }

  /**
   * Get all hrefs on the page (for verifying whether a link to the product exists)
   */
  async evalLinks() {
    const raw = this._cmd('eval', `JSON.stringify(
      Array.from(document.querySelectorAll('a[href]')).map(a => a.href)
    )`);
    try {
      return JSON.parse(raw.replace(/^.*?(\[)/s, '$1'));
    } catch {
      return [];
    }
  }
}

/**
 * Element handle wrapping bb-browser eval calls
 */
export class BbElementHandle {
  constructor(page, selector, opts = {}) {
    this._page = page;
    this._selector = selector;
    this._tag = opts.tag;
    this._text = opts.text;
  }

  async isVisible() {
    if (this._tag && this._text) {
      const result = this._page._cmd('eval',
        `(() => {
          const el = Array.from(document.querySelectorAll('${this._tag}')).find(e => e.textContent.includes('${escapeJs(this._text)}'));
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })()`
      );
      return result === 'true';
    }
    return this._page._cmd('eval',
      `(() => {
        const el = ${this._page._resolveQuery(this._selector)};
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })()`
    ) === 'true';
  }

  async textContent() {
    if (this._tag && this._text) {
      return this._page._cmd('eval',
        `Array.from(document.querySelectorAll('${this._tag}')).find(e => e.textContent.includes('${escapeJs(this._text)}'))?.textContent || ''`);
    }
    return this._page._cmd('eval',
      `${this._page._resolveQuery(this._selector)}?.textContent || ''`);
  }

  async getAttribute(attr) {
    return this._page._cmd('eval',
      `${this._page._resolveQuery(this._selector)}?.getAttribute('${escapeJs(attr)}') || null`);
  }

  async click() {
    if (this._tag && this._text) {
      await this._page.evalClickByText(this._tag, this._text);
    } else {
      await this._page.evalClickReal(this._selector);
    }
  }

  async fill(value) {
    await this._page.evalFill(this._selector, value);
  }

  async evaluate(fn) {
    // Simple evaluate — runs fn as string with el as argument
    return this._page._cmd('eval',
      `(${fn.toString()})(document.querySelector('${escapeJs(this._selector)}'))`);
  }
}

/**
 * Locator wrapping bb-browser eval calls
 */
export class BbLocator {
  constructor(page, selector) {
    this._page = page;
    this._selector = selector;
  }

  first() {
    return new BbElementHandle(this._page, this._selector);
  }

  async all() {
    const countStr = this._page._cmd('eval',
      `document.querySelectorAll('${escapeJs(this._selector)}').length`);
    const count = parseInt(countStr, 10) || 0;
    return Array.from({ length: count }, (_, i) =>
      new BbElementHandle(this._page,
        `document.querySelectorAll('${escapeJs(this._selector)}')[${i}]`)
    );
  }

  async isVisible() {
    return this._page._cmd('eval',
      `(() => {
        const el = ${this._page._resolveQuery(this._selector)};
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })()`
    ) === 'true';
  }

  async fill(value) {
    await this._page.evalFill(this._selector, value);
  }

  async click() {
    await this._page.evalClickReal(this._selector);
  }
}
