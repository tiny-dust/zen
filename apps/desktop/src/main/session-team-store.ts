import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { CreateSessionTeamInput, ExpertProfile, SessionTeam } from "@vela/shared";

import { zenRoot } from "./zen-dir";

let emitter: (team: SessionTeam) => void = () => undefined;
let queue: Promise<unknown> = Promise.resolve();

export function setSessionTeamEmitter(next: (team: SessionTeam) => void): void {
  emitter = next;
}

// 哈希文件名不包含平台保留字符，也不允许 sessionId 导致路径穿越。
function fileFor(sessionId: string): string {
  if (!sessionId.trim()) throw new Error("缺少团队所属会话");
  return join(zenRoot(), "session-teams", `${createHash("sha256").update(sessionId).digest("hex")}.json`);
}

export async function loadSessionTeams(sessionId: string): Promise<SessionTeam[]> {
  if (!sessionId.trim()) return [];
  try {
    const data: unknown = JSON.parse(await readFile(fileFor(sessionId), "utf8"));
    if (!Array.isArray(data)) throw new Error("会话团队记录格式无效");
    return data.filter((team): team is SessionTeam => Boolean(team && team.sessionId === sessionId &&
      typeof team.id === "string" && typeof team.name === "string" && Array.isArray(team.members) &&
      team.members.length >= 2 && team.members.length <= 5 &&
      team.members.every((member: SessionTeam["members"][number]) => typeof member?.id === "string" &&
        typeof member.name === "string" && typeof member.role === "string")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function text(value: unknown, max: number, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) throw new Error(`${label}无效`);
  return value.trim();
}

export function createSessionTeam(sessionId: string, input: CreateSessionTeamInput, experts: ExpertProfile[]): Promise<SessionTeam> {
  const operation = queue.then(async () => {
    const name = text(input.name, 40, "团队名称");
    if (Boolean(input.memberIds?.length) === Boolean(input.roles?.length)) throw new Error("请选择已有专家或定义临时角色");
    const enabled = new Map(experts.filter((expert) => expert.enabled).map((expert) => [expert.id, expert]));
    const members = input.roles?.length
      ? input.roles.map((role) => ({ id: randomUUID(), name: text(role.name, 40, "角色名称"), role: text(role.role, 2000, "角色职责") }))
      : [...new Set(input.memberIds)].map((id) => {
          const expert = enabled.get(id) ?? [...enabled.values()].find((item) => item.name === id);
          if (!expert) throw new Error(`专家不可用：${id}`);
          return { id: expert.id, name: expert.name, role: expert.scope || expert.instructions.slice(0, 2000),
            ...(expert.model ? { model: expert.model } : {}) };
        });
    if (members.length < 2 || members.length > 5 || new Set(members.map((member) => member.name)).size !== members.length)
      throw new Error("团队需要 2–5 位不同成员");
    const existing = await loadSessionTeams(sessionId);
    if (existing.length >= 16) throw new Error("本会话团队数量已达上限，请复用已有团队");
    const team: SessionTeam = { id: randomUUID(), sessionId, name, members, createdAt: Date.now() };
    const file = fileFor(sessionId);
    await mkdir(join(zenRoot(), "session-teams"), { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify([...existing, team]), "utf8");
    await rename(temp, file);
    try { emitter(team); } catch { /* 展示订阅不影响已完成的持久化。 */ }
    return team;
  });
  queue = operation.catch(() => undefined);
  return operation;
}
