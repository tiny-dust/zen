/* Run after electron-vite build: electron scripts/agent-process-smoke.cjs.
 * Uses only a temporary workspace, an in-memory persistence fixture and a loopback model.
 * It never opens the user's SQLite database, loads credentials or executes shell tools.
 */
const { app, utilityProcess } = require("electron");
const { createServer } = require("node:http");
const { mkdtempSync, mkdirSync, readdirSync, rmSync, existsSync, readFileSync, writeFileSync, truncateSync, statSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { createRequire, Module } = require("node:module");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const assert = require("node:assert/strict");

const output = resolve(__dirname, "../out/main");
const shared = readdirSync(join(output, "chunks")).find((name) => name.startsWith("agent-process-types-"));
if (!shared) throw new Error("Build the Electron app first");
const { AgentRpc } = require(join(output, "chunks", shared));
const fixtureRoot = mkdtempSync(join(tmpdir(), "vela-agent-process-smoke-"));
const workspace = join(fixtureRoot,"project");
mkdirSync(workspace);
execFileSync("git",["init","-q",workspace]);
writeFileSync(join(workspace,"fixture.txt"),"initial");
execFileSync("git",["add","."],{cwd:workspace});
execFileSync("git",["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","initial"],{cwd:workspace});
// Bundle the real host coordinator into the temporary fixture, without starting the app
// entry or initializing its database. The worker below uses this exact production logic.
const buildRequire=createRequire(require.resolve("electron-vite"));
const coordinatorBundle=join(fixtureRoot,"coordinator.cjs");
buildRequire("esbuild").buildSync({stdin:{contents:`export { WorkspaceCoordinator } from ${JSON.stringify(resolve(__dirname,"../src/main/workspace-control.ts"))}; export { AutomaticIsolationManager } from ${JSON.stringify(resolve(__dirname,"../src/main/workspace-auto-isolation.ts"))};`,resolveDir:resolve(__dirname,".."),sourcefile:"smoke-host.ts"},bundle:true,platform:"node",format:"cjs",outfile:coordinatorBundle,external:["electron","better-sqlite3"],logLevel:"silent"});
const coordinatorModule=new Module(coordinatorBundle,module);
coordinatorModule.filename=coordinatorBundle;
coordinatorModule.paths=module.paths;
coordinatorModule._compile(readFileSync(coordinatorBundle,"utf8"),coordinatorBundle);
const coordinator=new coordinatorModule.exports.WorkspaceCoordinator();
const isolation=new coordinatorModule.exports.AutomaticIsolationManager(coordinator,join(fixtureRoot,"copies"));
app.setPath("userData", join(fixtureRoot, "profile"));
app.setName("Vela Agent Smoke");
const children = new Set();
const counts = new Map();
const pendingRequests = new Map();
let failedChildDisconnected = false;

function chunk(delta, finish = null) {
  return { id: "smoke", object: "chat.completion.chunk", created: 1, model: "smoke", choices: [{ index: 0, delta, finish_reason: finish }] };
}
const server = createServer((request, response) => {
  let rawBody = "";
  request.on("data", (data) => { rawBody += data; });
  request.on("end", () => {
    const mode = request.url.split("/")[1];
    pendingRequests.get(mode)?.();
    if (mode === "hang" || mode === "kill") return;
    const count = (counts.get(mode) ?? 0) + 1;
    counts.set(mode, count);
    if (mode === "parent-error-child") {
      const body = JSON.parse(rawBody);
      const isChild = body.messages?.some((message) => message.role === "user" && message.content === "fixture-failing-parent-child");
      const key = isChild ? "failed-child" : "failed-parent";
      const attempt = (counts.get(key) ?? 0) + 1;
      counts.set(key, attempt);
      if (isChild && attempt === 1) {
        response.once("close", () => { failedChildDisconnected = true; });
        return;
      }
      if (!isChild && attempt === 2) {
        const failAfterChildStarts = () => {
          if (!counts.has("failed-child")) { setTimeout(failAfterChildStarts, 10); return; }
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "Our servers are currently overloaded. Please try again later.", type: "invalid_request_error" } }));
        };
        failAfterChildStarts();
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const parts = !isChild && attempt === 1
        ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: "spawn-error-child", type: "function", function: { name: "spawnAgent", arguments: JSON.stringify({ name: "failure-child", task: "fixture-failing-parent-child" }) } }] }), chunk({}, "tool_calls")]
        : [chunk({ role: "assistant", content: isChild ? "recovered-child-proof" : "parent-recovered-after-error" }), chunk({}, "stop")];
      for (const part of parts) response.write(`data: ${JSON.stringify(part)}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const writes = mode.startsWith("write-");
    let parts = count === 1 ? [
      chunk({ role: "assistant", tool_calls: [{ index: 0, id: "fixture-1", type: "function", function: { name: writes ? "writeFile" : "browserStatus", arguments: writes ? JSON.stringify({path:`${mode}.txt`,content:"authorized-write"}) : "{}" } }] }),
      chunk({}, "tool_calls"),
    ] : [chunk({ role: "assistant", content: "isolated-agent-ok" }), chunk({}, "stop")];
    if (mode === "inspection" || mode === "fatal-track" || mode === "external-file") {
      const name = mode === "external-file" ? "writeFile" : "runTerminal";
      const input = mode === "external-file" ? { path: join(fixtureRoot, "global-skills", "SKILL.md"), content: "approved-external-skill" } : { command: "node --version" };
      if (count === 1) parts = [chunk({ role: "assistant", tool_calls: [{ index: 0, id: "fixture-1", type: "function", function: { name, arguments: JSON.stringify(input) } }] }), chunk({}, "tool_calls")];
    }
    if (mode.startsWith("discussion-")) {
      parts = count === 1
        ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: "discuss-1", type: "function", function: { name: "discuss", arguments: JSON.stringify({ topic: "fixture-discussion", memberIds: ["expert-a", "expert-b"], rounds: 1 }) } }] }), chunk({}, "tool_calls")]
        : [chunk({ role: "assistant", content: "discussion-result-verified" }), chunk({}, "stop")];
    }
    if (mode === "orphan-child") {
      const body = JSON.parse(rawBody);
      const childRequest = body.messages?.some((message) => message.role === "user" && message.content === "fixture-child-proof");
      if (childRequest) parts = [chunk({ role: "assistant", content: "child-proof-result" }), chunk({}, "stop")];
      else {
        const parentCount = (counts.get("orphan-parent") ?? 0) + 1;
        counts.set("orphan-parent", parentCount);
        parts = parentCount === 1
          ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: "spawn-1", type: "function", function: { name: "spawnAgent", arguments: JSON.stringify({ name: "fixture-child", task: "fixture-child-proof" }) } }] }), chunk({}, "tool_calls")]
          : [chunk({ role: "assistant", content: parentCount === 2 ? "parent-initial-draft" : "parent-verified-child-proof" }), chunk({}, "stop")];
      }
    }
    for (const part of parts) response.write(`data: ${JSON.stringify(part)}\n\n`);
    response.end("data: [DONE]\n\n");
  });
});

function bounded(promise, label, timeoutMs = 15_000) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

async function launch(mode, baseUrl, permissionMode = "full") {
  const child = utilityProcess.fork(join(output, "agent-worker.js"), [], { serviceName: "Vela Agent smoke", stdio: "inherit" });
  children.add(child);
  const rpc = new AgentRpc((message) => child.postMessage(message));
  const events = [];
  let browserCalls = 0;
  let saved = 0;
  let grants = 0;
  let completed = 0;
  let discussionStartedAt = 0;
  let discussionPolls = 0;
  let discussionCancels = 0;
  let discussionActive = false;
  let fatalMessage = "";
  const historyWrites = [];
  let readyResolve;
  const ready = new Promise((resolveReady) => { readyResolve = resolveReady; });
  const exited = new Promise((resolveExit) => child.once("exit", () => {
    children.delete(child);
    rpc.close("smoke worker exited");
    resolveExit();
  }));
  child.on("message", (message) => {
    if (rpc.receive(message)) return;
    if (message.kind === "ready") readyResolve();
    if (message.kind === "fatal") { fatalMessage = message.message; child.kill(); }
    if (message.kind === "event") {
      if (message.event.type === "done" && message.event.reason === "stop") assert.ok(saved > 0, "done preceded persistence ack");
      events.push(message.event);
    }
  });
  rpc.handle("browserBridge.status", () => { browserCalls += 1; return { state: "stopped", url: "", title: "fixture browser" }; });
  if (mode === "fatal-track") {
    rpc.handle("servicesBridge.track", () => { throw new Error("fixture command registration failed"); });
    rpc.handle("servicesBridge.settle", () => undefined);
  }
  if (mode.startsWith("discussion-")) {
    rpc.handle("discussionBridge.start", ([input]) => {
      assert.equal(input.topic, "fixture-discussion");
      assert.deepEqual(input.memberIds, ["expert-a", "expert-b"]);
      assert.equal(discussionStartedAt, 0, "discussion must start exactly once");
      discussionStartedAt = Date.now();
      discussionActive = true;
      return { id: `owned-${mode}` };
    });
    rpc.handle("discussionBridge.status", ([id]) => {
      assert.equal(id, `owned-${mode}`, "worker must poll only its own discussion");
      discussionPolls++;
      if (mode === "discussion-long" && Date.now() - discussionStartedAt >= 31_000) {
        discussionActive = false;
        return { done: true, status: "completed", outcome: {
          topic: "fixture-discussion", status: "completed", rounds: 1, completedRounds: 1,
          members: ["Architecture", "Validation"],
          conclusion: { consensus: ["discussion-proof-result"], disagreements: [], actions: [], openQuestions: [] }, absent: [],
        } };
      }
      return { done: false, status: "running" };
    });
    rpc.handle("discussionBridge.cancel", ([id]) => {
      assert.equal(id, `owned-${mode}`, "cancel must not touch another run's discussion");
      discussionCancels++;
      discussionActive = false;
    });
  }
  const automatic = mode === "write-isolated" ? isolation.bridge(`smoke-${mode}`, workspace) : undefined;
  if (automatic) {
    await automatic.activate();
    for (const name of ["resolvePath", "prepare", "mappings"]) rpc.handle(`mutationBridge.${name}`, (args) => {
      if (name === "prepare") grants++;
      return automatic[name](...args);
    });
  }
  rpc.handle("mutationBridge.begin", ([paths,kind,scope]) => {
    grants++;
    if (mode === "inspection") throw new Error("An inspection must not request a mutation baseline");
    return coordinator.begin({ownerId:`smoke-${mode}`,workspaceRoot:workspace,paths,kind,authorizedExternal:scope?.authorizedExternal});
  });
  rpc.handle("mutationBridge.finish", async ([token,success]) => {
    assert.equal(typeof token,"string"); assert.equal(success,true);
    if (automatic) await automatic.finish(token,success); else await coordinator.finish(token,success); completed++;
  });
  rpc.handle("modelHistoryStore.append", async ([messages]) => {
    historyWrites.push({ kind: "append", messages: structuredClone(messages) });
    await new Promise((done) => setTimeout(done, 5));
    if (mode === "disk-error") throw new Error("fixture-disk-full");
    saved += 1;
  });
  rpc.handle("modelHistoryStore.rewrite", ([history]) => {
    historyWrites.push({ kind: "rewrite", messages: structuredClone(history.messages) });
    saved += 1;
  });
  await bounded(ready, "worker ready");
  await rpc.call("session.init", [{
    sessionId: `smoke-${mode}`, workspaceRoot: workspace, protocol: "openai-chat", baseUrl: `${baseUrl}/${mode}`,
    apiKey: "smoke-only", model: "smoke", permissionMode, systemPrompt: "Use the fixture browserStatus then answer.",
    multiAgent: mode === "orphan-child" || mode === "parent-error-child", skills: [], hasModelFetch: false, hasApprovalGate: false,
    collaborationEnabled: mode.startsWith("discussion-"),
    bridges: { browserBridge: ["status"], modelHistoryStore: ["append", "rewrite"], mutationBridge:automatic ? ["begin","finish","prepare","resolvePath","mappings"] : ["begin","finish"], ...(mode === "fatal-track" ? { servicesBridge: ["track", "settle"] } : {}), ...(mode.startsWith("discussion-") ? { discussionBridge: ["start", "status", "cancel"] } : {}) },
  }]);
  return { child, rpc, events, exited, historyWrites, browserCalls: () => browserCalls, grants:()=>grants, completed:()=>completed, automatic,
    fatal: () => fatalMessage,
    discussion: () => ({ startedAt: discussionStartedAt, polls: discussionPolls, cancels: discussionCancels, active: discussionActive }),
  };
}

app.whenReady().then(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const healthy = await launch("healthy", baseUrl);
  await bounded(healthy.rpc.call("session.start", ["Check browser status", []], { timeoutMs: 0 }), "healthy run");
  assert.equal(healthy.browserCalls(), 1);
  assert.ok(healthy.events.some((event) => event.type === "delta" && event.text.includes("isolated-agent-ok")));
  assert.ok(healthy.events.some((event) => event.type === "done" && event.reason === "stop"));
  assert.deepEqual(healthy.historyWrites[0], { kind: "rewrite", messages: [] }, "queued rewrite must snapshot messages before the new user turn");
  assert.equal(healthy.historyWrites.flatMap((write) => write.messages).filter((message) => message.role === "user" && message.content === "Check browser status").length, 1, "current user turn must be persisted once");
  healthy.child.kill(); await healthy.exited;
  console.log("PASS real utilityProcess: model stream, browser RPC, ordered persistence, done");

  const inspection = await launch("inspection", baseUrl);
  await bounded(inspection.rpc.call("session.start", ["Check node version", []], { timeoutMs: 0 }), "inspection run");
  assert.equal(inspection.grants(), 0, "Node version probe cannot be blocked by repository ownership or backups");
  assert.ok(inspection.events.some((event) => event.type === "tool_end" && event.toolName === "runTerminal" && event.ok));
  inspection.child.kill(); await inspection.exited;
  console.log("PASS real worker: node version probe skips mutation isolation");

  const badRegistration = await launch("fatal-track", baseUrl);
  await bounded(badRegistration.rpc.call("session.start", ["Probe node and fail command registration", []], { timeoutMs: 0 }).catch(() => undefined), "fatal registration terminates worker");
  await bounded(badRegistration.exited, "fatal worker exit");
  assert.ok(badRegistration.fatal().includes("命令进程登记失败"), "failed registration must escalate to host supervision, not only emit an ordinary error");
  assert.equal(badRegistration.events.some((event) => event.type === "done" && event.reason === "stop"), false);
  console.log("PASS real worker: failed command registration escalates to fatal supervision and stops the worker");

  mkdirSync(join(fixtureRoot, "global-skills"));
  const external = await launch("external-file", baseUrl);
  await bounded(external.rpc.call("session.start", ["Update the approved external skill fixture", []], { timeoutMs: 0 }), "external skill run");
  assert.equal(readFileSync(join(fixtureRoot, "global-skills", "SKILL.md"), "utf8"), "approved-external-skill");
  external.child.kill(); await external.exited;
  console.log("PASS real worker: approved external skill write carries scope through RPC");

  const orphan = await launch("orphan-child", baseUrl);
  await bounded(orphan.rpc.call("session.start", ["Delegate then verify the child result", []], { timeoutMs: 0 }), "parent starts child");
  await bounded(new Promise((done) => {
    const poll = () => orphan.events.some((event) => event.type === "done" && !event.phase) ? done() : setTimeout(poll, 10);
    poll();
  }), "parent receives child result");
  assert.ok(orphan.events.some((event) => event.type === "delta" && event.text.includes("parent-verified-child-proof")));
  assert.ok(orphan.historyWrites.some((write) => JSON.stringify(write.messages).includes("child-proof-result")));
  orphan.child.kill(); await orphan.exited;
  console.log("PASS real worker: uncollected child result is persisted and verified before parent completion");

  const parentFailure = await launch("parent-error-child", baseUrl);
  await bounded(parentFailure.rpc.call("session.start", ["Delegate then encounter provider overload", []], { timeoutMs: 0 }), "parent failure cleans up child");
  const failedAt = parentFailure.events.findIndex((event) => event.type === "error");
  const cancelledAt = parentFailure.events.findIndex((event) => event.type === "agent_status" && event.agent.status === "cancelled");
  assert.ok(cancelledAt >= 0 && cancelledAt < failedAt, "child cancellation must precede the parent's error boundary");
  assert.equal(parentFailure.events.filter((event) => event.type === "done" && event.reason === "error").length, 1);
  await bounded(new Promise((done) => {
    const poll = () => failedChildDisconnected ? done() : setTimeout(poll, 10);
    poll();
  }), "cancelled child's model request disconnects");
  const childId = parentFailure.events[cancelledAt].agent.id;
  assert.equal(await parentFailure.rpc.call("session.retrySubAgent", [childId]), true, "confirmed child cancellation must remain retryable");
  await bounded(new Promise((done) => {
    const poll = () => parentFailure.events.some((event) => event.type === "done" && event.reason === "stop") ? done() : setTimeout(poll, 10);
    poll();
  }), "manual child retry resumes parent after provider recovery");
  assert.ok(parentFailure.events.some((event) => event.type === "agent_status" && event.agent.status === "done" && event.agent.result === "recovered-child-proof"));
  assert.ok(parentFailure.historyWrites.some((write) => JSON.stringify(write.messages).includes("recovered-child-proof")));
  parentFailure.child.kill(); await parentFailure.exited;
  console.log("PASS real worker: provider failure cancels child before parent terminal, disconnects its request and allows a verified manual retry");

  const discussion = await launch("discussion-long", baseUrl);
  await bounded(discussion.rpc.call("session.start", ["Discuss and verify the conclusion", []], { timeoutMs: 0 }), "discussion beyond former 30-second RPC limit", 45_000);
  assert.ok(Date.now() - discussion.discussion().startedAt >= 31_000, "discussion fixture must cross the former 30-second limit");
  assert.ok(discussion.discussion().polls >= 30, "worker must poll through short host calls instead of one long RPC");
  assert.equal(discussion.discussion().cancels, 0, "successful discussion should not be cancelled");
  assert.equal(discussion.discussion().active, false);
  assert.ok(discussion.events.some((event) => event.type === "tool_progress" && event.event.toolName === "discuss"));
  assert.ok(discussion.events.some((event) => event.type === "tool_end" && event.toolName === "discuss" && event.ok));
  assert.ok(discussion.events.some((event) => event.type === "delta" && event.text.includes("discussion-result-verified")));
  assert.ok(discussion.events.some((event) => event.type === "done" && event.reason === "stop"));
  assert.ok(discussion.historyWrites.some((write) => JSON.stringify(write.messages).includes("discussion-proof-result")), "discussion outcome must be persisted before completion");
  discussion.child.kill(); await discussion.exited;
  console.log("PASS real worker: 31-second discussion uses short RPC polling, reports progress, persists outcome and completes");

  const discussionCancel = await launch("discussion-cancel", baseUrl);
  const discussionRun = discussionCancel.rpc.call("session.start", ["Start a long discussion", []], { timeoutMs: 0 }).then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  await bounded(new Promise((done) => {
    const poll = () => discussionCancel.discussion().polls > 0 ? done() : setTimeout(poll, 10);
    poll();
  }), "discussion begins polling");
  const cancelStarted = Date.now();
  await bounded(discussionCancel.rpc.call("session.cancel", []), "cancel discussion wait", 3000);
  assert.equal((await bounded(discussionRun, "discussion run settles after cancellation", 3000)).ok, true);
  assert.equal(discussionCancel.discussion().cancels, 1, "cancellation must release exactly this run's discussion");
  assert.equal(discussionCancel.discussion().active, false);
  assert.ok(Date.now() - cancelStarted < 3000, "discussion cancellation must remain responsive");
  assert.ok(discussionCancel.events.some((event) => event.type === "done" && event.reason === "cancelled"));
  assert.ok(!discussionCancel.events.some((event) => event.type === "done" && event.reason === "stop"), "cancelled discussion cannot emit successful completion");
  discussionCancel.child.kill(); await discussionCancel.exited;
  console.log("PASS real worker: cancelling discussion wait releases only the owned discussion and promptly settles the run");

  const policy = await launch("write-policy", baseUrl, "default");
  await bounded(policy.rpc.call("session.start", ["Write the fixture file", []], { timeoutMs: 0 }), "tool awaits approval");
  assert.ok(policy.events.some((event) => event.type === "approval_request"));
  assert.equal(existsSync(join(workspace, "write-policy.txt")), false);
  await bounded(policy.rpc.call("session.updatePermissionMode", ["full"]), "live permission update", 2000);
  await bounded(new Promise((done) => {
    const poll = () => policy.events.some((event) => event.type === "done") ? done() : setTimeout(poll, 10);
    poll();
  }), "full permission resumes the tool");
  assert.equal(readFileSync(join(workspace, "write-policy.txt"), "utf8"), "authorized-write");
  assert.ok(policy.events.some((event) => event.type === "approval_resolved" && event.approved));
  assert.ok(policy.events.some((event) => event.type === "done" && event.reason === "stop"));
  policy.child.kill(); await policy.exited;
  await coordinator.release("smoke-write-policy");
  console.log("PASS real worker: full permission hot-update resumes a blocked tool without replaying the turn");

  const disk = await launch("disk-error", baseUrl);
  await bounded(disk.rpc.call("session.start", ["Check browser status", []], { timeoutMs: 0 }), "disk failure run");
  assert.ok(disk.events.some((event) => event.type === "done" && event.reason === "error"));
  assert.ok(!disk.events.some((event) => event.type === "done" && event.reason === "stop"));
  disk.child.kill(); await disk.exited;
  console.log("PASS storage rejection becomes error terminal, never a false success");

  for (const mode of ["write-allowed","write-blocked"]) {
    const worker=await launch(mode,baseUrl);
    await bounded(worker.rpc.call("session.start",["Write the fixture file",[]],{timeoutMs:0}),mode);
    assert.equal(worker.grants(),1,"worker must ask host before the file write");
    const path=join(workspace,`${mode}.txt`);
    if (mode === "write-allowed") {
      assert.equal(readFileSync(path,"utf8"),"authorized-write");
      assert.equal(worker.completed(),1);
    } else {
      assert.equal(existsSync(path),false,"denied worker must never write the file");
      assert.equal(worker.completed(),0);
    }
    worker.child.kill(); await worker.exited;
    console.log(`PASS real worker mutation RPC: ${mode}`);
  }

  const backupDir = join(workspace, ".data", "backups");
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(join(workspace, ".gitignore"), ".data/\n");
  const largeBackup = join(backupDir, "fixture.dump");
  writeFileSync(largeBackup, "preserved-backup");
  truncateSync(largeBackup, 65 * 1024 * 1024);
  const privateWorker = await launch("write-isolated",baseUrl);
  await bounded(privateWorker.rpc.call("session.start",["Write in the private checkout",[]],{timeoutMs:0}),"automatic isolation run");
  assert.equal(privateWorker.grants(),1);
  assert.equal(privateWorker.completed(),1);
  assert.equal(existsSync(join(workspace,"write-isolated.txt")),false,"parallel worker cannot write source before safe merge-back");
  const privatePath=await privateWorker.automatic.resolvePath(join(workspace,"write-isolated.txt"));
  assert.equal(readFileSync(privatePath,"utf8"),"authorized-write");
  assert.equal(statSync(await privateWorker.automatic.resolvePath(largeBackup)).size, statSync(largeBackup).size, "large ignored backups need complete private copies");
  assert.ok((await privateWorker.automatic.complete()).pending.length);
  await coordinator.release("smoke-write-allowed");
  assert.deepEqual(await privateWorker.automatic.complete(),{pending:[],conflicts:[]});
  assert.equal(readFileSync(join(workspace,"write-isolated.txt"),"utf8"),"authorized-write");
  assert.equal(readFileSync(join(workspace,"write-allowed.txt"),"utf8"),"authorized-write");
  privateWorker.child.kill(); await privateWorker.exited;
  console.log("PASS real worker: conflicting writer auto-isolates, deferred merge preserves source changes");

  for (const mode of ["hang", "kill"]) {
    const worker = await launch(mode, baseUrl);
    const requested = new Promise((done) => pendingRequests.set(mode, done));
    const start = worker.rpc.call("session.start", ["wait", []], { timeoutMs: 0 }).then(() => "settled", () => "exited");
    await bounded(requested, "model request");
    if (mode === "hang") {
      await bounded(worker.rpc.call("session.cancel", []), "cancel hanging model", 3000);
      assert.equal(await bounded(start, "start cancellation", 3000), "settled");
      assert.ok(worker.events.some((event) => event.type === "done" && event.reason === "cancelled"));
    } else {
      worker.child.kill();
      assert.equal(await bounded(start, "crash rejection", 3000), "exited");
    }
    if (children.has(worker.child)) worker.child.kill();
    await worker.exited;
    console.log(`PASS ${mode}: pending caller settles`);
  }
  console.log("ALL AGENT PROCESS SMOKE CHECKS PASSED");
}).catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  for (const child of children) child.kill();
  server.closeAllConnections(); server.close();
  rmSync(fixtureRoot, { recursive: true, force: true });
  app.exit(process.exitCode || 0);
});
