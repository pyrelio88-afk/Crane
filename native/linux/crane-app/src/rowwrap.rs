//! Layout for one conversation row. A vertical `GtkListView` measures its width by measuring every realized
//! row for its natural width (`gtk_list_view_measure_across`, for_size -1). For a wrapping label that is the width
//! of its longest line, so every pooled row re-shapes its whole text whenever the list is measured across, which
//! happens when a long session is shown again and scrolled to its newest row. The row's width is always the
//! viewport's width, so this layout answers horizontal requests with a constant and never asks the row.

use gtk::prelude::*;
use gtk::subclass::prelude::*;
use gtk::{glib, Orientation};

mod imp {
    use super::*;

    #[derive(Default)]
    pub struct RowLayout {}

    #[glib::object_subclass]
    impl ObjectSubclass for RowLayout {
        const NAME: &'static str = "CraneRowLayout";
        type Type = super::RowLayout;
        type ParentType = gtk::LayoutManager;
    }

    impl ObjectImpl for RowLayout {}

    impl LayoutManagerImpl for RowLayout {
        fn request_mode(&self, _widget: &gtk::Widget) -> gtk::SizeRequestMode {
            gtk::SizeRequestMode::HeightForWidth
        }

        fn measure(&self, widget: &gtk::Widget, orientation: Orientation, for_size: i32) -> (i32, i32, i32, i32) {
            if orientation == Orientation::Horizontal {
                return (0, 0, -1, -1);
            }
            let (mut min, mut nat) = (0, 0);
            let mut child = widget.first_child();
            while let Some(c) = child {
                if c.should_layout() {
                    let (a, b, _, _) = c.measure(orientation, for_size);
                    min = min.max(a);
                    nat = nat.max(b);
                }
                child = c.next_sibling();
            }
            (min, nat, -1, -1)
        }

        fn allocate(&self, widget: &gtk::Widget, width: i32, height: i32, baseline: i32) {
            let mut child = widget.first_child();
            while let Some(c) = child {
                if c.should_layout() {
                    c.allocate(width, height, baseline, None);
                }
                child = c.next_sibling();
            }
        }
    }
}

glib::wrapper! {
    pub struct RowLayout(ObjectSubclass<imp::RowLayout>) @extends gtk::LayoutManager;
}
