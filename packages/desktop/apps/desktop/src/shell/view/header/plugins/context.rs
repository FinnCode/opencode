//! Native context usage snapshot, ring, and panel and popover triggers.

use std::hash::{Hash, Hasher};
use std::rc::Rc;

use opencode_kit::model::{SessionInfo, Transcript, UsageTotals};
use opencode_plugin_runtime::i18n::number as format_number;
use opencode_plugin_runtime::ui_nodes::ring_icons;
use opencode_plugin_spec::{NumberFormat, NumberNotation};
use opencode_ui::odometer::odometer_end;
use opencode_ui::virtual_key::with_prefixed_key;
use rune::{Align, El, Side, TextStyle, Tx, col, el, icon, row, text};

use crate::App;
use crate::palette::Pal;
use crate::plugin_host::services::session::{UsageLookup, usage_lookup_for};
use crate::plugin_host::{Overlay, dormant, requests};

use super::{native_enabled, plugin_message, scoped, with_colon_key};

/// Ring icon dimensions for `ProgressCircle` in `compact` appearance (`ui_nodes.rs:694-700`).
const RING_VIEW: f32 = 14.0;
const RING_STROKE: f32 = 1.5;
const RING_SIZE: f32 = 16.0;

/// Header context meter reading: an empty session (`Zero`), a compacted session awaiting the
/// next provider reply (`Unmeasured`), or a provider-reported step (`Measured`).
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum MeterReading {
    Zero,
    Unmeasured,
    Measured { total: u64, percent: Option<u32> },
}

impl MeterReading {
    fn total(self) -> Option<u64> {
        match self {
            Self::Zero => Some(0),
            Self::Unmeasured => None,
            Self::Measured { total, .. } => Some(total),
        }
    }
}

/// Usage metrics displayed in the header context ring (`indicator.tsx`).
#[derive(Clone, Copy)]
struct ContextUsage {
    reading: MeterReading,
    cost: f64,
    show_cost: bool,
    /// Family cumulative token totals (input with cache, output with reasoning).
    tokens: UsageTotals,
}

/// Single-pass per-frame snapshot of the native `context` usage ring's stamp and metrics,
/// shared between `session_body`, `header_with_context`, and `context_button` so `context_usage`
/// runs once per frame rather than three times.
#[derive(Clone, Copy)]
pub(crate) struct ContextSnapshot {
    pub(crate) stamp: u64,
    usage: Option<ContextUsage>,
    open: bool,
}

/// Computes [`ContextSnapshot`] without subscribing to raw `Tracked<Vec<SessionInfo>>`.
/// Unrelated background `session.usage.updated` ticks leave `stamp` invariant.
pub(crate) fn context_snapshot(s: &App, sid: &str, t: Option<&Transcript>) -> ContextSnapshot {
    let empty = |stamp| ContextSnapshot { stamp, usage: None, open: false };
    if !native_enabled(s, "context") {
        return empty(0);
    }
    let Some(info) = s.session_untracked(sid).filter(|info| !info.id.is_empty()) else {
        return empty(1);
    };
    let usage = context_usage(s, info, t);
    let open = rune::Tracked::untracked(&s.plugins).overlay.popover_open("context", "usage");
    let mut h = std::hash::DefaultHasher::new();
    (
        3u8,
        info.id.as_str(),
        usage.reading,
        usage.cost.to_bits(),
        usage.show_cost,
        usage.tokens.input(),
        usage.tokens.output(),
        usage.tokens.cache(),
        open,
    )
        .hash(&mut h);
    ContextSnapshot { stamp: h.finish(), usage: Some(usage), open }
}

/// Cache share (reads plus writes) of the prompt-side total, the way the header reads it.
fn cache_pct(t: UsageTotals) -> u64 {
    if t.input() == 0 {
        return 0;
    }
    ((t.cache() as f64 * 100.0) / t.input() as f64).round().min(100.0) as u64
}

