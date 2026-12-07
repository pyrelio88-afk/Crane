/** Shortens a path in the middle, keeping its root and the last segments readable: `/home/u/…/repo/src`. */
export function middleEllipsisPath(path: string, max = 34): string {
  if (path.length <= max) return path;
  const sep = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const parts = path.split(/[\\/]/);
  const head = parts[0] === "" ? sep : parts[0] + sep;
  let tail = parts[parts.length - 1] || "";
  for (let i = parts.length - 2; i > 0; i--) {
    const next = parts[i] + sep + tail;
    if (head.length + 2 + next.length > max) break;
    tail = next;
  }
  const out = `${head}…${sep}${tail}`;
  return out.length < path.length ? out : path;
}
