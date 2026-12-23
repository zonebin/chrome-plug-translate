import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { projectRoot } from "./build.mjs";

const FIXTURE_VIDEO_ID = "offline-subtitle-regression";
const FIXTURE_SENTENCES = Array.from(
  { length: 16 },
  (_, index) => `Fixture sentence ${index}.`,
);
const SHADOW_SENTENCE = "Shadow sentence.";
const ALL_FIXTURE_SENTENCES = [...FIXTURE_SENTENCES, SHADOW_SENTENCE];
const FIXTURE_TRANSLATIONS = Object.fromEntries(
  ALL_FIXTURE_SENTENCES.map((text, index) => [text, `Translation ${index}`]),
);

const hashText = (value) => {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
};

const fixtureTimestamp = (index) => {
  const seconds = 2 + index * 2;
  return `00:${String(seconds).padStart(2, "0")}`;
};

const fixtureCache = () => {
  const prefix = `${FIXTURE_VIDEO_ID}:auto:简体中文:google::`;
  return Object.fromEntries(
    ALL_FIXTURE_SENTENCES.map((text, index) => [
      `${prefix}${index}:${hashText(text)}`,
      FIXTURE_TRANSLATIONS[text],
    ]),
  );
};

const fixtureSettings = () => ({
  enabled: true,
  mode: "legacy",
  sourceLang: "auto",
  targetLang: "简体中文",
  provider: "google",
  apiKey: "",
  baseUrl: "https://translate.googleapis.com",
  model: "",
  showOriginal: true,
  showTranslation: true,
  fontSize: 21,
  originalColor: "#e8e8e8",
  translationColor: "#9a9a9a",
  backgroundOpacity: 0.97,
  bottomOffset: 8,
  settingsRev: 1,
  styleRev: 3,
});

const fixtureBatches = () => {
  const ranges = [
    [0, 4],
    [2, 7],
    [5, 10],
    [8, 13],
    [11, 16],
    [14, 16],
  ];
  return ranges.map(([start, end]) =>
    FIXTURE_SENTENCES.slice(start, end).map((text, offset) => {
      const index = start + offset;
      return { timestamp: fixtureTimestamp(index), text };
    }),
  );
};

