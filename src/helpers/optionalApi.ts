/** 宿主未开放某个可选 API（提案或稳定接口不可用）；属于能力不可用，不是扩展实现错误。 */
export function isUnsupportedApiProposal(
  error: unknown,
  api?: string
): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const lower = message.toLowerCase();
  const apiMatch = !api || lower.includes(api.toLowerCase());
  if (/CANNOT use API proposal/i.test(message)) {
    return apiMatch;
  }
  if (!apiMatch) return false;
  return /(unavailable|not available|not supported|disabled)/i.test(message);
}
