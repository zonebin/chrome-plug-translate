import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
const bridgeSrc = fs.readFileSync(path.join(root, 'page-bridge.js'), 'utf8');

function extractSlice(startMarker, endMarker) {
  const start = contentSrc.indexOf(startMarker);
  const end = contentSrc.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Could not locate slice: ${startMarker} .. ${endMarker}`);
  return contentSrc.slice(start, end);
}

function loadSelector() {
  const snippet = extractSlice('const TARGET_LANG_CODE_MAP = {', 'function pickFromIntercepted(');
  const ctx = vm.createContext({ settings: { sourceLang: 'auto', targetLang: '简体中文' } });
  vm.runInContext(snippet, ctx, { filename: 'content-selector.js' });
  return ctx.selectPreferredTrack;
}

function makeCueHelpers() {
  const snippet = extractSlice('function normalizeCueText(', 'function cuesFromJson3(');
  let video = { duration: 0, currentTime: 0 };
  const ctx = vm.createContext({
    videoEl: () => video
  });
  vm.runInContext(snippet, ctx, { filename: 'content-cue-helpers.js' });
  ctx.setVideo = (next) => { video = next; };
  return ctx;
}

function loadTranscriptApi(fetchImpl) {
  const snippet = extractSlice('async function fetchViaTranscriptApi(', '/* ---------- Path 4');
  const ctx = vm.createContext({
    settings: { sourceLang: 'auto' },
    lastHtml: '"INNERTUBE_API_KEY":"key","visitorData":"visitor","INNERTUBE_CONTEXT":{"clientVersion":"2.20260101.00.00"},"getTranscriptEndpoint":{"params":"p123"}',
    normLangCode: (value) => String(value || '').toLowerCase(),
    fetch: fetchImpl,
    encodeURIComponent,
    URL,
    Set,
    JSON
  });
  vm.runInContext(snippet, ctx, { filename: 'content-transcript-api.js' });
  return ctx.fetchViaTranscriptApi;
}

function loadWaitIntercepted(dumpResponses) {
  const snippet = extractSlice('function waitIntercepted(', 'const TARGET_LANG_CODE_MAP = {');
  const listeners = new Map();
  let dumpIndex = 0;
  const windowObj = {
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    removeEventListener(type, listener) {
      const list = listeners.get(type) || [];
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    }
  };
  const ctx = vm.createContext({
    window: windowObj,
    currentVideoId: 'vid',
    isChatTrack: (track) => /chat/i.test(String(track && track.name || '')),
    bridgeRequest: async () => ({
      videoId: 'vid',
      items: dumpResponses[Math.min(dumpIndex++, dumpResponses.length - 1)]
    }),
    setTimeout,
    clearTimeout
  });
  vm.runInContext(snippet, ctx, { filename: 'content-wait-intercepted.js' });
  return {
    waitIntercepted: ctx.waitIntercepted,
    emitSubtitleLoaded() {
      for (const listener of [...(listeners.get('message') || [])]) {
        listener({ source: windowObj, data: { __dshYTSubtitleLoaded: { url: 'https://www.youtube.com/api/timedtext' } } });
      }
    }
  };
}

function transcriptPage({ startMs = 0, endMs = 1000, text, token }) {
  const continuations = token
    ? [{ nextContinuationData: { continuation: token } }]
    : [];
  return {
    actions: [{
      transcriptRenderer: {
        content: {
          transcriptSegmentListRenderer: {
            segments: [{
              transcriptSegmentRenderer: {
                startMs: String(startMs),
                endMs: String(endMs),
                snippet: { runs: [{ text }] }
              }
            }],
            continuations
          }
        }
      }
    }]
  };
}

test('chat replay track is never preferred over a real spoken subtitle track', () => {
  const select = loadSelector();
  const tracks = [
    {
      languageCode: 'en',
      vssId: '.en',
      kind: '',
      name: { simpleText: 'English (Live-stream chat)' },
      baseUrl: 'https://www.youtube.com/api/timedtext?v=vid&lang=en'
    },
    {
      languageCode: 'en',
      vssId: 'a.en',
      kind: 'asr',
      name: { runs: [{ text: 'English (auto-generated)' }] },
      baseUrl: 'https://www.youtube.com/api/timedtext?v=vid&lang=en&kind=asr'
    }
  ];
  const picked = select(tracks, { sourceLang: 'auto', targetLang: '简体中文', allowFallback: true });
  assert.equal(picked.vssId, 'a.en');
  assert.equal(picked.kind, 'asr');
});

test('explicit sourceLang never selects a matching chat track while a normal track exists', () => {
  const select = loadSelector();
  const tracks = [
    { languageCode: 'zh-CN', name: 'Twitch Chat', vssId: '.zh-CN', kind: '' },
    { languageCode: 'ja', name: '日本語', vssId: '.ja', kind: '' }
  ];
  const picked = select(tracks, { sourceLang: 'zh-CN', targetLang: '简体中文', allowFallback: true });
  assert.equal(picked.languageCode, 'ja');
});

test('chat-only tracks are rejected even when language fallback is allowed', () => {
  const select = loadSelector();
  const tracks = [
    { languageCode: 'en', name: 'Live-stream chat', vssId: '.en', kind: '' }
  ];
  assert.equal(select(tracks, { sourceLang: 'auto', targetLang: '简体中文', allowFallback: true }), null);
});

test('same-second chat messages are preserved while exact duplicate cues are merged', () => {
  const helpers = makeCueHelpers();
  const normalized = helpers.normalizeCues([
    { start: 372, end: 375, text: 'alice: first message' },
    { start: 372, end: 375, text: 'bob: second message' },
    { start: 372, end: 376, text: 'alice: first message' },
    { start: 372, end: 377, text: '  alice:   first message  ' }
  ]);
  assert.equal(normalized.length, 2);
  assert.deepEqual(
    new Set(normalized.map((cue) => cue.text)),
    new Set(['alice: first message', 'bob: second message'])
  );
  assert.equal(normalized.find((cue) => cue.text === 'alice: first message').end, 377);
});

test('coverage detection rejects truncated tracks, unknown duration, and stale playback position', () => {
  const helpers = makeCueHelpers();
  helpers.setVideo({ duration: 2700, currentTime: 0 });
  assert.equal(helpers.isCueCoverageIncomplete([{ start: 360, end: 365, text: 'early' }]), true);
  assert.equal(helpers.isCueCoverageIncomplete([{ start: 2580, end: 2585, text: 'late' }]), false);

  helpers.setVideo({ duration: Number.NaN, currentTime: 0 });
  assert.equal(helpers.isCueCoverageIncomplete([{ start: 100, end: 105, text: 'unknown duration' }]), true);

  helpers.setVideo({ duration: Number.POSITIVE_INFINITY, currentTime: 500 });
  assert.equal(helpers.isCueCoverageIncomplete([{ start: 100, end: 105, text: 'stale live' }]), true);
  helpers.setVideo({ duration: Number.POSITIVE_INFINITY, currentTime: 130 });
  assert.equal(helpers.isCueCoverageIncomplete([{ start: 100, end: 105, text: 'current live' }]), false);
});

test('waitIntercepted keeps waiting after a chat-only cache hit for a real subtitle track', async () => {
  const chatItem = { v: 'vid', lang: 'en', name: 'Live-stream chat', raw: '{"events":[]}' };
  const normalItem = { v: 'vid', lang: 'en', kind: 'asr', name: 'English (auto-generated)', raw: '{"events":[]}' };
  const harness = loadWaitIntercepted([[chatItem], [chatItem, normalItem]]);
  const pending = harness.waitIntercepted(2000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  harness.emitSubtitleLoaded();
  const items = await pending;
  assert.equal(items.length, 2);
  assert.equal(items[1].kind, 'asr');
});

test('chat cue heuristic identifies live chat without flagging two-speaker dialogue subtitles', () => {
  const helpers = makeCueHelpers();
  const chat = [
    ['alice', 'hello everyone'],
    ['bob', 'how are you'],
    ['charlie', 'watching from London'],
    ['dana', 'this part is useful'],
    ['erin', 'thanks for the explanation']
  ].map(([user, message], index) => ({ start: index, end: index + 1, text: `${user}: ${message}` }));
  assert.equal(helpers.looksLikeChatCues(chat), true);

  const dialogue = Array.from({ length: 6 }, (_, index) => ({
    start: index * 4,
    end: index * 4 + 3.5,
    text: index % 2 === 0
      ? 'Alice: I think we should inspect the logs first.'
      : 'Bob: Agreed, let us replay the failing request.'
  }));
  assert.equal(helpers.looksLikeChatCues(dialogue), false);

  const ordinaryChinese = [
    { start: 0, end: 3, text: '记得订阅频道并打开直播通知。' },
    { start: 3, end: 6, text: '欢迎在直播结束后继续观看这个教程。' },
    { start: 6, end: 9, text: '这段代码解释了订阅更新的实现。' },
    { start: 9, end: 12, text: '我们先检查网络请求的返回结果。' },
    { start: 12, end: 15, text: '最后请订阅频道支持一下这个系列。' }
  ];
  assert.equal(helpers.looksLikeChatCues(ordinaryChinese), false);
});

test('get_transcript pagination loads more than 20 pages and stops on duplicate continuation', async () => {
  const requests = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    const page = body.continuation ? Number(body.continuation.replace(/^P/, '')) - 1 : 0;
    return {
      ok: true,
      async json() {
        return transcriptPage({
          startMs: page * 10000,
          endMs: page * 10000 + 5000,
          text: `segment ${page}`,
          token: page < 24 ? `P${page + 2}` : ''
        });
      }
    };
  };
  const fetchViaTranscriptApi = loadTranscriptApi(fetchImpl);
  const cues = await fetchViaTranscriptApi();
  assert.equal(new Set(requests.map((body) => JSON.stringify(body))).size, 25);
  assert.equal(cues.length, 25);
  assert.equal(cues[0].text, 'segment 0');
  assert.equal(cues[24].text, 'segment 24');

  let loopCalls = 0;
  const loopingApi = loadTranscriptApi(async () => {
    loopCalls += 1;
    return {
      ok: true,
      async json() {
        return transcriptPage({
          startMs: loopCalls * 1000,
          endMs: loopCalls * 1000 + 500,
          text: `loop ${loopCalls}`,
          token: 'same-token'
        });
      }
    };
  });
  const loopCues = await loopingApi();
  assert.equal(loopCalls, 2);
  assert.equal(loopCues.length, 2);
});

test('get_transcript returns accumulated cues when a later page fails or cannot be parsed', async () => {
  for (const failureMode of ['http', 'json']) {
    let calls = 0;
    const fetchViaTranscriptApi = loadTranscriptApi(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          async json() {
            return transcriptPage({ startMs: 1000, endMs: 2000, text: 'kept page', token: 'next' });
          }
        };
      }
      if (failureMode === 'http') return { ok: false };
      return { ok: true, async json() { throw new Error('broken response'); } };
    });
    const cues = await fetchViaTranscriptApi();
    assert.equal(calls, 2);
    assert.equal(cues.length, 1);
    assert.equal(cues[0].text, 'kept page');
  }
});

function loadPageBridge() {
  const messageListeners = [];
  const postedMessages = [];
  const playerResponse = {
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          {
            baseUrl: 'https://www.youtube.com/api/timedtext?v=vid&lang=en&fmt=json3',
            name: { simpleText: 'Live-stream chat' },
            vssId: '.en',
            languageCode: 'en',
            kind: ''
          },
          {
            baseUrl: 'https://www.youtube.com/api/timedtext?v=vid&lang=en&kind=asr&fmt=json3',
            name: { runs: [{ text: 'English (auto-generated)' }] },
            vssId: 'a.en',
            languageCode: 'en',
            kind: 'asr'
          }
        ]
      }
    }
  };
  const windowObj = {
    addEventListener(type, listener) {
      if (type === 'message') messageListeners.push(listener);
    },
    postMessage(message) {
      postedMessages.push(message);
    }
  };

  class FakeXHR {
    constructor() {
      this.listeners = new Map();
      this.responseText = '';
      this.response = '';
      this.responseURL = '';
    }
    open(_method, url) {
      this.requestUrl = String(url);
    }
    send() {}
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    }
    dispatch(type) {
      for (const listener of this.listeners.get(type) || []) {
        listener.call(this, { currentTarget: this });
      }
    }
  }

  const location = {
    href: 'https://www.youtube.com/watch?v=vid',
    origin: 'https://www.youtube.com'
  };
  const document = {
    querySelector(selector) {
      if (selector === '#movie_player') {
        return { getPlayerResponse: () => playerResponse };
      }
      return null;
    }
  };
  const ctx = vm.createContext({
    window: windowObj,
    document,
    location,
    XMLHttpRequest: FakeXHR,
    URL,
    Map,
    Set,
    Date,
    JSON
  });
  vm.runInContext(bridgeSrc, ctx, { filename: 'page-bridge.js' });

  return {
    postedMessages,
    loadTimedtext(url, body) {
      const xhr = new FakeXHR();
      xhr.open('GET', url);
      xhr.responseURL = url;
      xhr.responseText = body;
      xhr.response = body;
      xhr.send();
      xhr.dispatch('load');
      xhr.dispatch('loadend');
    },
    dumpFor(videoId) {
      postedMessages.length = 0;
      for (const listener of messageListeners) {
        listener({
          source: windowObj,
          data: { __dshYTRequest: 'dumpIntercepted', videoId }
        });
      }
      const reply = postedMessages.find((message) => message && message.__dshYTDump);
      return reply ? reply.__dshYTDump : null;
    },
    request(data) {
      postedMessages.length = 0;
      for (const listener of messageListeners) {
        listener({ source: windowObj, data });
      }
      return postedMessages;
    }
  };
}

test('page bridge keeps json3 responses larger than 2 MB, adds track metadata, and filters stale videos', () => {
  const bridge = loadPageBridge();
  const largeBody = '{"events":[{"tStartMs":0,"dDurationMs":1000,"segs":[{"utf8":"hello"}]}],"pad":"' +
    'x'.repeat(2 * 1024 * 1024 + 4096) + '"}';
  assert.ok(largeBody.length > 2 * 1024 * 1024);
  assert.ok(largeBody.length < 32 * 1024 * 1024);

  bridge.loadTimedtext('https://www.youtube.com/api/timedtext?v=vid&lang=en&fmt=json3', largeBody);
  assert.ok(bridge.postedMessages.some((message) => message && message.__dshYTSubtitleLoaded));

  bridge.loadTimedtext(
    'https://www.youtube.com/api/timedtext?v=other&lang=en&fmt=json3',
    '{"events":[]}'
  );
  const dump = bridge.dumpFor('vid');
  assert.ok(dump);
  assert.equal(dump.items.length, 1);
  assert.equal(dump.items[0].v, 'vid');
  assert.equal(dump.items[0].name, 'Live-stream chat');
  assert.equal(dump.items[0].raw.length, largeBody.length);
});

test('page bridge retains a recent POT token after the player request finishes', () => {
  const bridge = loadPageBridge();
  bridge.loadTimedtext(
    'https://www.youtube.com/api/timedtext?v=vid&lang=en&fmt=json3&pot=recent-pot&potc=recent-potc',
    '{"events":[]}'
  );
  const replies = bridge.request({
    __dshYTRequest: 'borrowPot',
    videoId: 'vid',
    url: 'https://www.youtube.com/api/timedtext?v=vid&lang=en&kind=asr'
  });
  const reply = replies.find((message) => message && message.__dshYTPot);
  assert.ok(reply);
  const borrowed = new URL(reply.__dshYTPot.url);
  assert.equal(borrowed.searchParams.get('pot'), 'recent-pot');
  assert.equal(borrowed.searchParams.get('potc'), 'recent-potc');
});