fn context_usage(s: &App, info: &SessionInfo, t: Option<&Transcript>) -> ContextUsage {
    let transcript = t.or_else(|| rune::Tracked::untracked(&s.transcripts).get(info.id.as_str()));
    let lookup = usage_lookup_for(s, info, transcript);
    let usage_model = match lookup {
        UsageLookup::Measured(a, _) => a.model.as_ref(),
        UsageLookup::Compacted | UsageLookup::Empty => None,
    };
    let usage_provider_id = usage_model.map(|m| m.provider.as_str()).filter(|v| !v.is_empty());
    let usage_model_id = usage_model.map(|m| m.id.as_str()).filter(|v| !v.is_empty());

    // Read catalog untracked; `plugins::version(s)` and `context_snapshot` carry `cat_stamp` / derived metrics.
    let catalog = s.composer_ext.pickers.catalog_untracked();
    let reading = match lookup {
        UsageLookup::Empty => MeterReading::Zero,
        UsageLookup::Compacted => MeterReading::Unmeasured,
        UsageLookup::Measured(_, k) => {
            let total = k
                .input
                .saturating_add(k.output)
                .saturating_add(k.reasoning)
                .saturating_add(k.cache_read)
                .saturating_add(k.cache_write);
            let percent = match (usage_provider_id, usage_model_id) {
                (Some(prov), Some(model)) => {
                    with_colon_key(prov, model, |key| catalog.limits.get(key).copied())
                        .filter(|&limit| limit > 0)
                        .map(|limit| {
                            ((total as f64 / limit as f64) * 100.0).round().clamp(0.0, 100.0) as u32
                        })
                }
                _ => None,
            };
            MeterReading::Measured { total, percent }
        }
    };

    // Spend anywhere in the family shows the cost, even on a free model; an unknown model too,
    // except OpenCode Go at zero spend (`indicator.tsx`).
    let session_model = info.model.as_deref().filter(|m| !m.id.is_empty());
    let (provider, model) = match session_model {
        Some(m) => (Some(m.provider.as_str()), Some(m.id.as_str())),
        None => (usage_provider_id, usage_model_id),
    };
    let cost = s.session_cost_untracked(&info.id);
    let show_cost = if cost > 0.0 {
        true
    } else if provider == Some("opencode-go") {
        false
    } else if let Some(model_id) = model.filter(|m| !m.is_empty()) {
        let prov = provider.unwrap_or("");
        catalog.models.find_first_ref(prov, model_id).is_none()
            || with_colon_key(prov, model_id, |key| catalog.paid.contains(key))
    } else {
        true
    };

    ContextUsage { reading, cost, show_cost, tokens: s.session_family_tokens_untracked(&info.id) }
}

