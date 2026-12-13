//! Числовые замеры только внутри штатного теста команд в выпускном профиле.
use std::cell::Cell;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Instant;

static ACTIVE: AtomicBool = AtomicBool::new(false);
static STATS: LazyLock<Mutex<Stats>> = LazyLock::new(Mutex::default);
static WAITING: AtomicUsize = AtomicUsize::new(0);

// Только явно зарегистрированные тестовые папки. Поток команды отличается
// от потока теста. Регистрация снимается при выходе из текущего повтора.
static LAB_ROOTS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

pub(crate) struct Generated(PathBuf);

pub(crate) fn generated(dir: &tempfile::TempDir, root: &Path) -> Option<Generated> {
    if std::env::var("RHIZOMIND_START_LAB").as_deref() != Ok("1") {
        return None;
    }
    let root = dunce::canonicalize(root).unwrap();
    assert_eq!(
        root.parent().unwrap(),
        dunce::canonicalize(dir.path()).unwrap()
    );
    LAB_ROOTS.lock().unwrap().push(root.clone());
    Some(Generated(root))
}

impl Drop for Generated {
    fn drop(&mut self) {
        LAB_ROOTS.lock().unwrap().retain(|path| path != &self.0);
    }
}

pub(crate) fn start_lab_enabled(root: &Path) -> bool {
    LAB_ROOTS.lock().unwrap().iter().any(|path| path == root)
}

thread_local! {
    // Та же функция обновляет индекс в потоке наблюдателя. Измеряем только apply_own.
    static OWN_INDEX: Cell<bool> = const { Cell::new(false) };
}

#[derive(Default)]
struct Stats {
    phases: BTreeMap<&'static str, (u64, u64, u64)>,
    // Сколько других START уже ждали замок в момент завершения каждого append с sync.
    start_waiters: BTreeMap<usize, u64>,
}

pub(crate) struct WaitingStart;

impl WaitingStart {
    pub(crate) fn before_lock(sync: bool) -> Option<Self> {
        (sync && ACTIVE.load(Ordering::Relaxed)).then(|| {
            WAITING.fetch_add(1, Ordering::Relaxed);
            Self
        })
    }
}

impl Drop for WaitingStart {
    fn drop(&mut self) {
        WAITING.fetch_sub(1, Ordering::Relaxed);
    }
}

pub(super) struct Scope(&'static str, Option<Instant>);

impl Scope {
    pub(crate) fn new(label: &'static str) -> Self {
        let enabled =
            ACTIVE.load(Ordering::Relaxed) && (!label.starts_with("index.") || OWN_INDEX.get());
        if enabled && label == "own.index" {
            OWN_INDEX.set(true);
        }
        Self(label, enabled.then(Instant::now))
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        if let Some(start) = self.1 {
            let duration = start.elapsed().as_nanos() as u64;
            if self.0 == "own.index" {
                OWN_INDEX.set(false);
            }
            let waiting = (self.0 == "journal.start_io").then(|| WAITING.load(Ordering::Relaxed));
            let mut all = STATS.lock().unwrap();
            if let Some(count) = waiting {
                *all.start_waiters.entry(count).or_default() += 1;
            }
            let stats = all.phases.entry(self.0).or_default();
            stats.0 += 1;
            stats.1 += duration;
            stats.2 = stats.2.max(duration);
        }
    }
}

pub(crate) fn begin() {
    *STATS.lock().unwrap() = Stats::default();
    ACTIVE.store(
        std::env::var("RHIZOMIND_RELINK_PHASES").as_deref() == Ok("1"),
        Ordering::Relaxed,
    );
}

pub(crate) fn report(repeat: usize, notes: u32, total: f64) {
    if ACTIVE.swap(false, Ordering::Relaxed) {
        let stats = STATS.lock().unwrap();
        let series: BTreeMap<_, _> = stats
            .phases
            .iter()
            .map(|(label, &(count, sum, longest))| {
                (*label, (count, sum as f64 / 1e6, longest as f64 / 1e6))
            })
            .collect();
        eprintln!(
            "RELINK_PHASE {}",
            serde_json::json!({
                "repeat": repeat + 1, "notes": notes, "total_ms": total,
                "phases": series, "start_waiters": stats.start_waiters
            })
        );
    }
}
