//! Conversation area: a `GtkListView` of rows (one per timeline item), each a header line and one wrapping,
//! selectable `GtkLabel` with Pango markup. GtkListView keeps ~200 rows instantiated around the view, so a long
//! session costs that many bound rows, not thousands. The streaming answer is the last row; a delta re-binds
//! only that row (the store is spliced from the first changed index to the end).

use adw::prelude::*;
use crane_client::timeline::{Item, Kind};
use gtk::{gio, glib, pango};

use crate::markup;

pub fn factory() -> gtk::SignalListItemFactory {
    let f = gtk::SignalListItemFactory::new();
    f.connect_setup(|_, obj| {
        let Some(item) = obj.downcast_ref::<gtk::ListItem>() else { return };
        item.set_activatable(false);
        item.set_focusable(false);
        let root = gtk::Box::new(gtk::Orientation::Vertical, 4);
        root.set_margin_top(6);
        root.set_margin_bottom(6);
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
        item.set_child(Some(&root));
    });
    f.connect_bind(|_, obj| {
        let Some(item) = obj.downcast_ref::<gtk::ListItem>() else { return };
        let (Some(root), Some(data)) = (item.child().and_downcast::<gtk::Box>(), item.item().and_downcast::<glib::BoxedAnyObject>()) else { return };
        let it = data.borrow::<Item>();
        let head = root.first_child().and_downcast::<gtk::Label>().unwrap();
        let body = head.next_sibling().and_downcast::<gtk::Label>().unwrap();
        for c in ["crane-user", "crane-assistant", "crane-tool", "crane-error", "crane-notice", "crane-approval"] {
            root.remove_css_class(c);
        }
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
        root.add_css_class(class);
        head.set_text(&who);
        let text = match it.kind {
            Kind::Tool => [it.meta.as_deref(), it.detail.as_deref()].into_iter().flatten().collect::<Vec<_>>().join("\n"),
            Kind::Approval => [Some(it.text.as_str()), it.detail.as_deref()].into_iter().flatten().collect::<Vec<_>>().join("\n"),
            _ => it.text.clone(),
        };
        if matches!(it.kind, Kind::Assistant) {
            body.set_markup(&markup::to_markup(&text));
        } else {
            body.set_text(&text);
        }
        body.set_visible(!text.is_empty());
        // What AT-SPI (dogtail, screen readers) sees: the list item's own label (a label on the inner box is not exposed).
        item.set_accessible_label(&format!("{who}：{}", crane_client::timeline::preview(&text, 200)));
    });
    f
}

/// Make the store's rows from `from` to the end match `items`.
pub fn sync_from(store: &gio::ListStore, items: &[Item], from: usize) {
    let n = store.n_items() as usize;
    let from = from.min(n).min(items.len());
    let objs: Vec<glib::BoxedAnyObject> = items[from..].iter().cloned().map(glib::BoxedAnyObject::new).collect();
    store.splice(from as u32, (n - from) as u32, &objs);
}

pub const CSS: &str = "
.crane-user .crane-body { background: alpha(@accent_bg_color, 0.12); border-radius: 12px; padding: 8px 12px; }
.crane-error .crane-body { color: @error_color; }
.crane-tool .crane-body, .crane-notice .crane-body { font-size: 0.9em; opacity: 0.85; }
.crane-dot { color: @accent_color; }
";
