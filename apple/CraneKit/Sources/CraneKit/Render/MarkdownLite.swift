import Foundation

/// How a span of message text is drawn. Platform code maps each to fonts and colors (`apple/App/Shared/Theme.swift`).
public enum TextStyle: Hashable, Sendable {
    case body
    case heading(Int)
    case strong
    case inlineCode
    case codeBlock
    case fence          // the ``` line itself, drawn faint
    case listMarker
    case quote
}

/// A run of `style` over UTF-16 offsets (the unit `NSAttributedString` uses).
public struct StyledRun: Hashable, Sendable {
    public var location: Int
    public var length: Int
    public var style: TextStyle
    public init(location: Int, length: Int, style: TextStyle) { self.location = location; self.length = length; self.style = style }
}

/// Display text plus its runs. Runs never overlap and cover the whole string (gaps are `.body`).
public struct RenderedText: Hashable, Sendable {
    public var string: String
    public var runs: [StyledRun]
    public init(string: String, runs: [StyledRun]) { self.string = string; self.runs = runs }
    public var utf16Count: Int { string.utf16.count }
}

/// A small, fast Markdown subset for chat text: headings, fenced code, inline code, **strong**, lists and quotes.
/// One pass over lines, no regexes, linear in the input. Settled messages are rendered once; the streaming row uses
/// `StreamStyler`, which only appends (it never rewrites what is already on screen).
public enum MarkdownLite {
    public static func render(_ source: String) -> RenderedText {
        var out = Builder()
        var inFence = false
        var first = true
        for rawLine in source.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = Substring(rawLine)
            if !first { out.add("\n", inFence ? .codeBlock : .body) }
            first = false
            let trimmed = line.drop(while: { $0 == " " })
            if trimmed.hasPrefix("```") {
                inFence.toggle()
                out.add(String(line), .fence)
                continue
            }
            if inFence { out.add(String(line), .codeBlock); continue }
            if let level = headingLevel(trimmed) {
                out.add(String(trimmed.dropFirst(level + 1)), .heading(level))
                continue
            }
            if trimmed.hasPrefix("> ") {
                out.add(String(trimmed.dropFirst(2)), .quote)
                continue
            }
            var rest = line
            if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("+ ") {
                let indent = line.count - trimmed.count
                out.add(String(repeating: " ", count: indent) + "• ", .listMarker)
                rest = trimmed.dropFirst(2)
            } else if let n = orderedMarker(trimmed) {
                let indent = line.count - trimmed.count
                out.add(String(repeating: " ", count: indent) + String(trimmed.prefix(n)), .listMarker)
                rest = trimmed.dropFirst(n)
            }
            inline(rest, into: &out)
        }
        return out.finish()
    }

    static func headingLevel(_ s: Substring) -> Int? {
        var n = 0
        for ch in s { if ch == "#" { n += 1 } else { break } }
        guard (1...6).contains(n) else { return nil }
        let after = s.dropFirst(n)
        return after.first == " " ? n : nil
    }

    /// `12. ` → 4 (length of the marker including the space).
    static func orderedMarker(_ s: Substring) -> Int? {
        var digits = 0
        for ch in s { if ch.isASCII && ch.isNumber { digits += 1 } else { break } }
        guard digits > 0, digits < 4 else { return nil }
        let after = s.dropFirst(digits)
        guard after.hasPrefix(". ") || after.hasPrefix(") ") else { return nil }
        return digits + 2
    }

    /// `code` and **strong** inside one line. Unclosed markers stay as typed.
    static func inline(_ line: Substring, into out: inout Builder) {
        var plain = ""
        var i = line.startIndex
        func flush() { if !plain.isEmpty { out.add(plain, .body); plain = "" } }
        while i < line.endIndex {
            let ch = line[i]
            if ch == "`" {
                let start = line.index(after: i)
                if let end = line[start...].firstIndex(of: "`"), end > start {
                    flush()
                    out.add(String(line[start..<end]), .inlineCode)
                    i = line.index(after: end)
                    continue
                }
            } else if ch == "*", line[i...].hasPrefix("**") {
                let start = line.index(i, offsetBy: 2)
                if start < line.endIndex, let r = line[start...].range(of: "**"), r.lowerBound > start {
                    flush()
                    out.add(String(line[start..<r.lowerBound]), .strong)
                    i = r.upperBound
                    continue
                }
            }
            plain.append(ch)
            i = line.index(after: i)
        }
        flush()
    }

    struct Builder {
        var string = ""
        var runs: [StyledRun] = []
        var offset = 0

        mutating func add(_ s: String, _ style: TextStyle) {
            let n = s.utf16.count
            guard n > 0 else { return }
            string += s
            if let last = runs.last, last.style == style, last.location + last.length == offset {
                runs[runs.count - 1].length += n
            } else {
                runs.append(StyledRun(location: offset, length: n, style: style))
            }
            offset += n
        }

        func finish() -> RenderedText { RenderedText(string: string, runs: runs) }
    }
}

/// Styles a streaming answer as it grows, append-only: text already on screen is never re-laid out.
/// Only fences are tracked (code lines get the code style from the line's first character on); the full
/// `MarkdownLite` rendering replaces the row once, when the final `assistant` event arrives.
public struct StreamStyler: Sendable {
    private var inFence = false
    /// The current line's first three characters.
    private var linePrefix = ""
    public private(set) var utf16Count = 0

    public init() {}

    /// Runs for `delta`, at offsets that continue the text appended so far.
    public mutating func append(_ delta: String) -> [StyledRun] {
        var runs: [StyledRun] = []
        for ch in delta {
            let n = String(ch).utf16.count
            let style: TextStyle
            if ch == "\n" {
                if linePrefix == "```" { inFence.toggle() }
                linePrefix = ""
                style = inFence ? .codeBlock : .body
            } else {
                if linePrefix.count < 3 { linePrefix.append(ch) }
                style = "```".hasPrefix(linePrefix) ? .fence : (inFence ? .codeBlock : .body)
            }
            if let last = runs.last, last.style == style, last.location + last.length == utf16Count {
                runs[runs.count - 1].length += n
            } else {
                runs.append(StyledRun(location: utf16Count, length: n, style: style))
            }
            utf16Count += n
        }
        return runs
    }
}