pub(super) fn context_button(
    s: &App,
    p: &Pal,
    info: &SessionInfo,
    t: Option<&Transcript>,
    compact: bool,
    scope: &str,
    precomputed: Option<ContextSnapshot>,
) -> Option<El> {
    // Match `Sessions.Get(sid)`: hidden for offline tab-saved placeholder sessions not in `s.sessions`.
    let info = s.session_untracked(info.id.as_str())?;
    let sid = info.id.as_str();
    if sid.is_empty() {
        return None;
    }

    let snap = precomputed.unwrap_or_else(|| context_snapshot(s, sid, t));
    let (usage, popover_open) = (snap.usage?, snap.open);
    let lang = opencode_i18n::locale().id();
    let open = if compact { popover_open } else { s.side_tab_visible("context:main") };
    let inputs = (
        (p.theme, p.generation, p.dark, p.forced),
        lang,
        sid,
        compact,
        open,
        usage.reading,
        usage.cost.to_bits(),
        usage.show_cost,
        usage.tokens.input(),
        usage.tokens.output(),
        crate::plugin_host::scope_epoch(crate::plugin_host::SurfaceScope::Header),
        rune::Tracked::untracked(&s.plugins).half("context").map(|h| h.epoch.get()),
    );
    let build = |region_key: &str| -> El {
        rune::region_with(region_key, inputs, || {
            let percent = match usage.reading {
                MeterReading::Measured { percent, .. } => percent.unwrap_or(0),
                MeterReading::Zero | MeterReading::Unmeasured => 0,
            };
            let circle = compact_progress_circle(p, percent);
            let btn_key = scoped(scope, "context-usage");
            let label = if compact {
                plugin_message(s, "context", lang, "usage.view", "View context usage")
            } else {
                plugin_message(s, "context", lang, "usage.toggle", "Toggle session context")
            };
            let compact_count = |n: u64| {
                format_number(n as f64, &NumberFormat { notation: Some(NumberNotation::Compact), ..Default::default() })
            };
            let tokens_text = usage.reading.total().map(compact_count);
            let in_text = compact_count(usage.tokens.input());
            let out_text = compact_count(usage.tokens.output());
            // Mirror native cost visibility: shown for paid/unknown models even at zero (a fresh
            // fork), hidden at zero spend for free and OpenCode Go models.
            let show_tokens = usage.show_cost;
            let mut spoken = label.as_ref().to_owned();
            if let Some(tok) = tokens_text.as_deref() {
                spoken.push_str(", ");
                spoken.push_str(tok);
                if let MeterReading::Measured { percent: Some(pct), .. } = usage.reading {
                    spoken.push_str(&format!(", {pct}%"));
                }
            }
            if show_tokens {
                spoken.push_str(&format!(
                    ", \u{2191} {in_text}, \u{2193} {out_text} {}",
                    opencode_i18n::t!("rune.session.header.tokenUnit")
                ));
                if usage.tokens.cache() > 0 && usage.tokens.input() > 0 {
                    let pct = cache_pct(usage.tokens);
                    spoken.push_str(&format!(", cache {pct}%"));
                }
            }

            if compact {
                let anchor_key = btn_key.clone();
                let mut btn = row()
                    .key(btn_key)
                    .role("button")
                    .expanded(open)
                    .h(28.0)
                    .px(6.0)
                    .gap(8.0)
                    .center_y()
                    .radius(6.0)
                    .hover(p.hover)
                    .press(p.pressed)
                    .label(spoken)
                    .help(label.as_ref())
                    .on_press(move |s: &mut App, tx: &mut Tx| toggle_context_popover(s, &anchor_key, tx))
                    .child(circle);
                if open {
                    btn = btn.fill(p.pressed);
                }
                let inner = row().key(scoped(scope, "session-header-context")).center_y().child(btn);
                return if scope.is_empty() { row().center_y().child(inner) } else { inner };
            }

            // Count sits in a `button-v2`, which sets figures at one width (`button.css:21`).
            let metric_font = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04).features("\"tnum\"");
            // Light-mode `faint` drops to ~3.1:1 on white; lift metric digits to `muted` (`ui_nodes.rs:311`).
            let faint_digit = if !p.dark { p.muted } else { p.faint };
            let mut btn = row()
                .key(btn_key)
                .role("button")
                .expanded(open)
                .h(28.0)
                .px(6.0)
                .gap(8.0)
                .center_y()
                .radius(6.0)
                .hover(p.hover)
                .press(p.pressed)
                .label(spoken)
                .help(label.as_ref())
                .on_press(toggle_context_panel)
                .child(circle);

            let tokens_el = match (usage.reading.total(), tokens_text) {
                (Some(total), Some(tokens_text)) => odometer_end(
                    scoped(scope, &format!("header-ctx-{sid}")),
                    tokens_text,
                    total as f64,
                    metric_font,
                    faint_digit,
                ),
                _ => text("\u{2014}")
                    .key(scoped(scope, &format!("header-ctx-unmeasured-{sid}")))
                    .font(metric_font)
                    .color(faint_digit),
            };
            btn = btn.child(tokens_el);

            if show_tokens {
                // Cumulative consumption stacked in the height of the old one-line reading:
                // two 10 pt lines (lh 10 each = 20), centered with the context count. The `tok`
                // unit follows the input figure on the first line, at the same 10 pt size.
                let pair_font = TextStyle::new(10.0, 440.0).lh(10.0).tracking(-0.04).features("\"tnum\"");
                let arrow_font = TextStyle::new(10.0, 440.0).lh(10.0);
                let line = |arrow: &'static str, value: u64, text_value: String, key: &str, suffix: Option<El>| {
                    row()
                        .key(scoped(scope, &format!("{key}-row-{sid}")))
                        .center_y()
                        .gap(1.0)
                        .child(text(arrow).font(arrow_font).color(p.faint))
                        .child(odometer_end(
                            scoped(scope, &format!("{key}-{sid}")),
                            text_value,
                            value as f64,
                            pair_font,
                            faint_digit,
                        ))
                        .children(suffix)
                };
                // Cache share of the prompt-side total, shown after the output figure so the
                // output line keeps its width.
                let cache_suffix = (usage.tokens.cache() > 0 && usage.tokens.input() > 0).then(|| {
                    el()
                        .key(scoped(scope, &format!("header-tok-cache-{sid}")))
                        .pl(4.0)
                        .child(
                            text(format!("\u{21bb}{}%", cache_pct(usage.tokens)))
                                .font(pair_font)
                                .color(p.faint),
                        )
                });
                // The token unit sits next to the input figure: one size smaller (7 pt) and
                // padded so it keeps the width the 10 pt unit had, with a thin outline and no fill.
                let unit_font = TextStyle::new(7.0, 440.0).lh(12.0).tracking(-0.02);
                let unit = Some(
                    el()
                        .key(scoped(scope, &format!("header-tok-unit-{sid}")))
                        .pl(4.0)
                        .h(10.0)
                        .center_y()
                        .child(
                            row()
                                .key(scoped(scope, &format!("header-tok-unit-chip-{sid}")))
                                .center()
                                .h(12.0)
                                .px(1.0)
                                .radius(3.0)
                                .border(0.5, p.border_muted)
                                .child(
                                    text(opencode_i18n::t!("rune.session.header.tokenUnit"))
                                        .font(unit_font)
                                        .color(p.faint),
                                ),
                        ),
                );
                btn = btn.child(
                    col()
                        .key(scoped(scope, &format!("header-tok-pair-{sid}")))
                        .gap(0.0)
                        .child(line("\u{2191}", usage.tokens.input(), in_text, "header-tok-in", unit))
                        .child(line("\u{2193}", usage.tokens.output(), out_text, "header-tok-out", cache_suffix)),
                );
            }

            let inner = row().key(scoped(scope, "session-header-context")).center_y().child(btn);
            if scope.is_empty() { row().center_y().child(inner) } else { inner }
        })
    };
    Some(if scope.is_empty() {
        with_prefixed_key("session-header-ctx-", sid, build)
    } else {
        build(&scoped(scope, "session-header-context"))
    })
}

