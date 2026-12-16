// macOS only. Exercise the real helper against this process's private offline
// fixture. No user profile, arbitrary target, live model or global input.
const { app, BrowserWindow, screen } = require("electron");
const { createRequire } = require("node:module");
const { join, resolve } = require("node:path");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const assert = require("node:assert/strict");
const { setTimeout: wait } = require("node:timers/promises");

if (process.platform !== "darwin") {
  console.log("Skipped macOS Accessibility smoke on", process.platform);
  app.exit(0);
} else {
  const root = mkdtempSync(join(tmpdir(), "vela-pointer-fixture-"));
  app.setPath("userData", join(root, "profile"));
  const output = join(root, "native.cjs");
  createRequire(require.resolve("electron-vite"))("esbuild").buildSync({
    entryPoints: [resolve(__dirname, "../src/main/abilities/cua-native.ts")],
    bundle: true, platform: "node", format: "cjs", outfile: output, external: ["electron"],
  });
  const { NativeCuaBackend } = require(output);
  app.on("will-quit", () => rmSync(root, { recursive: true, force: true }));
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ width: 360, height: 200, frame: false, show: false,
      webPreferences: { sandbox: true, contextIsolation: true } });
    app.setAccessibilitySupportEnabled(true);
    const title = "Vela-CUA-Fixture-" + process.pid;
    const html = `<meta charset="utf-8"><title>${title}</title>
      <style>body{margin:0}button{width:180px;height:100px}</style>
      <button onclick="window.hits++">Vela test only</button><input id="draft">
      <script>window.hits=0</script>`;
    await win.loadURL("data:text/html," + encodeURIComponent(html));
    win.showInactive();
    await wait(500);
    const backend = new NativeCuaBackend();
    const { apps } = await backend.listApps();
    const own = apps.find(a => a.pid === process.pid);
    assert(own && apps.filter(a => a.id === own.id).length === 1, "Need unique fixture identifier");
    let state = await backend.observe(own.id);
    const before = screen.getCursorScreenPoint();
    assert.equal(win.isFocused(), false);
    async function act(action) {
      assert(state.ok, state.error);
      assert.equal(state.app.pid, process.pid);
      assert.equal(state.window?.title, title);
      state = await backend.act(own.id, { ...action, snapshotId: state.snapshotId });
      assert(state.ok, state.error);
      await wait(150);
      assert.deepEqual(screen.getCursorScreenPoint(), before, "Pointer changed during smoke");
      assert.equal(win.isFocused(), false, "Fixture took focus");
    }
    await act({ type: "move", x: 72, y: 54 });
    await act({ type: "click", x: 72, y: 54 });
    assert.equal(await win.webContents.executeJavaScript("window.hits"), 1);
    const field = state.elements.find(e => e.role === "AXTextField" && e.editable);
    assert(field, "No editable fixture field");
    await act({ type: "type", text: "测试 Vela", elementId: field.id });
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('input').value"), "测试 Vela");
    console.log("Background click and text entry passed. Cursor unchanged. Test window stayed inactive.");
    app.quit();
  }).catch(error => { console.error(error.message); app.exit(1); });
}
