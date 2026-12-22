import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const probeDirectory = join(projectRoot, "dist", "toolchain-probe");

const listFiles = (directory: string, prefix = ""): string[] => {
  const files: string[] = [];
  for (const name of readdirSync(directory).sort()) {
    const relativePath = prefix ? `${prefix}/${name}` : name;
    const absolutePath = join(directory, name);
    if (statSync(absolutePath).isDirectory()) {
      files.push(...listFiles(absolutePath, relativePath));
    } else {
      files.push(relativePath);
    }
  }
  return files;
};

const digestProbe = (): Array<[string, string]> => {
  return listFiles(probeDirectory).map((file) => {
    const contents = readFileSync(join(probeDirectory, file));
    return [file, createHash("sha256").update(contents).digest("hex")];
  });
};

describe("manifest entry build probe", () => {
  it("builds the active manifest scripts deterministically without changing manifest.json", () => {
    const manifestBefore = readFileSync(join(projectRoot, "manifest.json"));
    execFileSync(process.execPath, [join(projectRoot, "tooling", "build.mjs")], {
      cwd: projectRoot,
      stdio: "pipe",
    });
    const first = digestProbe();
    const firstManifest = readFileSync(join(probeDirectory, "build-manifest.json"), "utf8");

    execFileSync(process.execPath, [join(projectRoot, "tooling", "build.mjs")], {
      cwd: projectRoot,
      stdio: "pipe",
    });
    const second = digestProbe();
    const secondManifest = readFileSync(join(probeDirectory, "build-manifest.json"), "utf8");

    expect(first).toEqual(second);
    expect(firstManifest).toBe(secondManifest);
    expect(readFileSync(join(projectRoot, "manifest.json"))).toEqual(manifestBefore);
    expect(first.some(([file]) => file === "content.js")).toBe(true);
    expect(first.some(([file]) => file === "page-bridge.js")).toBe(true);
    expect(first.some(([file]) => file === "build-manifest.json")).toBe(true);

    const metadata = JSON.parse(secondManifest) as {
      entries: Array<{ source: string | null; output: string }>;
    };
    expect(metadata.entries.map((entry) => entry.source)).toEqual([
      "background.js",
      "common.js",
      "content.js",
      "page-bridge.js",
      "x-article-translate.js",
    ]);
    expect(metadata.entries.some((entry) => entry.output.startsWith("src/"))).toBe(
      false,
    );
  });
});

describe("verification pipeline", () => {
  it("keeps live and browser regressions in the default verify gate", () => {
    const packageJson = JSON.parse(
      readFileSync(join(projectRoot, "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };

    expect(packageJson.scripts?.["test:node"]).toContain(
      "test/live/*.test.mjs",
    );
    expect(packageJson.scripts?.["verify"]).toContain("npm run test:node");
    expect(packageJson.scripts?.["verify"]).toContain(
      "npm run test:regression",
    );
  });

  it("runs the complete verify gate in GitHub Actions", () => {
    const workflow = readFileSync(
      join(projectRoot, ".github", "workflows", "verify.yml"),
      "utf8",
    );

    expect(workflow).toContain("node-version-file: .nvmrc");
    expect(workflow).toContain("npm ci");
    expect(workflow).toContain(
      "npx playwright install --with-deps chromium",
    );
    expect(workflow).toContain("npm run verify");
  });
});
