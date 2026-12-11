//! Splitting a long message into display chunks (see conversation.rs). Pure text, no GTK.

/// Soft size of one chunk (bytes of UTF-8; ≈ 800 CJK characters or a screenful of Latin text).
pub const CHUNK_BYTES: usize = 2400;

fn fence_of(line: &str) -> Option<&str> {
    line.trim_start().strip_prefix("```")
}

/// Splits `text` into chunks. Deterministic on the prefix: appending text never moves an earlier boundary.
pub fn chunks(text: &str) -> Vec<String> {
    if text.len() <= CHUNK_BYTES {
        return vec![text.to_string()];
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut fence: Option<String> = None; // the opening fence line while inside a code block
    let mut prev_blank = false;
    for (i, line) in text.split('\n').enumerate() {
        if i > 0 {
            let n = cur.len();
            let split = match &fence {
                None => (prev_blank && n >= CHUNK_BYTES) || n >= 3 * CHUNK_BYTES,
                Some(_) => n >= 4 * CHUNK_BYTES,
            };
            if split {
                let done = cur.trim_end_matches('\n').to_string();
                cur.clear();
                if let Some(f) = &fence {
                    // continue the open code block in the next chunk
                    cur.push_str(f);
                    cur.push('\n');
                }
                out.push(done);
            } else {
                cur.push('\n');
            }
        }
        cur.push_str(line);
        if fence_of(line).is_some() {
            fence = if fence.is_some() { None } else { Some(line.trim_start().to_string()) };
        }
        prev_blank = line.trim().is_empty();
    }
    if !cur.trim().is_empty() || out.is_empty() {
        out.push(cur);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn para(k: usize) -> String {
        format!("第 {k} 段：{}", "正文".repeat(200))
    }

    #[test]
    fn short_text_is_one_chunk() {
        assert_eq!(chunks("hi"), vec!["hi".to_string()]);
        assert_eq!(chunks(""), vec![String::new()]);
    }

    #[test]
    fn long_text_splits_at_paragraphs_and_keeps_everything() {
        let text = (0..20).map(para).collect::<Vec<_>>().join("\n\n");
        let c = chunks(&text);
        assert!(c.len() > 3, "{}", c.len());
        assert!(c.iter().all(|x| x.len() <= 3 * CHUNK_BYTES + 1300), "chunk sizes");
        assert!(c.iter().skip(1).all(|x| x.starts_with("第 ")), "splits are at paragraph starts");
        assert_eq!(c.join("\n\n"), text);
    }

    #[test]
    fn appending_never_moves_earlier_boundaries() {
        let text = (0..30).map(para).collect::<Vec<_>>().join("\n\n");
        let mut prev: Vec<String> = Vec::new();
        for end in (100..text.len()).step_by(997).chain([text.len()]) {
            let mut e = end;
            while !text.is_char_boundary(e) {
                e -= 1;
            }
            let c = chunks(&text[..e]);
            if prev.len() > 1 {
                assert_eq!(&c[..prev.len() - 1], &prev[..prev.len() - 1], "at {e}");
            }
            prev = c;
        }
    }

    #[test]
    fn code_blocks_are_not_split_unless_huge_and_then_reopened() {
        let code = format!("intro\n\n```rust\n{}```\n\nafter", "let x = 1;\n\n".repeat(600));
        let c = chunks(&code);
        for (i, part) in c.iter().enumerate().skip(1) {
            if part.contains("let x") {
                assert!(part.starts_with("```rust"), "chunk {i} continues the block with its fence");
            }
        }
        let small = format!("{}\n\n```\n{}\n```", "字".repeat(1000), "a\n\nb\n\n".repeat(100));
        assert!(chunks(&small).iter().all(|p| !p.contains("```") || p.matches("```").count() == 2), "small block stays whole");
    }
}
