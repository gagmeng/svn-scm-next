"use strict";

/**
 * 自定义模型的服务商预设、图标识别与高精度 SVG 图标表。
 *
 * 图标全部为内联矢量 SVG，不使用位图或 emoji；品牌图标沿用原厂矢量绘制，
 * 通用符号图标使用 `currentColor` 跟随宿主前景色。
 */

export type CustomModelType = "openai" | "anthropic";
export type OpenAIEndpoint = "/v1/responses" | "/v1/chat/completions";
export type ThinkingEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface PresetEndpoint {
  baseUrl: string;
  useFullUrl: boolean;
  openaiEndpoint: OpenAIEndpoint;
  customHeaders: Record<string, string> | null;
}

export interface PresetModel {
  modelId: string;
  displayName: string;
  contextWindowTokens: number | null;
  maxOutputTokens: number | null;
}

export interface ModelPreset {
  key: string;
  name: string;
  brandId: string;
  keyHint: string;
  endpoints: Record<CustomModelType, PresetEndpoint>;
  models: PresetModel[];
}

/** 部分服务商要求随请求发送固定头，选中其 Anthropic 预设时默认启用。 */
const anthropicPresetHeaders: Record<string, string> = {
  "anthropic-beta":
    "claude-code-20250219,context-1m-2025-08-07,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,mid-conversation-system-2026-04-07,effort-2025-11-24"
};

function anthropic(baseUrl: string): PresetEndpoint {
  return {
    baseUrl,
    useFullUrl: false,
    openaiEndpoint: "/v1/responses",
    customHeaders: { ...anthropicPresetHeaders }
  };
}

function openaiChat(baseUrl: string): PresetEndpoint {
  return {
    baseUrl,
    useFullUrl: false,
    openaiEndpoint: "/v1/chat/completions",
    customHeaders: null
  };
}

function openaiResponses(baseUrl: string): PresetEndpoint {
  return {
    baseUrl,
    useFullUrl: false,
    openaiEndpoint: "/v1/responses",
    customHeaders: null
  };
}

function openaiFullUrl(url: string): PresetEndpoint {
  return {
    baseUrl: url,
    useFullUrl: true,
    openaiEndpoint: "/v1/chat/completions",
    customHeaders: null
  };
}

export function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function presetEndpoint(
  preset: ModelPreset,
  type: CustomModelType
): PresetEndpoint {
  return preset.endpoints[type];
}

