import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildManifestProbe, projectRoot } from "./build.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const listFiles = async (directory, prefix = "") => {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(join(directory, entry.name), relativePath)));
    } else if (entry.isFile()) {
      files.push(relativePath);
    }
  }
  return files;
};

const directoryDigest = async (directory) => {
  const files = await listFiles(directory);
  const records = [];
  for (const file of files) {
    const contents = await readFile(join(directory, file));
    records.push([file, contents.byteLength, sha256(contents)]);
  }
  return {
    files: records,
    digest: sha256(JSON.stringify(records)),
  };
};

export const checkBuildDeterminism = async (root = projectRoot) => {
  const workspace = await mkdtemp(join(tmpdir(), "translate-build-check-"));
  const firstDirectory = join(workspace, "first");
  const secondDirectory = join(workspace, "second");

  try {
    const first = await buildManifestProbe({
      root,
      outDir: firstDirectory,
    });
    const second = await buildManifestProbe({
      root,
      outDir: secondDirectory,
    });
    if (JSON.stringify(first) !== JSON.stringify(second)) {
      throw new Error("Build metadata differed between repeated builds.");
    }

    const firstDigest = await directoryDigest(firstDirectory);
    const secondDigest = await directoryDigest(secondDirectory);
    if (firstDigest.digest !== secondDigest.digest) {
      throw new Error("Built file contents differed between repeated builds.");
    }

    return {
      files: firstDigest.files.length,
      digest: firstDigest.digest,
      entries: first.entries.length,
    };
  } finally {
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
  return invoked !== undefined && pathToFileURL(resolve(invoked)).href === import.meta.url;
};

if (isMain()) {
  const summary = await checkBuildDeterminism();
  console.log(
    `Deterministic probe build passed: ${summary.entries} entries, ${summary.files} files, digest ${summary.digest}.`,
  );
}
