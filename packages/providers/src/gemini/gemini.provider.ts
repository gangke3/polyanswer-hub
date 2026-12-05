import { firstVisibleLocator, waitForNetworkSettled } from "@multi-ai/browser-runner";
import type { Locator } from "playwright";
import { createId, nowIso, type ProviderAnswer } from "@multi-ai/shared";
import { AbstractProviderAdapter } from "../base/AbstractProviderAdapter.js";
import type { ProviderContext } from "../base/ProviderContext.js";
import { normalizeAnswerText } from "../shared/extraction.js";
import { sleep } from "../shared/timing.js";
import { waitForStreamToSettle } from "../shared/answerStream.js";
import { geminiSelectors } from "./selectors.js";

export class GeminiProvider extends AbstractProviderAdapter {
  private readonly pendingBaselines = new Map<
    string,
    { answerCount: number; answerText: string }
  >();

  private readonly preferredAnswerSelectors = [
    ".model-response-text",
    ".response-container .model-response-text",
    "message-content .markdown",
    "message-content [class*='markdown']",
    "message-content",
    "[data-test-id='response-content']",
    ".response-container-content",
    ".response-container",
    "response-container",
    "model-response",
    "[class*='response-content']",
    "[class*='model-response-text']",
    ".markdown",
    ".model-response"
  ];

  constructor() {
    super("gemini", "Gemini", "https://gemini.google.com/", "https://gemini.google.com/");
  }

  protected override getSelectors() {
    return geminiSelectors;
  }

  override async checkLogin(ctx: ProviderContext): Promise<boolean> {
    const session = this.getSession(ctx);
    await session.page.goto(this.homepage, { waitUntil: "domcontentloaded" });
    await waitForNetworkSettled(session.page);

    if (session.page.url().includes("accounts.google.com")) {
      return false;
    }

    if (await this.findPromptInput(ctx, 3500)) {
      return true;
    }

    const existingAnswer = await this.readLatestAnswerState(ctx);
    if (existingAnswer.answerText) {
      return true;
    }

    return !(await this.hasVisibleLoginCallToAction(ctx));
  }

  async ask(ctx: ProviderContext, prompt: string): Promise<void> {
    const inputCandidate = await this.findPromptInput(ctx, 15000);

    if (!inputCandidate) {
      throw new Error("Gemini prompt input not found");
    }

    const baseline = await this.readLatestAnswerState(ctx);
    this.pendingBaselines.set(ctx.taskId, baseline);

    const input = await this.resolvePromptInput(inputCandidate);
    await this.writePrompt(input, prompt);
    await sleep(400);

    if (await this.submitPrompt(ctx, input, prompt)) {
      return;
    }

    throw new Error("Gemini prompt was filled, but submit did not start");
  }