export const MODEL_PRESETS: readonly ModelPreset[] = [
  {
    key: "zhipu",
    name: "智谱 GLM",
    brandId: "zhipu",
    keyHint:
      "bigmodel.cn → GLM Coding Plan → API Key（套餐 Key 与普通 Key 不通用）",
    endpoints: {
      anthropic: anthropic("https://open.bigmodel.cn/api/anthropic"),
      openai: openaiFullUrl(
        "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions"
      )
    },
    models: [
      {
        modelId: "glm-5.3",
        displayName: "GLM 5.3",
        contextWindowTokens: 1000000,
        maxOutputTokens: 65536
      },
      {
        modelId: "glm-5.2",
        displayName: "GLM 5.2",
        contextWindowTokens: 200000,
        maxOutputTokens: 32768
      },
      {
        modelId: "glm-4.7",
        displayName: "GLM 4.7",
        contextWindowTokens: 200000,
        maxOutputTokens: 32768
      }
    ]
  },
  {
    key: "kimi",
    name: "Kimi (Moonshot)",
    brandId: "kimi",
    keyHint: "Kimi Code 编程套餐页获取 API Key（api.kimi.com/coding 端点）",
    endpoints: {
      anthropic: anthropic("https://api.kimi.com/coding"),
      openai: openaiChat("https://api.kimi.com/coding")
    },
    models: [
      {
        modelId: "k3",
        displayName: "Kimi K3",
        contextWindowTokens: 1048576,
        maxOutputTokens: 65536
      },
      {
        modelId: "kimi-for-coding",
        displayName: "K2.7 Coding",
        contextWindowTokens: 262144,
        maxOutputTokens: 32768
      }
    ]
  },
  {
    key: "deepseek",
    name: "DeepSeek",
    brandId: "deepseek",
    keyHint: "platform.deepseek.com → API Keys",
    endpoints: {
      anthropic: anthropic("https://api.deepseek.com/anthropic"),
      openai: openaiChat("https://api.deepseek.com")
    },
    models: [
      {
        modelId: "deepseek-v4-pro",
        displayName: "DeepSeek V4 Pro",
        contextWindowTokens: 1000000,
        maxOutputTokens: 65536
      },
      {
        modelId: "deepseek-v4-flash",
        displayName: "DeepSeek V4 Flash",
        contextWindowTokens: 1000000,
        maxOutputTokens: null
      }
    ]
  },
  {
    key: "volcengine",
    name: "火山引擎方舟",
    brandId: "bytedance",
    keyHint: "火山方舟 Coding Plan（ark-code-latest 路由多款代码模型）",
    endpoints: {
      anthropic: anthropic("https://ark.cn-beijing.volces.com/api/coding"),
      openai: openaiFullUrl(
        "https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions"
      )
    },
    models: [
      {
        modelId: "ark-code-latest",
        displayName: "Ark Code Latest",
        contextWindowTokens: 256000,
        maxOutputTokens: 32768
      }
    ]
  },
  {
    key: "minimax",
    name: "MiniMax",
    brandId: "minimax",
    keyHint: "platform.minimaxi.com → 订阅 Coding Plan → API Key",
    endpoints: {
      anthropic: anthropic("https://api.minimaxi.com/anthropic"),
      openai: openaiResponses("https://api.minimaxi.com")
    },
    models: [
      {
        modelId: "MiniMax-M3",
        displayName: "MiniMax M3",
        contextWindowTokens: 1000000,
        maxOutputTokens: 65536
      },
      {
        modelId: "MiniMax-M2.7",
        displayName: "MiniMax M2.7",
        contextWindowTokens: 205000,
        maxOutputTokens: 32768
      }
    ]
  }
];

export interface ProviderBrand {
  id: string;
  label: string;
  domains: readonly string[];
  /** 24×24 视图盒内的 SVG 内容。 */
  body: string;
}

/**
 * 厂商标识（用于“识别厂商”和自动匹配图标）。全部为矢量路径：
 * 智谱、Kimi、DeepSeek、MiniMax 为原厂彩色标识，其余使用 `currentColor`
 * 矢量路径。不使用 emoji 或位图。
 */
