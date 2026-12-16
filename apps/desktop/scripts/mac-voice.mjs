import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// 按打包目标的实际架构构建。electron-builder 既会对单架构调用，也会在合并 universal 后调用。
export default function packageVoice({ electronPlatformName, appOutDir, packager }) {
  if (electronPlatformName !== "darwin") return;
  const name = packager.appInfo.productFilename;
  const contents = join(appOutDir, name + ".app", "Contents");
  const main = join(contents, "MacOS", name);
  const archs = execFileSync("lipo", ["-archs", main], { encoding: "utf8" }).trim().split(/\s+/);
  const sources = fileURLToPath(new URL("../src/main/abilities/", import.meta.url));
  const helper = join(contents, "Helpers", "Vela Voice.app");
  const bin = join(helper, "Contents", "MacOS", "zen-voice");
  const scratch = mkdtempSync(join(tmpdir(), "vela-voice-"));
  try {
    mkdirSync(join(helper, "Contents", "MacOS"), { recursive: true });
    copyFileSync(join(sources, "voice.plist"), join(helper, "Contents", "Info.plist"));
    const slices = archs.map((arch) => {
      if (arch !== "x86_64" && arch !== "arm64") throw new Error("Unknown macOS architecture: " + arch);
      const slice = join(scratch, arch);
      execFileSync("swiftc", [
        "-target", arch + "-apple-macosx12.0", "-O", "-o", slice, join(sources, "voice.swift"),
      ], { stdio: "inherit" });
      return slice;
    });
    execFileSync("lipo", ["-create", ...slices, "-output", bin]);
    execFileSync("codesign", ["--force", "--sign", "-", helper]);
    execFileSync("codesign", ["--verify", "--strict", helper]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
