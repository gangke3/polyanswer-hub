import {
  firstAttachedLocator,
  firstVisibleLocator,
  waitForNetworkSettled
} from "@multi-ai/browser-runner";
import { createId, nowIso, type ProviderAnswer } from "@multi-ai/shared";
import { AbstractProviderAdapter } from "../base/AbstractProviderAdapter.js";
import type { ProviderContext } from "../base/ProviderContext.js";
import { normalizeAnswerText } from "../shared/extraction.js";
import { sleep } from "../shared/timing.js";
import { waitForStreamToSettle } from "../shared/answerStream.js";
import { grokSelectors } from "./selectors.js";

export class GrokProvider extends AbstractProviderAdapter {
  // 收紧过的答案选择器：只保留会命中主会话区的容器，
  // 避免 last() 取到侧栏 / 推荐区 / 引用框。
  private readonly preferredAnswerSelectors = [
    "[data-testid*='conversation-turn'] [class*='message-content']",
    "[data-testid*='conversation-turn'] .markdown-content",
    "[data-testid*='message']",
    ".message-bubble",
    ".markdown-content",
    "[class*='message-content']",
    "[class*='markdown']"
  ];

  constructor() {
    super("grok", "Grok", "https://grok.com/", "https://grok.com/");
  }

  protected override getSelectors() {
    return grokSelectors;
  }

  async checkLogin(ctx: ProviderContext): Promise<boolean> {
    const session = this.getSession(ctx);
    await session.page.goto(this.homepage, { waitUntil: "domcontentloaded" });
    await waitForNetworkSettled(session.page);

    const currentUrl = session.page.url();

    if (currentUrl.includes("/login") || currentUrl.includes("/auth") || currentUrl.includes("accounts.")) {
      return false;
    }

    const bodyText = await session.page.locator("body").innerText().catch(() => "");
    if (this.isLoginRequired(currentUrl, bodyText)) {
      return false;
    }

    const loggedOutMarker = await firstAttachedLocator(
      session.page,
      grokSelectors.loggedOutMarkers ?? [],
      1500
    );

    if (loggedOutMarker) {
      return false;
    }

    const promptInput = await firstVisibleLocator(
      session.page,
      grokSelectors.loggedInMarkers ?? grokSelectors.promptInputCandidates,
      3000
    );

    return Boolean(promptInput);
  }

  async ask(ctx: ProviderContext, prompt: string): Promise<void> {
    const session = this.getSession(ctx);
    const input = await firstVisibleLocator(session.page, grokSelectors.promptInputCandidates, 15000);

    if (!input) {
      throw new Error("Grok prompt input not found");
    }

    await input.click({ force: true }).catch(() => undefined);
    await session.page.keyboard.press("Control+A").catch(() => undefined);
    await session.page.keyboard.press("Meta+A").catch(() => undefined);
    await session.page.keyboard.press("Backspace").catch(() => undefined);

    await this.fillLongText(input, session.page, prompt);

    await sleep(400);

    const sendButton = await this.waitForReadySendButton(ctx);
    if (sendButton) {
      await sendButton.click({ force: true }).catch(() => undefined);
      return;
    }

    await session.page.keyboard.press("Enter");
  }