export const PROVIDER_BRANDS: readonly ProviderBrand[] = [
  {
    id: "zhipu",
    label: "智谱 GLM",
    domains: ["bigmodel.cn", "zhipuai.cn", "z.ai"],
    body: '<path d="M11.991 23.503a.24.24 0 00-.244.248.24.24 0 00.244.249.24.24 0 00.245-.249.24.24 0 00-.22-.247l-.025-.001zM9.671 5.365a1.697 1.697 0 011.099 2.132l-.071.172-.016.04-.018.054c-.07.16-.104.32-.104.498-.035.71.47 1.279 1.186 1.314h.366c1.309.053 2.338 1.173 2.286 2.523-.052 1.332-1.152 2.38-2.478 2.327h-.174c-.715.018-1.274.64-1.239 1.368 0 .124.018.23.053.337.209.373.54.658.96.8.75.23 1.517-.125 1.9-.782l.018-.035c.402-.64 1.17-.96 1.92-.711.854.284 1.378 1.226 1.099 2.167a1.661 1.661 0 01-2.077 1.102 1.711 1.711 0 01-.907-.711l-.017-.035c-.2-.323-.463-.58-.851-.711l-.056-.018a1.646 1.646 0 00-1.954.746 1.66 1.66 0 01-1.065.764 1.677 1.677 0 01-1.989-1.279c-.209-.906.332-1.83 1.257-2.043a1.51 1.51 0 01.296-.035h.018c.68-.071 1.151-.622 1.116-1.333a1.307 1.307 0 00-.227-.693 2.515 2.515 0 01-.366-1.403 2.39 2.39 0 01.366-1.208c.14-.195.21-.444.227-.693.018-.71-.506-1.261-1.186-1.332l-.07-.018a1.43 1.43 0 01-.299-.07l-.05-.019a1.7 1.7 0 01-1.047-2.114 1.68 1.68 0 012.094-1.101zm-5.575 10.11c.26-.264.639-.367.994-.27.355.096.633.379.728.74.095.362-.007.748-.267 1.013-.402.41-1.053.41-1.455 0a1.062 1.062 0 010-1.482zm14.845-.294c.359-.09.738.024.992.297.254.274.344.665.237 1.025-.107.36-.396.634-.756.718-.551.128-1.1-.22-1.23-.781a1.05 1.05 0 01.757-1.26zm-.064-4.39c.314.32.49.753.49 1.206 0 .452-.176.886-.49 1.206-.315.32-.74.5-1.185.5-.444 0-.87-.18-1.184-.5a1.727 1.727 0 010-2.412 1.654 1.654 0 012.369 0zm-11.243.163c.364.484.447 1.128.218 1.691a1.665 1.665 0 01-2.188.923c-.855-.36-1.26-1.358-.907-2.228a1.68 1.68 0 011.33-1.038c.593-.08 1.183.169 1.547.652zm11.545-4.221c.368 0 .708.2.892.524.184.324.184.724 0 1.048a1.026 1.026 0 01-.892.524c-.568 0-1.03-.47-1.03-1.048 0-.579.462-1.048 1.03-1.048zm-14.358 0c.368 0 .707.2.891.524.184.324.184.724 0 1.048a1.026 1.026 0 01-.891.524c-.569 0-1.03-.47-1.03-1.048 0-.579.461-1.048 1.03-1.048zm10.031-1.475c.925 0 1.675.764 1.675 1.706s-.75 1.705-1.675 1.705-1.674-.763-1.674-1.705c0-.942.75-1.706 1.674-1.706zm-2.626-.684c.362-.082.653-.356.761-.718a1.062 1.062 0 00-.238-1.028 1.017 1.017 0 00-.996-.294c-.547.14-.881.7-.752 1.257.13.558.675.907 1.225.783zm0 16.876c.359-.087.644-.36.75-.72a1.062 1.062 0 00-.237-1.019 1.018 1.018 0 00-.985-.301 1.037 1.037 0 00-.762.717c-.108.361-.017.754.239 1.028.245.263.606.377.953.305l.043-.01zM17.19 3.5a.631.631 0 00.628-.64c0-.355-.279-.64-.628-.64a.631.631 0 00-.628.64c0 .355.28.64.628.64zm-10.38 0a.631.631 0 00.628-.64c0-.355-.28-.64-.628-.64a.631.631 0 00-.628.64c0 .355.279.64.628.64zm-5.182 7.852a.631.631 0 00-.628.64c0 .354.28.639.628.639a.63.63 0 00.627-.606l.001-.034a.62.62 0 00-.628-.64zm5.182 9.13a.631.631 0 00-.628.64c0 .355.279.64.628.64a.631.631 0 00.628-.64c0-.355-.28-.64-.628-.64zm10.38.018a.631.631 0 00-.628.64c0 .355.28.64.628.64a.631.631 0 00.628-.64c0-.355-.279-.64-.628-.64zm5.182-9.148a.631.631 0 00-.628.64c0 .354.279.639.628.639a.631.631 0 00.628-.64c0-.355-.28-.64-.628-.64zm-.384-4.992a.24.24 0 00.244-.249.24.24 0 00-.244-.249.24.24 0 00-.244.249c0 .142.122.249.244.249zM11.991.497a.24.24 0 00.245-.248A.24.24 0 0011.99 0a.24.24 0 00-.244.249c0 .133.108.236.223.247l.021.001zM2.011 6.36a.24.24 0 00.245-.249.24.24 0 00-.244-.249.24.24 0 00-.244.249.24.24 0 00.244.249zm0 11.263a.24.24 0 00-.243.248.24.24 0 00.244.249.24.24 0 00.244-.249.252.252 0 00-.244-.248zm19.995-.018a.24.24 0 00-.245.248.24.24 0 00.245.25.24.24 0 00.244-.25.252.252 0 00-.244-.248z" fill="#3859FF" fill-rule="nonzero"></path>'
  },
  {
    id: "kimi",
    label: "Kimi",
    domains: ["kimi.com", "moonshot.cn", "moonshot.ai"],
    body: '<path d="M19.738 5.776c.163-.209.306-.4.457-.585.07-.087.064-.153-.004-.244-.655-.861-.717-1.817-.34-2.787.283-.73.909-1.072 1.674-1.145.477-.045.945.004 1.379.236.57.305.902.77 1.01 1.412.086.512.07 1.012-.075 1.508-.257.878-.888 1.333-1.753 1.448-.718.096-1.446.108-2.17.157-.056.004-.113 0-.178 0z" fill="#027AFF"></path><path d="M17.962 1.844h-4.326l-3.425 7.81H5.369V1.878H1.5V22h3.87v-8.477h6.824a3.025 3.025 0 002.743-1.75V22h3.87v-8.477a3.87 3.87 0 00-3.588-3.86v-.01h-2.125a3.94 3.94 0 002.323-2.12l2.545-5.689z"></path>'
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    domains: ["deepseek.com"],
    body: '<path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z" fill="#4D6BFE"></path>'
  },
  {
    id: "minimax",
    label: "MiniMax",
    domains: ["minimax.chat", "minimaxi.com", "minimax.io"],
    body: '<defs><linearGradient id="lobe-icons-minimax-fill" x1="0%" x2="100.182%" y1="50.057%" y2="50.057%"><stop offset="0%" stop-color="#E2167E"></stop><stop offset="100%" stop-color="#FE603C"></stop></linearGradient></defs><path d="M16.278 2c1.156 0 2.093.927 2.093 2.07v12.501a.74.74 0 00.744.709.74.74 0 00.743-.709V9.099a2.06 2.06 0 012.071-2.049A2.06 2.06 0 0124 9.1v6.561a.649.649 0 01-.652.645.649.649 0 01-.653-.645V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v7.472a2.037 2.037 0 01-2.048 2.026 2.037 2.037 0 01-2.048-2.026v-12.5a.785.785 0 00-.788-.753.785.785 0 00-.789.752l-.001 15.904A2.037 2.037 0 0113.441 22a2.037 2.037 0 01-2.048-2.026V18.04c0-.356.292-.645.652-.645.36 0 .652.289.652.645v1.934c0 .263.142.506.372.638.23.131.514.131.744 0a.734.734 0 00.372-.638V4.07c0-1.143.937-2.07 2.093-2.07zm-5.674 0c1.156 0 2.093.927 2.093 2.07v11.523a.648.648 0 01-.652.645.648.648 0 01-.652-.645V4.07a.785.785 0 00-.789-.78.785.785 0 00-.789.78v14.013a2.06 2.06 0 01-2.07 2.048 2.06 2.06 0 01-2.071-2.048V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v3.8a2.06 2.06 0 01-2.071 2.049A2.06 2.06 0 010 12.9v-1.378c0-.357.292-.646.652-.646.36 0 .653.29.653.646V12.9c0 .418.343.757.766.757s.766-.339.766-.757V9.099a2.06 2.06 0 012.07-2.048 2.06 2.06 0 012.071 2.048v8.984c0 .419.343.758.767.758.423 0 .766-.339.766-.758V4.07c0-1.143.937-2.07 2.093-2.07z" fill="url(#lobe-icons-minimax-fill)" fill-rule="nonzero"></path>'
  },
  {
    id: "bytedance",
    label: "火山引擎方舟",
    domains: ["volces.com", "bytedance.com"],
    body: '<path fill="currentColor" d="M19.877 1.469L24 2.532v18.942l-4.123 1.056zM6.53 10.897l4.115 1.064v8.978L6.53 22.003zM0 2.572l4.115 1.064v16.736L0 21.428zm17.455 5.62V19.3l-4.122-1.065V9.257z"/>'
  },
  {
    id: "openai",
    label: "OpenAI",
    domains: ["openai.com"],
    body: '<path fill="currentColor" d="M22.282 9.821a6 6 0 0 0-.516-4.91a6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9a6.05 6.05 0 0 0 .743 7.097a5.98 5.98 0 0 0 .51 4.911a6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206a6 6 0 0 0 3.997-2.9a6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081l4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085l4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354l-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023l-.141-.085l-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365l2.602-1.5l2.607 1.5v2.999l-2.597 1.5l-2.607-1.5Z"/>'
  },
  {
    id: "anthropic",
    label: "Anthropic",
    domains: ["anthropic.com"],
    body: '<path fill="currentColor" d="M17.304 3.541h-3.672l6.696 16.918H24Zm-10.608 0L0 20.459h3.744l1.37-3.553h7.005l1.369 3.553h3.744L10.536 3.541Zm-.371 10.223L8.616 7.82l2.291 5.945Z"/>'
  },
  {
    id: "gemini",
    label: "Gemini",
    domains: ["generativelanguage.googleapis.com", "aiplatform.googleapis.com"],
    body: '<path fill="currentColor" d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68q.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58a12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68q-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96q2.19.93 3.81 2.55t2.55 3.81"/>'
  }
];

