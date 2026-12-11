//! Window, state, and the worker ↔ main-loop plumbing.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::Instant;

use adw::prelude::*;
use crane_client::host::{log_line, CoreHost, HostConfig};
use crane_client::models::{SessionEvent, ThreadRow};
use crane_client::sync::Cursor;
use crane_client::timeline::Timeline;
use crane_client::CoreClient;
use gtk::{gio, glib};
use serde_json::{json, Value};

use crate::{bench, conversation, sidebar};

/// Results from worker threads.
pub enum Msg {
    CoreReady(Result<CoreHost, String>),
    Threads(Result<Vec<ThreadRow>, String>),
    SessionLoaded { key: String, timeline: Timeline, cursor: Cursor, ms: u128 },
    SessionSynced { key: String, events: Vec<SessionEvent>, cursor: Cursor },
    SessionError { key: String, error: String },
    TurnEvent { key: String, event: SessionEvent },
    TurnEnded { key: String, error: Option<String> },
    Created(Result<String, String>),
    Bus(Value),
}

pub struct SessionView {
    pub row: ThreadRow,
    pub rows: conversation::Rows,
    pub timeline: Timeline,
    pub cursor: Cursor,
    pub loaded: bool,
    /// This session's own list, kept realized while another session is on screen, so switching back does not
    /// rebuild and re-measure its rows.
    pub list: gtk::ListView,
    pub scroll: gtk::ScrolledWindow,
}

/// Things the bench script waits for.
#[derive(Debug, Clone, PartialEq)]
pub enum Note {
    ThreadsShown(usize),
    Opening(String),
    SessionShown(String),
    SessionFailed(String, String),
    TurnEnded(String),
}

pub struct App {
    pub window: adw::ApplicationWindow,
    pub tx: async_channel::Sender<Msg>,
    pub host: RefCell<Option<CoreHost>>,
    pub client: RefCell<Option<CoreClient>>,
    pub stack: gtk::Stack,
    pub status: adw::StatusPage,
    pub toasts: adw::ToastOverlay,
    pub threads: gio::ListStore,
    pub thread_sel: gtk::SingleSelection,
    pub sidebar_list: gtk::ListView,
    /// The conversation list and scrolled window of the session on screen (each session keeps its own, see `SessionView`).
    pub conv_list: RefCell<gtk::ListView>,
    pub conv_scroll: RefCell<gtk::ScrolledWindow>,
    pub conv_pages: gtk::Stack,
    pub title: adw::WindowTitle,
    pub entry: gtk::Entry,
    pub send_btn: gtk::Button,
    pub stop_btn: gtk::Button,
    pub sessions: RefCell<HashMap<String, SessionView>>,
    pub current: RefCell<Option<String>>,
    pub sending: RefCell<HashSet<String>>,
    pub suppress_select: Cell<bool>,
    pub refresh_pending: Cell<bool>,
    pub dirty_from: RefCell<HashMap<String, usize>>,
    pub sync_scheduled: Cell<bool>,
    pub notes: RefCell<Vec<async_channel::Sender<Note>>>,
    pub bus: RefCell<Option<crane_client::bus::Subscription>>,
    pub started: Instant,
    pub store_syncs: Cell<u64>,
}

