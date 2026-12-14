import { listConversationMemory, upsertConversationFact } from "./memory-conversations";
import { readDeviceMemory, readMemoryNotes, readUserMemory, writeDeviceMemory, writeUserMemory } from "./memory";

import type { ConversationMemoryList, MemoryFactKind } from "@vela/shared";

/** 把备注文案归到「关于我」现有的种类：偏好/身份/项目/目标，其余归 note */
function inferFactKind(text: string): MemoryFactKind {
  if (/偏好|喜欢|倾向|习惯|更喜欢|prefer|always use/i.test(text)) return "preference";
  if (/我是|我的|本人|i am|my name/i.test(text)) return "identity";
  if (/项目|仓库|repo|workspace|目录/i.test(text)) return "project";
  if (/目标|计划|准备|goal|plan/i.test(text)) return "goal";
  return "note";
}

/**
 * 把「用户习惯」与「设备备注」逐条并入「关于我」的事实列表（不是整块搬运）。
 * - 用户习惯：按文案推断种类；设备备注：正文前缀「仅此设备：」，避免被当成全局偏好
 * 幂等：事实 id 固定为 `note-<备注 id>`；事实落盘后才从备注里移除，避免中途失败丢两条
 */
export async function mergeNotesIntoFacts(): Promise<ConversationMemoryList> {
  const [userNotes, deviceNotes, state] = await Promise.all([
    readMemoryNotes("user"),
    readMemoryNotes("device"),
    listConversationMemory(),
  ]);
  const existing = new Set(state.facts.map((fact) => fact.id));
  const pending = [
    ...userNotes
      .filter((note) => !existing.has(`note-${note.id}`))
      .map((note) => ({ id: `note-${note.id}`, text: note.text, kind: inferFactKind(note.text) })),
    ...deviceNotes
      .filter((note) => !existing.has(`note-${note.id}`))
      .map((note) => ({ id: `note-${note.id}`, text: `仅此设备：${note.text}`, kind: "note" as const })),
  ];
  for (const item of pending) {
    await upsertConversationFact({ id: item.id, text: item.text, kind: item.kind, pinned: false });
  }
  if (pending.length) {
    const moved = new Set(pending.map((item) => item.id));
    const user = await readUserMemory();
    if (user.notes.some((note) => moved.has(`note-${note.id}`))) {
      await writeUserMemory({ notes: user.notes.filter((note) => !moved.has(`note-${note.id}`)) });
    }
    const device = await readDeviceMemory();
    if (device?.notes.some((note) => moved.has(`note-${note.id}`))) {
      await writeDeviceMemory({ ...device, notes: device.notes.filter((note) => !moved.has(`note-${note.id}`)) });
    }
  }
  return listConversationMemory();
}
