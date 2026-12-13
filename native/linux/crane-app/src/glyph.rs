// Native Cairo paths use the widget's live foreground. Parent controls own the AT-SPI label.
use gtk::prelude::*;
use gtk::cairo::{LineCap, LineJoin};
pub use crate::glyph_paths::Glyph;

pub fn canvas(side: i32) -> gtk::DrawingArea {
    let area = gtk::DrawingArea::new();
    area.set_content_width(side);
    area.set_content_height(side);
    area.set_halign(gtk::Align::Center);
    area.set_valign(gtk::Align::Center);
    area.set_can_target(false);
    area
}

pub fn bind(area: &gtk::DrawingArea, glyph: Option<Glyph>) {
    area.set_draw_func(move |widget, cr, width, height| {
        let Some(mark) = glyph else { return };
        let color = widget.color();
        let side = width.min(height) as f64;
        cr.translate((width as f64 - side) / 2.0, (height as f64 - side) / 2.0);
        cr.scale(side / 24.0, side / 24.0);
        cr.set_line_width(1.65);
        cr.set_line_cap(LineCap::Round);
        cr.set_line_join(LineJoin::Round);
        cr.set_source_rgba(color.red().into(), color.green().into(), color.blue().into(), color.alpha().into());
        mark.draw(cr);
        let _ = cr.stroke();
    });
}

pub fn icon(mark: Glyph, side: i32) -> gtk::DrawingArea {
    let area = canvas(side);
    bind(&area, Some(mark));
    area
}

pub fn button(mark: Glyph) -> gtk::Button {
    let button = gtk::Button::new();
    button.set_child(Some(&icon(mark, 18)));
    button
}
