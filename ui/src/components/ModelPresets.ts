interface ModelPreset {
  name?: string;
  preset?: string;
  protocol?: string;
  baseUrl?: string;
  defaultModel?: string;
  models?: string[];
  mode?: string;
  purpose?: "bot" | "code";
}

// Same whitelist in both directions. Never copy account records, headers or API keys.
function presetFields(item: ModelPreset) {
  const { name, preset, protocol, baseUrl, defaultModel, models, mode, purpose } = item;
  return {
    name, preset, protocol, baseUrl, defaultModel, models, mode, purpose: purpose ?? "code",
  };
}

export function previewPresets(text: string) {
  if (!text.trim()) return { items: [], error: null };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { items: [], error: "JSON 格式错误，请检查括号和引号" };
  }
  const list: unknown[] = Array.isArray(data) ? data : Array.isArray(data?.providers) ? data.providers : [data];
  return projectPresets(list);
}

// Validate the whole batch before displaying an export or creating the first channel.
export function projectPresets(list: unknown[]) {
  if (!list.length) return { items: [], error: "没有可导入的预设" };
  const items: ReturnType<typeof presetFields>[] = [];
  for (const [i, entry] of list.entries()) {
    const item = entry as ModelPreset;
    if (!item || typeof item !== "object" || Array.isArray(item)
        || !(typeof item.baseUrl === "string" && item.baseUrl.trim() || typeof item.preset === "string" && item.preset.trim())) {
      return { items: [], error: `第 ${i + 1} 项缺少渠道地址或预设名称` };
    }
    if (item.purpose !== undefined && item.purpose !== "code" && item.purpose !== "bot") {
      return { items: [], error: `第 ${i + 1} 项用途必须是 code 或 bot` };
    }
    if (["name", "preset", "baseUrl", "protocol", "defaultModel", "mode"].some((field) => {
      const value = (entry as Record<string, unknown>)[field];
      return value !== undefined && typeof value !== "string";
    }) || (item.models !== undefined && (!Array.isArray(item.models) || item.models.some((m) => typeof m !== "string")))) {
      return { items: [], error: `第 ${i + 1} 项的渠道或模型格式不正确` };
    }
    if (item.baseUrl && !isExchangeAddress(item.baseUrl)) {
      return { items: [], error: `第 ${i + 1} 项需要不含登录信息、查询参数或片段的 HTTP(S) 地址` };
    }
    items.push(presetFields(item));
  }
  return { items, error: null };
}

function isExchangeAddress(raw: string) {
  if (/[?#\s]/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch {
    return false;
  }
}