const BRAND_BY_ID = new Map(PROVIDER_BRANDS.map(brand => [brand.id, brand]));

export function brandById(
  id: string | undefined | null
): ProviderBrand | undefined {
  if (!id) return undefined;
  return BRAND_BY_ID.get(id);
}

export function detectBrandFromBaseUrl(
  baseUrl: string
): ProviderBrand | undefined {
  const trimmed = baseUrl.trim().toLowerCase();
  if (!trimmed) return undefined;
  let host = trimmed;
  try {
    const parsed = new URL(
      trimmed.includes("://") ? trimmed : `https://${trimmed}`
    );
    host = parsed.hostname;
  } catch {
    // 保留原始字符串用于包含匹配。
  }
  for (const brand of PROVIDER_BRANDS) {
    if (
      brand.domains.some(
        domain => host === domain || host.endsWith(`.${domain}`)
      )
    ) {
      return brand;
    }
  }
  return undefined;
}

/** 设置面板里的通用符号图标（线宽 1.6，16 视图盒，跟随 currentColor）。 */
export interface SymbolIcon {
  id: string;
  label: string;
  body: string;
}

export const SYMBOL_ICONS: readonly SymbolIcon[] = [
  {
    id: "sparkles",
    label: "星芒",
    body: '<path d="M8 1.5l1.5 3.9 3.9 1.5-3.9 1.5L8 12.3 6.5 8.4 2.6 6.9l3.9-1.5z"/><path d="M12.8 10.2l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>'
  },
  {
    id: "bolt",
    label: "闪电",
    body: '<path d="M9 1.5L3.2 9h4l-1 5.5L12.8 7h-4.1z"/>'
  },
  {
    id: "cube",
    label: "立方体",
    body: '<path d="M8 1.8l5.4 3.1v6.2L8 14.2l-5.4-3.1V4.9z"/><path d="M2.6 4.9L8 8l5.4-3.1M8 8v6.2"/>'
  },
  {
    id: "globe",
    label: "地球",
    body: '<circle cx="8" cy="8" r="5.9"/><path d="M2.4 8h11.2M8 2.1c1.7 1.6 2.6 3.6 2.6 5.9s-.9 4.3-2.6 5.9c-1.7-1.6-2.6-3.6-2.6-5.9S6.3 3.7 8 2.1z"/>'
  },
  {
    id: "server",
    label: "服务器",
    body: '<rect x="2.2" y="2.6" width="11.6" height="4.4" rx="1.2"/><rect x="2.2" y="9" width="11.6" height="4.4" rx="1.2"/><path d="M4.6 4.8h.01M4.6 11.2h.01"/>'
  },
  {
    id: "cpu",
    label: "芯片",
    body: '<rect x="4.2" y="4.2" width="7.6" height="7.6" rx="1.2"/><rect x="6.6" y="6.6" width="2.8" height="2.8" rx=".5"/><path d="M6.4 1.8v2.4M9.6 1.8v2.4M6.4 11.8v2.4M9.6 11.8v2.4M1.8 6.4h2.4M1.8 9.6h2.4M11.8 6.4h2.4M11.8 9.6h2.4"/>'
  },
  {
    id: "code",
    label: "代码",
    body: '<path d="M5.6 4.6L2 8l3.6 3.4M10.4 4.6L14 8l-3.6 3.4M9 3.2L7 12.8"/>'
  },
  {
    id: "terminal",
    label: "终端",
    body: '<rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.6"/><path d="M4.4 6l2.4 2.2-2.4 2.2M8.4 10.4h3.2"/>'
  },
  {
    id: "cloud",
    label: "云",
    body: '<path d="M4.6 12.4A2.9 2.9 0 0 1 4.3 6.7a3.8 3.8 0 0 1 7.2-1.1a2.9 2.9 0 0 1 .9 6.8z"/>'
  },
  {
    id: "star",
    label: "星形",
    body: '<path d="M8 1.9l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.7l-3.8 2 .7-4.3-3.1-3 4.3-.6z"/>'
  },
  {
    id: "shield",
    label: "盾牌",
    body: '<path d="M8 1.8l5 1.9v4.1c0 3-1.9 5.2-5 6.4-3.1-1.2-5-3.4-5-6.4V3.7z"/><path d="M5.6 8l1.7 1.7 3.2-3.4"/>'
  },
  {
    id: "folder",
    label: "文件夹",
    body: '<path d="M1.8 4.2c0-.7.6-1.3 1.3-1.3h3.1l1.4 1.6h5.3c.7 0 1.3.6 1.3 1.3v5.8c0 .7-.6 1.3-1.3 1.3H3.1c-.7 0-1.3-.6-1.3-1.3z"/>'
  }
];