impl App {
    pub fn start(gapp: &adw::Application, started: Instant) {
        if let Some(w) = gapp.active_window() {
            w.present();
            return;
        }
        let css = gtk::CssProvider::new();
        css.load_from_string(conversation::CSS);
        if let Some(d) = gtk::gdk::Display::default() {
            gtk::style_context_add_provider_for_display(&d, &css, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION);
        }
        let (tx, rx) = async_channel::unbounded::<Msg>();

        let threads = gio::ListStore::new::<glib::BoxedAnyObject>();
        let thread_sel = gtk::SingleSelection::new(Some(threads.clone()));
        thread_sel.set_autoselect(false);
        thread_sel.set_can_unselect(true);
        let sidebar_list = gtk::ListView::new(Some(thread_sel.clone()), Some(sidebar::factory()));
        sidebar_list.add_css_class("navigation-sidebar");
        sidebar_list.update_property(&[gtk::accessible::Property::Label("会话列表")]);
        let side_scroll = gtk::ScrolledWindow::builder().hscrollbar_policy(gtk::PolicyType::Never).vexpand(true).child(&sidebar_list).build();
        let new_btn = gtk::Button::from_icon_name("list-add-symbolic");
        new_btn.set_tooltip_text(Some("新建会话"));
        new_btn.update_property(&[gtk::accessible::Property::Label("新建会话")]);
        let side_header = adw::HeaderBar::new();
        side_header.pack_start(&new_btn);
        let side_tv = adw::ToolbarView::new();
        side_tv.add_top_bar(&side_header);
        side_tv.set_content(Some(&side_scroll));
        let side_page = adw::NavigationPage::new(&side_tv, "Crane");

        let conv_store = gio::ListStore::new::<glib::BoxedAnyObject>();
        let conv_list = gtk::ListView::new(Some(gtk::NoSelection::new(Some(conv_store))), Some(conversation::factory()));
        conv_list.update_property(&[gtk::accessible::Property::Label("对话")]);
        let conv_scroll = gtk::ScrolledWindow::builder().hscrollbar_policy(gtk::PolicyType::Never).vexpand(true).child(&conv_list).build();
        let conv_pages = gtk::Stack::new();
        conv_pages.set_transition_type(gtk::StackTransitionType::None);
        conv_pages.set_vexpand(true);
        conv_pages.add_child(&conv_scroll);
        let title = adw::WindowTitle::new("Crane", "");
        let top_btn = gtk::Button::from_icon_name("go-top-symbolic");
        top_btn.set_tooltip_text(Some("跳到最早"));
        top_btn.update_property(&[gtk::accessible::Property::Label("跳到最早")]);
        let bottom_btn = gtk::Button::from_icon_name("go-bottom-symbolic");
        bottom_btn.set_tooltip_text(Some("回到最新"));
        bottom_btn.update_property(&[gtk::accessible::Property::Label("回到最新")]);
        let header = adw::HeaderBar::new();
        header.set_title_widget(Some(&title));
        header.pack_end(&bottom_btn);
        header.pack_end(&top_btn);
        let entry = gtk::Entry::new();
        entry.set_placeholder_text(Some("给 Crane 发消息（回车发送）"));
        entry.set_hexpand(true);
        entry.update_property(&[gtk::accessible::Property::Label("开发指令")]);
        let send_btn = gtk::Button::with_label("发送");
        send_btn.add_css_class("suggested-action");
        let stop_btn = gtk::Button::with_label("停止");
        stop_btn.add_css_class("destructive-action");
        stop_btn.set_visible(false);
        let composer = gtk::Box::new(gtk::Orientation::Horizontal, 8);
        composer.set_margin_top(8);
        composer.set_margin_bottom(8);
        composer.set_margin_start(12);
        composer.set_margin_end(12);
        composer.append(&entry);
        composer.append(&stop_btn);
        composer.append(&send_btn);
        let content_tv = adw::ToolbarView::new();
        content_tv.add_top_bar(&header);
        content_tv.set_content(Some(&conv_pages));
        content_tv.add_bottom_bar(&composer);
        let content_page = adw::NavigationPage::new(&content_tv, "对话");
        let split = adw::NavigationSplitView::new();
        split.set_sidebar(Some(&side_page));
        split.set_content(Some(&content_page));
        split.set_min_sidebar_width(260.0);

        let status = adw::StatusPage::builder().title("正在启动 Crane Core…").icon_name("content-loading-symbolic").build();
        let stack = gtk::Stack::new();
        stack.add_named(&status, Some("status"));
        stack.add_named(&split, Some("main"));
        stack.set_visible_child_name("status");
        let toasts = adw::ToastOverlay::new();
        toasts.set_child(Some(&stack));
        let window = adw::ApplicationWindow::builder().application(gapp).title("Crane").default_width(1280).default_height(800).content(&toasts).build();

        let app = Rc::new(App {
            window,
            tx,
            host: RefCell::new(None),
            client: RefCell::new(None),
            stack,
            status,
            toasts,
            threads,
            thread_sel,
            sidebar_list,
            conv_list: RefCell::new(conv_list),
            conv_scroll: RefCell::new(conv_scroll),
            conv_pages,
            title,
            entry,
            send_btn,
            stop_btn,
            sessions: RefCell::default(),
            current: RefCell::new(None),
            sending: RefCell::default(),
            suppress_select: Cell::new(false),
            refresh_pending: Cell::new(false),
            dirty_from: RefCell::default(),
            sync_scheduled: Cell::new(false),
            notes: RefCell::default(),
            bus: RefCell::new(None),
            started,
            store_syncs: Cell::new(0),
        });

        let a = app.clone();
        app.thread_sel.connect_selected_notify(move |sel| {
            if a.suppress_select.get() {
                return;
            }
            if let Some(row) = sidebar::key_at(&a.threads, sel.selected()) {
                a.open_thread(row);
            }
        });
        let a = app.clone();
        new_btn.connect_clicked(move |_| a.create_session());
        let a = app.clone();
        app.send_btn.connect_clicked(move |_| a.send_from_entry());
        let a = app.clone();
        app.entry.connect_activate(move |_| a.send_from_entry());
        let a = app.clone();
        app.stop_btn.connect_clicked(move |_| a.cancel_turn());
        let a = app.clone();
        top_btn.connect_clicked(move |_| a.jump_to_earliest());
        let a = app.clone();
        bottom_btn.connect_clicked(move |_| a.scroll_to_bottom());
        let a = app.clone();
        gapp.connect_shutdown(move |_| a.shutdown());

        let a = app.clone();
        glib::spawn_future_local(async move {
            while let Ok(m) = rx.recv().await {
                a.handle(m);
            }
        });

        app.window.present();
        if let Some(out) = bench::requested() {
            bench::run(app.clone(), out);
        }
        // Start Core off the main thread (the handshake polls for up to 60 s).
        let tx = app.tx.clone();
        std::thread::spawn(move || {
            let cfg = HostConfig::discover();
            let r = CoreHost::start(&cfg).map_err(|e| e.to_string());
            let _ = tx.send_blocking(Msg::CoreReady(r));
        });
    }

