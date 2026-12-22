import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

export const projectRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
);

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const toPosix = (value) => value.split(sep).join("/");

const assertInside = (root, candidate, label) => {
  const rel = relative(root, candidate);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`${label} must be inside ${root}.`);
  }
};

const normalizeEntry = (entry) => {
  if (
    typeof entry !== "string" ||
    entry.length === 0 ||
    isAbsolute(entry) ||
    entry.split(/[\\/]/u).includes("..")
  ) {
    throw new Error(`Unsafe manifest entry: ${String(entry)}`);
  }
  return toPosix(entry);
};

export const listManifestScriptEntries = (manifest) => {
  const entries = new Set();
  const add = (value) => entries.add(normalizeEntry(value));

  if (manifest.background?.service_worker) {
    add(manifest.background.service_worker);
  }
  for (const contentScript of manifest.content_scripts ?? []) {
    for (const script of contentScript.js ?? []) {
      add(script);
    }
  }
  for (const resourceGroup of manifest.web_accessible_resources ?? []) {
    for (const resource of resourceGroup.resources ?? []) {
      if (resource.endsWith(".js")) {
        add(resource);
      }
    }
  }

  return [...entries].sort();
};

const readManifest = async (root) => {
  const manifestPath = join(root, "manifest.json");
  const source = await readFile(manifestPath, "utf8");
  return {
    source,
    value: JSON.parse(source),
  };
};

export const buildManifestProbe = async ({
  root = projectRoot,
  outDir = join(root, "dist", "toolchain-probe"),
} = {}) => {
  const absoluteRoot = resolve(root);
  const absoluteOutDir = resolve(outDir);
  const { source: manifestSource, value: manifest } =
    await readManifest(absoluteRoot);
  const entries = listManifestScriptEntries(manifest);

  if (entries.length === 0) {
    throw new Error("manifest.json does not reference any scripts.");
  }

  const result = await build({
    absWorkingDir: absoluteRoot,
    entryPoints: entries,
    outbase: absoluteRoot,
    outdir: absoluteOutDir,
    bundle: false,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    charset: "utf8",
    legalComments: "none",
    sourcemap: false,
    minify: false,
    treeShaking: false,
    logLevel: "silent",
  });

  const files = [];
  for (const output of result.outputFiles) {
    const outputPath = resolve(output.path);
    assertInside(absoluteOutDir, outputPath, "Build output");
    const relativeOutput = toPosix(relative(absoluteOutDir, outputPath));
    const contents = Buffer.from(output.contents);
    files.push({
      output: relativeOutput,
      bytes: contents.byteLength,
      sha256: sha256(contents),
      contents,
    });
  }
  files.sort((left, right) => left.output.localeCompare(right.output));

  const metadata = {
    schemaVersion: 1,
    kind: "manifest-entry-build-probe",
    production: false,
    sourceManifestSha256: sha256(Buffer.from(manifestSource, "utf8")),
    entries: files.map(({ output, bytes, sha256: digest }) => ({
      source: entries
        .filter((entry) => output === entry)
        .at(0) ?? null,
      output,
      bytes,
      sha256: digest,
    })),
  };

  await mkdir(absoluteOutDir, { recursive: true });
  await Promise.all(
    files.map(async (file) => {
      const destination = resolve(absoluteOutDir, file.output);
      assertInside(absoluteOutDir, destination, "Build destination");
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, file.contents);
    }),
  );
  await writeFile(
    join(absoluteOutDir, "build-manifest.json"),
    `${JSON.stringify(metadata, null, 2)}\n`,
    "utf8",
  );

  return metadata;
};

const resetProbeDirectory = (root) => {
  const distRoot = resolve(root, "dist");
  const probeDirectory = resolve(distRoot, "toolchain-probe");
  assertInside(distRoot, probeDirectory, "Probe directory");
  rmSync(probeDirectory, { recursive: true, force: true });
  return probeDirectory;
};

const isMain = () => {
  const invoked = process.argv[1];
  return invoked !== undefined && pathToFileURL(resolve(invoked)).href === import.meta.url;
};

if (isMain()) {
  const outDir = resetProbeDirectory(projectRoot);
  const metadata = await buildManifestProbe({ outDir });
  console.log(
    `Built ${metadata.entries.length} manifest entry probe files in ${toPosix(
      relative(projectRoot, outDir),
    )}. manifest.json was not modified.`,
  );
}
