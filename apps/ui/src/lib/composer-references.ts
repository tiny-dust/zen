import type { MentionApp } from "@vela/shared";
import { shallowRef } from "vue";

export type ReferenceKind = "computer-use" | "browser-tab" | "default-browser" | "folder";
export interface ComposerReference {
  kind: ReferenceKind;
  label: string;
  target: string;
}

// Keep IDs and paths in the draft itself. The image is local presentation data only.
const escapePart = (value: string) => value.replace(/[%[\]()\r\n$]/g, ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
const unescapePart = (value: string) => value.replace(/%(?:25|5B|5D|28|29|0D|0A|24)/g, decodeURIComponent);
export function referenceText({ kind, label, target }: ComposerReference) {
  return `[@${escapePart(label)}](${kind}:${escapePart(target)})`;
}

export function* referencesIn(text: string) {
  const re = /\[@([^\]\r\n]+)\]\((computer-use|browser-tab|default-browser|folder):([^)\r\n]+)\)/g;
  for (const match of text.matchAll(re)) {
    const reference: ComposerReference = {
      kind: match[2] as ReferenceKind, label: unescapePart(match[1]!), target: unescapePart(match[3]!),
    };
    yield { start: match.index!, text: match[0], reference };
  }
}

export function referenceSummary(source: string) {
  if (!source.includes("[@")) return source;
  let cursor = 0;
  let summary = "";
  for (const { start, text, reference } of referencesIn(source)) {
    summary += source.slice(cursor, start) + "@" + reference.label;
    cursor = start + text.length;
  }
  return summary + source.slice(cursor);
}

export function referenceUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (!["https:", "http:"].includes(url.protocol)) return "";
    url.username = url.password = "";
    // Do not include common callback codes or bearer secrets in a message.
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:code|token|access_token|refresh_token|id_token|key|api[_-]?key|password|session|signature|x-amz-signature)$/i.test(key)) {
        url.searchParams.delete(key);
      }
    }
    if (/(?:^#|[?&])(?:access_token|token|id_token|code|refresh_token)=/i.test(url.hash)) url.hash = "";
    return url.href;
  } catch { return ""; }
}

export const localApps = shallowRef<MentionApp[]>([]);
let fetchedAt = 0;
let pending: Promise<void> | undefined;
export async function loadLocalApps() {
  const list = window.vela?.shell?.mentionApps;
  if (!list || Date.now() - fetchedAt < 15_000) return;
  pending ??= list().then(rows => {
    localApps.value = rows;
    fetchedAt = Date.now();
  }).finally(() => { pending = undefined; });
  return pending;
}