const SYMBOL_BY_ID = new Map(SYMBOL_ICONS.map(icon => [icon.id, icon]));

export function symbolById(
  id: string | undefined | null
): SymbolIcon | undefined {
  if (!id) return undefined;
  return SYMBOL_BY_ID.get(id);
}

const genericModelIconBody =
  '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.6l8.1 4.6v9.6L12 21.4l-8.1-4.6V7.2z"/><path d="M3.9 7.2L12 11.8l8.1-4.6M12 11.8v9.6"/></g>';

function escapeText(value: string): string {
  return value.replace(/[&<>"']/g, c => {
    switch (c) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

/** 图标标识不依赖外部资源，供 Webview 直接按字符串渲染。 */
export function renderModelIconHtml(
  icon: string | null | undefined,
  baseUrl: string,
  size = 20,
  className = ""
): string {
  const value = (icon ?? "").trim();
  const cls = className ? ` class="${className}"` : "";
  const wrap = (inner: string, viewBox = "0 0 24 24") =>
    `<svg${cls} width="${size}" height="${size}" viewBox="${viewBox}" aria-hidden="true">${inner}</svg>`;
  if (value.startsWith("brand:")) {
    const brand = brandById(value.slice("brand:".length));
    if (brand) {
      return wrap(brand.body);
    }
  } else if (value.startsWith("symbol:")) {
    const sym = symbolById(value.slice("symbol:".length));
    if (sym) {
      return wrap(
        `<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${sym.body}</g>`,
        "0 0 16 16"
      );
    }
  } else if (value.startsWith("monogram:")) {
    const ch = Array.from(value.slice("monogram:".length).trim())
      .slice(0, 2)
      .join("");
    return wrap(
      `<rect x="2" y="2" width="20" height="20" rx="6" fill="currentColor" fill-opacity=".14"/><text x="12" y="15.6" text-anchor="middle" font-size="9.5" font-weight="600" fill="currentColor">${escapeText(ch || "AI")}</text>`
    );
  } else if (!value) {
    const detected = detectBrandFromBaseUrl(baseUrl);
    if (detected) {
      return wrap(detected.body);
    }
  }
  return wrap(genericModelIconBody);
}

export interface IconOption {
  id: string;
  label: string;
  group: "auto" | "brand" | "symbol";
}

/** 面板“图标”下拉的全部可选图标（品牌与通用符号均为矢量）。 */
export function iconOptions(): IconOption[] {
  return [
    { id: "", label: "", group: "auto" },
    ...PROVIDER_BRANDS.map(brand => ({
      id: `brand:${brand.id}`,
      label: brand.label,
      group: "brand" as const
    })),
    ...SYMBOL_ICONS.map(sym => ({
      id: `symbol:${sym.id}`,
      label: sym.label,
      group: "symbol" as const
    }))
  ];
}
