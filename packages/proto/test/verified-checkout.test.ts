import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifiedProtoCheckout } from "../verified-checkout.js";

let root: string;
let pin: string;
let snapshot: string;
const git = (...args: string[]) => {
  const result = Bun.spawnSync(["git", "-C", root, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "proto-verified-checkout-"));
  git("init", "-q");
  await mkdir(join(root, "api", "proto", "common"), { recursive: true });
  await writeFile(join(root, "api", "proto", "common", "a.proto"), 'syntax = "proto3";\n');
  await writeFile(join(root, ".gitignore"), "*.ignored\n");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "proto pin");
  pin = git("rev-parse", "HEAD");
  snapshot = join(root, "snapshot");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("clean pinned proto tree is accepted", async () => {
  expect(await verifiedProtoCheckout(root, pin, snapshot)).toBe(snapshot);
  const source = join(root, "api", "proto", "common", "a.proto");
  const verified = join(snapshot, "common", "a.proto");
  expect(await readFile(verified, "utf8")).toBe(await readFile(source, "utf8"));
  await writeFile(source, "modified after verification");
  expect(await readFile(verified, "utf8")).toBe('syntax = "proto3";\n');
});

test("wrong source commit is rejected", async () => {
  await expect(verifiedProtoCheckout(root, "0".repeat(40), snapshot)).rejects.toThrow("expected pinned commit");
});

test("modified tracked bytes are rejected", async () => {
  await writeFile(join(root, "api", "proto", "common", "a.proto"), "changed");
  await expect(verifiedProtoCheckout(root, pin, snapshot)).rejects.toThrow("does not match pinned Git blob");
});

test("omitted tracked files are rejected", async () => {
  await rm(join(root, "api", "proto", "common", "a.proto"));
  await expect(verifiedProtoCheckout(root, pin, snapshot)).rejects.toThrow("Missing pinned proto files");
});

test("untracked and ignored files are rejected", async () => {
  await writeFile(join(root, "api", "proto", "extra.ignored"), "untrusted");
  await expect(verifiedProtoCheckout(root, pin, snapshot)).rejects.toThrow("Unexpected proto file");
});

test("a symlink is rejected even if its target has the expected bytes", async () => {
  const path = join(root, "api", "proto", "common", "a.proto");
  await writeFile(join(root, "target"), 'syntax = "proto3";\n');
  await rm(path);
  await symlink(join(root, "target"), path);
  await expect(verifiedProtoCheckout(root, pin, snapshot)).rejects.toThrow("Unexpected non-regular proto file");
});

test("a symlink replacing the proto root is rejected", async () => {
  const path = join(root, "api", "proto");
  await rename(path, join(root, "target"));
  await symlink(join(root, "target"), path);
  await expect(verifiedProtoCheckout(root, pin, snapshot)).rejects.toThrow("Unexpected non-directory proto path");
});
