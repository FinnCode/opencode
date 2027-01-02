//! Punctuation and spacing for compact summaries (`Edited 2 files · 3 reads, 1 command`,
//! `已编辑2个文件，3次读取，1条命令`): how a locale separates a verb from its clauses, clauses of
//! one group, and one group from the next, so renderers, accessible text and width measurement
//! all read the same locale data instead of hardcoding English punctuation.

use crate::t;

/// The current locale's punctuation for a summary made of verb-led groups.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Summary {
    /// Between a verb and its clauses (`" "` in spaced scripts, empty where words do not space).
    pub verb: &'static str,
    /// Between clauses of one group (`", "` in English, `"，"` in Chinese).
    pub clause: &'static str,
    /// Between groups (`" · "` in English, `"，"` in Chinese).
    pub group: &'static str,
}

/// The current locale's summary punctuation.
pub fn summary() -> Summary {
    Summary {
        verb: t!("rune.punctuation.summary.verb"),
        clause: t!("rune.punctuation.summary.clause"),
        group: t!("rune.punctuation.summary.group"),
    }
}

/// Whether `group` is written with its own surrounding spaces (`" · "`) rather than typed as
/// close punctuation (`"，"`): symbol separators get a fixed gap instead of literal spaces.
pub fn spaced(sep: &str) -> bool {
    sep.trim().len() != sep.len()
}

/// An identity for the current summary punctuation, so width caches keyed by font metrics also
/// invalidate when the locale changes.
pub fn stamp() -> u64 {
    let sep = summary();
    let mix = |a: &str, b: &str| (a.as_ptr() as usize as u64).wrapping_mul(31).wrapping_add(b.len() as u64);
    mix(sep.verb, sep.clause).wrapping_mul(0x9e37_79b9_7f4a_7c15) ^ mix(sep.group, sep.group)
}