    pub fn note(&self, n: Note) {
        self.notes.borrow_mut().retain(|tx| tx.try_send(n.clone()).is_ok());
    }

    pub fn subscribe_notes(&self) -> async_channel::Receiver<Note> {
        let (tx, rx) = async_channel::unbounded();
        self.notes.borrow_mut().push(tx);
        rx
    }

    fn client(&self) -> Option<CoreClient> {
        self.client.borrow().clone()
    }

    fn toast(&self, text: &str) {
        self.toasts.add_toast(adw::Toast::new(text));
    }

    fn handle(self: &Rc<Self>, m: Msg) {
        match m {
            Msg::CoreReady(Ok(host)) => {
                let c = host.client();
                log_line(&host.home, &format!("gtk: core ready after {} ms (handshake {} ms)", self.started.elapsed().as_millis(), host.timings.total_ms));
                *self.client.borrow_mut() = Some(c.clone());
                *self.host.borrow_mut() = Some(host);
                self.stack.set_visible_child_name("main");
                self.refresh_threads();
                let tx = self.tx.clone();
                *self.bus.borrow_mut() = Some(crane_client::bus::subscribe(c, move |v| {
                    let _ = tx.send_blocking(Msg::Bus(v));
                }));
            }
            Msg::CoreReady(Err(e)) => {
                self.status.set_title("Crane Core 没有启动");
                self.status.set_description(Some(&e));
                self.status.set_icon_name(Some("dialog-warning-symbolic"));
                bench::fail(&e);
            }
            Msg::Threads(Ok(rows)) => {
                let rows = sidebar::sorted(rows);
                self.suppress_select.set(true);
                sidebar::fill(&self.threads, &rows);
                let cur = self.current.borrow().clone();
                match cur.and_then(|k| sidebar::index_of(&self.threads, &k)) {
                    Some(i) => self.thread_sel.set_selected(i),
                    None => self.thread_sel.set_selected(gtk::INVALID_LIST_POSITION),
                }
                self.suppress_select.set(false);
                for r in &rows {
                    if let Some(v) = self.sessions.borrow_mut().get_mut(&r.key) {
                        v.row = r.clone();
                    }
                }
                self.note(Note::ThreadsShown(rows.len()));
            }
            Msg::Threads(Err(e)) => self.toast(&format!("读取会话列表失败：{e}")),
            Msg::SessionLoaded { key, timeline, cursor, ms } => {
                let mut sessions = self.sessions.borrow_mut();
                let Some(v) = sessions.get_mut(&key) else { return };
                if let Some(h) = self.host.borrow().as_ref() {
                    log_line(&h.home, &format!("gtk: session loaded: {} rows from {} events in {ms} ms", timeline.len(), cursor.id));
                }
                v.timeline = timeline;
                v.cursor = cursor;
                v.loaded = true;
                v.rows.sync(&v.timeline.items, 0);
                drop(sessions);
                if self.current.borrow().as_deref() == Some(&key) {
                    self.scroll_to_bottom();
                    self.update_composer();
                    self.note(Note::SessionShown(key));
                }
            }
            Msg::SessionSynced { key, events, cursor } => {
                if let Some(v) = self.sessions.borrow_mut().get_mut(&key) {
                    let c = v.timeline.apply_all(&events);
                    v.cursor = cursor;
                    if let Some(first) = c.first() {
                        v.rows.sync(&v.timeline.items, first);
                    }
                }
            }
            Msg::SessionError { key, error } => {
                self.log(&format!("gtk: session {key} failed: {error}"));
                self.note(Note::SessionFailed(key.clone(), error.clone()));
                if self.current.borrow().as_deref() == Some(&key) {
                    self.toast(&format!("读取对话失败：{error}"));
                }
            }
            Msg::TurnEvent { key, event } => {
                let follow = self.at_bottom();
                if let Some(v) = self.sessions.borrow_mut().get_mut(&key) {
                    let c = v.timeline.apply(&event);
                    if event.id.is_some_and(|id| id > v.cursor.id) {
                        v.cursor.id = event.id.unwrap_or(v.cursor.id);
                    }
                    if let Some(first) = c.first() {
                        let mut d = self.dirty_from.borrow_mut();
                        let e = d.entry(key.clone()).or_insert(first);
                        *e = (*e).min(first);
                    }
                }
                self.schedule_store_sync(follow);
            }
            Msg::TurnEnded { key, error } => {
                self.sending.borrow_mut().remove(&key);
                if let Some(v) = self.sessions.borrow_mut().get_mut(&key) {
                    let c = v.timeline.mark_stopped();
                    if let Some(first) = c.first() {
                        v.rows.sync(&v.timeline.items, first);
                    }
                }
                self.flush_store_sync(self.at_bottom());
                if let Some(e) = error {
                    self.toast(&e);
                }
                self.update_composer();
                self.note(Note::TurnEnded(key));
            }
            Msg::Created(Ok(_)) => self.refresh_threads(),
            Msg::Created(Err(e)) => self.toast(&format!("新建会话失败：{e}")),
            Msg::Bus(v) => match v.get("type").and_then(Value::as_str).unwrap_or("") {
                "ready" | "thread_updated" | "turn_state" | "approval_updated" => {
                    self.refresh_threads_soon();
                    self.sync_current_if_idle();
                }
                "bus_unauthorized" => self.toast("与 Core 的事件连接被拒绝，请重启应用"),
                _ => {}
            },
        }
    }

