import type { ProviderSelectors } from "../base/selector.types.js";

export const grokSelectors: ProviderSelectors = {
  promptInputCandidates: [
    "textarea[placeholder*='Ask']",
    "textarea[placeholder*='anything']",
    "textarea[placeholder*='message']",
    "textarea[placeholder*='提问']",
    "textarea[placeholder*='输入']",
    "div[role='textbox'][contenteditable='true']",
    "[contenteditable='true']",
    "textarea"
  ],
  submitButtonCandidates: [
    "button[aria-label*='Send']",
    "button[aria-label*='send']",
    "button[aria-label*='发送']",
    "button[aria-label*='Submit']",
    "button[type='submit']",
    "button:has(svg)"
  ],
  // 收紧：只保留会命中主会话区答案容器的选择器。
  // 旧版含 `[class*='response']`、`[class*='assistant']`、`.prose`，会命中侧栏 /
  // 推荐区 / 引用框，导致 last() 取到非主答案的短文本。
  answerContainerCandidates: [
    ".markdown-content",
    ".message-bubble",
    "[class*='message-content']",
    "[class*='markdown']",
    "[data-testid*='message']",
    "[data-testid*='conversation-turn']"
  ],
  loggedOutMarkers: [
    "button:has-text('Sign in')",
    "button:has-text('Log in')",
    "a:has-text('Sign in')",
    "a:has-text('Log in')",
    "button:has-text('Sign up')",
    "button:has-text('登录')",
    "button:has-text('注册')"
  ],
  loggedInMarkers: [
    "textarea",
    "[contenteditable='true']",
    "div[role='textbox']"
  ]
};