const fixtureHtml = () => {
  const batches = JSON.stringify(fixtureBatches());
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>Offline extension regression fixture - YouTube</title>
    <style>
      html, body { margin: 0; min-height: 900px; background: #111; color: #eee; }
      ytd-app { display: block; }
      #movie_player { width: 720px; height: 405px; position: relative; overflow: hidden; }
      #movie_player video { width: 100%; height: 100%; }
      .ytp-chrome-bottom { position: absolute; left: 12px; bottom: 12px; height: 40px; pointer-events: none; }
      .ytp-chrome-controls { display: flex; justify-content: flex-end; width: 100%; height: 100%; }
      .ytp-right-controls {
        display: flex;
        align-items: center;
        height: 100%;
        margin-left: auto;
        padding: 0 4px;
        box-sizing: border-box;
        background: rgba(0, 0, 0, 0.45);
      }
      .ytp-right-controls-left { display: flex; flex: 0 0 72px; width: 72px; height: 100%; }
      .ytp-right-controls-right { display: flex; align-items: center; height: 100%; }
      .ytp-fullscreen-button { display: block; flex: 0 0 48px; width: 48px; height: 40px; }
      .ytp-button { border: 0; padding: 0; background: transparent; }
      .fixture-panel { position: fixed; left: 8px; display: block; width: 360px; height: 220px; }
      #comments-panel { top: 8px; }
      #transcript-panel { top: 240px; }
      #transcript-scroller { height: 200px; overflow-y: auto; }
      #transcript-content { min-height: 1200px; }
      #transcript-shadow-host { display: block; height: 1px; }
    </style>
  </head>
  <body>
    <ytd-app>
      <ytd-watch-flexy>
        <div id="movie_player">
          <div class="ytp-chrome-bottom">
            <div class="ytp-chrome-controls">
              <div class="ytp-right-controls">
                <div class="ytp-right-controls-left"></div>
                <div class="ytp-right-controls-right">
                  <button
                    type="button"
                    class="ytp-fullscreen-button ytp-button"
                    aria-label="Full screen"
                  ></button>
                </div>
              </div>
            </div>
          </div>
        </div>
        <ytd-watch-metadata><h1 id="title">Offline subtitle regression</h1></ytd-watch-metadata>
      </ytd-watch-flexy>
      <ytd-engagement-panel-section-list-renderer
        id="comments-panel"
        class="fixture-panel"
        target-id="engagement-panel-comments"
        visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"
      >
        <ytd-transcript-segment-renderer>
          <div class="segment-timestamp">99:59</div>
          <div>Wrong panel sentence</div>
        </ytd-transcript-segment-renderer>
      </ytd-engagement-panel-section-list-renderer>
      <ytd-engagement-panel-section-list-renderer
        id="transcript-panel"
        class="fixture-panel"
        target-id="engagement-panel-searchable-transcript"
        visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"
      >
        <div id="transcript-scroller"><div id="transcript-content"></div></div>
        <div id="transcript-shadow-host"></div>
      </ytd-engagement-panel-section-list-renderer>
    </ytd-app>
    <script>
      const fixtureVideoId = ${JSON.stringify(FIXTURE_VIDEO_ID)};
      const fixtureBatches = ${batches};
      const shadowSentence = ${JSON.stringify(SHADOW_SENTENCE)};
      const scroller = document.getElementById("transcript-scroller");
      const scrollerContent = document.getElementById("transcript-content");
      const shadowHost = document.getElementById("transcript-shadow-host");
      const shadowRoot = shadowHost.attachShadow({ mode: "open" });
      const shadowRow = document.createElement("transcript-segment-view-model");
      const shadowTimestamp = document.createElement("span");
      shadowTimestamp.className = "ytwTranscriptSegmentViewModelTimestamp";
      shadowTimestamp.textContent = "00:36";
      const shadowText = document.createElement("span");
      shadowText.setAttribute("role", "text");
      shadowText.textContent = shadowSentence;
      shadowRow.append(shadowTimestamp, shadowText);
      shadowRoot.append(shadowRow);

      const makeSegment = ({ timestamp, text }) => {
        const segment = document.createElement("ytd-transcript-segment-renderer");
        const time = document.createElement("div");
        time.className = "segment-timestamp";
        time.textContent = timestamp;
        const content = document.createElement("div");
        content.textContent = text;
        segment.append(time, content);
        return segment;
      };
      const showBatch = (index) => {
        scrollerContent.replaceChildren(...fixtureBatches[index].map(makeSegment));
        if (index === fixtureBatches.length - 1) {
          scrollerContent.style.minHeight = "0px";
        }
      };
      let batchIndex = 0;
      let ready = true;
      showBatch(0);
      scroller.addEventListener("scroll", () => {
        if (!ready) return;
        ready = false;
        batchIndex = Math.min(batchIndex + 1, fixtureBatches.length - 1);
        showBatch(batchIndex);
        setTimeout(() => {
          ready = true;
        }, 10);
      });

      const makeSilentWav = (seconds) => {
        const sampleRate = 8000;
        const samples = sampleRate * seconds;
        const buffer = new ArrayBuffer(44 + samples);
        const view = new DataView(buffer);
        const writeText = (offset, text) => {
          for (let index = 0; index < text.length; index += 1) {
            view.setUint8(offset + index, text.charCodeAt(index));
          }
        };
        writeText(0, "RIFF");
        view.setUint32(4, 36 + samples, true);
        writeText(8, "WAVE");
        writeText(12, "fmt ");
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate, true);
        view.setUint16(32, 1, true);
        view.setUint16(34, 8, true);
        writeText(36, "data");
        view.setUint32(40, samples, true);
        for (let index = 0; index < samples; index += 1) {
          view.setUint8(44 + index, 128);
        }
        return new Blob([buffer], { type: "audio/wav" });
      };

      const chatUrl = "https://www.youtube.com/api/timedtext?v=" +
        encodeURIComponent(fixtureVideoId) +
        "&lang=en&name=Live-stream%20chat&fmt=json3";
      const moviePlayer = document.getElementById("movie_player");
      const fixtureChromeBottom = moviePlayer.querySelector(".ytp-chrome-bottom");
      const syncFixtureChromeWidth = () => {
        fixtureChromeBottom.style.width =
          Math.max(0, moviePlayer.clientWidth - 24) + "px";
      };
      syncFixtureChromeWidth();
      window.addEventListener("resize", syncFixtureChromeWidth);
      if (typeof ResizeObserver !== "undefined") {
        const fixturePlayerObserver = new ResizeObserver(() => {
          if (
            document.documentElement.classList.contains("dsh-stage-active")
          ) {
            syncFixtureChromeWidth();
          }
        });
        fixturePlayerObserver.observe(moviePlayer);
      }
      window.__fixtureBridgeEvents = [];
      window.addEventListener("message", (event) => {
        const data = event.data;
        if (!data || typeof data !== "object") return;
        if (data.__dshYTSubtitleLoaded) {
          window.__fixtureBridgeEvents.push({
            type: "subtitle-loaded",
            url: data.__dshYTSubtitleLoaded.url,
          });
        }
        if (data.__dshYTNudge) {
          window.__fixtureBridgeEvents.push({
            type: "nudge",
            ok: Boolean(data.__dshYTNudge.result?.ok),
          });
        }
      });
      moviePlayer.getPlayerResponse = () => ({
        videoDetails: { videoId: fixtureVideoId, title: "Offline subtitle regression" },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [{
              baseUrl: chatUrl,
              name: { simpleText: "Live-stream chat" },
              vssId: ".en",
              languageCode: "en",
              kind: "",
            }],
          },
        },
      });
      moviePlayer.toggleSubtitles = () => {
        const request = new XMLHttpRequest();
        request.open("GET", chatUrl, true);
        request.send();
      };

      window.addEventListener("DOMContentLoaded", () => {
        const video = document.createElement("video");
        video.className = "html5-main-video";
        video.preload = "auto";
        video.muted = true;
        video.src = URL.createObjectURL(makeSilentWav(45));
        moviePlayer.append(video);
      });
    </script>
  </body>
