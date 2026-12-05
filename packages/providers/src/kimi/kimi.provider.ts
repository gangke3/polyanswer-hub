import { AbstractProviderAdapter } from "../base/AbstractProviderAdapter.js";
import { firstAttachedLocator } from "@multi-ai/browser-runner";
import { createId, nowIso, type ProviderAnswer } from "@multi-ai/shared";
import type { ProviderContext } from "../base/ProviderContext.js";
import { normalizeAnswerText } from "../shared/extraction.js";
import { sleep } from "../shared/timing.js";
import { waitForStreamToSettle } from "../shared/answerStream.js";
import { kimiSelectors } from "./selectors.js";

export class KimiProvider extends AbstractProviderAdapter {
  // 收紧：只保留会命中助手回答区域的容器，
  // 避免命中推荐 / 历史 / 工具栏导致取到短文本。
  private readonly preferredAnswerSelectors = [
    ".segment.segment-assistant .markdown",
    ".segment.segment-assistant .markdown-container",
    ".chat-content-item-assistant .markdown",
    ".chat-content-item-assistant .segment-content",
    ".segment.segment-assistant",
    ".chat-content-item-assistant"
  ];

  constructor() {
    super("kimi", "Kimi", "https://www.kimi.com/", "https://www.kimi.com/");
  }

  protected override getSelectors() {
    return kimiSelectors;
  }

  async waitForAnswerComplete(ctx: ProviderContext): Promise<void> {
    const session = this.getSession(ctx);
    const deadline = Date.now() + ctx.timeoutMs;

    const baselineText = await this.readLatestAnswerText(ctx);
    let loopCount = 0;

    // 第一阶段：等「新答案真正开始出现」（搜索/思考前置语之后才会出现正文）。
    // 旧实现把"正在搜索网页/正在思考"一直当成 isStillGenerating=true，导致基线
    // 判定错乱、等到正文才开始计时。这里改为：只要正文区文本相对基线变化，
    // 就认为新答案已开始，进入 waitForStreamToSettle。
    // baselineText 为空时（首次对话）直接进入稳定等待阶段。
    if (baselineText) {
      while (Date.now() < deadline) {
        loopCount += 1;

        if (loopCount % 8 === 1) {
          const loginPrompt = await firstAttachedLocator(
            session.page,
            kimiSelectors.loggedOutMarkers ?? [],
            300
          );

          if (loginPrompt) {
            throw new Error("Kimi requires login before it can return an answer");
          }
        }

        const latestText = await this.readLatestAnswerText(ctx);
        if (latestText && !this.isToolOnlyText(latestText) && latestText !== baselineText) {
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
      throw new Error("Kimi answer text is empty");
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
    const session = this.getSession(ctx);

    // 第一轮：从首选选择器中收集所有非空文本
    const foundTexts: string[] = [];

    for (const selector of this.preferredAnswerSelectors) {
      const locator = session.page.locator(selector);
      const count = await locator.count().catch(() => 0);
      if (count === 0) {
        continue;
      }

      for (let index = count - 1; index >= Math.max(0, count - 4); index -= 1) {
        const rawText = await locator.nth(index).innerText().catch(() => "");
        if (rawText && rawText.trim()) {
          foundTexts.push(rawText.trim());
        }
      }
    }

    // 第二：尝试返回非工具文本的答案
    for (const text of foundTexts) {
      if (!this.isToolOnlyText(text)) {
        return normalizeAnswerText(text);
      }
    }

    // 第三：如果所有文本都被识别为工具文本，回退到最长的文本（优于空答案）
    if (foundTexts.length > 0) {
      const longest = foundTexts.reduce((a, b) => (b.length > a.length ? b : a), foundTexts[0]);
      console.log(`[Kimi] ⚠ 所有答案文本被判定为工具文本，回退至最长文本 (length=${longest.length})`);
      return normalizeAnswerText(longest);
    }

    // 第四：宽泛回退——从候选选择器中查找
    const candidates = await session.page
      .locator(kimiSelectors.answerContainerCandidates.join(", "))
      .evaluateAll((elements) =>
        elements
          .map((element) => (element as HTMLElement).innerText ?? "")
          .map((text) => text.trim())
          .filter(Boolean)
      )
      .catch(() => []);

    const latest = [...candidates].reverse().find((text) => !this.isToolOnlyText(text));
    if (latest) {
      return normalizeAnswerText(latest);
    }

    // 最终回退：返回候选列表中最长的文本
    if (candidates.length > 0) {
      const longest = candidates.reduce((a, b) => (b.length > a.length ? b : a), candidates[0]);
      console.log(`[Kimi] ⚠ 候选文本均被判定为工具文本，回退至最长候选 (length=${longest.length})`);
      return normalizeAnswerText(longest);
    }

    return "";
  }

  /**
   * 判断 Kimi 是否仍在生成回答。
   *
   * 注意：只把「Stop 按钮 / running-text 等明确的生成中指示器」当作"还在生成"，
   * 不再把 body 里出现"正在搜索网页/正在思考"文本当成 isGenerating=true。
   * 旧版那样做会让搜索阶段（可能持续数秒）一直 reset 稳定计数，等正文出现后
   * 又因为 quietPeriod 太短提前判定完成 —— 这是 Kimi 答案被截断的主因。
   * 搜索/思考阶段由 isToolOnlyText 单独识别并跳过。
   */
  private async isStillGenerating(ctx: ProviderContext): Promise<boolean> {
    const session = this.getSession(ctx);
    const generatingSelectors = [
      ".send-button-container.stop",
      "svg[name='stop']",
      ".running-text",
      ".toolcall-container .running-text"
    ];

    const selectorResults = await Promise.all(
      generatingSelectors.map((sel) =>
        session.page.locator(sel).first().isVisible().catch(() => false)
      )
    );
    return selectorResults.some(Boolean);
  }

  private isToolOnlyText(text: string): boolean {
    const normalized = normalizeAnswerText(text);
    if (!normalized) {
      return true;
    }

    const toolOnlyMarkers = [
      "正在搜索网页",
      "搜索网页",
      "结果",
      "篇资料",
      "个网页",
      "让我搜索",
      "让我先搜索",
      "我来搜索",
      "我来为您搜索",
      "让我查一下",
      "让我来查"
    ];

    // Kimi 的搜索/思考前置语通常很短，且以"搜索""查""解决方案"等词结尾
    if (normalized.length < 120 && toolOnlyMarkers.some((marker) => normalized.includes(marker))) {
      return true;
    }

    // 如果文本很短且以引导性语句开头（没有实质内容），视为工具过渡文本
    if (normalized.length < 150) {
      const introPatterns = [
        /^我来为您.*方案/i,
        /^让我.*搜索.*趋势/i,
        /^我来.*分析.*解决/i
      ];
      if (introPatterns.some((pattern) => pattern.test(normalized))) {
        return true;
      }
    }

    return false;
  }
}
