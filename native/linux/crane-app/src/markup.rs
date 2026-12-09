//! Conversation text → Pango markup for one `GtkLabel` per message: a small Markdown subset (fenced code blocks
//! in a monospace face on a tint, `#` headings, `**bold**`, `` `inline code` ``). Everything else is escaped text.
//! No syntax highlighting yet (the web client has it): this is the gate prototype's renderer.

pub fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            // Pango rejects most C0 controls in markup
            c if (c as u32) < 0x20 && c != '\n' && c != '\t' => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

fn inline(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while !rest.is_empty() {
        let tick = rest.find('`');
        let star = rest.find("**");
        match (tick, star) {
            (Some(t), s) if s.is_none_or(|s| t < s) => {
                out.push_str(&escape(&rest[..t]));
                let after = &rest[t + 1..];
                match after.find('`') {
                    Some(e) => {
                        out.push_str("<tt>");
                        out.push_str(&escape(&after[..e]));
                        out.push_str("</tt>");
                        rest = &after[e + 1..];
                    }
                    None => {
                        out.push_str(&escape(&rest[t..]));
                        rest = "";
                    }
                }
            }
            (_, Some(s)) => {
                out.push_str(&escape(&rest[..s]));
                let after = &rest[s + 2..];
                match after.find("**") {
                    Some(e) if e > 0 => {
                        out.push_str("<b>");
                        out.push_str(&escape(&after[..e]));
                        out.push_str("</b>");
                        rest = &after[e + 2..];
                    }
                    _ => {
                        out.push_str("**");
                        rest = after;
                    }
                }
            }
            _ => {
                out.push_str(&escape(rest));
                rest = "";
            }
        }
    }
    out
}

pub fn to_markup(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + text.len() / 8);
    let mut in_code = false;
    let mut first = true;
    for line in text.split('\n') {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") {
            if in_code {
                out.push_str("</span>");
                in_code = false;
            } else {
                if !first {
                    out.push('\n');
                }
                out.push_str("<span font_family=\"monospace\" size=\"92%\" background=\"#80808026\">");
                in_code = true;
                first = true; // the fence line itself is not shown
            }
            continue;
        }
        if !first {
            out.push('\n');
        }
        first = false;
        if in_code {
            out.push_str(&escape(line));
        } else if let Some(h) = trimmed.strip_prefix('#') {
            let h = h.trim_start_matches('#').trim_start();
            out.push_str("<span weight=\"bold\" size=\"larger\">");
            out.push_str(&inline(h));
            out.push_str("</span>");
        } else {
            out.push_str(&inline(line));
        }
    }
    if in_code {
        out.push_str("</span>"); // still streaming the block
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_and_formats() {
        assert_eq!(to_markup("a <b> & c"), "a &lt;b&gt; &amp; c");
        assert_eq!(to_markup("用 `ls` 和 **粗**"), "用 <tt>ls</tt> 和 <b>粗</b>");
        assert_eq!(to_markup("# 标题"), "<span weight=\"bold\" size=\"larger\">标题</span>");
        let code = to_markup("前\n```rust\nfn a<T>() {}\n```\n后");
        assert!(code.contains("<span font_family=\"monospace\""));
        assert!(code.contains("fn a&lt;T&gt;() {}</span>"));
        assert!(code.ends_with("\n后"));
        assert!(to_markup("```\nopen").ends_with("open</span>"), "unclosed block while streaming");
        assert_eq!(to_markup("2 ** 3 `x"), "2 ** 3 `x");
    }
}
