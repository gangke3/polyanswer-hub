import {
  firstAttachedLocator,
  firstVisibleLocator,
  waitForNetworkSettled
} from "@multi-ai/browser-runner";
import { createId, nowIso } from "@multi-ai/shared";
import { normalizeAnswerText } from "../shared/extraction.js";
import { sleep } from "../shared/timing.js";
import { waitForStreamToSettle } from "../shared/answerStream.js";
import { AbstractProviderAdapter } from "../base/AbstractProviderAdapter.js";
import type { ProviderContext } from "../base/ProviderContext.js";
import { chatgptSelectors } from "./selectors.js";

export class ChatGPTProvider extends AbstractProviderAdapter {
  constructor() {
    super("chatgpt", "ChatGPT", "https://chatgpt.com/", "https://chatgpt.com/");
  }

  async checkLogin(ctx: ProviderContext): Promise<boolean> {
    const session = this.getSession(ctx);
    await session.page.goto(this.homepage, { waitUntil: "domcontentloaded" });
    await waitForNetworkSettled(session.page);

    // 检测登录弹窗覆盖层
    const loginModal = await session.page.locator("#modal-no-auth-login, [data-testid='modal-no-auth-login']").first().isVisible().catch(() => false);
    if (loginModal) {
      // 尝试自动关闭弹窗
      await this.dismissLoginModal(session.page);
      // 关闭后重新检查
      const modalStillThere = await session.page.locator("#modal-no-auth-login, [data-testid='modal-no-auth-login']").first().isVisible().catch(() => false);
      if (modalStillThere) {
        return false;
      }
    }

    const bodyText = await session.page.locator("body").innerText().catch(() => "");

    if (bodyText.includes("登录以获取基于已保存聊天的回答") || bodyText.includes("免费注册")) {
      return false;
    }

    const challengeMarker = await firstAttachedLocator(
      session.page,
      chatgptSelectors.challengeMarkers ?? [],
      1200
    );

    if (challengeMarker) {
      return false;
    }

    const loggedOutMarker = await firstAttachedLocator(
      session.page,
      chatgptSelectors.loggedOutMarkers ?? [],
      1500
    );

    if (loggedOutMarker) {
      return false;
    }

    const promptInput = await firstVisibleLocator(
      session.page,
      chatgptSelectors.loggedInMarkers ?? chatgptSelectors.promptInputCandidates,
      2500
    );

    if (promptInput) {
      return true;
    }

    return !loggedOutMarker;
  }

  async openHome(ctx: ProviderContext): Promise<void> {
    const session = this.getSession(ctx);
    await session.page.goto(this.homepage, { waitUntil: "domcontentloaded" });
    await waitForNetworkSettled(session.page);
  }

  async openLogin(ctx: ProviderContext): Promise<void> {
    const session = this.getSession(ctx);
    await session.page.goto(this.loginUrl, { waitUntil: "domcontentloaded" });
    await waitForNetworkSettled(session.page);
  }

  async waitForManualLogin(ctx: ProviderContext): Promise<void> {
    const session = this.getSession(ctx);
    await session.page.bringToFront();
    const deadline = Date.now() + ctx.timeoutMs;

    while (Date.now() < deadline) {
      const challengeMarker = await firstAttachedLocator(
        session.page,
        chatgptSelectors.challengeMarkers ?? [],
        1000
      );

      if (challengeMarker) {
        await sleep(2000);
        continue;
      }

      const input = await firstVisibleLocator(
        session.page,
        chatgptSelectors.loggedInMarkers ?? chatgptSelectors.promptInputCandidates,
        1500
      );

      if (input) {
        return;
      }
    }

    throw new Error("Timed out waiting for ChatGPT manual login or challenge clearance");
  }

  async ask(ctx: ProviderContext, prompt: string): Promise<void> {
    const session = this.getSession(ctx);

    // ---- 关闭可能遮挡输入框的登录弹窗 ----
    await this.dismissLoginModal(session.page);

    const input = await firstVisibleLocator(
      session.page,
      chatgptSelectors.promptInputCandidates,
      15000
    );

    if (!input) {
      throw new Error("ChatGPT prompt input not found");
    }

    await input.click({ force: true }).catch(() => undefined);
    await this.fillLongText(input, session.page, prompt);

    const sendButton = await firstVisibleLocator(
      session.page,
      chatgptSelectors.submitButtonCandidates,
      5000
    );

    if (sendButton) {
      await sendButton.click();
      return;
    }

    await input.press("Enter");
  }

