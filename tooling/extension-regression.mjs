import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { projectRoot } from "./build.mjs";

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

    return {
      manifestVersion: manifest.manifest_version,
      name: manifest.name,
      serviceWorker: manifest.background.service_worker,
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
    `Extension regression smoke passed: ${result.name}, MV${result.manifestVersion}, worker ${result.serviceWorker}.`,
  );
}
