import { sleep } from "./timing.js";

/**
 * 流式回答完成判定工具。
 *
 * 背景：LLM 流式输出期间存在段落级停顿（200~500ms 读不到新内容），
 * 旧实现用「连续 2 次 + 800ms 静默」就把答案判定为完成，结果在停顿时
 * 提前 return，extractAnswer 抓到的是被截断的文本。
 *
 * 此工具统一「答案是否真正生成完毕」的判定口径，要求同时满足：
 *   1. 连续 `requiredStableReads` 次（默认 6 次 × ~350ms ≈ 2.1s 纯静默）读到相同文本；
 *   2. 这段静默期内 `isGenerating()` 持续返回 false（没有 Stop 按钮 / loading 指示）；
 *   3. 文本长度不再增长（连续多次 len 相同，防止读到旧 DOM 缓存被误判）；
 *   4. 末尾再 `finalSettleMs` 二次读取，文本仍不变 —— 才最终判定完成。
 */
export interface WaitForStreamToSettleOptions {
  /** 读取当前最新答案文本（已 normalize），返回空串视为"还没内容"。 */
  readText: () => Promise<string>;
  /** 判断页面是否仍在生成（Stop 按钮 / loading 指示器等）。 */
  isGenerating: () => Promise<boolean>;
  /** 总等待上限（毫秒），对应 ctx.timeoutMs。 */
  maxWaitMs: number;
  /** 两次读取间隔（毫秒），默认 350。 */
  pollIntervalMs?: number;
  /** 判定"稳定"所需的连续相同读取次数，默认 6。 */
  requiredStableReads?: number;
  /** 末尾二次确认等待（毫秒），默认 600。 */
  finalSettleMs?: number;
  /** 当 isGenerating 返回 true 时，是否清零稳定计数（默认 true）。 */
  resetOnGenerating?: boolean;
}

export async function waitForStreamToSettle(
  options: WaitForStreamToSettleOptions
): Promise<void> {
  const {
    readText,
    isGenerating,
    maxWaitMs,
    pollIntervalMs = 350,
    requiredStableReads = 6,
    finalSettleMs = 600,
    resetOnGenerating = true
  } = options;

  const deadline = Date.now() + maxWaitMs;
  let previousText = "";
  let previousLen = 0;
  let stableReads = 0;

  // 第一阶段：等到「文本出现 → 持续稳定」
  while (Date.now() < deadline) {
    const generating = await isGenerating().catch(() => false);
    const currentText = await readText();

    if (!currentText) {
      stableReads = 0;
      await sleep(pollIntervalMs);
      continue;
    }

    const sameText = currentText === previousText;
    const sameLen = currentText.length === previousLen;

    if (generating && resetOnGenerating) {
      // 仍在生成：即使文本暂时不变（段落停顿），也不能算完成
      stableReads = 0;
      previousText = currentText;
      previousLen = currentText.length;
      await sleep(pollIntervalMs);
      continue;
    }

    if (sameText && sameLen) {
      stableReads += 1;
    } else {
      stableReads = 0;
      previousText = currentText;
      previousLen = currentText.length;
    }

    if (stableReads >= requiredStableReads) {
      break;
    }

    await sleep(pollIntervalMs);
  }

  // 第二阶段：末尾二次确认 —— 即使第一阶段因为超时退出，也尽量再读一次确认
  await sleep(finalSettleMs);
  const recheckText = await readText();

  if (recheckText && recheckText !== previousText) {
    // 内容仍在变化，进入收尾循环：继续等到再次稳定或超时
    previousText = recheckText;
    previousLen = recheckText.length;
    stableReads = 0;

    while (Date.now() < deadline) {
      const generating = await isGenerating().catch(() => false);
      const currentText = await readText();

      if (!currentText) {
        await sleep(pollIntervalMs);
        continue;
      }

      if (generating && resetOnGenerating) {
        stableReads = 0;
        previousText = currentText;
        previousLen = currentText.length;
        await sleep(pollIntervalMs);
        continue;
      }

      if (currentText === previousText && currentText.length === previousLen) {
        stableReads += 1;
        if (stableReads >= requiredStableReads) {
          return;
        }
      } else {
        stableReads = 0;
        previousText = currentText;
        previousLen = currentText.length;
      }

      await sleep(pollIntervalMs);
    }
  }
}

/**
 * 判断「新答案是否已经真正开始出现」。
 *
 * 防止 waitForAnswerComplete 读到上一次会话残留的旧答案并把它当成新答案。
 * 判据：答案容器数量增加，或最新文本与基线不同。
 */
export function hasFreshAnswerStarted(args: {
  baselineCount: number;
  currentCount: number;
  baselineText: string;
  currentText: string;
}): boolean {
  const { baselineCount, currentCount, baselineText, currentText } = args;
  if (currentCount > baselineCount) {
    return true;
  }
  if (!baselineText && currentText) {
    return true;
  }
  if (baselineText && currentText && currentText !== baselineText) {
    return true;
  }
  return false;
}
