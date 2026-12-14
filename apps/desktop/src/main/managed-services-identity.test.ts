import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ManagedServiceDefinition } from "@vela/shared";
import { managedServiceRuntimeIdentity } from "./managed-services-identity";
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() {
 const root = await realpath(await mkdtemp(join(tmpdir(), "zen-runtime-identity-"))); roots.push(root);
 const definition: ManagedServiceDefinition = { id:"app",name:"app",workspaceId:"w",workspaceRoot:root,repositoryPath:root,command:"vp dev",ports:[12345],dependencies:[],sourcePolicy:"runtime",trusted:true };
 return { root, definition };
}
it("recognizes a removed Vite/VP dev entry without presenting current source as its running version", async () => {
 const { root,definition } = await setup(); await mkdir(join(root,"node_modules/.pnpm"),{recursive:true});
 const entry = join(root,"node_modules/.pnpm/old-version/node_modules/@voidzero-dev/vite-plus-core/dist/vite/node/cli.js");
 expect(await managedServiceRuntimeIdentity(definition,root,[process.execPath,entry],async()=>"")).toMatchObject({identity:entry,version:{error:expect.any(String)}});
 expect(await managedServiceRuntimeIdentity(definition,root,[process.execPath,join(root,"unrelated.js")],async()=>"")).toBeNull();
});
it("requires the package's actual dev script to name the observed runtime", async () => {
 const { root,definition } = await setup();
 await mkdir(join(root,"node_modules/vite/bin"),{recursive:true}); const entry=join(root,"node_modules/vite/bin/vite.js");await writeFile(entry,"");
 await writeFile(join(root,"package.json"),JSON.stringify({scripts:{dev:"node unrelated.js"}}));await writeFile(join(root,"unrelated.js"),"");
 expect(await managedServiceRuntimeIdentity({...definition,command:"pnpm dev"},root,[process.execPath,entry],async()=>"")).toBeNull();
 await writeFile(join(root,"package.json"),JSON.stringify({scripts:{dev:"vite --port 12345"}}));
 expect(await managedServiceRuntimeIdentity({...definition,command:"pnpm dev"},root,[process.execPath,entry],async()=>"")).toMatchObject({identity:entry});
});
it("matches a Maven application by source main class and classpath or exact jar metadata", async () => {
 const { root,definition } = await setup();
 await mkdir(join(root,"src/main/java/example"),{recursive:true});await mkdir(join(root,"target/classes"),{recursive:true});
 await writeFile(join(root,"src/main/java/example/AppApplication.java"),"package example; @SpringBootApplication class AppApplication { public static void main(String[] args) {} }");
 await writeFile(join(root,"pom.xml"),"<project><parent><artifactId>parent</artifactId></parent><artifactId>test-app</artifactId></project>");
 const recipe={...definition,command:"mvn spring-boot:run"};
 expect(await managedServiceRuntimeIdentity(recipe,root,["/bin/java","-cp",join(root,"target/classes"),"example.AppApplication"],async()=>"")).toMatchObject({identity:expect.any(String)});
 expect(await managedServiceRuntimeIdentity({...recipe,command:"mvnw.cmd spring-boot:run"},root,["/bin/java","-cp",join(root,"target/classes"),"example.AppApplication"],async()=>"")).toMatchObject({identity:expect.any(String)});
 expect(await managedServiceRuntimeIdentity(recipe,root,["/bin/java","-cp",join(root,"target/classes"),"example.OtherApplication"],async()=>"")).toBeNull();
 const jar=join(root,"target/test-app-1.jar");await writeFile(jar,"");
 expect(await managedServiceRuntimeIdentity(recipe,root,["/bin/java","-jar",jar],async()=>"Start-Class: example.OtherApplication\n")).toBeNull();
 expect(await managedServiceRuntimeIdentity(recipe,root,["/bin/java","-jar",jar],async()=>"Start-Class: example.AppApplication\n")).toMatchObject({version:{error:expect.any(String)}});
});
it("matches Gradle wrapper and the exact Spring Boot main class", async () => {
 const { root, definition } = await setup();
 await mkdir(join(root,"src/main/java/example"),{recursive:true}); await mkdir(join(root,"build/classes/java/main"),{recursive:true});
 await writeFile(join(root,"src/main/java/example/AppApplication.java"),"package example; @SpringBootApplication class AppApplication { public static void main(String[] args) {} }");
 const recipe={...definition,command:process.platform === "win32" ? "gradlew.bat bootRun" : "./gradlew bootRun"};
 expect(await managedServiceRuntimeIdentity(recipe,root,["/bin/java","-cp",join(root,"build/classes/java/main"),"example.AppApplication"],async()=>"")).toMatchObject({identity:expect.any(String)});
 expect(await managedServiceRuntimeIdentity({...recipe,command:"gradlew.bat bootRun"},root,["/bin/java","-cp",join(root,"build/classes/java/main"),"example.AppApplication"],async()=>"")).toMatchObject({identity:expect.any(String)});
 expect(await managedServiceRuntimeIdentity(recipe,root,["/bin/java","-cp",join(root,"build/classes/java/main"),"example.OtherApplication"],async()=>"")).toBeNull();
});
it("matches a Python Uvicorn listener only by module, app target, source and port", async () => {
 const { root, definition } = await setup();
 await writeFile(join(root,"main.py"),"app = FastAPI()\n");
 const recipe={...definition,command:process.platform === "win32" ? "py -3 -m uvicorn main:app --port 12345" : "python3 -m uvicorn main:app --port 12345"};
 expect(await managedServiceRuntimeIdentity(recipe,root,["/usr/bin/python3","-m","uvicorn","main:app","--port","12345"],async()=>"")).toMatchObject({identity:expect.any(String)});
 expect(await managedServiceRuntimeIdentity({...recipe,command:"py -3 -m uvicorn main:app --port 12345"},root,["/usr/bin/python3","-m","uvicorn","main:app","--port","12345"],async()=>"")).toMatchObject({identity:expect.any(String)});
 expect(await managedServiceRuntimeIdentity(recipe,root,["/usr/bin/python3","-m","uvicorn","other:app","--port","12345"],async()=>"")).toBeNull();
 expect(await managedServiceRuntimeIdentity(recipe,root,["/usr/bin/python3","-m","uvicorn","main:app","--port","54321"],async()=>"")).toBeNull();
});