    /// Deltas arrive up to dozens a second; the store is spliced at most once per frame, just before GTK lays out.
    fn schedule_store_sync(self: &Rc<Self>, follow: bool) {
        if self.sync_scheduled.replace(true) {
            return;
        }
        let a = self.clone();
        glib::idle_add_local_full(glib::Priority::HIGH_IDLE, move || {
            a.flush_store_sync(follow);
            glib::ControlFlow::Break
        });
    }

    fn flush_store_sync(&self, follow: bool) {
        self.sync_scheduled.set(false);
        let dirty: Vec<(String, usize)> = self.dirty_from.borrow_mut().drain().collect();
        let mut sessions = self.sessions.borrow_mut();
        for (key, from) in dirty {
            if let Some(v) = sessions.get_mut(&key) {
                v.rows.sync(&v.timeline.items, from);
                self.store_syncs.set(self.store_syncs.get() + 1);
            }
        }
        drop(sessions);
        if follow {
            self.scroll_to_bottom();
        }
    }

    fn at_bottom(&self) -> bool {
        let adj = self.conv_scroll.borrow().vadjustment();
        adj.value() + adj.page_size() >= adj.upper() - 48.0
    }

    pub fn scroll_to_bottom(&self) {
        let n = self.current_store().map(|s| s.n_items()).unwrap_or(0);
        if n > 0 {
            self.conv_list.borrow().scroll_to(n - 1, gtk::ListScrollFlags::NONE, None);
        }
    }

