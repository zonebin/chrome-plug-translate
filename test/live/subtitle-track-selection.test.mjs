import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');

function loadSelector() {
  const start = contentSrc.indexOf('const TARGET_LANG_CODE_MAP = {');
  const end = contentSrc.indexOf('// 从拦截缓存里选轨道（返回 { track, cues }）');
  assert.ok(start > 0 && end > start, 'Could not locate selectPreferredTrack block in content.js');
  const snippet = contentSrc.slice(start, end);
  const ctx = vm.createContext({ settings: { sourceLang: 'auto', targetLang: '简体中文' } });
  vm.runInContext(snippet, ctx, { filename: 'content-selector.js' });
  return ctx.selectPreferredTrack;
}

test('auto mode prefers English manual track over alphabetical non-English or target-language tracks', () => {
  const select = loadSelector();
  const tracks = [
    { languageCode: 'ar', vssId: '.ar', kind: '' },
    { languageCode: 'zh-CN', vssId: '.zh-CN', kind: '' },
    { languageCode: 'en-US', vssId: '.en-US', kind: '' },
    { languageCode: 'en', vssId: 'a.en', kind: 'asr' }
  ];
  const picked = select(tracks, { sourceLang: 'auto', targetLang: '简体中文', allowFallback: true });
  assert.equal(picked.languageCode, 'en-US');
});

test('auto mode prefers English ASR over target-language manual track', () => {
  const select = loadSelector();
  const tracks = [
    { lang: 'zh-Hans', kind: '', tlang: '' },
    { lang: 'en', kind: 'asr', tlang: '' }
  ];
  const picked = select(tracks, { sourceLang: 'auto', targetLang: '简体中文', allowFallback: false });
  assert.equal(picked.lang, 'en');
  assert.equal(picked.kind, 'asr');
});

test('auto mode skips YouTube auto-translated tlang tracks and rejects non-English intercepted track when allowFallback=false', () => {
  const select = loadSelector();
  const intercepted = [
    { lang: 'en', kind: '', tlang: 'zh-Hans' },
    { lang: 'zh-Hans', kind: '', tlang: '' },
    { lang: 'ja', kind: '', tlang: '' }
  ];
  assert.equal(select(intercepted, { sourceLang: 'auto', targetLang: '简体中文', allowFallback: false }), null);
  const fallback = select(intercepted, { sourceLang: 'auto', targetLang: '简体中文', allowFallback: true });
  assert.equal(fallback.lang, 'ja');
});

test('explicit sourceLang pins requested language and respects allowFallback', () => {
  const select = loadSelector();
  const tracks = [
    { languageCode: 'en', vssId: '.en', kind: '' },
    { languageCode: 'ja', vssId: 'a.ja', kind: 'asr' }
  ];
  assert.equal(select(tracks, { sourceLang: 'ja', targetLang: '简体中文', allowFallback: false }).languageCode, 'ja');
  assert.equal(select([{ languageCode: 'en', vssId: '.en' }], { sourceLang: 'ja', targetLang: '简体中文', allowFallback: false }), null);
});

test('auto mode avoids English when targetLang is English', () => {
  const select = loadSelector();
  const tracks = [
    { languageCode: 'en', vssId: '.en', kind: '' },
    { languageCode: 'ja', vssId: '.ja', kind: '' }
  ];
  assert.equal(select(tracks, { sourceLang: 'auto', targetLang: 'English', allowFallback: true }).languageCode, 'ja');
});

test('content.js no longer hardcodes hl: zh-CN and strips tlang in fetchTimedText', () => {
  assert.equal(contentSrc.includes("hl: 'zh-CN'"), false);
  assert.ok(contentSrc.includes("u.searchParams.delete('tlang')"));
});
