import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  imageMediaTypeOf,
  inspectImageFile,
  MAX_IMAGE_BYTES,
  readImageBase64,
  screenshotCacheDir,
} from "./index.ts";

/** viewImage 的前置校验（路径白名单 / 类型 / 大小），失败原因带稳定前缀码 */

const roots: string[] = [];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeRoot(prefix = "vela-img-"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function toSlashPath(path: string): string {
  return path.replace(/\\/g, "/");
}

describe("inspectImageFile", () => {
  it("工作区内图片：返回展示路径、MIME 与字节数，可按绝对路径读出 base64", async () => {
    const root = await makeRoot();
    await mkdir(join(root, "shots"));
    await writeFile(join(root, "shots", "a.png"), PNG);

    const info = await inspectImageFile(root, "shots/a.png");
    assert.deepEqual(info, {
      path: "shots/a.png",
      absolutePath: toSlashPath(join(root, "shots/a.png")),
      mediaType: "image/png",
      bytes: PNG.length,
    });
    assert.equal(await readImageBase64(info.absolutePath), PNG.toString("base64"));
  });

  it("allowedDirs 注入：截图缓存目录（默认 ~/.vela/cache/screenshots）内的图片放行", async () => {
    const root = await makeRoot();
    // 默认白名单只含工作区与真实截图目录；用注入目录模拟后者，避免写用户 cache
    const screenshots = await makeRoot("vela-shots-");
    await writeFile(join(screenshots, "vela-browser-1.png"), PNG);

    await assert.rejects(
      inspectImageFile(root, join(screenshots, "vela-browser-1.png")),
      /not_allowed_path/,
    );
    const info = await inspectImageFile(root, join(screenshots, "vela-browser-1.png"), {
      allowedDirs: [screenshots],
    });
    assert.equal(info.mediaType, "image/png");
    assert.equal(
      screenshotCacheDir(),
      toSlashPath(join(homedir(), ".vela", "cache", "screenshots")),
    );
  });

  it("类型白名单：gif/非图片按 unsupported_type 拒绝", async () => {
    const root = await makeRoot();
    await writeFile(join(root, "anim.gif"), PNG);
    await writeFile(join(root, "notes.md"), "text");
    await assert.rejects(inspectImageFile(root, "anim.gif"), /unsupported_type/);
    await assert.rejects(inspectImageFile(root, "notes.md"), /unsupported_type/);
    assert.equal(imageMediaTypeOf("A.JPEG"), "image/jpeg");
    assert.equal(imageMediaTypeOf("a.webp"), "image/webp");
    assert.equal(imageMediaTypeOf("a.gif"), undefined);
  });

  it("超过 8MB 按 too_large 拒绝", async () => {
    const root = await makeRoot();
    await writeFile(join(root, "huge.png"), Buffer.alloc(MAX_IMAGE_BYTES + 1, 0x61));
    await assert.rejects(inspectImageFile(root, "huge.png"), /too_large/);
  });

  it("工作区外的绝对路径按 not_allowed_path 拒绝；缺失文件报 file not found", async () => {
    const root = await makeRoot();
    const outside = await makeRoot("vela-img-outside-");
    await writeFile(join(outside, "pic.png"), PNG);
    await assert.rejects(inspectImageFile(root, join(outside, "pic.png")), /not_allowed_path/);
    await assert.rejects(inspectImageFile(root, "missing.png"), /file not found/);
  });
});
