export function parseSealSpec(avatar?: string | null): { color: string; text: string } | null {
  if (!avatar?.startsWith("crane-seal:")) return null;
  const parts = avatar.split(":");
  const color = /^#[0-9a-fA-F]{6}$/.test(parts[1] ?? "") ? parts[1] : "#C83E2B";
  const label = parts.length >= 4 ? parts.slice(3).join(":") : parts[2];
  return { color, text: label?.slice(0, 2) || "鹤" };
}