    pub fn jump_to_earliest(&self) {
        if self.current_store().is_some_and(|s| s.n_items() > 0) {
            self.conv_list.borrow().scroll_to(0, gtk::ListScrollFlags::NONE, None);
        }
    }

    pub fn current_store(&self) -> Option<gio::ListStore> {
        let key = self.current.borrow().clone()?;
        self.sessions.borrow().get(&key).map(|v| v.rows.store())
    }

    pub fn refresh_threads(&self) {
        let Some(c) = self.client() else { return };
        let tx = self.tx.clone();
        std::thread::spawn(move || {
            let r = c.get_as::<Vec<ThreadRow>>("/api/threads").map_err(|e| e.to_string());
            let _ = tx.send_blocking(Msg::Threads(r));
        });
    }

    fn refresh_threads_soon(self: &Rc<Self>) {
        if self.refresh_pending.replace(true) {
            return;
        }
        let a = self.clone();
        glib::timeout_add_local_once(std::time::Duration::from_millis(250), move || {
            a.refresh_pending.set(false);
            a.refresh_threads();
        });
    }

    fn sync_current_if_idle(&self) {
        let Some(key) = self.current.borrow().clone() else { return };
        if self.sending.borrow().contains(&key) {
            return;
        }
        let (path, cursor) = {
            let s = self.sessions.borrow();
            let Some(v) = s.get(&key).filter(|v| v.loaded) else { return };
            let Some(p) = v.row.session_path() else { return };
            (p, v.cursor.clone())
        };
        let (Some(c), tx) = (self.client(), self.tx.clone()) else { return };
        std::thread::spawn(move || {
            let mut events = Vec::new();
            let mut replace = false;
            match c.sync_session(&path, cursor, |ev, _, r| {
                replace |= r;
                events.extend_from_slice(ev);
            }) {
                Ok((cursor, _)) if !replace => {
                    if !events.is_empty() {
                        let _ = tx.send_blocking(Msg::SessionSynced { key, events, cursor });
                    }
                }
                Ok(_) => {} // log replaced under us: the next open reloads it
                Err(e) => {
                    let _ = tx.send_blocking(Msg::SessionError { key, error: e.to_string() });
                }
            }
        });
    }

    fn log(&self, line: &str) {
        if let Some(h) = self.host.borrow().as_ref() {
            log_line(&h.home, line);
        }
    }

    pub fn open_thread(self: &Rc<Self>, row: ThreadRow) {
        let key = row.key.clone();
        self.note(Note::Opening(key.clone()));
        *self.current.borrow_mut() = Some(key.clone());
        self.title.set_title(&row.display_title());
        self.title.set_subtitle(if row.is_room() { "群聊（原生版暂为只读）" } else { row.role.as_deref().unwrap_or("") });
        let mut sessions = self.sessions.borrow_mut();
        let view = sessions.entry(key.clone()).or_insert_with(|| {
            let rows = conversation::Rows::new();
            let list = gtk::ListView::new(Some(gtk::NoSelection::new(Some(rows.store()))), Some(conversation::factory()));
            list.update_property(&[gtk::accessible::Property::Label("对话")]);
            let scroll = gtk::ScrolledWindow::builder().hscrollbar_policy(gtk::PolicyType::Never).vexpand(true).child(&list).build();
            self.conv_pages.add_child(&scroll);
            SessionView {
                row: row.clone(),
                rows,
                timeline: Timeline::new(),
                cursor: Cursor::default(),
                loaded: false,
                list,
                scroll,
            }
        });
        view.row = row.clone();
        self.conv_pages.set_visible_child(&view.scroll);
        *self.conv_list.borrow_mut() = view.list.clone();
        *self.conv_scroll.borrow_mut() = view.scroll.clone();
        let loaded = view.loaded;
        drop(sessions);
        self.update_composer();
        if loaded {
            self.scroll_to_bottom();
            self.note(Note::SessionShown(key));
            self.sync_current_if_idle();
            return;
        }
        let Some(path) = row.session_path() else {
            if let Some(v) = self.sessions.borrow_mut().get_mut(&key) {
                v.loaded = true;
            }
            self.note(Note::SessionShown(key));
            return;
        };
        let Some(c) = self.client() else {
            self.log(&format!("gtk: open {key}: no Core client"));
            self.note(Note::SessionFailed(key, "no Core client".into()));
            return;
        };
        self.log(&format!("gtk: open {key}: loading {path}"));
        let tx = self.tx.clone();
        std::thread::spawn(move || {
            let t0 = Instant::now();
            let mut tl = Timeline::new();
            match c.sync_session(&path, Cursor::default(), |ev, _, replace| {
                if replace {
                    tl = Timeline::new();
                }
                tl.apply_all(ev);
            }) {
                Ok((cursor, _running)) => {
                    let _ = tx.send_blocking(Msg::SessionLoaded { key, timeline: tl, cursor, ms: t0.elapsed().as_millis() });
                }
                Err(e) => {
                    let _ = tx.send_blocking(Msg::SessionError { key, error: e.to_string() });
                }
            }
        });
    }

