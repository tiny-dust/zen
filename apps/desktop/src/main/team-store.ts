import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ExpertTeam } from "@vela/shared";
import { TEAM_MAX_MEMBERS, TEAM_MIN_MEMBERS } from "@vela/shared";

import { loadExperts } from "./expert-store";
import { zenRoot } from "./zen-dir";

/**
 * 专家团队落盘 ~/.zen/teams.json（用户域，与 experts.json 同目录）。
 * 团队只是成员集合：成员引用 ExpertProfile.id，派活仍由主 Agent 走 spawnAgent。
 *
 * 校验策略与 expert-store 一致：
 * - 读：单条非法跳过、文件损坏返回空数组且不回写；成员引用过滤为现存专家，
 *   过滤后不足 TEAM_MIN_MEMBERS 的团队不返回（专家被删后不会留下半支团队，
 *   原文件保持不动，等下一次保存才重写）。
 * - 写：任一非法条目 / 重名 / 成员不存在直接报错，不落盘。
 */

const MAX_NAME = 40;
const MAX_DESCRIPTION = 200;
const MAX_INSTRUCTIONS = 2000;

function teamsFile(): string {
  return join(zenRoot(), "teams.json");
}

function invalid(reason: string): Error {
  return new Error(`专家团队无效：${reason}`);
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 单条校验：非法抛错；合法返回 trim / 去重后的副本（成员 id 保序去重） */
export function validateTeam(value: unknown): ExpertTeam {
  if (!value || typeof value !== "object") {
    throw invalid("条目必须是对象");
  }
  const raw = value as Partial<ExpertTeam>;
  if (typeof raw.id !== "string" || !raw.id.trim()) {
    throw invalid("id 不能为空");
  }
  if (typeof raw.name !== "string" || !raw.name.trim()) {
    throw invalid(`「${raw.id}」缺少名称`);
  }
  if (raw.name.trim().length > MAX_NAME) {
    throw invalid(`「${raw.id}」名称超过 ${MAX_NAME} 字`);
  }
  if (raw.description != null && typeof raw.description !== "string") {
    throw invalid(`「${raw.id}」描述必须是字符串`);
  }
  if ((raw.description ?? "").length > MAX_DESCRIPTION) {
    throw invalid(`「${raw.id}」描述超过 ${MAX_DESCRIPTION} 字`);
  }
  if (raw.instructions != null && typeof raw.instructions !== "string") {
    throw invalid(`「${raw.id}」团队指令必须是字符串`);
  }
  if ((raw.instructions ?? "").length > MAX_INSTRUCTIONS) {
    throw invalid(`「${raw.id}」团队指令超过 ${MAX_INSTRUCTIONS} 字`);
  }
  if (!Array.isArray(raw.memberIds)) {
    throw invalid(`「${raw.id}」缺少成员列表`);
  }
  const memberIds: string[] = [];
  for (const memberId of raw.memberIds) {
    if (typeof memberId !== "string" || !memberId.trim()) {
      throw invalid(`「${raw.id}」成员 id 必须是非空字符串`);
    }
    if (!memberIds.includes(memberId.trim())) {
      memberIds.push(memberId.trim());
    }
  }
  if (memberIds.length < TEAM_MIN_MEMBERS || memberIds.length > TEAM_MAX_MEMBERS) {
    throw invalid(`「${raw.id}」成员需 ${TEAM_MIN_MEMBERS}–${TEAM_MAX_MEMBERS} 人（当前 ${memberIds.length}）`);
  }
  const now = Date.now();
  return {
    id: raw.id.trim(),
    name: raw.name.trim(),
    description: (raw.description ?? "").trim() || undefined,
    memberIds,
    instructions: (raw.instructions ?? "").trim() || undefined,
    createdAt: finiteOr(raw.createdAt, now),
    updatedAt: finiteOr(raw.updatedAt, now),
  };
}

/** 读取侧宽容清洗：非法条目跳过、id/名称重复只留首条（手改文件 / 旧版本残留） */
export function sanitizeTeams(input: unknown): ExpertTeam[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const result: ExpertTeam[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const item of input) {
    try {
      const team = validateTeam(item);
      if (ids.has(team.id) || names.has(team.name)) {
        continue;
      }
      ids.add(team.id);
      names.add(team.name);
      result.push(team);
    } catch {
      // 单条非法只丢该条
    }
  }
  return result;
}

/** 成员引用对齐现存专家：过滤已删除专家；剩余不足最少人数的团队不可用，不返回 */
export function resolveTeams(teams: ExpertTeam[], expertIds: Set<string>): ExpertTeam[] {
  const result: ExpertTeam[] = [];
  for (const team of teams) {
    const memberIds = team.memberIds.filter((id) => expertIds.has(id));
    if (memberIds.length < TEAM_MIN_MEMBERS) {
      continue;
    }
    result.push(memberIds.length === team.memberIds.length ? team : { ...team, memberIds });
  }
  return result;
}

/** 原始落盘内容（不做专家引用过滤）：供删除等需要保留原条目的场景 */
async function readStoredTeams(): Promise<ExpertTeam[]> {
  try {
    const raw = await readFile(teamsFile(), "utf8");
    return sanitizeTeams(JSON.parse(raw));
  } catch {
    // 损坏 / 不存在：返回空数组，不覆盖原文件
    return [];
  }
}

async function writeTeams(teams: ExpertTeam[]): Promise<void> {
  await mkdir(zenRoot(), { recursive: true });
  const file = teamsFile();
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(teams, null, 2), "utf8");
  await rename(temp, file);
}

/** 团队列表：成员已对齐**已启用**专家（删除或停用专家后引用自动失效，与提示词注入口径一致） */
export async function loadTeams(): Promise<ExpertTeam[]> {
  const [teams, experts] = await Promise.all([readStoredTeams(), loadExperts()]);
  return resolveTeams(teams, new Set(experts.filter((expert) => expert.enabled).map((expert) => expert.id)));
}

/** 保存前严格校验：重名 / 成员不存在 / 任一非法条目 → 报错，不写盘 */
export async function saveTeams(input: unknown): Promise<ExpertTeam[]> {
  if (!Array.isArray(input)) {
    throw invalid("必须是数组");
  }
  const teams = input.map((item) => validateTeam(item));
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const team of teams) {
    if (ids.has(team.id)) {
      throw invalid(`id 重复：${team.id}`);
    }
    if (names.has(team.name)) {
      throw invalid(`名称重复：${team.name}`);
    }
    ids.add(team.id);
    names.add(team.name);
  }
  // 停用的专家不能被选进团队：否则保存成功但提示词里不渲染，用户无感丢成员
  const expertIds = new Set((await loadExperts()).filter((expert) => expert.enabled).map((expert) => expert.id));
  for (const team of teams) {
    const missing = team.memberIds.find((id) => !expertIds.has(id));
    if (missing) {
      throw invalid(`「${team.name}」成员不存在：${missing}`);
    }
  }
  await writeTeams(teams);
  return teams;
}

/** 删除团队：仅按 id 摘除，不做专家引用过滤（避免顺带丢掉其他团队的半成品配置） */
export async function deleteTeam(id: unknown): Promise<ExpertTeam[]> {
  if (typeof id !== "string" || !id.trim()) {
    throw invalid("删除需要团队 id");
  }
  const teams = await readStoredTeams();
  const remaining = teams.filter((team) => team.id !== id.trim());
  if (remaining.length !== teams.length) {
    await writeTeams(remaining);
  }
  return loadTeams();
}
