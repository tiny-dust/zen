import { tool } from "ai";
import { z } from "zod";

import { inspectImageFile, readImageBase64 } from "@vela/tools-fs";
import type { ImageFileInfo } from "@vela/tools-fs";
import type { ProviderProtocol } from "@vela/shared";

/**
 * 能否把图片放进**工具结果**：各家 SDK 只在部分协议里把工具结果的 content part
 * 转成原生图片块（AI SDK tool-result output type="content"）：
 * - anthropic-messages → tool_result.content 里的 image 块；
 * - openai-responses → input_image；
 * - openai-chat（含 openai-compatible 网关）只接受字符串型工具结果，图片会被
 *   JSON.stringify 成 base64 文本（既看不了又撑爆上下文），因此不注册该工具。
 */
export function protocolCarriesToolImages(protocol: ProviderProtocol): boolean {
  return protocol === "anthropic-messages" || protocol === "openai-responses";
}

/**
 * 只读工具：把本地图片作为本轮工具结果的图片 part 交给模型（而不是返回路径）。
 * execute 只做校验与元数据返回；字节在 toModelOutput 里才读，避免 base64 进入
 * UI 的 tool_end 事件与历史记录。
 */
export function createViewImageTool(workspaceRoot: string) {
  return tool({
    description:
      "View an image file (png/jpg/jpeg/webp) with vision. Text tools cannot read image content, " +
      "so use this when you actually need to see a screenshot or picture (e.g. browser screenshots " +
      "under ~/.vela/cache/screenshots). Allowed: files inside the workspace or ~/.vela/cache/screenshots, " +
      "max 8MB. The image is attached to this tool result; describe or act on it directly.",
    inputSchema: z.object({
      path: z
        .string()
        .describe(
          "Image path: relative to the workspace root, an absolute path, or ~/... (screenshots live in ~/.vela/cache/screenshots).",
        ),
    }),
    execute: async ({ path }) => inspectImageFile(workspaceRoot, path),
    toModelOutput: async ({ output }) => {
      const info = output as ImageFileInfo;
      const base64 = await readImageBase64(info.absolutePath);
      return {
        type: "content",
        value: [
          {
            type: "text",
            text: `已附上图片：${info.path}（${info.mediaType}，${info.bytes} 字节）`,
          },
          { type: "file", mediaType: info.mediaType, data: { type: "data", data: base64 } },
        ],
      };
    },
  });
}
