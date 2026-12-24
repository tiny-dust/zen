import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import TurndownService from "turndown";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

/** Readability 抽正文 → turndown 转 markdown；抽不到正文时退化为去脚本后的纯文本 */
export function extractHtml(html: string, url: string): { title: string; markdown: string } {
  const dom = new JSDOM(html, { url });
  try {
    const document = dom.window.document;
    const title = document.title.trim();
    const article = new Readability(document).parse();
    if (article?.content) {
      const markdown = turndown.turndown(article.content).trim();
      if (markdown) {
        return { title: (article.title || title).trim(), markdown };
      }
    }
    // 非文章型页面（导航/列表/文档壳）：去掉脚本样式后直接取文本
    for (const node of document.querySelectorAll("script, style, noscript")) {
      node.remove();
    }
    const text = (document.body?.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
    if (!text) {
      throw new Error("页面无可抽取正文");
    }
    return { title, markdown: text };
  } finally {
    dom.window.close();
  }
}
