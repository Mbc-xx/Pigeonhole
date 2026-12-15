//! Keeps the text colors an email sets in its `<style>` block.
//!
//! The cleaner drops `<style>` and every class, so no rule of an email can
//! reach the app. Outlook and others write the color of an answer exactly
//! there ("span.EmailStyle18 {color:#1F497D}"), so before the cleaning the
//! few declarations about how text looks are copied onto the tags they are for.

use std::collections::HashMap;

struct Rule {
    /// Lowercase tag name, or empty for any tag.
    tag: String,
    class: String,
    order: usize,
    css: String,
}

/// `html` with the simple text rules of its `<style>` blocks written on the tags.
/// The result is not safe yet: it must still go through the cleaner.
pub fn inline_text_styles(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let rules = rules_of(html, &lower);
    if rules.is_empty() {
        return html.to_string();
    }
    let mut by_class: HashMap<&str, Vec<&Rule>> = HashMap::new();
    for r in &rules {
        by_class.entry(&r.class).or_default().push(r);
    }
    let mut out = String::with_capacity(html.len() + html.len() / 8);
    let (mut done, mut at) = (0, 0);
    while let Some(open) = lower[at..].find('<').map(|p| p + at) {
        let rest = &lower[open..];
        if rest.starts_with("<!--") {
            at = after(&lower, open + 4, "-->");
            continue;
        }
        let name_len = rest[1..]
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b':' || *b == b'-')
            .count();
        let name = &rest[1..1 + name_len];
        if !name.starts_with(|c: char| c.is_ascii_alphabetic()) {
            at = open + 1;
            continue;
        }
        if name == "style" || name == "script" {
            at = after(&lower, open, &format!("</{name}"));
            continue;
        }
        let name_end = open + 1 + name_len;
        let tag = read_tag(html, &lower, name_end);
        at = tag.end;
        let mut hits: Vec<&Rule> = by_class.get("").cloned().unwrap_or_default();
        for class in tag.class.split_ascii_whitespace() {
            hits.extend(by_class.get(class).into_iter().flatten());
        }
        hits.retain(|r| r.tag.is_empty() || r.tag == name);
        if hits.is_empty() {
            continue;
        }
        // As in a browser: a class weighs more than a tag, then the later rule wins.
        hits.sort_by_key(|r| (!r.class.is_empty(), !r.tag.is_empty(), r.order));
        hits.dedup_by_key(|r| r.order);
        let css: String = hits.iter().map(|r| r.css.as_str()).collect();
        // Before what the tag says itself, which wins.
        match tag.style {
            Some(pos) => {
                out.push_str(&html[done..pos]);
                out.push_str(&css);
                done = pos;
            }
            None => {
                out.push_str(&html[done..name_end]);
                out.push_str(&format!(" style=\"{css}\""));
                done = name_end;
            }
        }
    }
    out.push_str(&html[done..]);
    out
}

/// The position just after `what`, searched from `from`; the end if it is missing.
fn after(text: &str, from: usize, what: &str) -> usize {
    text[from..].find(what).map_or(text.len(), |p| from + p + what.len())
}

struct Tag<'a> {
    class: &'a str,
    /// Where the value of its style attribute starts.
    style: Option<usize>,
    end: usize,
}

/// Reads the attributes of a tag, from the end of its name.
fn read_tag<'a>(html: &'a str, lower: &str, from: usize) -> Tag<'a> {
    let b = html.as_bytes();
    let mut tag = Tag {
        class: "",
        style: None,
        end: b.len(),
    };
    let mut i = from;
    while i < b.len() {
        if b[i] == b'>' {
            tag.end = i + 1;
            break;
        }
        if b[i].is_ascii_whitespace() || b[i] == b'/' {
            i += 1;
            continue;
        }
        let start = i;
        i += 1;
        while i < b.len() && !b[i].is_ascii_whitespace() && !matches!(b[i], b'=' | b'>' | b'/') {
            i += 1;
        }
        let name = &lower[start..i];
        let mut v = i;
        while v < b.len() && b[v].is_ascii_whitespace() {
            v += 1;
        }
        if b.get(v) != Some(&b'=') {
            continue;
        }
        v += 1;
        while v < b.len() && b[v].is_ascii_whitespace() {
            v += 1;
        }
        let (vs, ve) = match b.get(v) {
            Some(&q @ (b'"' | b'\'')) => {
                let end = b[v + 1..].iter().position(|c| *c == q).map_or(b.len(), |p| v + 1 + p);
                i = (end + 1).min(b.len());
                (v + 1, end)
            }
            _ => {
                let end = b[v..]
                    .iter()
                    .position(|c| c.is_ascii_whitespace() || *c == b'>')
                    .map_or(b.len(), |p| v + p);
                i = end;
                (v, end)
            }
        };
        match name {
            "class" if tag.class.is_empty() => tag.class = &html[vs..ve],
            "style" if tag.style.is_none() => tag.style = Some(vs),
            _ => {}
        }
    }
    tag
}

