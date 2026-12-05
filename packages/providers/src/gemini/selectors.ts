import type { ProviderSelectors } from "../base/selector.types.js";

export const geminiSelectors: ProviderSelectors = {
  promptInputCandidates: [
    "div[role='textbox'][aria-label*='Gemini']",
    "div[role='textbox'][aria-label*='提示']",
    "div[role='textbox'][aria-label*='输入']",
    "div[role='textbox'][aria-label*='prompt']",
    "rich-textarea [contenteditable='true']",
    "rich-textarea div[contenteditable='true']",
    "div[role='textbox'][contenteditable='true']",
    "[role='textbox'][contenteditable='true']",
    "rich-textarea",
    "[contenteditable='true']"
  ],
  // 收紧：优先取「未禁用的发送按钮」。原版含 button[type='submit']，
  // 会命中附件、麦克风、上传等图标按钮，点击后无反应 → prompt 没发出。
  submitButtonCandidates: [
    "button.send-button[aria-disabled='false']",
    "button.send-button:not([disabled]):not([aria-disabled='true'])",
    "button[aria-label*='发送'][aria-disabled='false']",
    "button[aria-label*='发送']:not([disabled]):not([aria-disabled='true'])",
    "button[aria-label*='Send'][aria-disabled='false']",
    "button[aria-label*='Send']:not([disabled]):not([aria-disabled='true'])",
    "button[aria-label*='提交']:not([disabled]):not([aria-disabled='true'])",
    "button[aria-label*='Submit']:not([disabled]):not([aria-disabled='true'])",
    // 兜底：仅 .send-button 类与明确 aria-label，不再使用 has(svg)
    "button.send-button",
    "button[aria-label*='Send']",
    "button[aria-label*='发送']"
  ],
  answerContainerCandidates: [
    ".model-response-text",
    ".response-container",
    ".markdown",
    "message-content",
    "model-response"
  ],
  loggedOutMarkers: [
    "a[href*='accounts.google.com'][aria-label*='Sign in']",
    "a[href*='accounts.google.com']:has-text('Sign in')",
    "a[href*='accounts.google.com']:has-text('登录')",
    "button:has-text('Sign in')",
    "button:has-text('登录')"
  ],
  loggedInMarkers: [
    "div[role='textbox'][aria-label*='Gemini']",
    "div[role='textbox'][aria-label*='提示']",
    "div[role='textbox'][aria-label*='输入']",
    "rich-textarea [contenteditable='true']",
    "rich-textarea",
    "[role='textbox']",
    "button.send-button",
    "button[aria-label*='Send']",
    "button[aria-label*='发送']"
  ]
};
