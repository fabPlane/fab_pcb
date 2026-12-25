// CI already has api/proto in its sparse checkout. Validate that exact tree's
// raw file bytes against Git object IDs without reading any unrelated blobs.
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

function git(src: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", src, ...args]);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

export async function verifiedProtoCheckout(src: string, pin: string, destination: string): Promise<string> {
  const head = git(src, ["rev-parse", "HEAD"]).trim();
  if (!pin || head !== pin) throw new Error(`KiCad checkout is ${head}, expected pinned commit ${pin}`);
  const protoDir = join(src, "api", "proto");
  for (const dir of [join(src, "api"), protoDir]) {
    if (!(await lstat(dir)).isDirectory()) throw new Error(`Unexpected non-directory proto path: ${dir}`);
  }
  const expected = new Map<string, string>();
  const tree = git(src, ["ls-tree", "-r", "-z", head, "--", "api/proto"]);
  for (const line of tree.split("\0").filter(Boolean)) {
    const separator = line.indexOf("\t");
    const [mode, type, id] = line.slice(0, separator).split(" ");
    const path = line.slice(separator + 1);
    if (type !== "blob" || (mode !== "100644" && mode !== "100755") || !id || !path.startsWith("api/proto/")) {
      throw new Error(`Unexpected entry in pinned proto tree: ${line}`);
    }
    expected.set(path, id);
  }
  if (expected.size === 0) throw new Error("Pinned commit contains no api/proto files");

  // Include every file, even Git-ignored files, and reject symlinks or special
  // files. A sparse checkout that omitted a tracked file cannot pass.
  for (const entry of await readdir(protoDir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    const name = relative(src, path).split("\\").join("/");
    if (!entry.isFile()) throw new Error(`Unexpected non-regular proto file: ${name}`);
    const object = expected.get(name);
    if (!object) throw new Error(`Unexpected proto file: ${name}`);
    const bytes = await readFile(path);
    const algorithm = object.length === 40 ? "sha1" : object.length === 64 ? "sha256" : null;
    if (!algorithm) throw new Error(`Unsupported Git object ID: ${object}`);
    const actual = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    if (actual !== object) throw new Error(`Proto file does not match pinned Git blob: ${name}`);
    // Generate from the bytes we actually checked, not a later read of the worktree.
    const snapshot = join(destination, relative(protoDir, path));
    await mkdir(dirname(snapshot), { recursive: true });
    await writeFile(snapshot, bytes, { flag: "wx" });
    expected.delete(name);
  }
  if (expected.size) throw new Error(`Missing pinned proto files: ${[...expected.keys()].join(", ")}`);
  return destination;
}