fn rules_of(html: &str, lower: &str) -> Vec<Rule> {
    let mut rules = Vec::new();
    let mut at = 0;
    while let Some(open) = lower[at..].find("<style").map(|p| p + at) {
        let start = after(lower, open, ">");
        let end = lower[start..].find("</style").map_or(lower.len(), |p| start + p);
        parse_css(&html[start..end], &mut rules);
        at = end;
    }
    rules
}

fn parse_css(css: &str, rules: &mut Vec<Rule>) {
    let mut clean = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(p) = rest.find("/*") {
        clean.push_str(&rest[..p]);
        rest = rest[p + 2..].find("*/").map_or("", |e| &rest[p + 2 + e + 2..]);
    }
    clean.push_str(rest);
    let clean = clean.replace("<!--", " ").replace("-->", " ");
    let mut rest = clean.as_str();
    while let Some(open) = rest.find('{') {
        // "@import …;" and the like may come before the selector.
        let head = rest[..open].rsplit(';').next().unwrap_or("").trim();
        let mut depth = 1;
        let close = rest[open + 1..].find(|c| {
            depth += match c {
                '{' => 1,
                '}' => -1,
                _ => 0,
            };
            depth == 0
        });
        let end = close.map_or(rest.len(), |c| open + 1 + c);
        // "@media", "@font-face" and the others are left out whole.
        if !head.starts_with('@') {
            let text = text_declarations(&rest[open + 1..end]);
            if !text.is_empty() {
                for selector in head.split(',') {
                    if let Some((tag, class)) = simple_selector(selector.trim()) {
                        rules.push(Rule {
                            tag,
                            class,
                            order: rules.len(),
                            css: text.clone(),
                        });
                    }
                }
            }
        }
        rest = rest.get(end + 1..).unwrap_or("");
    }
}

/// "p", ".blue" or "span.blue": nothing that depends on where the tag is.
fn simple_selector(s: &str) -> Option<(String, String)> {
    let (tag, class) = s.split_once('.').unwrap_or((s, ""));
    let plain = |t: &str| t.chars().all(|c| c.is_alphanumeric() || c == '-' || c == '_');
    let ok = plain(tag) && plain(class) && !s.is_empty() && !s.ends_with('.');
    ok.then(|| (tag.to_ascii_lowercase(), class.to_string()))
}

/// The declarations about how text looks, ready for a style attribute.
/// A light text whose background is not known here (or a dark background whose
/// text is not) is left out: alone it could make the text impossible to read.
fn text_declarations(block: &str) -> String {
    let mut keep: Vec<(&str, String)> = Vec::new();
    for d in block.split(';') {
        let Some((name, value)) = d.split_once(':') else {
            continue;
        };
        let value = value.trim().to_ascii_lowercase();
        let safe = !value.is_empty()
            && value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || " #%.,()!-".contains(c))
            && !value.contains("url")
            && !value.contains("windowtext");
        let name = match name.trim().to_ascii_lowercase().as_str() {
            "color" => "color",
            "background-color" | "background" => "background-color",
            "font-weight" => "font-weight",
            "font-style" => "font-style",
            "text-decoration" => "text-decoration",
            _ => continue,
        };
        if safe {
            keep.push((name, value));
        }
    }
    let has = |n: &str| keep.iter().any(|(name, _)| *name == n);
    let (text, back) = (has("color"), has("background-color"));
    keep.iter()
        .filter(|(name, value)| match *name {
            "color" => back || brightness(value).is_none_or(|b| b < 0.75),
            "background-color" => text || brightness(value).is_none_or(|b| b > 0.6),
            _ => true,
        })
        .map(|(name, value)| format!("{name}:{value};"))
        .collect()
}