  async waitForAnswerComplete(ctx: ProviderContext): Promise<void> {
    const deadline = Date.now() + ctx.timeoutMs;
    const storedBaseline = this.pendingBaselines.get(ctx.taskId);
    const currentBaseline = storedBaseline ?? (await this.readLatestAnswerState(ctx));
    let loopCount = 0;

    try {
      // 第一阶段：等「新答案真正开始出现」（容器数量增加或文本变化）。
      // 旧实现里 sawFreshAnswer 的判定依赖 isStillGenerating=false，但 Gemini 正文
      // 出现前常先有较长 loading，会读到旧答案并提前完成 → 截断。
      // currentBaseline 为空时（首次对话）直接进入稳定等待阶段。
      if (currentBaseline.answerText) {
        while (Date.now() < deadline) {
          loopCount += 1;
          const latestAnswer = await this.readLatestAnswerState(ctx);

          if (!latestAnswer.answerText) {
            if (loopCount % 4 === 1 && await this.isLoginRequired(ctx)) {
              throw new Error("Gemini requires login before it can return an answer");
            }
            await sleep(250);
            continue;
          }

          const hasNewAnswerNode = latestAnswer.answerCount > currentBaseline.answerCount;
          const hasChangedAnswerText = latestAnswer.answerText !== currentBaseline.answerText;
          if (hasNewAnswerNode || hasChangedAnswerText) {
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
    } finally {
      this.pendingBaselines.delete(ctx.taskId);
    }
  }

  async extractAnswer(ctx: ProviderContext, prompt: string): Promise<ProviderAnswer> {
    const artifacts = await this.captureArtifacts(ctx, `${ctx.taskId}-${this.id}`);
    const answerText = await this.readLatestAnswerText(ctx);

    if (!answerText) {
      throw new Error("Gemini answer text is empty");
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

  private async readLatestAnswerText(ctx: ProviderContext): Promise<string> {
    return (await this.readLatestAnswerState(ctx)).answerText;
  }

  private async readLatestAnswerState(
    ctx: ProviderContext
  ): Promise<{ answerCount: number; answerText: string }> {
    const session = this.getSession(ctx);

    for (const selector of this.preferredAnswerSelectors) {
      const locator = session.page.locator(selector);
      const count = await locator.count().catch(() => 0);
      if (count === 0) {
        continue;
      }

      for (let index = count - 1; index >= Math.max(0, count - 4); index -= 1) {
        const text = normalizeAnswerText(await locator.nth(index).innerText().catch(() => ""));
        if (text && !this.isUiOnlyText(text)) {
          return { answerCount: count, answerText: text };
        }
      }
    }

    return { answerCount: 0, answerText: "" };
  }

  private async isStillGenerating(ctx: ProviderContext): Promise<boolean> {
    const session = this.getSession(ctx);
    const generatingSelectors = [
      "button[aria-label*='Stop']",
      "button[aria-label*='停止']",
      "button:has-text('Stop')",
      "button:has-text('停止')",
      ".response-loading-container",
      ".thinking",
      ".model-thoughts",
      ".loading-animation",
      ".progress-bar"
    ];

    // 并行查询所有选择器，和以前的串行循环相比大幅减少 IPC 往返次数
    const results = await Promise.all(
      generatingSelectors.map((sel) =>
        session.page.locator(sel).first().isVisible().catch(() => false)
      )
    );
    return results.some(Boolean);
  }

  /**
   * 等待「可点击且未禁用」的发送按钮。
   * 旧版只过滤 aria-disabled='true'，但 Gemini 新版发送按钮有时用 `disabled` 属性
   * 或 `pointer-events:none` 表示不可点 → 会被误判为可点，点击后无反应。
   */
  private async waitForReadySendButton(ctx: ProviderContext): Promise<Locator | undefined> {
    const session = this.getSession(ctx);
    const deadline = Date.now() + 5000;

    while (Date.now() < deadline) {
      const sendButton = await firstVisibleLocator(session.page, geminiSelectors.submitButtonCandidates, 800);

      if (sendButton) {
        const ariaDisabled = await sendButton.getAttribute("aria-disabled").catch(() => null);
        const disabled = await sendButton.isDisabled().catch(() => false);
        const pointerEventsNone = await sendButton.evaluate((el) => {
          const style = window.getComputedStyle(el as HTMLElement);
          return style.pointerEvents === "none";
        }).catch(() => false);

        if (!disabled && ariaDisabled !== "true" && !pointerEventsNone) {
          return sendButton;
        }
      }

      await sleep(200);
    }

    return undefined;
  }

  private async findPromptInput(ctx: ProviderContext, timeoutMs: number): Promise<Locator | undefined> {
    const session = this.getSession(ctx);
    return firstVisibleLocator(session.page, geminiSelectors.promptInputCandidates, timeoutMs);
  }

  private async hasVisibleLoginCallToAction(ctx: ProviderContext): Promise<boolean> {
    const session = this.getSession(ctx);

    for (const selector of geminiSelectors.loggedOutMarkers ?? []) {
      const visible = await session.page.locator(selector).first().isVisible().catch(() => false);
      if (visible) {
        return true;
      }
    }

    return false;
  }

  /**
   * 发送 prompt 并做「发送确认」。
   *
   * 旧实现用 promptStillInInput 判断是否发出，但 Gemini 输入框是 contenteditable，
   * inputValue() 对 contenteditable 永远返回空 → 误判"已发出"，于是 ask 返回成功，
   * 但 prompt 实际还留在输入框里，waitForAnswerComplete 拿不到新答案（用户报告的现象）。
   *
   * 新的发送成功判据（任一即可）：
   *   1. 输入框内容被清空 / 大幅缩短（Gemini 发送后会自动清空输入框，最可靠）；
   *   2. 答案容器数量增加（出现新的 model-response）；
   *   3. 页面出现生成中指示器（loading / Stop 按钮）。
   */
  private async submitPrompt(ctx: ProviderContext, input: Locator, prompt: string): Promise<boolean> {
    const session = this.getSession(ctx);
    const baseline = this.pendingBaselines.get(ctx.taskId) ?? (await this.readLatestAnswerState(ctx));
    const promptLen = normalizeAnswerText(prompt).length;
    const submitDeadline = Date.now() + 15000;

    const sendButton = await this.waitForReadySendButton(ctx);
    const attempts: Array<() => Promise<void>> = [];

    if (sendButton) {
      attempts.push(
        async () => {
          await sendButton.scrollIntoViewIfNeeded().catch(() => undefined);
          await sendButton.click({ force: true, timeout: 3000 });
        },
        async () => {
          await sendButton.evaluate((element) => {
            (element as HTMLElement).click();
          });
        }
      );
    }

    // Enter：Gemini 桌面网页默认 Enter 即发送，Ctrl+Enter 反而不发，所以只用 Enter
    attempts.push(
      async () => {
        await input.press("Enter");
      },
      async () => {
        await session.page.keyboard.press("Enter");
      }
    );

    for (const attempt of attempts) {
      if (Date.now() > submitDeadline) break;
      await attempt().catch(() => undefined);

      // 短轮询窗口内检查发送确认信号（最多 ~3.6s）
      const checkDeadline = Date.now() + 3600;
      while (Date.now() < checkDeadline) {
        await sleep(150);

        // 信号 1：输入框被清空 / 大幅缩短
        if (await this.inputClearedAfterSend(input, promptLen)) {
          return true;
        }

        // 信号 2：答案容器数量增加
        const latest = await this.readLatestAnswerState(ctx);
        if (latest.answerCount > baseline.answerCount) {
          return true;
        }

        // 信号 3：出现生成中指示器
        if (await this.isStillGenerating(ctx)) {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * 判断输入框内容是否在发送后被清空 / 大幅缩短。
   * Gemini 发送成功后会自动清空 contenteditable 输入框，这是最可靠的发送确认信号。
   */
  private async inputClearedAfterSend(input: Locator, promptLen: number): Promise<boolean> {
    const text = normalizeAnswerText(await input.innerText().catch(() => ""));
    if (!text) {
      return true;
    }
    // 发送后输入框内容应远短于 prompt（只剩占位符 / 已清空）
    return text.length < Math.max(5, promptLen * 0.2);
  }

  private async resolvePromptInput(input: Locator): Promise<Locator> {
    const editableChild = input.locator("[contenteditable='true']").first();
    if ((await editableChild.count().catch(() => 0)) > 0) {
      return editableChild;
    }

    return input;
  }

  private async writePrompt(input: Locator, prompt: string): Promise<void> {
    await input.click({ force: true }).catch(() => undefined);

    try {
      await input.fill(prompt);
      return;
    } catch {
      // Gemini commonly uses a rich contenteditable input; fill() is not always supported there.
    }

    await input.press(process.platform === "darwin" ? "Meta+A" : "Control+A").catch(() => undefined);
    await input.press("Backspace").catch(() => undefined);
    await input.evaluate((element, value) => {
      const target = element as HTMLElement;
      target.focus();

      if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
        target.value = value;
      } else {
        target.textContent = value;
      }

      target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
    }, prompt);
  }

  private async isLoginRequired(ctx: ProviderContext): Promise<boolean> {
    const session = this.getSession(ctx);

    if (session.page.url().includes("accounts.google.com")) {
      return true;
    }

    if (await this.findPromptInput(ctx, 500)) {
      return false;
    }

    const latestAnswer = await this.readLatestAnswerState(ctx);
    if (latestAnswer.answerText) {
      return false;
    }

    return this.hasVisibleLoginCallToAction(ctx);
  }

  private isUiOnlyText(text: string): boolean {
    const normalized = normalizeAnswerText(text);
    if (!normalized) {
      return true;
    }

    const uiMarkers = [
      "Gemini",
      "Deep Research",
      "Canvas",
      "上传",
      "分享",
      "复制",
      "编辑",
      "重试",
      "继续生成",
      "停止生成",
      "Google AI"
    ];

    return normalized.length < 120 && uiMarkers.some((marker) => normalized.includes(marker));
  }
}
