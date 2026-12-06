//! Optional numeric profiling inside the existing release-mode command benchmark.
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Instant;

static ACTIVE: AtomicBool = AtomicBool::new(false);
static STATS: LazyLock<Mutex<BTreeMap<&'static str, (u64, u64, u64)>>> =
    LazyLock::new(Mutex::default);

pub(super) struct Scope(&'static str, Option<Instant>);

impl Scope {
    pub(crate) fn new(label: &'static str) -> Self {
        Self(label, ACTIVE.load(Ordering::Relaxed).then(Instant::now))
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        if let Some(start) = self.1 {
            let duration = start.elapsed().as_nanos() as u64;
            let mut all = STATS.lock().unwrap();
            let stats = all.entry(self.0).or_default();
            stats.0 += 1;
            stats.1 += duration;
            stats.2 = stats.2.max(duration);
        }
    }
}

pub(crate) fn begin() {
    STATS.lock().unwrap().clear();
    ACTIVE.store(
        std::env::var_os("RHIZOMIND_RELINK_PHASES").is_some(),
        Ordering::Relaxed,
    );
}

pub(crate) fn report(repeat: usize, what: &str, total: f64) {
    if ACTIVE.swap(false, Ordering::Relaxed) {
        let stats = STATS.lock().unwrap();
        let series: BTreeMap<_, _> = stats
            .iter()
            .map(|(label, &(count, sum, longest))| {
                (*label, (count, sum as f64 / 1e6, longest as f64 / 1e6))
            })
            .collect();
        eprintln!(
            "RELINK_PHASE {}",
            serde_json::json!({"repeat":repeat+1,"case":what,"total_ms":total,"phases":series})
        );
    }
}
