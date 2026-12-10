/* Real Electron tray smoke; fake observations, no desktop input or user database. */
const { app, nativeImage } = require("electron");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const root = mkdtempSync(join(tmpdir(), "vela-cua-smoke-"));
app.setPath("userData", join(root, "profile"));
app.setName("Vela Computer Use Smoke");
const bundler = createRequire(require.resolve("electron-vite"))("esbuild");
const output = join(root, "computer-use.cjs");
bundler.buildSync({
  stdin: { contents: `export { ComputerUseController } from ${JSON.stringify(resolve(__dirname, "../src/main/computer-use-control.ts"))}; export { createComputerUseTray, buildComputerUseTrayMenu } from ${JSON.stringify(resolve(__dirname, "../src/main/computer-use-tray.ts"))}; export { NativeCuaBackend } from ${JSON.stringify(resolve(__dirname, "../src/main/abilities/cua-native.ts"))};`, resolveDir: resolve(__dirname, ".."), sourcefile: "cua-smoke.ts" },
  bundle: true, platform: "node", format: "cjs", outfile: output, external: ["electron"], logLevel: "silent",
});
const originalBitmap = nativeImage.createFromBitmap;
let images = 0;
nativeImage.createFromBitmap = (...args) => {
  const image = originalBitmap(...args);
  assert.equal(image.isEmpty(), false, "Tray image must decode with real Electron");
  assert.equal(image.getSize().width, process.platform === "darwin" ? 16 : 32);
  images++; return image;
};
const { ComputerUseController, createComputerUseTray, buildComputerUseTrayMenu, NativeCuaBackend } = require(output);
let tray;
let controller;
app.on("window-all-closed", event => event.preventDefault());
app.whenReady().then(async () => {
  let stopped = 0;
  const fixture = { ok: true, snapshotId: "fixture", app: { id: "fixture.app", name: "Fixture Editor" }, text: "No actual application is controlled" };
  controller = new ComputerUseController({ backend: {
    listApps: async () => ({ ok: true, apps: [fixture.app] }), selectApp: async () => fixture,
    observe: async () => fixture, act: async () => fixture,
  } });
  controller.setEnabled(true);
  const scope = controller.createScope({ sessionId: "fixture-chat", runId: "fixture-run", title: "Computer Use smoke fixture", onStop: () => { stopped++; } });
  const actions = { onStop: id => controller.stop(id), onStopAll: () => controller.stop(), onOpen: () => {}, onOpenSession: () => {}, onQuit: () => app.quit(), onError: cause => { throw cause; } };
  tray = createComputerUseTray(actions);
  controller.subscribe(state => tray.update(state));
  scope.beginRun(); await scope.selectApp("fixture.app");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(tray.available(), true, "Native system tray must be available on this desktop");
  assert.ok(images > 0);
  const menu = buildComputerUseTrayMenu(controller.state(), actions, "en-US");
  const stop = menu.find(item => item.label === "Computer Use").submenu.find(item => item.label === "Stop using Fixture Editor");
  assert.ok(stop);
  await stop.click();
  assert.equal(stopped, 1); assert.deepEqual(controller.state().sessions, []);
  assert.equal((await scope.observe()).ok, false);
  assert.equal((await scope.selectApp("fixture.app")).ok, false);
  // Read-only native probe: no application observation, input or OS permission prompt.
  const nativeProbe = await new NativeCuaBackend().probe();
  console.log(JSON.stringify({ ok: true, platform: process.platform, realTray: true, images, stopped, revoked: true, nativeProbe }));
  tray.destroy(); controller.dispose(); app.quit();
}).catch(cause => { console.error(cause); tray?.destroy(); controller?.dispose(); app.exit(1); });
app.on("will-quit", () => { nativeImage.createFromBitmap = originalBitmap; rmSync(root, { recursive: true, force: true }); });