</html>`;
};

const chatTrackResponse = () => ({
  events: FIXTURE_SENTENCES.slice(0, 6).map((_, index) => ({
    tStartMs: (2 + index * 2) * 1000,
    dDurationMs: 1800,
    segs: [{ utf8: `alice: chat replay ${index}` }],
  })),
});

const launchCandidates = () => {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (executablePath) {
    return [{ executablePath }];
  }
  if (process.env.PLAYWRIGHT_CHANNEL) {
    return [{ channel: process.env.PLAYWRIGHT_CHANNEL }];
  }
  return [{}, { channel: "chrome" }, { channel: "msedge" }];
};

const launchExtension = async (userDataDir, root) => {
  const args = [
    `--disable-extensions-except=${root}`,
    `--load-extension=${root}`,
    "--no-first-run",
  ];
  const failures = [];

  for (const candidate of launchCandidates()) {
    let context;
    try {
      context = await chromium.launchPersistentContext(userDataDir, {
        headless: true,
        args,
        ...candidate,
      });
      const extension = await findLoadedExtension(context, root);
      if (extension) {
        return { context, extension };
      }
      failures.push(
        "Chromium launched, but the unpacked extension was not registered (branded Chrome can reject --load-extension).",
      );
      await context.close();
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
      if (context) {
        await context.close();
      }
    }
  }

  throw new Error(
    `Unable to launch Chromium for extension regression. Install Playwright Chromium or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.\n${failures.join(
      "\n---\n",
    )}`,
  );
};

const normalizedPath = (value) => resolve(value).replace(/[\\/]+$/u, "").toLowerCase();

const findLoadedExtension = async (context, root) => {
  const worker = context
    .serviceWorkers()
    .find((candidate) => candidate.url().startsWith("chrome-extension://"));
  if (worker) {
    const extensionId = new URL(worker.url()).hostname;
    return { id: extensionId };
  }

  const page = await context.newPage();
  try {
    await page.goto("chrome://extensions-internals", {
      waitUntil: "domcontentloaded",
    });
    const installations = JSON.parse(await page.locator("body").innerText());
    const expectedPath = normalizedPath(root);
    const installed = installations.find(
      (entry) =>
        typeof entry.path === "string" &&
        normalizedPath(entry.path) === expectedPath,
    );
    return installed ? { id: installed.id } : null;
  } finally {
    await page.close();
  }
};

const installFixtureRoutes = async (context) => {
  await context.route("https://www.youtube.com/**", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (
      requestUrl.pathname === "/api/timedtext" &&
      requestUrl.searchParams.get("v") === FIXTURE_VIDEO_ID
    ) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(chatTrackResponse()),
      });
      return;
    }
    if (
      requestUrl.pathname === "/watch" &&
      requestUrl.searchParams.get("v") === FIXTURE_VIDEO_ID
    ) {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: fixtureHtml(),
      });
      return;
    }
    await route.fulfill({
      status: 404,
      contentType: "text/plain",
      body: "not found",
    });
  });
  await context.route("https://i.ytimg.com/**", (route) =>
    route.fulfill({ status: 204, body: "" }),
  );
};

const storeFixtureSettings = async (extensionPage) => {
  await extensionPage.evaluate(() => globalThis.getSettings());
  await extensionPage.evaluate(
    ({ settings, transcache }) =>
      new Promise((resolve, reject) => {
        chrome.storage.local.set({ settings, transcache }, () => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve();
        });
      }),
    { settings: fixtureSettings(), transcache: fixtureCache() },
  );
};

const runSubtitleRegressionScenario = async (context, extensionPage) => {
  await installFixtureRoutes(context);
  await storeFixtureSettings(extensionPage);
  const page = await context.newPage();
  const pageDiagnostics = [];
  page.on("console", (message) => {
    pageDiagnostics.push(`console:${message.type()}:${message.text()}`);
  });
  page.on("pageerror", (error) => {
    pageDiagnostics.push(`pageerror:${error.message}`);
  });

  try {
    await page.goto(
      `https://www.youtube.com/watch?v=${FIXTURE_VIDEO_ID}`,
      { waitUntil: "domcontentloaded", timeout: 20000 },
    );
    try {
      await page.waitForFunction(
        (expectedCount) => {
          const items = Array.from(
            document.querySelectorAll("#dsh-sub-overlay .dsh-item"),
          );
          return (
            items.length === expectedCount &&
            items.every(
              (item) =>
                (item.querySelector(".dsh-translation")?.textContent ?? "") !== "",
            )
          );
        },
        ALL_FIXTURE_SENTENCES.length,
        { timeout: 25000 },
      );
    } catch (error) {
      const state = await page.evaluate(() => {
        const video = document.querySelector("video");
        const scroller = document.querySelector("#transcript-scroller");
        const panel = document.querySelector("#transcript-panel");
        return {
          url: location.href,
          htmlClass: document.documentElement.className,
          title: document.title,
          diag: document.querySelector("#dsh-diag")?.textContent ?? "",
          items: document.querySelectorAll("#dsh-sub-overlay .dsh-item").length,
          stage: Boolean(document.querySelector("#dsh-stage")),
          video: video
            ? {
                readyState: video.readyState,
                duration: video.duration,
                currentTime: video.currentTime,
              }
            : null,
          scroller: scroller
            ? {
                children: scroller.children.length,
                segments: scroller.querySelectorAll(
                  "ytd-transcript-segment-renderer",
                ).length,
                clientHeight: scroller.clientHeight,
                scrollHeight: scroller.scrollHeight,
                scrollTop: scroller.scrollTop,
                computedDisplay: getComputedStyle(scroller).display,
                computedHeight: getComputedStyle(scroller).height,
              }
            : null,
          itemTexts: Array.from(
            document.querySelectorAll("#dsh-sub-overlay .dsh-original"),
          ).map((item) => item.textContent?.trim() ?? ""),
          panel: panel
            ? {
                clientHeight: panel.clientHeight,
                computedDisplay: getComputedStyle(panel).display,
                rect: panel.getBoundingClientRect().toJSON(),
              }
            : null,
        };
      });
      const stored = await extensionPage.evaluate(() =>
        chrome.storage.local.get(["settings", "transcache"]),
      );
      throw new Error(
        `Initial subtitle regression state did not become ready: ${JSON.stringify(
          {
            state,
            storedSettings: stored.settings,
            storedCacheEntries: Object.keys(stored.transcache || {}).length,
            pageDiagnostics,
          },
          null,
          2,
        )}`,
        { cause: error },
      );
    }

    const initial = await page.evaluate(() => {
      const items = Array.from(
        document.querySelectorAll("#dsh-sub-overlay .dsh-item"),
      );
      const list = document.querySelector("#dsh-sub-overlay .dsh-list");
      return {
        originals: items.map(
          (item) =>
            item.querySelector(".dsh-original")?.textContent?.trim() ?? "",
        ),
        translations: items.map(
          (item) =>
            item.querySelector(".dsh-translation")?.textContent?.trim() ?? "",
        ),
        activeCount: document.querySelectorAll(".dsh-item.active").length,
        bottomOriginal:
          document
            .querySelector("#dsh-bottom-captions .dsh-cap-original")
            ?.textContent?.trim() ?? "",
        clientHeight: list?.clientHeight ?? 0,
        scrollHeight: list?.scrollHeight ?? 0,
        bridgeEvents: window.__fixtureBridgeEvents || [],
        appStaysFirst:
          document.querySelector("ytd-app")?.parentElement === document.body &&
          document.body.firstElementChild === document.querySelector("ytd-app"),
      };
    });

    assert.deepEqual(initial.originals, ALL_FIXTURE_SENTENCES);
    assert.equal(new Set(initial.originals).size, initial.originals.length);
    assert.equal(
      initial.originals.some((text) => /chat replay|Wrong panel/i.test(text)),
      false,
    );
    assert.deepEqual(
      initial.translations,
      ALL_FIXTURE_SENTENCES.map((text) => FIXTURE_TRANSLATIONS[text]),
    );
    assert.equal(initial.activeCount, 0);
    assert.equal(initial.bottomOriginal, "");
    assert.ok(
      initial.bridgeEvents.some(
        (event) => event.type === "nudge" && event.ok === true,
      ),
      "the fixture should exercise the player subtitle nudge",
    );
    assert.ok(
      initial.bridgeEvents.some(
        (event) => event.type === "subtitle-loaded",
      ),
      "the fixture should exercise the page-bridge chat-track interception",
    );
    assert.equal(
      initial.appStaysFirst,
      true,
      "classic mode must not reparent or reorder ytd-app",
    );
    assert.ok(
      initial.scrollHeight > initial.clientHeight,
      "fixture transcript list must be scrollable",
    );

    await page.evaluate(() => {
      const video = document.querySelector("video");
      video.pause();
      video.currentTime = 32.5;
    });
    await page.waitForFunction(
      () => {
        const active = Array.from(
          document.querySelectorAll("#dsh-sub-overlay .dsh-item.active"),
        );
        const list = document.querySelector("#dsh-sub-overlay .dsh-list");
        const listRect = list?.getBoundingClientRect();
        const activeRect = active[0]?.getBoundingClientRect();
        return (
          active.length === 1 &&
          active[0]?.dataset.idx === "15" &&
          (list?.scrollTop ?? 0) > 0 &&
          Boolean(
            listRect &&
              activeRect &&
              activeRect.bottom > listRect.top &&
              activeRect.top < listRect.bottom,
          )
        );
      },
      null,
      { timeout: 5000 },
    );

    const playing = await page.evaluate(() => {
      const active = Array.from(
        document.querySelectorAll("#dsh-sub-overlay .dsh-item.active"),
      );
      const list = document.querySelector("#dsh-sub-overlay .dsh-list");
      const listRect = list?.getBoundingClientRect();
      const activeRect = active[0]?.getBoundingClientRect();
      return {
        activeCount: active.length,
        activeIndex: active[0]?.dataset.idx ?? "",
        scrollTop: list?.scrollTop ?? 0,
        activeVisible: Boolean(
          listRect &&
            activeRect &&
            activeRect.bottom > listRect.top &&
            activeRect.top < listRect.bottom,
        ),
        bottomOriginal:
          document
            .querySelector("#dsh-bottom-captions .dsh-cap-original")
            ?.textContent?.trim() ?? "",
        bottomTranslation:
          document
            .querySelector("#dsh-bottom-captions .dsh-cap-translation")
            ?.textContent?.trim() ?? "",
      };
    });
    assert.equal(playing.activeCount, 1);
    assert.equal(playing.activeIndex, "15");
    assert.ok(playing.scrollTop > 0);
    assert.equal(playing.activeVisible, true);
    assert.equal(playing.bottomOriginal, FIXTURE_SENTENCES[15]);
    assert.equal(
      playing.bottomTranslation,
      FIXTURE_TRANSLATIONS[FIXTURE_SENTENCES[15]],
    );

    await page.evaluate(() => {
      document.querySelector("video").currentTime = 41;
    });
    await page.waitForFunction(
      () =>
        document.querySelectorAll("#dsh-sub-overlay .dsh-item.active").length ===
          0 &&
        (document
          .querySelector("#dsh-bottom-captions .dsh-cap-original")
          ?.textContent?.trim() ?? "") === "",
      null,
      { timeout: 5000 },
    );

    await page.evaluate(() => {
      document.querySelector("video").currentTime = 8.5;
    });
    await page.waitForFunction(
      () => {
        const active = Array.from(
          document.querySelectorAll("#dsh-sub-overlay .dsh-item.active"),
        );
        return (
          active.length === 1 &&
          active[0]?.dataset.idx === "3" &&
          (document
            .querySelector("#dsh-bottom-captions .dsh-cap-original")
            ?.textContent?.trim() ?? "") === "Fixture sentence 3."
        );
      },
      null,
      { timeout: 5000 },
    );

    const captureHighlight = () =>
      page.evaluate(() => {
        const caption = document.querySelector(
          "#dsh-bottom-captions .dsh-cap-original",
        );
        const words = Array.from(
          document.querySelectorAll("#dsh-bottom-captions .dsh-word"),
        );
        const activeWord = caption?.querySelector(
          ".dsh-word.active-current",
        );
        const captionStyle = caption ? getComputedStyle(caption) : null;
        const wordStyle = activeWord ? getComputedStyle(activeWord) : null;
        const pseudoStyle = activeWord
          ? getComputedStyle(activeWord, "::after")
          : null;
        return {
          base: captionStyle?.getPropertyValue("--dsh-cap-base").trim() ?? "",
          highlight:
            captionStyle?.getPropertyValue("--dsh-cap-hl").trim() ?? "",
          textShadow: captionStyle?.textShadow ?? "",
          activeColor: wordStyle?.color ?? "",
          pseudoBackground: pseudoStyle?.backgroundImage ?? "",
          pseudoShadow: pseudoStyle?.textShadow ?? "",
          pseudoAnimation: pseudoStyle?.animationName ?? "",
          words: words.map((word) => ({
            text: word.dataset.follow ?? "",
            played: word.classList.contains("played"),
            active: word.classList.contains("active"),
            current: word.classList.contains("active-current"),
          })),
        };
      });

    await page.evaluate(() => {
      document.querySelector("video").currentTime = 8.9;
    });
    await page.waitForFunction(
      () =>
        Boolean(document.querySelector("#dsh-bottom-captions .dsh-word.played")) &&
        Boolean(document.querySelector("#dsh-bottom-captions .dsh-word.active-current")),
      null,
      { timeout: 5000 },
    );
    const legacyHighlight = await captureHighlight();
    assert.ok(legacyHighlight.words.some((word) => word.played));
    assert.ok(legacyHighlight.words.some((word) => word.current));
    assert.ok(legacyHighlight.words.some(
      (word) => !word.played && !word.active && !word.current,
    ));

    await page.waitForFunction(
      () => {
        const player = document.querySelector("#movie_player");
        const controls = player?.querySelector(".ytp-chrome-bottom");
        if (!player || !controls) return false;
        const playerRect = player.getBoundingClientRect();
        const controlsRect = controls.getBoundingClientRect();
        return (
          controlsRect.left >= playerRect.left - 0.5 &&
          controlsRect.right <= playerRect.right + 0.5 &&
          Math.abs(controlsRect.width - (playerRect.width - 24)) < 1.5
        );
      },
      null,
      { timeout: 5000 },
    );

    await page.locator("#dsh-stage-mode-btn").click();
    await page
      .locator('.dsh-mode-menu .dsh-menu-item[data-mode="learning"]')
      .click();
    await page.waitForFunction(
      () =>
        document
          .querySelector("#dsh-bottom-captions.video-overlay")
          ?.contains(document.querySelector(".dsh-word.active-current")) ?? false,
      null,
      { timeout: 5000 },
    );
    await page.waitForFunction(
      () => {
        const player = document.querySelector("#movie_player");
        const button = document.querySelector("#dsh-translate-btn");
        const bottom = player?.querySelector(".ytp-chrome-bottom");
        if (!player || !button || !bottom) return false;
        const playerRect = player.getBoundingClientRect();
        const buttonRect = button.getBoundingClientRect();
        const bottomRect = bottom.getBoundingClientRect();
        return (
          Math.abs(buttonRect.width - 36) < 0.5 &&
          buttonRect.left >= playerRect.left - 0.5 &&
          buttonRect.right <= playerRect.right + 0.5 &&
          bottomRect.left >= playerRect.left - 0.5 &&
          bottomRect.right <= playerRect.right + 0.5 &&
          Math.abs(bottomRect.width - (playerRect.width - 24)) < 1.5
        );
      },
      null,
      { timeout: 5000 },
    );
    const learningHighlight = await captureHighlight();
    assert.deepEqual(
      learningHighlight,
      legacyHighlight,
      "learning-mode caption highlight must match classic mode exactly",
    );
    const restoredUi = await page.evaluate(() => {
      const player = document.querySelector("#movie_player");
      const button = document.querySelector("#dsh-translate-btn");
      const bottom = player?.querySelector(".ytp-chrome-bottom");
      const rightControls = player?.querySelector(".ytp-right-controls-right");
      const fullscreen = player?.querySelector(".ytp-fullscreen-button");
      const bottomCaptions = document.querySelector("#dsh-bottom-captions");
      const stage = document.querySelector("#dsh-stage");
      const rect = (element) => element?.getBoundingClientRect().toJSON() ?? null;
      return {
        rootClasses: [...document.documentElement.classList],
        appStaysFirst:
          document.querySelector("ytd-app")?.parentElement === document.body &&
          document.body.firstElementChild === document.querySelector("ytd-app"),
        appNextSiblingIsStage:
          document.querySelector("ytd-app")?.nextElementSibling === stage,
        playerInlineStyle: {
          position: player?.style.position ?? "",
          left: player?.style.left ?? "",
          top: player?.style.top ?? "",
          width: player?.style.width ?? "",
          height: player?.style.height ?? "",
        },
        buttonParentIsRightControls: button?.parentElement === rightControls,
        buttonFollowsFullscreen: button?.previousElementSibling === fullscreen,
        buttonHasInStageClass: button?.classList.contains("in-stage") ?? false,
        buttonRect: rect(button),
        bottomRect: rect(bottom),
        playerRect: rect(player),
        stageDisplay: stage ? getComputedStyle(stage).display : "",
        stageClass: stage?.className ?? "",
        bottomCaptionParentIsPlayer:
          bottomCaptions?.parentElement === player,
        bottomCaptionIsOverlay:
          bottomCaptions?.classList.contains("video-overlay") ?? false,
        bottomCaptionDisplay: bottomCaptions
          ? getComputedStyle(bottomCaptions).display
          : "",
      };
    });
    assert.ok(restoredUi.rootClasses.includes("dsh-learning-mode"));
    assert.equal(restoredUi.rootClasses.includes("dsh-stage-active"), false);
    assert.equal(restoredUi.rootClasses.includes("dsh-legacy-mode"), false);
    assert.equal(restoredUi.appStaysFirst, true);
    assert.equal(restoredUi.appNextSiblingIsStage, false);
    assert.deepEqual(restoredUi.playerInlineStyle, {
      position: "",
      left: "",
      top: "",
      width: "",
      height: "",
    });
    assert.equal(restoredUi.stageDisplay, "none");
    assert.equal(restoredUi.stageClass, "");
    assert.equal(restoredUi.buttonParentIsRightControls, true);
    assert.equal(restoredUi.buttonFollowsFullscreen, true);
    assert.equal(restoredUi.buttonHasInStageClass, false);
    assert.ok(restoredUi.buttonRect);
    assert.ok(restoredUi.bottomRect);
    assert.ok(restoredUi.playerRect);
    assert.ok(
      Math.abs(restoredUi.buttonRect.width - 36) < 0.5,
      `entry button must keep its full 36px width: ${JSON.stringify(restoredUi.buttonRect)}`,
    );
    assert.ok(
      restoredUi.buttonRect.left >= restoredUi.playerRect.left - 0.5 &&
        restoredUi.buttonRect.right <= restoredUi.playerRect.right + 0.5,
      `entry button must stay inside the player: ${JSON.stringify(restoredUi)}`,
    );
    assert.ok(
      restoredUi.bottomRect.left >= restoredUi.playerRect.left - 0.5 &&
        restoredUi.bottomRect.right <= restoredUi.playerRect.right + 0.5,
      `native control bar must fit the restored player: ${JSON.stringify(restoredUi)}`,
    );
    assert.ok(
      Math.abs(
        restoredUi.bottomRect.width - (restoredUi.playerRect.width - 24),
      ) < 1.5,
      `native control bar width must be recalculated after leaving classic mode: ${JSON.stringify(restoredUi)}`,
    );
    assert.equal(restoredUi.bottomCaptionParentIsPlayer, true);
    assert.equal(restoredUi.bottomCaptionIsOverlay, true);
    assert.notEqual(restoredUi.bottomCaptionDisplay, "none");

    await page.evaluate(() => {
      document
        .querySelector('.dsh-mode-menu .dsh-menu-item[data-mode="legacy"]')
        ?.click();
    });
    await page.waitForFunction(
      () => document.documentElement.classList.contains("dsh-stage-active"),
      null,
      { timeout: 5000 },
    );
    await page.waitForTimeout(120);
    await page.evaluate(() => {
      const modeMenu = document.querySelector(".dsh-mode-menu");
      modeMenu?.querySelector('[data-mode="off"]')?.click();
      modeMenu?.querySelector('[data-mode="learning"]')?.click();
    });
    await page.waitForFunction(
      () => {
        const root = document.documentElement;
        const player = document.querySelector("#movie_player");
        const button = document.querySelector("#dsh-translate-btn");
        const controls = player?.querySelector(".ytp-chrome-bottom");
        if (
          !root.classList.contains("dsh-learning-mode") ||
          root.classList.contains("dsh-stage-active") ||
          root.classList.contains("dsh-legacy-mode") ||
          !player ||
          !button ||
          !controls
        ) {
          return false;
        }
        const playerRect = player.getBoundingClientRect();
        const buttonRect = button.getBoundingClientRect();
        const controlsRect = controls.getBoundingClientRect();
        return (
          button.parentElement ===
            player.querySelector(".ytp-right-controls-right") &&
          !button.classList.contains("in-stage") &&
          Math.abs(buttonRect.width - 36) < 0.5 &&
          buttonRect.left >= playerRect.left - 0.5 &&
          buttonRect.right <= playerRect.right + 0.5 &&
          controlsRect.left >= playerRect.left - 0.5 &&
          controlsRect.right <= playerRect.right + 0.5 &&
          Math.abs(controlsRect.width - (playerRect.width - 24)) < 1.5
        );
      },
      null,
      { timeout: 5000 },
    );
    const rapidRestoredUi = await page.evaluate(() => {
      const player = document.querySelector("#movie_player");
      const button = document.querySelector("#dsh-translate-btn");
      const bottom = player?.querySelector(".ytp-chrome-bottom");
      const captions = document.querySelector("#dsh-bottom-captions");
      return {
        buttonRect: button?.getBoundingClientRect().toJSON() ?? null,
        bottomRect: bottom?.getBoundingClientRect().toJSON() ?? null,
        playerRect: player?.getBoundingClientRect().toJSON() ?? null,
        buttonInStage: button?.classList.contains("in-stage") ?? true,
        playerInlineStyle: {
          position: player?.style.position ?? "",
          left: player?.style.left ?? "",
          top: player?.style.top ?? "",
          width: player?.style.width ?? "",
          height: player?.style.height ?? "",
        },
        captionParentIsPlayer: captions?.parentElement === player,
        captionIsOverlay:
          captions?.classList.contains("video-overlay") ?? false,
      };
    });
    assert.equal(rapidRestoredUi.buttonInStage, false);
    assert.deepEqual(rapidRestoredUi.playerInlineStyle, {
      position: "",
      left: "",
      top: "",
      width: "",
      height: "",
    });
    assert.ok(
      Math.abs(rapidRestoredUi.buttonRect.width - 36) < 0.5,
      `rapid off -> learning must preserve button width: ${JSON.stringify(rapidRestoredUi)}`,
    );
    assert.ok(
      rapidRestoredUi.buttonRect.left >=
        rapidRestoredUi.playerRect.left - 0.5 &&
        rapidRestoredUi.buttonRect.right <=
          rapidRestoredUi.playerRect.right + 0.5,
      `rapid off -> learning must keep the button inside the player: ${JSON.stringify(rapidRestoredUi)}`,
    );
    assert.ok(
      rapidRestoredUi.bottomRect.right <=
        rapidRestoredUi.playerRect.right + 0.5 &&
        Math.abs(
          rapidRestoredUi.bottomRect.width -
            (rapidRestoredUi.playerRect.width - 24),
        ) < 1.5,
      `rapid off -> learning must recalculate the native control bar: ${JSON.stringify(rapidRestoredUi)}`,
    );
    assert.equal(rapidRestoredUi.captionParentIsPlayer, true);
    assert.equal(rapidRestoredUi.captionIsOverlay, true);

    assert.equal(
      pageDiagnostics.filter((line) => line.startsWith("pageerror:")).length,
      0,
      pageDiagnostics.join("\n"),
    );
    return {
      sentences: initial.originals.length,
      translatedRows: initial.translations.length,
      scrollable: true,
      gapCleanup: true,
    };
  } finally {
    await page.close();
  }
};