/// How light a color is, from 0 to 1, when it can be told.
fn brightness(value: &str) -> Option<f32> {
    let v = value.split('!').next().unwrap_or("").trim();
    let rgb: Vec<f32> = if let Some(hex) = v.strip_prefix('#') {
        let n = |s: &str| u8::from_str_radix(s, 16).ok().map(f32::from);
        match hex.len() {
            3 | 4 => (0..3).filter_map(|i| n(&hex[i..i + 1].repeat(2))).collect(),
            6 | 8 => (0..3).filter_map(|i| n(&hex[2 * i..2 * i + 2])).collect(),
            _ => return None,
        }
    } else if let Some(args) = v.strip_prefix("rgb(").or_else(|| v.strip_prefix("rgba(")) {
        args.split([',', ' ', ')'])
            .filter(|s| !s.is_empty())
            .take(3)
            .filter_map(|s| s.parse().ok())
            .collect()
    } else {
        return match v {
            "white" | "snow" | "ivory" | "whitesmoke" | "ghostwhite" | "yellow" | "lightyellow" | "beige"
            | "lightgray" | "lightgrey" | "gainsboro" | "silver" => Some(0.9),
            "black" | "navy" | "darkblue" | "midnightblue" | "maroon" | "darkred" | "darkgreen" | "indigo" => Some(0.1),
            _ => None,
        };
    };
    match rgb[..] {
        [r, g, b] => Some((0.299 * r + 0.587 * g + 0.114 * b) / 255.0),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colors_of_the_style_block_go_on_the_tags() {
        let html = "<style><!-- /* Style Definitions */ p.MsoNormal, li.MsoNormal {margin:0cm; color:black}\n\
            a:link, span.MsoHyperlink {color:#0563C1; text-decoration:underline}\n\
            span.EmailStyle18 {mso-style-type:personal-reply; font-family:\"Calibri\",sans-serif; color:#1F497D;} --></style>\
            <p class=MsoNormal>Domanda? <span class=\"EmailStyle18\" lang=IT>Risposta</span></p>";
        let out = inline_text_styles(html);
        assert!(
            out.contains("<span style=\"color:#1f497d;\" class=\"EmailStyle18\""),
            "{out}"
        );
        assert!(out.contains("<p style=\"color:black;\" class=MsoNormal>"), "{out}");
    }

    #[test]
    fn what_the_tag_says_itself_wins_and_so_does_the_heavier_rule() {
        let out = inline_text_styles(
            "<style>.a{color:blue} span{color:red} .b{color:green}</style><span class='b a' title='x > y' STYLE='color:#123456'>x</span>",
        );
        assert!(
            out.contains("STYLE='color:red;color:blue;color:green;color:#123456'"),
            "{out}"
        );
    }

    #[test]
    fn only_simple_rules_about_text_are_read() {
        let html = "<style>@import url(x.css); @media (prefers-color-scheme: dark){.a{color:#0000ff}} .a b{color:blue}\
            .a{background:url(http://t.example/p.gif);position:fixed;color:expression(alert('x'))} .b{color:blue</style>\
            <p class=a>1</p><!-- <p class=b> --><p class=b>2</p><p class=\"b";
        let out = inline_text_styles(html);
        assert!(out.contains("<p class=a>1</p><!-- <p class=b> -->"), "{out}");
        assert!(out.contains("<p style=\"color:blue;\" class=b>2</p>"), "{out}");
    }

    #[test]
    fn a_color_that_could_hide_the_text_is_left_out() {
        assert_eq!(text_declarations("color:#fff"), "");
        assert_eq!(text_declarations("background:#222"), "");
        assert_eq!(
            text_declarations("color:#fff;background:#06c"),
            "color:#fff;background-color:#06c;"
        );
        assert_eq!(text_declarations("background-color:yellow"), "background-color:yellow;");
        assert_eq!(text_declarations("color:rgb(0, 112, 192)"), "color:rgb(0, 112, 192);");
    }

    #[test]
    fn odd_html_does_not_break_it() {
        for s in [
            "",
            "<",
            "<style>",
            "<style>p{color:blue}</style><p",
            "<style>p{color:blue}</style><p è=\"à",
            "<style>{}}{",
            "<style>p{color:#é}</style><p>è</p>",
        ] {
            inline_text_styles(s);
        }
    }
}