/// Toggles the `context:main` side panel (waking and validating `context` before opening so a
/// failed or deferred wake never opens an empty tab, and resolving `panel_root` for subagents).
fn toggle_context_panel(app: &mut App, tx: &mut Tx) {
    let Some(session) = app.active_session_id().map(str::to_owned) else { return };
    let root = app.panel_root(&session).to_owned();
    let key = "context:main";
    let covered_by_new_tab = app
        .kernel
        .slots
        .get(&crate::panels::SIDE)
        .sessions
        .get(&root)
        .is_some_and(|st| {
            let pane = crate::panels::tabs::session_tab_pane(&st.tab_state.tabs, key);
            crate::panels::state::shown_new_tab(app, &root, pane, Some(key)).is_some()
        });
    if app.tab_state(&session, key) == 3 && !covered_by_new_tab {
        app.close_side_tab(key, tx);
    } else {
        if !crate::plugin_host::ensure_plugin_running(app, "context") {
            #[cfg(target_arch = "wasm32")]
            let _ = crate::plugin_host::runtime::psbc_web::queue_callback_if_loading(
                app,
                "context",
                toggle_context_panel,
            );
            return;
        }
        if crate::panels::find_panel(app, "context").is_none() {
            return;
        }
        app.show_pane_tab(tx, |app| {
            crate::panels::open_side_tab_for_session(app, &session, key, None, false, false);
        });
    }
}

/// Toggles the compact `context` `"usage"` popover, waking the `context` VM synchronously on open.
fn toggle_context_popover(app: &mut App, anchor: &str, tx: &mut Tx) {
    if app.plugins.overlay.popover_open("context", "usage") {
        requests::close_popover(app, tx);
        return;
    }
    if !crate::plugin_host::ensure_plugin_running(app, "context") {
        #[cfg(target_arch = "wasm32")]
        {
            let anchor_owned = anchor.to_owned();
            let _ = crate::plugin_host::runtime::psbc_web::queue_callback_if_loading(
                app,
                "context",
                move |app, tx| toggle_context_popover(app, &anchor_owned, tx),
            );
        }
        return;
    }
    dormant::note_in_use(app, "context");
    tx.instant();
    let back = tx.focused().map(str::to_owned);
    tx.focus("plugin-popover-context.usage".to_owned(), tx.focus_visible());
    app.plugins.overlay = Overlay::Popover {
        plugin: Rc::from("context"),
        id: "usage".to_owned(),
        anchor: anchor.to_owned(),
        point: None,
        offset: 0.0,
        side: Side::Bottom,
        align: Align::End,
        gap: 4.0,
        data: rune_psychoscript::Data::Nil,
        flyout: Box::default(),
        back,
    };
    crate::popover::motion::opening(&app.diag.knobs, tx);
    crate::plugin_host::bump_scope(crate::plugin_host::SurfaceScope::Header);
}

/// Compact 16 px `ProgressCircle` (`view: 14`, `stroke: 1.5`, `pal.q.layer4` track + `pal.icon`
/// arc), sharing `opencode_plugin_runtime::ui_nodes::ring_icons`'s ephemeral icon cache.
fn compact_progress_circle(p: &Pal, percent: u32) -> El {
    let (track, arc) = ring_icons(RING_VIEW, RING_STROKE, percent.min(100));
    let place = |e: El| e.pin(Some(0.0), Some(0.0), None, None);
    let mut out = el().size(RING_SIZE, RING_SIZE);
    if let Some(track) = track {
        out = out.child(place(icon(track, RING_SIZE).color(p.q.layer4)));
    }
    if let Some(arc) = arc {
        out = out.child(place(icon(arc, RING_SIZE).color(p.icon)));
    }
    out
}
