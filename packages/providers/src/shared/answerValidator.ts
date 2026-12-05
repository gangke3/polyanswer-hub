import { normalizeAnswerText } from "./extraction.js";

/**
 * 通用 UI 文本标记——匹配任意一条时视为纯 UI 内容（非真实回答）
 */
const UI_ONLY_MARKERS = [
  "Copy", "Retry", "Share", "Edit",
  "Good response", "Bad response",
  "Regenerate", "Like", "Dislike",
  "Try again", "Stop generating",
  "\u590d\u5236", "\u91cd\u65b0\u751f\u6210", "\u5206\u4eab", "\u70b9\u8d5e", "\u70b9\u8e29",
  "\u00c9diter", "Copier", "R\u00e9g\u00e9n\u00e9rer",
  "Bearbeiten", "Kopieren", "Neu generieren"
];

/**
 * 截断标记：出现这些文字说明答案尚未生成完毕
 */
const TRUNCATION_MARKERS = [
  "Continue generating",
  "continue generating",
  "Show more",
  "show more",
  "\u7ee7\u7eed\u751f\u6210",
  "\u5c55\u5f00\u66f4\u591a",
  "Lire la suite",
  "Weiterlesen",
  "Continua a generare"
];

/**
 * 句子中途截断标记：答案**以这些词结尾且其后无任何字符**时，说明引导句之后内容缺失。
 *
 * 注意：只保留「明确引导但后接为空」的标记（例如：/包括：/如下：）。
 * 早期版本把 "," "，" "、" "；" "1." "2." 等也列进来，会把正常的枚举 / 列表 / 多段回答
 * 误判为截断，触发无谓的页面刷新重试，反而洗掉正在生成的完整答案，已移除。
 */
const MID_SENTENCE_END_MARKERS = [
  "\u4f8b\u5982\uff1a", "\u4f8b\u5982:",
  "\u6bd4\u5982\uff1a", "\u6bd4\u5982:",
  "\u5982\uff1a", "\u5982:",
  "\u5305\u62ec\uff1a", "\u5305\u62ec:",
  "\u5305\u542b\uff1a", "\u5305\u542b:",
  "\u5982\u4e0b\uff1a", "\u5982\u4e0b:",
  "\u4ee5\u4e0b\uff1a", "\u4ee5\u4e0b:",
  // 英文等价
  "for example:",
  "such as:",
  "including:",
  "as follows:"
];

/**
 * 判断文本是否仅为 UI 元素（按钮、操作标签等），而非真实回答内容
 */
export function isUiOnlyText(text: string): boolean {
  const normalized = normalizeAnswerText(text);
  if (!normalized) {
    return true;
  }
  return normalized.length < 200 && UI_ONLY_MARKERS.some((marker) => normalized.includes(marker));
}

/**
 * 检测答案是否明显不完整（截断）。
 *
 * 触发条件：
 *  1. 答案文本过短（< 40 字符）—— 从 80 下调到 40，避免误伤短小但完整的回答；
 *     真正空 / 几乎空的答案才会被判定为不完整。
 *  2. 包含"继续生成"等截断标记。
 *  3. 以「例如：/包括：/如下：」等引导词结尾，明显是引导句之后内容缺失。
 *
 * 注意：此函数用于 ProviderWorker 决定是否刷新重试，**判定为 true 会 reload 整个页面**。
 * 因此宁可放过（接受稍短的答案），不可误杀（把正常长回答判定为截断后刷新掉）。
 */
export function isAnswerIncomplete(text: string): boolean {
  const normalized = normalizeAnswerText(text);

  if (!normalized) {
    return true;
  }

  // 内容过短：低于 40 字符通常意味着抓到的是 UI 残留 / 引导语而非真正答案
  if (normalized.length < 40) {
    return true;
  }

  // 包含明确的截断标记
  if (TRUNCATION_MARKERS.some((marker) => normalized.includes(marker))) {
    return true;
  }

  // 检测引导句之后无内容（必须以标记结尾，其后无任何字符）
  const trimmed = normalized.trimEnd();
  if (MID_SENTENCE_END_MARKERS.some((marker) => trimmed.toLowerCase().endsWith(marker))) {
    return true;
  }

  return false;
}
