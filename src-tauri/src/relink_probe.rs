//! Диагностика одной команды entry_rename в тестовой сборке WebDriver.
//! Фиксированные метки; время относительно начала команды, часы монотонные.
//! Вложенные интервалы и интервалы разных работников могут перекрываться.
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

thread_local! {
    static CURRENT: RefCell<Option<Arc<Recording>>> = const { RefCell::new(None) };
}

pub(crate) struct Recording {
    sample: u8,
    start: Instant,
    stats: Mutex<Stats>,
}

#[derive(Default)]
struct Stats {
    phases: BTreeMap<&'static str, (u64, Duration, Duration)>,
    updated: Option<(Duration, Duration)>,
}

// Восстановить прежнюю привязку и при раннем возврате, и при раскрутке стека.
pub(crate) struct Attachment(Option<Arc<Recording>>);

impl Drop for Attachment {
    fn drop(&mut self) {
        CURRENT.replace(self.0.take());
    }
}

fn sample_for(root: &Path, sample: &[u8], picked: &Path) -> Option<u8> {
    let &[digit @ b'1'..=b'9'] = sample else {
        return None;
    };
    // Обе папки уже открыты тестом. Убираем допустимый Windows-префикс
    // лексически, не читая путь из окружения и не разрешая ссылки.
    let fixture_parent = root
        .parent()?
        .file_name()?
        .to_str()?
        .strip_prefix("rhizomind-perf-")?;
    let fixture = root.file_name()? == "Нагрузка 10000"
        && !fixture_parent.is_empty()
        && picked.is_absolute()
        && dunce::simplified(root) == dunce::simplified(picked);
    fixture.then_some(digit - b'0')
}

pub(crate) fn begin(root: &Path) -> Attachment {
    let sample = std::env::var("RHIZOMIND_E2E_RELINK_SAMPLE")
        .ok()
        .and_then(|s| {
            let picked = std::env::var_os(crate::windows::e2e::PICK_FOLDER_ENV)?;
            sample_for(root, s.as_bytes(), Path::new(&picked))
        });
    attach(sample.map(|sample| {
        Arc::new(Recording {
            sample,
            start: Instant::now(),
            stats: Mutex::default(),
        })
    }))
}

pub(crate) fn current() -> Option<Arc<Recording>> {
    CURRENT.with_borrow(Clone::clone)
}

pub(crate) fn attach(recording: Option<Arc<Recording>>) -> Attachment {
    Attachment(CURRENT.replace(recording))
}

pub(crate) struct Scope(Option<(Arc<Recording>, &'static str, Instant)>);

impl Scope {
    pub(crate) fn new(label: &'static str) -> Self {
        Self(current().map(|rec| (rec, label, Instant::now())))
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        let Some((rec, label, start)) = self.0.take() else {
            return;
        };
        let end = Instant::now();
        let elapsed = end.duration_since(start);
        let mut stats = rec.stats.lock().unwrap_or_else(|err| err.into_inner());
        let row = stats.phases.entry(label).or_default();
        row.0 += 1;
        row.1 += elapsed;
        row.2 = row.2.max(elapsed);
        if label == "publish.updated_emit" {
            stats.updated = Some((
                start.duration_since(rec.start),
                end.duration_since(rec.start),
            ));
        }
    }
}

pub(crate) fn report(sources: usize) -> Option<Value> {
    if sources != 100 {
        return None;
    }
    let rec = current()?;
    let total = rec.start.elapsed();
    let stats = rec.stats.lock().unwrap_or_else(|err| err.into_inner());
    let (before, after) = stats.updated?;
    let ms = |d: Duration| d.as_secs_f64() * 1_000.0;
    let phases: BTreeMap<_, _> = stats
        .phases
        .iter()
        .map(|(&label, &(count, sum, max))| (label, (count, ms(sum), ms(max))))
        .collect();
    Some(json!({
        "sample": rec.sample, "total_ms": ms(total),
        "updated_start_ms": ms(before), "updated_end_ms": ms(after), "phases": phases,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selected_root_and_single_sample_are_both_required() {
        let dir = tempfile::Builder::new()
            .prefix("rhizomind-perf-")
            .tempdir()
            .unwrap();
        let root = dunce::canonicalize(dir.path())
            .unwrap()
            .join("Нагрузка 10000");
        std::fs::create_dir(&root).unwrap();
        let ordinary = root.with_file_name("personal");
        assert_eq!(sample_for(&ordinary, b"3", &ordinary), None);
        let other = root.join("unrelated").join("Нагрузка 10000");
        assert_eq!(sample_for(&other, b"3", &other), None);
        for bad in [b"".as_slice(), b"0", b"10", b"01", b"x"] {
            assert_eq!(sample_for(&root, bad, &root), None);
        }
        assert_eq!(sample_for(&root, b"1", &root.join("other")), None);
        assert_eq!(sample_for(&root, b"1", Path::new(".")), None);
        assert_eq!(sample_for(&root, b"9", &root), Some(9));
        #[cfg(windows)]
        assert_eq!(
            sample_for(&root, b"2", &std::fs::canonicalize(&root).unwrap()),
            Some(2)
        );
    }

    #[test]
    fn unrelated_threads_cannot_contribute_to_the_profile() {
        let rec = Arc::new(Recording {
            sample: 1,
            start: Instant::now(),
            stats: Mutex::default(),
        });
        let _attachment = attach(Some(rec));
        std::thread::spawn(|| {
            assert!(current().is_none());
            drop(Scope::new("unrelated"));
        })
        .join()
        .unwrap();
        assert!(report(100).is_none());
        drop(Scope::new("publish.updated_emit"));
        assert!(report(99).is_none());
        let profile = report(100).unwrap();
        assert_eq!(profile["phases"].as_object().unwrap().len(), 1);
        assert_eq!(profile["phases"]["publish.updated_emit"][0], 1);
    }
}
