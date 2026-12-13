//! Conversation list: `GtkListView` over a `gio::ListStore` of `ThreadRow`s (boxed), single selection.

use adw::prelude::*;
use crate::glyph::{self, Glyph};
use crane_client::models::ThreadRow;
use gtk::{gio, glib, pango};

pub fn factory() -> gtk::SignalListItemFactory {
    let f = gtk::SignalListItemFactory::new();
    f.connect_setup(|_, obj| {
        let Some(item) = obj.downcast_ref::<gtk::ListItem>() else { return };
        let row = gtk::Box::new(gtk::Orientation::Horizontal, 8);
        row.set_margin_top(8);
        row.set_margin_bottom(8);
        row.set_margin_start(10);
        row.set_margin_end(10);
        let dot = glyph::canvas(16);
        dot.add_css_class("crane-dot");
        let text = gtk::Box::new(gtk::Orientation::Vertical, 2);
        text.set_hexpand(true);
        let title = gtk::Label::new(None);
        title.set_xalign(0.0);
        title.set_ellipsize(pango::EllipsizeMode::End);
        let sub = gtk::Label::new(None);
        sub.set_xalign(0.0);
        sub.set_ellipsize(pango::EllipsizeMode::End);
        sub.add_css_class("dim-label");
        sub.add_css_class("caption");
        text.append(&title);
        text.append(&sub);
        row.append(&dot);
        row.append(&text);
        item.set_child(Some(&row));
    });
    f.connect_bind(|_, obj| {
        let Some(item) = obj.downcast_ref::<gtk::ListItem>() else { return };
        let (Some(row), Some(data)) = (item.child().and_downcast::<gtk::Box>(), item.item().and_downcast::<glib::BoxedAnyObject>()) else { return };
        let t = data.borrow::<ThreadRow>();
        let dot = row.first_child().and_downcast::<gtk::DrawingArea>().unwrap();
        let text = dot.next_sibling().and_downcast::<gtk::Box>().unwrap();
        let title = text.first_child().and_downcast::<gtk::Label>().unwrap();
        let sub = title.next_sibling().and_downcast::<gtk::Label>().unwrap();
        let display = t.display_title();
        title.set_text(&display);
        let pending = t.pending_approvals.unwrap_or(0);
        let (mark, state) = if pending > 0 {
            (Some(Glyph::Approval), format!("{pending} 项待审批"))
        } else if t.running == Some(true) {
            (Some(Glyph::Running), "运行中".to_string())
        } else if t.pinned == Some(true) {
            (Some(Glyph::Pin), "已置顶".to_string())
        } else {
            (None, String::new())
        };
        glyph::bind(&dot, mark);
        let kind = if t.is_room() { "群聊" } else { t.role.as_deref().unwrap_or("会话") };
        sub.set_text(&if state.is_empty() { kind.to_string() } else { format!("{kind} · {state}") });
        // What AT-SPI (dogtail) sees: one accessible label per row.
        item.set_accessible_label(&display);
        item.set_accessible_description(&state);
    });
    f
}

/// Sidebar order: pinned, running / waiting, the rest, settled; newest first inside a group.
pub fn sorted(mut rows: Vec<ThreadRow>) -> Vec<ThreadRow> {
    rows.sort_by(|a, b| a.group().cmp(&b.group()).then(b.updated.partial_cmp(&a.updated).unwrap_or(std::cmp::Ordering::Equal)));
    rows
}

pub fn fill(store: &gio::ListStore, rows: &[ThreadRow]) {
    let objs: Vec<glib::BoxedAnyObject> = rows.iter().cloned().map(glib::BoxedAnyObject::new).collect();
    store.splice(0, store.n_items(), &objs);
}

pub fn key_at(store: &gio::ListStore, i: u32) -> Option<ThreadRow> {
    store.item(i).and_downcast::<glib::BoxedAnyObject>().map(|o| o.borrow::<ThreadRow>().clone())
}

pub fn index_of(store: &gio::ListStore, key: &str) -> Option<u32> {
    (0..store.n_items()).find(|&i| key_at(store, i).is_some_and(|t| t.key == key))
}
