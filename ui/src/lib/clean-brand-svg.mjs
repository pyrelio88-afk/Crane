/** @param {string} raw @param {boolean} mono */
export function cleanSvg(raw, mono) {
  let svg = raw
    .replace(/<\?xml[^>]*>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<title>[\s\S]*?<\/title>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  svg = svg.replace(/<svg\b([^>]*)>/, (_, attrs) => {
    const viewBox = /viewBox="([^"]+)"/.exec(attrs)?.[1] ?? "0 0 24 24";
    const fillRule = /fill-rule="([^"]+)"/.exec(attrs)?.[1];
    // Vendored marks such as Telegram inherit their paint from the root.
    // Keep literal paint only, never arbitrary style, references or other attributes.
    const paint = /\sfill="(none|#[a-f\d]{3}|#[a-f\d]{6})"/i.exec(attrs)?.[1];
    const fill = mono ? "currentColor" : paint;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"${fillRule ? ` fill-rule="${fillRule}"` : ""}${fill ? ` fill="${fill}"` : ""} aria-hidden="true" focusable="false">`;
  });
  if (mono) {
    svg = svg.replace(
      /(fill|stroke)="#(?:000|000000|111|111111|1[aA]1[aA]1[aA]|fff|ffffff|FFF|FFFFFF)"/g,
      (_match, attribute) => `${attribute}="currentColor"`,
    );
  }
  return svg.replace(/> </g, "><");
}