    fn update_composer(&self) {
        let key = self.current.borrow().clone();
        let room = key.as_ref().and_then(|k| self.sessions.borrow().get(k).map(|v| v.row.is_room())).unwrap_or(true);
        let busy = key.as_ref().is_some_and(|k| self.sending.borrow().contains(k));
        self.entry.set_sensitive(!room);
        self.send_btn.set_sensitive(!room && !busy);
        self.stop_btn.set_visible(busy);
    }

    fn send_from_entry(self: &Rc<Self>) {
        let text = self.entry.text().trim().to_string();
        if text.is_empty() {
            return;
        }
        if self.send(&text) {
            self.entry.set_text("");
        }
    }

    /// Start a turn in the open session; the POST answer is the turn's SSE stream.
    pub fn send(self: &Rc<Self>, text: &str) -> bool {
        let Some(key) = self.current.borrow().clone() else { return false };
        if self.sending.borrow().contains(&key) {
            self.toast("这一轮还在进行；排队与插话在后续版本提供");
            return false;
        }
        let Some(path) = self.sessions.borrow().get(&key).and_then(|v| v.row.session_path()) else { return false };
        let Some(c) = self.client() else { return false };
        self.sending.borrow_mut().insert(key.clone());
        self.update_composer();
        let tx = self.tx.clone();
        let body = json!({ "text": text });
        std::thread::spawn(move || {
            let error = match c.stream("POST", &format!("{path}/messages"), Some(&body)) {
                Ok(mut reader) => {
                    let mut err = None;
                    loop {
                        match reader.next_frame() {
                            Ok(Some(f)) => {
                                if let Some(event) = crane_client::client::frame_event(&f) {
                                    let done = event.kind == "done";
                                    let _ = tx.send_blocking(Msg::TurnEvent { key: key.clone(), event });
                                    if done {
                                        break;
                                    }
                                }
                            }
                            Ok(None) => break,
                            Err(e) => {
                                err = Some(format!("连接中断：{e}"));
                                break;
                            }
                        }
                    }
                    err
                }
                Err(e) => Some(e.message),
            };
            let _ = tx.send_blocking(Msg::TurnEnded { key, error });
        });
        true
    }

    fn cancel_turn(&self) {
        let Some(key) = self.current.borrow().clone() else { return };
        let Some(path) = self.sessions.borrow().get(&key).and_then(|v| v.row.session_path()) else { return };
        let Some(c) = self.client() else { return };
        std::thread::spawn(move || {
            let _ = c.post(&format!("{path}/cancel"), &json!({}));
        });
    }

    fn create_session(&self) {
        let Some(c) = self.client() else { return };
        let tx = self.tx.clone();
        std::thread::spawn(move || {
            let r = c.post("/api/roles/coder/sessions", &json!({ "greet": false })).map(|v| v["id"].as_str().unwrap_or_default().to_string()).map_err(|e| e.to_string());
            let _ = tx.send_blocking(Msg::Created(r));
        });
    }

    fn shutdown(&self) {
        if let Some(b) = self.bus.borrow_mut().take() {
            b.stop();
        }
        if let Some(mut h) = self.host.borrow_mut().take() {
            h.stop();
        }
    }
}
