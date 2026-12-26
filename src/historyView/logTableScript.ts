import { webviewScript, webviewScriptPath } from "../webview";

const STRINGS_PLACEHOLDER = "__SVN_LOG_TABLE_STRINGS__";

// 共享加载器只缓存原始脚本，每次渲染使用当前面板的已转义文案。
export function logTableScript(stringsJson: string): string {
  const script = webviewScript("log-table");
  if (!script.includes(STRINGS_PLACEHOLDER)) {
    throw new Error(
      "SVN: media/log-table.js has no strings placeholder; the log table would render without labels."
    );
  }
  return script.split(STRINGS_PLACEHOLDER).join(stringsJson);
}

export function logTableScriptPath(): string {
  return webviewScriptPath("log-table");
}
