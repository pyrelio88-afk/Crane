//! Conversation area: a `GtkListView` of display rows. A timeline item is one row, except a long message, which
//! is split at paragraph boundaries into chunks of about `CHUNK_BYTES` (never inside a code block unless the block
//! itself is huge). GTK then measures only the chunks near the view instead of a whole 12 000-character label,
//! and a streaming answer re-lays out only its last chunk. Chunk boundaries depend only on the text before them,
//! so they stay put while text is appended. The store is kept in step with a row-level diff: only rows that
//! changed are spliced.

use adw::prelude::*;
use crane_client::timeline::{Item, Kind};
use gtk::{gio, glib, pango};

use crate::chunk::chunks;
use crate::markup;

/// One row of the list: a whole message, or one chunk of a long one.
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub class: &'static str,
    /// Header line; only the first chunk of a message has one.
    pub head: Option<String>,
    pub text: String,
    pub markup: bool,
    /// What AT-SPI reads for this row.
    pub label: String,
}

/// The display rows of one timeline item.
pub fn rows_of(it: &Item) -> Vec<Row> {
    let (class, who) = match it.kind {
        Kind::User => ("crane-user", "你".to_string()),
        Kind::Assistant => ("crane-assistant", match (&it.meta, it.streaming) {
            (_, true) => "Crane · 正在输出…".to_string(),
            (Some(m), _) => format!("Crane · {m}"),
            _ => "Crane".to_string(),
        }),
        Kind::Tool => ("crane-tool", format!("工具 · {}{}", it.text, match it.ok { Some(true) => " ✓", Some(false) => " ✗", None => " …" })),
        Kind::Approval => ("crane-approval", "审批".to_string()),
        Kind::Error => ("crane-error", "错误".to_string()),
        Kind::Notice => ("crane-notice", "提示".to_string()),
    };
    let text = match it.kind {
        Kind::Tool => [it.meta.as_deref(), it.detail.as_deref()].into_iter().flatten().collect::<Vec<_>>().join("\n"),
        Kind::Approval => [Some(it.text.as_str()), it.detail.as_deref()].into_iter().flatten().collect::<Vec<_>>().join("\n"),
        _ => it.text.clone(),
    };
    let markup = matches!(it.kind, Kind::Assistant);
    let parts = if markup || matches!(it.kind, Kind::User) { chunks(&text) } else { vec![text] };
    let mut rows = Vec::with_capacity(parts.len());
    for (k, t) in parts.into_iter().enumerate() {
        let preview = crane_client::timeline::preview(&t, 200);
        rows.push(Row {
            class,
            head: (k == 0).then(|| who.clone()),
            label: if k == 0 { format!("{who}：{preview}") } else { preview },
            markup,
            text: t,
        });
    }
    rows
}

/// The rows of one session and their store, kept in step with the timeline.
#[derive(Default)]
pub struct Rows {
    pub store: Option<gio::ListStore>,
    rows: Vec<Row>,
    /// First row of each item.
    starts: Vec<usize>,
}

impl Rows {
    pub fn new() -> Self {
        Rows { store: Some(gio::ListStore::new::<glib::BoxedAnyObject>()), rows: Vec::new(), starts: Vec::new() }
    }

    pub fn store(&self) -> gio::ListStore {
        self.store.clone().expect("store")
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }

    pub fn last_text(&self) -> String {
        self.rows.last().map(|r| r.text.clone()).unwrap_or_default()
    }

    /// Row index where item `i` starts (for scrolling to an item).
    pub fn row_of_item(&self, i: usize) -> u32 {
        self.starts.get(i).copied().unwrap_or(self.rows.len()) as u32
    }

    /// Make the rows of items `from..` match `items`, splicing only the rows that changed.
    pub fn sync(&mut self, items: &[Item], from: usize) {
        let from = from.min(items.len()).min(self.starts.len());
        let row_from = self.starts.get(from).copied().unwrap_or(self.rows.len());
        let mut fresh = Vec::new();
        let mut starts = Vec::with_capacity(items.len() - from);
        for it in &items[from..] {
            starts.push(row_from + fresh.len());
            fresh.extend(rows_of(it));
        }
        let old = &self.rows[row_from..];
        let same = old.iter().zip(&fresh).take_while(|(a, b)| a == b).count();
        let at = row_from + same;
        let removed = self.rows.len() - at;
        let added: Vec<glib::BoxedAnyObject> = fresh[same..].iter().cloned().map(glib::BoxedAnyObject::new).collect();
        if removed > 0 || !added.is_empty() {
            self.store().splice(at as u32, removed as u32, &added);
        }
        self.rows.truncate(row_from);
        self.rows.extend(fresh);
        self.starts.truncate(from);
        self.starts.extend(starts);
    }
}

pub fn factory() -> gtk::SignalListItemFactory {
    let f = gtk::SignalListItemFactory::new();
    f.connect_setup(|_, obj| {
        let Some(item) = obj.downcast_ref::<gtk::ListItem>() else { return };
        item.set_activatable(false);
        item.set_focusable(false);
        let root = gtk::Box::new(gtk::Orientation::Vertical, 4);
        root.set_margin_start(24);
        root.set_margin_end(24);
        let head = gtk::Label::new(None);
        head.set_xalign(0.0);
        head.add_css_class("caption");
        head.add_css_class("dim-label");
        let body = gtk::Label::new(None);
        body.set_xalign(0.0);
        body.set_wrap(true);
        body.set_wrap_mode(pango::WrapMode::WordChar);
        body.set_selectable(true);
        body.set_hexpand(true);
        body.add_css_class("crane-body");
        root.append(&head);
        root.append(&body);
        root.set_layout_manager(Some(glib::Object::new::<crate::rowwrap::RowLayout>()));
        item.set_child(Some(&root));
    });
    f.connect_bind(|_, obj| {
        let Some(item) = obj.downcast_ref::<gtk::ListItem>() else { return };
        let (Some(root), Some(data)) = (item.child().and_downcast::<gtk::Box>(), item.item().and_downcast::<glib::BoxedAnyObject>()) else { return };
        let r = data.borrow::<Row>();
        let head = root.first_child().and_downcast::<gtk::Label>().unwrap();
        let body = head.next_sibling().and_downcast::<gtk::Label>().unwrap();
        for c in ["crane-user", "crane-assistant", "crane-tool", "crane-error", "crane-notice", "crane-approval"] {
            root.remove_css_class(c);
        }
        root.add_css_class(r.class);
        // a continuation chunk sits right under the previous one
        root.set_margin_top(if r.head.is_some() { 6 } else { 0 });
        root.set_margin_bottom(6);
        head.set_visible(r.head.is_some());
        head.set_text(r.head.as_deref().unwrap_or(""));
        if r.markup {
            body.set_markup(&markup::to_markup(&r.text));
        } else {
            body.set_text(&r.text);
        }
        body.set_visible(!r.text.is_empty());
        // What AT-SPI (dogtail, screen readers) sees: the list item's own label (a label on the inner box is not exposed).
        item.set_accessible_label(&r.label);
    });
    f
}

pub const CSS: &str = "
.crane-user .crane-body { background: alpha(@accent_bg_color, 0.12); border-radius: 12px; padding: 8px 12px; }
.crane-error .crane-body { color: @error_color; }
.crane-tool .crane-body, .crane-notice .crane-body { font-size: 0.9em; opacity: 0.85; }
.crane-dot { color: @accent_color; }
";