  async waitForAnswerComplete(ctx: ProviderContext): Promise<void> {
    const session = this.getSession(ctx);
    const deadline = Date.now() + ctx.timeoutMs;

    const baselineText = await this.readLatestAnswerText(ctx);
    let loopCount = 0;

    // 第一阶段：等「新答案真正开始出现」（容器文本相对基线变化），
    // 避免读到上一次会话残留的旧答案并把它当完成。原版只 count>0 就开始
    // 计稳定，首轮对话之外的会话里会把历史最后一条答案当"完成"。
    // baselineText 为空时（首次对话）直接进入稳定等待阶段。
    if (baselineText) {
      while (Date.now() < deadline) {
        loopCount += 1;

        if (loopCount % 6 === 1) {
          const bodyText = await session.page.locator("body").innerText().catch(() => "");
          if (bodyText.includes("登录以获取基于已保存聊天的回答") || bodyText.includes("免费注册")) {
            throw new Error("ChatGPT requires login before it can return an answer");
          }
        }

        const latestText = await this.readLatestAnswerText(ctx);
        if (latestText && latestText !== baselineText) {
          break;
        }
        await sleep(300);
      }
    }

    const remainingMs = Math.max(5000, deadline - Date.now());
    await waitForStreamToSettle({
      readText: () => this.readLatestAnswerText(ctx),
      isGenerating: () => this.isStillGenerating(ctx),
      maxWaitMs: remainingMs,
      pollIntervalMs: 350,
      requiredStableReads: 6,
      finalSettleMs: 700
    });
  }

  private async readLatestAnswerText(ctx: ProviderContext): Promise<string> {
    const session = this.getSession(ctx);
    const answers = session.page.locator(chatgptSelectors.answerContainerCandidates.join(", "));
    const count = await answers.count().catch(() => 0);
    if (count === 0) {
      return "";
    }
    return normalizeAnswerText(await answers.nth(count - 1).innerText().catch(() => ""));
  }

  private async isStillGenerating(ctx: ProviderContext): Promise<boolean> {
    const session = this.getSession(ctx);
    // 并发获取 DOM 状态，减少 IPC
    const [isTypingIndicatorVisible, isStreaming] = await Promise.all([
      session.page.locator("[data-testid='typing-animation'], .result-thinking, .animate-pulse").first().isVisible().catch(() => false),
      session.page.locator("button[aria-label*='Stop'], button:has-text('Stop')").first().isVisible().catch(() => false)
    ]);
    return isStreaming || isTypingIndicatorVisible;
  }

  async extractAnswer(ctx: ProviderContext, prompt: string) {
    const session = this.getSession(ctx);
    const answers = session.page.locator(chatgptSelectors.answerContainerCandidates.join(", "));
    const count = await answers.count();
    if (count === 0) {
      throw new Error("No ChatGPT answer containers were found");
    }

    const latest = answers.nth(count - 1);
    const answerText = normalizeAnswerText(await latest.innerText());
    const artifacts = await this.captureArtifacts(ctx, `${ctx.taskId}-${this.id}-${Date.now()}`);

    return {
      id: createId("answer"),
      taskProviderId: createId("tp"),
      providerId: ctx.providerId,
      question: prompt,
      answerText,
      rawText: answerText,
      rawHtmlPath: artifacts.rawHtmlPath,
      screenshotPath: artifacts.screenshotPath,
      createdAt: nowIso()
    };
  }

  /**
   * 尝试关闭 ChatGPT 页面上可能遮挡输入的登录弹窗
   */
  private async dismissLoginModal(page: import("playwright").Page): Promise<void> {
    const modalSelectors = [
      "#modal-no-auth-login",
      "[data-testid='modal-no-auth-login']"
    ];

    for (const sel of modalSelectors) {
      const visible = await page.locator(sel).first().isVisible().catch(() => false);
      if (!visible) continue;

      // 尝试关闭按钮
      const closeSelectors = [
        `${sel} button[aria-label*='close' i]`,
        `${sel} button[aria-label*='关闭' i]`,
        `${sel} button[aria-label*='dismiss' i]`,
        `${sel} [data-testid*='close']`,
        `${sel} button:has-text('✕')`,
        `${sel} button:has-text('×')`,
        `${sel} button:has-text('关闭')`
      ];

      for (const closeSel of closeSelectors) {
        const closeBtn = page.locator(closeSel).first();
        if (await closeBtn.isVisible().catch(() => false)) {
          await closeBtn.click({ force: true }).catch(() => undefined);
          await sleep(500);
          return;
        }
      }

      // 没有关闭按钮，尝试用 JS 移除弹窗
      await page.evaluate((selector) => {
        const el = document.querySelector(selector);
        if (el) el.remove();
      }, sel).catch(() => undefined);
      await sleep(300);
    }
  }
}