  async waitForAnswerComplete(ctx: ProviderContext): Promise<void> {
    const session = this.getSession(ctx);
    const deadline = Date.now() + ctx.timeoutMs;
    const baselineText = await this.readLatestAnswerText(ctx);
    let loopCount = 0;

    // 先等「新答案真正开始出现」（容器文本变化），避免读到上一次会话残留。
    // baselineText 为空时（首次对话）直接进入稳定等待阶段。
    if (baselineText) {
      while (Date.now() < deadline) {
        loopCount += 1;
        if (loopCount % 6 === 1) {
          const currentUrl = session.page.url();
          const bodyText = await session.page.locator("body").innerText().catch(() => "");
          if (this.isLoginRequired(currentUrl, bodyText)) {
            throw new Error("Grok requires login before it can return an answer");
          }
        }

        const latestText = await this.readLatestAnswerText(ctx);
        if (latestText && latestText !== baselineText) {
          break;
        }
        await sleep(250);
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

  async extractAnswer(ctx: ProviderContext, prompt: string): Promise<ProviderAnswer> {
    const artifacts = await this.captureArtifacts(ctx, `${ctx.taskId}-${this.id}`);
    const answerText = await this.readLatestAnswerText(ctx);

    if (!answerText) {
      throw new Error("Grok answer text is empty");
    }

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
   * 读取最新一条 AI 回答文本。
   *
   * 优先在主会话区（[data-testid*='conversation-turn'] / .message-bubble）里查找，
   * 取**最后一个**且文本非空、非纯 UI 的元素。用 evaluateAll 一次取回所有候选的文本，
   * 避免 last() 落到侧栏 / 引用框上（这是旧版"答案不完整"的主因之一）。
   */
  private async readLatestAnswerText(ctx: ProviderContext): Promise<string> {
    const session = this.getSession(ctx);

    // 1) 优先用 evaluateAll 从主会话区收集候选文本，按 DOM 顺序取最后一个非 UI 的
    const mainAreaText = await session.page
      .evaluate((selectors: string[]) => {
        const uiOnlyTokens = new Set([
          "Copy", "Retry", "Share", "Edit",
          "Good response", "Bad response",
          "Regenerate", "Like", "Dislike"
        ]);
        const collected: string[] = [];
        for (const selector of selectors) {
          const elements = document.querySelectorAll(selector);
          elements.forEach((el) => {
            const text = (el as HTMLElement).innerText ?? "";
            if (text && text.trim().length > 0) {
              collected.push(text);
            }
          });
        }
        // 取最长的几条里挑最后一个非纯 UI 的
        const candidates = collected
          .filter((t) => t.trim().length > 0)
          .sort((a, b) => b.length - a.length)
          .slice(0, 6);
        for (const text of candidates) {
          const trimmed = text.trim();
          if (trimmed.length < 12) continue;
          // 纯 UI 行（仅含按钮文字）
          if (uiOnlyTokens.has(trimmed)) continue;
          return text;
        }
        return "";
      }, this.preferredAnswerSelectors)
      .catch(() => "");

    if (mainAreaText) {
      return this.cleanAnswerText(normalizeAnswerText(mainAreaText));
    }

    // 2) 回退：逐选择器 .last()，过滤 UI
    for (const selector of this.preferredAnswerSelectors) {
      const locator = session.page.locator(selector);
      const count = await locator.count().catch(() => 0);
      if (count === 0) {
        continue;
      }

      for (let index = count - 1; index >= Math.max(0, count - 4); index -= 1) {
        const text = this.cleanAnswerText(
          normalizeAnswerText(await locator.nth(index).innerText().catch(() => ""))
        );

        if (text && !this.isUiOnlyText(text)) {
          return text;
        }
      }
    }

    return "";
  }

  private async isStillGenerating(ctx: ProviderContext): Promise<boolean> {
    const session = this.getSession(ctx);
    const generatingSelectors = [
      "button[aria-label*='Stop']",
      "button[aria-label*='stop']",
      "button[aria-label*='停止']",
      "button:has-text('Stop')",
      "button:has-text('停止')",
      "[class*='loading']",
      "[class*='streaming']",
      "[class*='generating']",
      ".animate-pulse",
      ".animate-spin"
    ];

    // 并行查询，避免 N 次串行 IPC
    const results = await Promise.all(
      generatingSelectors.map((sel) =>
        session.page.locator(sel).first().isVisible().catch(() => false)
      )
    );
    return results.some(Boolean);
  }

  private async waitForReadySendButton(ctx: ProviderContext) {
    const session = this.getSession(ctx);
    const deadline = Date.now() + 5000;

    while (Date.now() < deadline) {
      const sendButton = await firstVisibleLocator(session.page, grokSelectors.submitButtonCandidates, 800);

      if (sendButton) {
        const ariaDisabled = await sendButton.getAttribute("aria-disabled").catch(() => null);
        const disabled = await sendButton.isDisabled().catch(() => false);

        if (!disabled && ariaDisabled !== "true") {
          return sendButton;
        }
      }

      await sleep(200);
    }

    return undefined;
  }

  private cleanAnswerText(text: string): string {
    if (!text) {
      return "";
    }

    const uiOnlyLines = new Set([
      "Copy",
      "Retry",
      "Share",
      "Edit",
      "Good response",
      "Bad response",
      "Regenerate",
      "Like",
      "Dislike"
    ]);
    const lines = text
      .split("\n")
      .map((line) => line.trimEnd())
      .filter(Boolean);

    while (lines.length > 0 && uiOnlyLines.has(lines[lines.length - 1])) {
      lines.pop();
    }

    return lines.join("\n").trim();
  }

  private isLoginRequired(url: string, bodyText: string): boolean {
    const normalizedUrl = url.toLowerCase();
    if (normalizedUrl.includes("/login") || normalizedUrl.includes("/auth")) {
      return true;
    }

    return (
      bodyText.includes("Sign in") &&
      (bodyText.includes("Sign up") || bodyText.includes("Create account") || bodyText.includes("Log in"))
    );
  }

  private isUiOnlyText(text: string): boolean {
    const normalized = normalizeAnswerText(text);
    if (!normalized) {
      return true;
    }

    const uiMarkers = [
      "Sign in",
      "Log in",
      "Copy",
      "Retry",
      "Share",
      "Like",
      "Dislike",
      "Regenerate"
    ];

    return normalized.length < 120 && uiMarkers.some((marker) => normalized.includes(marker));
  }
}
