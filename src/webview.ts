import * as fs from "fs";
import * as path from "path";
import { Uri, Webview } from "vscode";

type ScriptName =
  | "path-highlight"
  | "commit-message"
  | "log-table"
  | "ai-settings"
  | "ai-analysis";
const scripts = new Map<ScriptName, string>();

// tsc 与 Webpack 都把本模块放在扩展的 out 根目录。
export function webviewScriptPath(name: ScriptName): string {
  return path.join(__dirname, "..", "media", `${name}.js`);
}

// 保持单个带 nonce 的脚本，不依赖 Webview 再请求共享资源。
export function webviewScript(name: ScriptName): string {
  let script = scripts.get(name);
  if (script === undefined) {
    script = fs.readFileSync(webviewScriptPath(name), "utf8");
    scripts.set(name, script);
  }
  return script;
}

export function stylesheet(
  view: Webview,
  name: "commit-message" | "log-table" | "ai-settings" | "ai-analysis"
): string {
  const file = Uri.file(path.join(__dirname, "..", "css", `${name}.css`));
  return view.asWebviewUri(file).toString();
}

const entities: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, c => entities[c]);
}

// 避免提交说明或翻译中的结束标签提前关闭 script。
export function toScriptJson(value: unknown): string {
  return JSON.stringify(value ?? null).replace(
    /[<>&\u2028\u2029]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}
