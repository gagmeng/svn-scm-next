export type TimelineApiMode = "stable" | "proposed";

export interface DisposableLike {
  dispose(): unknown;
}

export interface TimelineRegistrationResult {
  mode: TimelineApiMode | "unsupported";
  registered: boolean;
  disposable?: DisposableLike;
}

/**
 * VS Code 1.150 起，时间线 API 从提案签名
 * `registerTimelineProvider(schemes, provider)` 改为稳定签名
 * `registerTimelineProvider(id, label, schemes, provider)`。旧扩展按两参数调用
 * 时，宿主把 provider 当作 undefined 并在读取 `onDidChangeTimeline` 时抛错。
 * 这里按宿主暴露函数的形参数量选择对应签名，并把"提案不可用"与真实实现错误
 * 区分开，交由调用方决定是否记录堆栈。
 */
export function registerTimelineCompat(
  register: unknown,
  owner: unknown,
  id: string,
  label: string,
  schemes: readonly string[],
  legacyProvider: unknown,
  stableProvider: unknown,
  isUnsupported: (error: unknown) => boolean
): TimelineRegistrationResult {
  if (typeof register !== "function") {
    return { mode: "unsupported", registered: false };
  }
  // 1.150 稳定 API 为 4 形参；1.120 及更早的提案 API 为 2 形参。
  // 用不可能匹配真实签名的默认值/剩余参数探测的函数长度不可靠，这里仅依据
  // VS Code 两个版本公开的固定签名判断。
  const mode: TimelineApiMode = register.length >= 4 ? "stable" : "proposed";
  try {
    const disposable =
      mode === "stable"
        ? register.call(owner, id, label, schemes, stableProvider)
        : register.call(owner, schemes, legacyProvider);
    return {
      mode,
      registered: true,
      disposable: disposable as DisposableLike
    };
  } catch (error) {
    if (isUnsupported(error)) {
      return { mode, registered: false };
    }
    throw error;
  }
}
