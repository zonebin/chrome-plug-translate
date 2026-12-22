import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');

function loadCommon(initialSettings = {}) {
  let stored = { settings: structuredClone(initialSettings) };
  const chrome = {
    storage: {
      local: {
        async get(key) {
          return { [key]: stored[key] ? structuredClone(stored[key]) : undefined };
        },
        async set(obj) {
          stored = Object.assign({}, stored, structuredClone(obj));
        }
      }
    }
  };
  const ctx = vm.createContext({ chrome, URL, console, Promise });
  const src = fs.readFileSync(path.join(root, 'common.js'), 'utf8');
  vm.runInContext(src, ctx, { filename: 'common.js' });
  return { ctx, readStored: () => stored.settings };
}

test('manifest enforces least-privilege permissions and removes unused resources', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.ok(!manifest.host_permissions.includes('https://*/*'));
  assert.ok(!manifest.host_permissions.includes('http://*/*'));
  assert.ok(manifest.host_permissions.includes('https://translate.googleapis.com/*'));
  assert.ok(manifest.optional_host_permissions.includes('https://*/*'));
  assert.equal(manifest.web_accessible_resources, undefined);
});

test('common.js defaults are privacy-first, preserve bottomOffset 0, and never leak apiKey in public settings', async () => {
  const { ctx } = loadCommon({ styleRev: 3, provider: 'openai', apiKey: '', bottomOffset: 0, fontSize: 999 });
  const s = await ctx.getSettings();
  assert.equal(s.xArticleAutoTranslate, false);
  assert.equal(s.autoFallbackToGoogle, false);
  assert.equal(s.provider, 'openai'); // does NOT silently rewrite preferred provider on missing key
  assert.equal(s.bottomOffset, 0);
  assert.equal(s.fontSize, 36);

  const saved = await ctx.saveSettings({ apiKey: 'sk-test-secret', baseUrl: 'http://evil.example/v1', provider: 'custom' });
  assert.equal(saved.baseUrl, ''); // insecure non-localhost HTTP rejected
  assert.equal(saved.settingsRev, 1);

  const pub = await ctx.getPublicSettings();
  assert.equal('apiKey' in pub, false);
  assert.equal(pub.hasApiKey, true);
});

test('common.js accepts localhost HTTP custom endpoints and serializes concurrent saves', async () => {
  const { ctx, readStored } = loadCommon();
  assert.equal(ctx.normalizeEndpointOrigin('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080');
  assert.equal(ctx.normalizeEndpointOrigin('http://example.com/v1'), null);
  assert.equal(ctx.normalizeEndpointOrigin('https://user:pass@example.com/v1'), null);

  await Promise.all([
    ctx.saveSettings({ fontSize: 24 }),
    ctx.saveSettings({ xArticleAutoTranslate: true }),
    ctx.saveSettings({ autoFallbackToGoogle: true })
  ]);
  const final = readStored();
  assert.equal(final.fontSize, 24);
  assert.equal(final.xArticleAutoTranslate, true);
  assert.equal(final.autoFallbackToGoogle, true);
  assert.equal(final.settingsRev, 3);
});