export const runExtensionRegression = async () => {
  const workspace = await mkdtemp(join(tmpdir(), "translate-extension-"));
  const profile = join(workspace, "profile");
  let context;

  try {
    const launched = await launchExtension(profile, projectRoot);
    context = launched.context;
    const extensionPage = await context.newPage();
    await extensionPage.goto(
      `chrome-extension://${launched.extension.id}/options.html`,
      { waitUntil: "domcontentloaded" },
    );
    const manifest = await extensionPage.evaluate(() => chrome.runtime.getManifest());

    if (manifest.manifest_version !== 3) {
      throw new Error(
        `Expected an MV3 extension, received manifest version ${String(
          manifest.manifest_version,
        )}.`,
      );
    }
    if (manifest.background?.service_worker !== "background.js") {
      throw new Error("The unpacked extension did not expose background.js as its service worker.");
    }
    const subtitleRegression = await runSubtitleRegressionScenario(
      context,
      extensionPage,
    );

    return {
      manifestVersion: manifest.manifest_version,
      name: manifest.name,
      serviceWorker: manifest.background.service_worker,
      subtitleRegression,
    };
  } finally {
    if (context) {
      await context.close();
    }
    const resolvedWorkspace = resolve(workspace);
    const resolvedTemporaryRoot = resolve(tmpdir());
    const rel = relative(resolvedTemporaryRoot, resolvedWorkspace);
    if (rel && !rel.startsWith("..")) {
      await rm(resolvedWorkspace, { recursive: true, force: true });
    }
  }
};

const isMain = () => {
  const invoked = process.argv[1];
  return invoked !== undefined && resolve(invoked) === resolve(fileURLToPath(import.meta.url));
};

if (isMain()) {
  const result = await runExtensionRegression();
  console.log(
    `Extension regression passed: ${result.name}, MV${result.manifestVersion}, worker ${result.serviceWorker}; offline subtitle scenario translated ${result.subtitleRegression.translatedRows} rows with scroll and gap cleanup.`,
  );
}
