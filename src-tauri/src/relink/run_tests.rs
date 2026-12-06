//! Тесты 0.2-4.5: выполнение плана на настоящем хранилище во временной
//! папке — журнал, запись с проверкой версии, пропуски, повтор и доделка.

use std::path::{Path, PathBuf};

use super::*;
use crate::commands::{RelinkFailure, RelinkFailureReason, Settings};
use crate::index::VaultIndex;
use crate::links::Links;
use crate::own_writes::OwnWrites;
use crate::relink::{RelinkPlan, plan};
use crate::vault::{OpenOptions, Vault};

/// Хранилище во временной папке: `<tmp>/vault` — корень, `<tmp>/outside` —
/// за контуром.
struct Fx {
    dir: tempfile::TempDir,
    vault: Vault,
    own: OwnWrites,
}

fn vp(rel: &str) -> VaultPath {
    VaultPath::from_components(rel.split('/'))
}

impl Fx {
    fn new(files: &[(&str, &[u8])]) -> Self {
        let dir = tempfile::tempdir().expect("временная папка");
        std::fs::create_dir(dir.path().join("vault")).expect("корень");
        std::fs::create_dir(dir.path().join("outside")).expect("снаружи");
        std::fs::write(dir.path().join("outside/secret.md"), "секрет\n").expect("секрет");
        let own = OwnWrites::new();
        let vault = Vault::open_with(
            &dir.path().join("vault"),
            OpenOptions {
                own_writes: own.clone(),
                ..Default::default()
            },
        )
        .expect("хранилище");
        let fx = Self { dir, vault, own };
        for (rel, bytes) in files {
            fx.put(rel, bytes);
        }
        fx
    }

    fn root(&self) -> PathBuf {
        self.dir.path().join("vault")
    }

    fn outside(&self) -> PathBuf {
        self.dir.path().join("outside")
    }

    fn file(&self, rel: &str) -> PathBuf {
        rel.split('/')
            .fold(self.root(), |path, part| path.join(part))
    }

    fn journal(&self) -> PathBuf {
        self.root().join(".rhizomind").join("link-update.json")
    }

    fn put(&self, rel: &str, bytes: impl AsRef<[u8]>) {
        let path = self.file(rel);
        std::fs::create_dir_all(path.parent().expect("папка")).expect("папки");
        std::fs::write(path, bytes).expect("запись");
    }

    fn bytes(&self, rel: &str) -> Vec<u8> {
        std::fs::read(self.file(rel)).expect("чтение")
    }

    fn text(&self, rel: &str) -> String {
        String::from_utf8(self.bytes(rel)).expect("utf-8")
    }

    fn links(&self) -> Links {
        Links::new(self.vault.notes().expect("заметки"))
    }

    fn index(&self) -> VaultIndex {
        let notes = self.vault.notes().expect("заметки");
        VaultIndex::from_entries(notes.iter().filter_map(|note| {
            crate::index::read_entry(&self.vault, note)
                .ok()
                .map(|entry| (note.path.clone(), entry))
        }))
    }

    /// Переименования на диске по очереди и план по состоянию «до».
    fn rename(&self, steps: &[(&str, &str)]) -> (RelinkPlan, Vec<PathRename>) {
        let before = self.links();
        let index = self.index();
        let mut renames = Vec::new();
        for (from, new_name) in steps {
            let to = self
                .vault
                .rename(&vp(from), new_name)
                .expect("переименование");
            renames.push(PathRename { from: vp(from), to });
        }
        (plan(&index, &before, &renames, &[]), renames)
    }

    fn run(&self, plan: &RelinkPlan, renames: &[PathRename]) -> RunReport {
        let links = self.links();
        run(&self.vault, &links.view(), plan, renames, &mut |_, _| {})
    }

    fn resume(&self) -> Option<RunReport> {
        let links = self.links();
        resume_on_open(&self.vault, &links, &mut |_, _| {})
    }

    fn reopen(&mut self) {
        self.own = OwnWrites::new();
        self.vault = Vault::open_with(
            &self.root(),
            OpenOptions {
                own_writes: self.own.clone(),
                ..Default::default()
            },
        )
        .expect("хранилище");
    }

    /// Все файлы под временной папкой (хранилище и «снаружи»), кроме
    /// временных файлов записи, с содержимым.
    fn snapshot(&self) -> Vec<(PathBuf, Vec<u8>)> {
        let mut out = Vec::new();
        walk(self.dir.path(), &mut out);
        let base = self.dir.path().to_path_buf();
        out.retain(|(path, _)| {
            let rel = path.strip_prefix(&base).expect("внутри временной папки");
            !rel.starts_with(Path::new("vault").join(".rhizomind").join("tmp"))
        });
        assert!(!out.is_empty(), "снимок не пуст");
        out.sort();
        out
    }
}

fn walk(dir: &Path, out: &mut Vec<(PathBuf, Vec<u8>)>) {
    for entry in std::fs::read_dir(dir).expect("папка").flatten() {
        let path = entry.path();
        let kind = entry.file_type().expect("вид");
        if kind.is_dir() {
            walk(&path, out);
        } else if kind.is_file() {
            out.push((path.clone(), std::fs::read(&path).expect("файл")));
        } else {
            out.push((path, b"<link>".to_vec()));
        }
    }
}

fn failed(path: &str, reason: RelinkFailureReason) -> RelinkFailure {
    RelinkFailure {
        path: vp(path),
        reason,
    }
}

fn updated_paths(report: &RunReport) -> Vec<String> {
    let mut paths: Vec<String> = report
        .updated
        .iter()
        .map(|(path, _)| path.components().join("/"))
        .collect();
    paths.sort();
    paths
}

fn retry_paths(report: &RunReport) -> Vec<String> {
    report
        .retry
        .notes
        .iter()
        .map(|note| note.path.components().join("/"))
        .collect()
}

/// Базовое хранилище: «Встреча» и «Список» со ссылкой на неё.
fn meeting(extra: &[(&str, &[u8])]) -> Fx {
    let mut files: Vec<(&str, &[u8])> = vec![
        ("Встреча.md", "# Встреча\n".as_bytes()),
        ("Список.md", "до [[Встреча]] после\n".as_bytes()),
    ];
    files.extend_from_slice(extra);
    Fx::new(&files)
}

fn file_link(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("ссылка на файл");
    #[cfg(windows)]
    std::os::windows::fs::symlink_file(target, link).expect("ссылка на файл");
}

#[cfg(windows)]
fn group_fixture() -> (Fx, RelinkPlan, Vec<PathRename>) {
    let fx = meeting(&[]);
    for i in 0..20 {
        fx.put(&format!("A{i:02}.md"), "[[Встреча]]");
    }
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    (fx, plan, renames)
}

#[cfg(windows)]
#[test]
fn group_append_errors_keep_every_note_at_its_original_bytes() {
    use crate::vault::{AppendFailure, ServiceAppend};
    for failure in [
        AppendFailure::BeforeWrite,
        AppendFailure::DuringBatch,
        AppendFailure::Sync,
    ] {
        let (fx, plan, renames) = group_fixture();
        let before: Vec<_> = plan
            .notes
            .iter()
            .map(|note| fx.text(&note.path.components().join("/")))
            .collect();
        ServiceAppend::fail_next_append(failure);
        let report = fx.run(&plan, &renames);
        assert!(report.updated.is_empty());
        assert_eq!(report.failed.len(), plan.note_count());
        assert!(
            report
                .failed
                .iter()
                .all(|f| f.reason == RelinkFailureReason::Io)
        );
        for (note, original) in plan.notes.iter().zip(before) {
            assert_eq!(fx.text(&note.path.components().join("/")), original);
        }
    }
}

#[cfg(windows)]
#[test]
fn journal_after_partial_batch_reopens_at_last_complete_mark() {
    use crate::vault::{AppendFailure, ServiceAppend};
    let (fx, plan, renames) = group_fixture();
    let writer = journal::start(&fx.vault, &renames, &plan.notes).unwrap();
    let before = blake3::hash(b"a").to_hex().to_string();
    let after = blake3::hash(b"b").to_hex().to_string();
    ServiceAppend::fail_next_append(AppendFailure::DuringBatch);
    assert!(
        writer
            .started_together((0..4).map(|n| (n, before.as_str(), after.as_str())))
            .is_err()
    );
    let partial = std::fs::read(fx.journal()).unwrap();
    assert_eq!(partial.last(), Some(&b'{'));
    assert!(writer.started(4, &before, &after).is_err());
    writer.done(4);
    drop(writer);
    assert_eq!(std::fs::read(fx.journal()).unwrap(), partial);
    let Read::Found(log) = journal::read(&fx.vault) else {
        panic!("журнал после короткой записи")
    };
    assert_eq!(log.started.len(), 1);
    assert!(log.started.contains_key(&0));
    let writer = journal::reopen(&fx.vault, &log).unwrap();
    writer.started(4, &before, &after).unwrap();
    drop(writer);
    let Read::Found(log) = journal::read(&fx.vault) else {
        panic!("починенный журнал")
    };
    assert_eq!(log.started.len(), 2);
    assert!(log.started.contains_key(&4));
}

#[cfg(windows)]
#[test]
fn group_marks_survive_a_stop_before_replacements_and_resume_mixed_states() {
    let (mut fx, plan, renames) = group_fixture();
    journal::after_start_sync(|| panic!("остановка после сброса журнала"));
    let stop = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| fx.run(&plan, &renames)));
    assert!(stop.is_err());
    let Read::Found(log) = journal::read(&fx.vault) else {
        panic!("журнал после остановки")
    };
    assert_eq!(log.started.len(), 4);
    assert!(log.done.is_empty());
    for note in &plan.notes[..4] {
        assert_eq!(fx.text(&note.path.components().join("/")), "[[Встреча]]");
    }
    let first = plan.notes[0].path.components().join("/");
    let edited = plan.notes[3].path.components().join("/");
    // Состояние после двух отдельных действий до перезапуска: одна замена
    // уже прошла, другую заметку пользователь поправил снаружи.
    fx.put(&first, "[[Планёрка]]");
    fx.put(&edited, "чужая правка [[Встреча]]");
    fx.reopen();
    let recovered = fx.resume().expect("доделка");
    assert_eq!(
        recovered.failed,
        [failed(&edited, RelinkFailureReason::Conflict)]
    );
    assert_eq!(recovered.updated.len() + 1, plan.note_count());
    assert_eq!(fx.text(&edited), "чужая правка [[Встреча]]");
    assert_eq!(fx.text(&first), "[[Планёрка]]");
    assert!(recovered.retry.notes.is_empty());
}

#[cfg(windows)]
#[test]
fn group_with_gone_unchanged_and_oversized_peers_completes() {
    let (fx, plan, renames) = group_fixture();
    let paths: Vec<_> = plan.notes[..4]
        .iter()
        .map(|n| n.path.components().join("/"))
        .collect();
    std::fs::remove_file(fx.file(&paths[1])).expect("внешнее удаление");
    fx.put(&paths[2], "пользователь убрал ссылку");
    let suffix = "x".repeat(96 * 1024);
    fx.put(&paths[3], format!("[[Встреча]]\n{suffix}"));
    let report = fx.run(&plan, &renames);
    assert!(report.failed.is_empty());
    assert_eq!(report.updated.len() + 2, plan.note_count());
    assert_eq!(fx.text(&paths[0]), "[[Планёрка]]");
    assert!(!fx.file(&paths[1]).exists());
    assert_eq!(fx.text(&paths[2]), "пользователь убрал ссылку");
    assert_eq!(fx.text(&paths[3]), format!("[[Планёрка]]\n{suffix}"));
}

#[cfg(windows)]
#[test]
fn group_retry_records_hashes_for_the_fresh_external_edit() {
    let (fx, plan, renames) = group_fixture();
    let edited = plan.notes[3].path.components().join("/");
    let abs = fx.file(&edited);
    journal::after_start_sync(move || std::fs::write(abs, "позже [[Встреча]]").unwrap());
    crash_after(1);
    fx.run(&plan, &renames);
    let Read::Found(log) = journal::read(&fx.vault) else {
        panic!("журнал перед доделкой")
    };
    let pair = &log.started[&3];
    assert_eq!(pair.len(), 2);
    assert_eq!(
        pair[1].before,
        blake3::hash("позже [[Встреча]]".as_bytes())
            .to_hex()
            .to_string()
    );
    assert_eq!(
        pair[1].after,
        blake3::hash("позже [[Планёрка]]".as_bytes())
            .to_hex()
            .to_string()
    );
    assert_eq!(fx.text(&edited), "позже [[Планёрка]]");
}

#[cfg(windows)]
#[test]
fn interrupted_parallel_writes_preserve_external_edit_on_resume() {
    let mut fx = meeting(&[]);
    for i in 0..20 {
        fx.put(&format!("A{i:02}.md"), "[[Встреча]]");
    }
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    crash_after(1);
    fx.run(&plan, &renames);
    let Read::Found(journal) = journal::read(&fx.vault) else {
        panic!("после сбоя должен остаться читаемый журнал")
    };
    assert_eq!(journal.started.len(), 4);
    assert_eq!(
        journal::last_sync_count(),
        1,
        "четыре индивидуальные отметки сброшены вместе"
    );
    assert!(journal.done.is_empty());
    let edited = plan.notes[3].path.components().join("/");
    assert_eq!(fx.text(&edited), "[[Планёрка]]");
    fx.put(&edited, "Моя новая правка [[Встреча]]");

    fx.reopen();
    let report = fx.resume().expect("доделка по журналу");
    assert_eq!(
        report.failed,
        [failed(&edited, RelinkFailureReason::Conflict)]
    );
    assert!(report.retry.notes.is_empty());
    assert_eq!(report.updated.len(), plan.note_count() - 1);
    for note in &plan.notes {
        let path = note.path.components().join("/");
        if path == edited {
            assert_eq!(fx.text(&path), "Моя новая правка [[Встреча]]");
        } else {
            assert!(fx.text(&path).contains("[[Планёрка]]"), "{path}");
        }
    }
    assert!(!fx.journal().exists());
}

#[cfg(windows)]
#[test]
fn parallel_group_stops_before_a_repeated_name_and_keeps_it_pending() {
    let fx = meeting(&[]);
    for name in ["00/Ёлка.md", "01/План.md", "02/Е\u{308}лка.md"] {
        fx.put(name, "[[Встреча]]");
    }
    for n in 3..20 {
        fx.put(&format!("{n:02}/Сводка {n}.md"), "[[Встреча]]");
    }
    let (mut plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    plan.notes
        .sort_by(|a, b| a.path.components().cmp(b.path.components()));
    crash_after(1);
    fx.run(&plan, &renames);
    let Read::Found(journal) = journal::read(&fx.vault) else {
        panic!("журнал")
    };
    assert_eq!(journal.started.len(), 2);
    assert_eq!(fx.text("02/Е\u{308}лка.md"), "[[Встреча]]");
    let report = fx.resume().expect("доделка");
    assert!(report.failed.is_empty());
    assert_eq!(fx.text("02/Е\u{308}лка.md"), "[[Планёрка]]");
}

#[test]
fn parallel_peer_uses_the_configured_size_limit_for_large_notes() {
    let fx = meeting(&[]);
    for i in 0..19 {
        fx.put(&format!("A{i:02}.md"), "[[Встреча]]");
    }
    let suffix = "x".repeat(1024 * 1024);
    let allowed = format!("[[Встреча]]\n{suffix}");
    let oversize = format!("{allowed}!");
    fx.put("A01.md", &allowed);
    fx.put("A03.md", &oversize);
    fx.vault
        .write_settings(&Settings {
            max_edit_size_bytes: allowed.len() as u64,
            ..Settings::default()
        })
        .expect("предел редактирования");
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);

    let report = fx.run(&plan, &renames);

    assert_eq!(report.updated.len(), plan.note_count() - 1);
    assert_eq!(
        report.failed,
        [failed("A03.md", RelinkFailureReason::TooLarge)]
    );
    assert_eq!(fx.text("A01.md"), format!("[[Планёрка]]\n{suffix}"));
    assert_eq!(fx.text("A03.md"), oversize);
    assert!(!fx.journal().exists());
}

#[test]
fn parallel_writes_require_distinct_file_names_under_vault_rules() {
    assert!(!independent_names(&vp("A/I.md"), &vp("B/ı.MD")));
    assert!(!independent_names(&vp("Й.md"), &vp("И\u{306}.md")));
    assert!(independent_names(&vp("А.md"), &vp("Б.md")));
}

fn dir_link(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("ссылка на папку");
    #[cfg(windows)]
    std::os::windows::fs::symlink_dir(target, link).expect("ссылка на папку");
}

#[test]
fn rewrites_links_and_removes_the_journal() {
    let fx = meeting(&[(
        "Другая.md",
        "[[Встреча|встречи]] и [[Встреча#Итоги]]\r\n".as_bytes(),
    )]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);

    let report = fx.run(&plan, &renames);

    assert_eq!(fx.text("Список.md"), "до [[Планёрка]] после\n");
    assert_eq!(
        fx.text("Другая.md"),
        "[[Планёрка|встречи]] и [[Планёрка#Итоги]]\r\n"
    );
    assert_eq!(updated_paths(&report), ["Другая.md", "Список.md"]);
    assert!(report.failed.is_empty());
    assert!(report.retry.notes.is_empty());
    assert!(!fx.journal().exists(), "журнал удалён в конце");
    let outcome = report.outcome(None);
    assert_eq!((outcome.updated, outcome.failed.len()), (2, 0));
}

#[test]
fn external_edit_between_read_and_write_retried() {
    let fx = meeting(&[]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    let path = fx.file("Список.md");
    crate::vault::atomic::after_temp_written(Box::new(move || {
        std::fs::write(&path, "до [[Встреча]] после\nчужая правка\n").expect("правка");
    }));

    let report = fx.run(&plan, &renames);

    assert_eq!(
        fx.text("Список.md"),
        "до [[Планёрка]] после\nчужая правка\n",
        "чужая правка сохранена, ссылка переписана на свежем тексте"
    );
    assert_eq!(updated_paths(&report), ["Список.md"]);
    assert!(report.failed.is_empty());
    let names: Vec<_> = std::fs::read_dir(fx.root())
        .expect("корень")
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n != ".rhizomind")
        .collect();
    assert_eq!(names.len(), 2, "копий конфликта нет: {names:?}");
}

/// Снаружи меняют файл после каждой подготовки записи.
fn edit_after_every_temp(path: PathBuf, left: usize) {
    if left == 0 {
        return;
    }
    crate::vault::atomic::after_temp_written(Box::new(move || {
        let mut text = std::fs::read_to_string(&path).expect("чтение");
        text.push_str("правка\n");
        std::fs::write(&path, text).expect("правка");
        edit_after_every_temp(path, left - 1);
    }));
}

#[test]
fn three_retries_then_busy() {
    let fx = meeting(&[]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    edit_after_every_temp(fx.file("Список.md"), 3);

    let report = fx.run(&plan, &renames);

    assert_eq!(
        fx.text("Список.md"),
        "до [[Встреча]] после\nправка\nправка\nправка\n",
        "все чужие правки на месте, файл не переписан"
    );
    assert_eq!(
        report.failed,
        [failed("Список.md", RelinkFailureReason::Busy)]
    );
    assert_eq!(retry_paths(&report), ["Список.md"]);
    assert!(report.updated.is_empty());
    assert!(!fx.journal().exists());
}

#[test]
fn too_large_skipped() {
    let mut big = "[[Встреча]]\n".as_bytes().to_vec();
    big.extend(std::iter::repeat_n(b'x', 1024 * 1024 + 10));
    let fx = meeting(&[("Большая.md", &big)]);
    fx.vault
        .write_settings(&Settings {
            max_edit_size_bytes: 1024 * 1024,
            ..Settings::default()
        })
        .expect("настройки");
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    assert_eq!(plan.note_count(), 2, "большая заметка в плане");

    let report = fx.run(&plan, &renames);

    assert_eq!(fx.bytes("Большая.md"), big, "не тронута");
    assert_eq!(
        report.failed,
        [failed("Большая.md", RelinkFailureReason::TooLarge)]
    );
    assert_eq!(updated_paths(&report), ["Список.md"]);
    assert!(report.retry.notes.is_empty(), "не повторяется");
}

#[test]
fn not_utf8_skipped() {
    let broken = b"[[\xD0\x92\xD1\x81\xD1\x82\xD1\x80\xD0\xB5\xD1\x87\xD0\xB0]] \xFF\n";
    let fx = meeting(&[("Битая.md", broken)]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    assert_eq!(plan.note_count(), 2, "битая заметка в плане");

    let report = fx.run(&plan, &renames);

    assert_eq!(fx.bytes("Битая.md"), broken, "не тронута");
    assert_eq!(
        report.failed,
        [failed("Битая.md", RelinkFailureReason::NotUtf8)]
    );
    assert!(report.retry.notes.is_empty(), "не повторяется");
}

fn set_readonly(path: &Path, readonly: bool) {
    let mut permissions = std::fs::metadata(path).expect("мета").permissions();
    #[allow(clippy::permissions_set_readonly_false)]
    permissions.set_readonly(readonly);
    std::fs::set_permissions(path, permissions).expect("права");
}

#[test]
fn readonly_skipped() {
    let fx = meeting(&[]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    set_readonly(&fx.file("Список.md"), true);

    let report = fx.run(&plan, &renames);

    set_readonly(&fx.file("Список.md"), false);
    assert_eq!(fx.text("Список.md"), "до [[Встреча]] после\n");
    assert_eq!(
        report.failed,
        [failed("Список.md", RelinkFailureReason::Busy)]
    );
    assert_eq!(retry_paths(&report), ["Список.md"]);
}

#[test]
fn retry_only_busy_and_io() {
    let mut big = "[[Встреча]]\n".as_bytes().to_vec();
    big.extend(std::iter::repeat_n(b'x', 1024 * 1024 + 10));
    let broken = b"[[\xD0\x92\xD1\x81\xD1\x82\xD1\x80\xD0\xB5\xD1\x87\xD0\xB0]] \xFF\n";
    let fx = meeting(&[("Большая.md", &big), ("Битая.md", broken)]);
    fx.vault
        .write_settings(&Settings {
            max_edit_size_bytes: 1024 * 1024,
            ..Settings::default()
        })
        .expect("настройки");
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    set_readonly(&fx.file("Список.md"), true);

    let first = fx.run(&plan, &renames);

    assert_eq!(first.failed.len(), 3, "{:?}", first.failed);
    assert_eq!(retry_paths(&first), ["Список.md"], "только занятые");
    let outcome = first.outcome(None);
    assert_eq!(outcome.failed.len(), 3);

    // Файл освободили и поправили снаружи: ссылки находятся заново.
    set_readonly(&fx.file("Список.md"), false);
    fx.put(
        "Список.md",
        "новое [[Встреча]] начало\nдо [[Встреча]] после\n",
    );
    let second = fx.run(&first.retry, &renames);

    assert_eq!(
        fx.text("Список.md"),
        "новое [[Планёрка]] начало\nдо [[Планёрка]] после\n"
    );
    assert_eq!(updated_paths(&second), ["Список.md"]);
    assert!(second.failed.is_empty());
    assert_eq!(fx.bytes("Большая.md"), big);
    assert_eq!(fx.bytes("Битая.md"), broken);
}

#[test]
fn crash_midway_resumed_on_open() {
    let fx_files: Vec<(String, String)> = (1..=4)
        .map(|i| (format!("Заметка {i}.md"), format!("{i}: [[Встреча]]\n")))
        .collect();
    let files: Vec<(&str, &[u8])> = fx_files
        .iter()
        .map(|(p, t)| (p.as_str(), t.as_bytes()))
        .collect();
    let mut fx = meeting(&files);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    assert_eq!(plan.note_count(), 5);

    crash_after(2);
    let partial = fx.run(&plan, &renames);
    assert_eq!(partial.updated.len(), 2, "упали после двух заметок");
    assert!(fx.journal().is_file(), "журнал остался");

    fx.reopen();
    let report = fx.resume().expect("доделка");

    for (path, _) in &fx_files {
        assert!(
            fx.text(path).contains("[[Планёрка]]"),
            "{path}: {}",
            fx.text(path)
        );
    }
    assert_eq!(fx.text("Список.md"), "до [[Планёрка]] после\n");
    assert!(report.failed.is_empty());
    assert!(!fx.journal().exists(), "журнала нет");
    assert!(fx.resume().is_none(), "второй раз доделывать нечего");
}

/// Перестановка папок: новая цель одной ссылки совпадает со старой целью
/// другой в той же заметке (ревью 0.2-4.3, «Для 4.5 и 4.6»).
#[test]
fn resume_rewrites_only_still_old_targets() {
    let both = "[[Альфа/Встреча]] и [[Бета/Встреча]]\n";
    let mut fx = Fx::new(&[
        ("Альфа/Встреча.md", b"# A\n"),
        ("Бета/Встреча.md", b"# B\n"),
        ("X.md", both.as_bytes()),
        ("Y.md", both.as_bytes()),
        ("Z.md", both.as_bytes()),
    ]);
    let (plan, renames) = fx.rename(&[("Альфа", "Гамма"), ("Бета", "Альфа")]);
    assert_eq!(plan.note_count(), 3);

    crash_after(1);
    fx.run(&plan, &renames);
    let done = "[[Гамма/Встреча]] и [[Альфа/Встреча]]\n";
    assert_eq!(fx.text("X.md"), done, "X записана до падения");
    // Пока программа была закрыта, пользователь сам поправил одну ссылку в Z.
    fx.put("Z.md", "[[Гамма/Встреча]] и [[Бета/Встреча]] правка\n");

    fx.reopen();
    let report = fx.resume().expect("доделка");

    assert_eq!(
        fx.text("X.md"),
        done,
        "записанная заметка не переписана снова"
    );
    assert_eq!(fx.text("Y.md"), done);
    assert_eq!(
        fx.text("Z.md"),
        "[[Гамма/Встреча]] и [[Альфа/Встреча]] правка\n"
    );
    assert!(report.failed.is_empty());
    assert!(!fx.journal().exists());
}

#[test]
fn own_writes_recorded_no_external_event() {
    let fx = meeting(&[("Другая.md", "[[Встреча]]\n".as_bytes())]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);

    let report = fx.run(&plan, &renames);

    assert_eq!(report.updated.len(), 2);
    for (path, version) in &report.updated {
        let abs = fx.file(&path.components().join("/"));
        assert!(
            fx.own.contains(path, &version.hash, version.size),
            "{path:?}: своя версия в журнале"
        );
        assert!(
            fx.own.is_own(path, &abs),
            "{path:?}: наблюдатель узнает свою запись"
        );
        let on_disk = blake3::hash(&std::fs::read(&abs).expect("файл"))
            .to_hex()
            .to_string();
        assert_eq!(on_disk, version.hash);
    }
}

#[test]
fn journal_never_outside_service_dir() {
    // Во время выполнения журнал — только `.rhizomind/link-update.json`;
    // после — нигде; файлов вне `.rhizomind/` не прибавилось.
    let fx = meeting(&[("Другая.md", "[[Встреча]]\n".as_bytes())]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    let before: Vec<PathBuf> = fx.snapshot().into_iter().map(|(p, _)| p).collect();
    let journal = fx.journal();
    let mut seen = 0;
    let links = fx.links();
    run(&fx.vault, &links.view(), &plan, &renames, &mut |_, _| {
        assert!(journal.is_file(), "журнал в служебной папке");
        seen += 1;
    });
    assert!(seen > 0);
    let after: Vec<PathBuf> = fx.snapshot().into_iter().map(|(p, _)| p).collect();
    assert_eq!(before, after, "новых файлов нет, журнал удалён");

    // Журнал подменён ссылкой наружу: ни записи, ни чтения через неё.
    let fx = meeting(&[]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    let target = fx.outside().join("journal.json");
    std::fs::write(&target, "{}").expect("цель");
    file_link(&target, &fx.journal());
    let snapshot = fx.snapshot();

    let report = fx.run(&plan, &renames);

    assert_eq!(fx.snapshot(), snapshot, "ничего не записано");
    assert_eq!(
        report.failed,
        [failed("Список.md", RelinkFailureReason::Io)]
    );
    assert_eq!(retry_paths(&report), ["Список.md"]);
    assert!(fx.resume().is_none());
    assert_eq!(fx.snapshot(), snapshot, "доделка не читает ссылку наружу");
}

/// Подменённый журнал — недоверенные данные: без паники, без записи вне
/// хранилища и в служебную папку, только ссылки, которые после правки
/// однозначно ведут на заметку из журнала.
#[test]
fn forged_journal_is_untrusted() {
    let fx = meeting(&[("Планёрка.md", "# П\n".as_bytes())]);
    fx.vault
        .write_settings(&Settings::default())
        .expect("настройки");
    dir_link(&fx.outside(), &fx.file("Наружу"));
    let link = |path: &str, old: &str, new: &str, to: &str| {
        let path: Vec<&str> = path.split('/').collect();
        let to: Vec<&str> = to.split('/').collect();
        serde_json::json!({
            "path": path,
            "links": [{ "old_target": old, "new_target": new, "points_to": to }],
        })
    };
    let journal = |notes: Vec<serde_json::Value>| {
        let mut bytes = serde_json::to_vec(&serde_json::json!({
            "format_version": 1,
            "renames": [],
            "notes": notes,
        }))
        .expect("json");
        bytes.push(b'\n');
        bytes
    };
    let with_marks = |marks: &str| {
        let mut bytes = journal(vec![link(
            "Список.md",
            "Встреча",
            "Планёрка",
            "Планёрка.md",
        )]);
        bytes.extend_from_slice(marks.as_bytes());
        bytes
    };
    let mut huge = vec![b' '; 33 * 1024 * 1024];
    huge.extend_from_slice(b"{}");
    let cases: Vec<Vec<u8>> = vec![
        b"not json".to_vec(),
        b"[1,2,3]".to_vec(),
        br#"{"format_version": 2, "renames": [], "notes": []}"#.to_vec(),
        br#"{"format_version": [1,1,1,1,1,1,1,1], "renames": [], "notes": []}"#.to_vec(),
        br#"{"format_version": 1, "renames": [], "notes": [], "x": 1}"#.to_vec(),
        // Прежний формат с полем `writing` — лишнее поле.
        br#"{"format_version": 1, "renames": [], "writing": null, "notes": []}"#.to_vec(),
        // Испорченная строка отметки в середине — журнал не годится.
        with_marks("мусор\n{\"done\":0}\n"),
        // Отметка о заметке, которой нет в заголовке.
        with_marks("{\"done\":7}\n"),
        with_marks("{\"start\":{\"note\":99,\"before\":\"a\",\"after\":\"b\"}}\n"),
        // Неизвестный вид отметки.
        with_marks("{\"undo\":0}\n"),
        huge,
        journal(vec![
            link("../outside/secret.md", "Встреча", "Планёрка", "Планёрка.md"),
            link("..", "Встреча", "Планёрка", "Планёрка.md"),
            link(
                ".rhizomind/settings.json",
                "Встреча",
                "Планёрка",
                "Планёрка.md",
            ),
            link("Наружу/secret.md", "секрет", "Планёрка", "Планёрка.md"),
            link("", "Встреча", "Планёрка", "Планёрка.md"),
            // Новая цель не ведёт туда, куда должна, — не переписывается.
            link("Список.md", "Встреча", "Другое", "Планёрка.md"),
            link("Список.md", "Встреча", "Встреча", "Планёрка.md"),
        ]),
    ];
    for (i, bytes) in cases.into_iter().enumerate() {
        std::fs::write(fx.journal(), &bytes).expect("журнал");
        let snapshot = fx.snapshot();

        let _ = fx.resume();

        let mut after = fx.snapshot();
        let journal_path = fx.journal();
        let expected: Vec<_> = snapshot
            .into_iter()
            .filter(|(p, _)| *p != journal_path)
            .collect();
        after.retain(|(p, _)| *p != journal_path);
        assert_eq!(after, expected, "случай {i}: ничего не изменилось");
        assert!(!fx.journal().exists(), "случай {i}: журнал убран");
    }
    assert_eq!(
        std::fs::read(fx.outside().join("secret.md")).expect("секрет"),
        "секрет\n".as_bytes()
    );
}

/// Дата создания сохраняется (ADR 0006, уточнение 25.10.2026): на Windows —
/// `ReplaceFileW`. На Linux дату создания не задать — тест только для
/// Windows (CI `windows-latest`), не `ignore`: шаг CI с `--ignored` на
/// Linux его бы запустил.
#[cfg(windows)]
#[test]
fn creation_date_preserved() {
    let fx = meeting(&[]);
    let created = std::fs::metadata(fx.file("Список.md"))
        .expect("мета")
        .created()
        .expect("дата создания");
    std::thread::sleep(std::time::Duration::from_millis(50));
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);

    let report = fx.run(&plan, &renames);

    assert_eq!(updated_paths(&report), ["Список.md"]);
    assert_eq!(
        std::fs::metadata(fx.file("Список.md"))
            .expect("мета")
            .created()
            .expect("дата создания"),
        created
    );
}

/// Файл, открытый другой программой без общего доступа (`share_mode(0)`,
/// как Word или Excel держат свои файлы), — `busy`: файл не тронут, его можно
/// повторить. Только Windows: на Linux такого запрета нет.
#[cfg(windows)]
#[test]
fn busy_file_on_windows_skipped_untouched() {
    use std::os::windows::fs::OpenOptionsExt;
    let fx = meeting(&[]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    let before = fx.bytes("Список.md");
    let links = fx.links();
    let holder = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(fx.file("Список.md"))
        .expect("чужая программа открыла файл");

    let report = run(&fx.vault, &links.view(), &plan, &renames, &mut |_, _| {});

    drop(holder);
    assert_eq!(
        report.failed,
        [failed("Список.md", RelinkFailureReason::Busy)]
    );
    assert_eq!(retry_paths(&report), ["Список.md"]);
    assert_eq!(fx.bytes("Список.md"), before, "не испорчен");
    assert!(!fx.journal().exists());
}

/// Ссылка с прежней целью, которая и так однозначно ведёт на нужную
/// заметку (вторую «Встречу» удалили, пока программа была закрыта), при
/// доделке не переписывается: лишней правки текста пользователя нет.
#[test]
fn resume_leaves_links_that_already_lead_there() {
    let fx = Fx::new(&[
        ("Папка/Встреча.md", b"# B\n"),
        ("Список.md", "[[Встреча]] и [[Встреча]]\n".as_bytes()),
    ]);
    let plan = [crate::relink::NotePlan {
        path: vp("Список.md"),
        links: vec![crate::relink::PlannedLink {
            old_target: "Встреча".into(),
            new_target: "Папка/Встреча".into(),
            points_to: vp("Папка/Встреча.md"),
        }],
    }];
    drop(crate::relink::journal::start(&fx.vault, &[], &plan).expect("журнал"));

    let report = fx.resume().expect("доделка");

    assert_eq!(fx.text("Список.md"), "[[Встреча]] и [[Встреча]]\n");
    assert!(report.updated.is_empty() && report.failed.is_empty());
    assert!(!fx.journal().exists());
}

/// Пользователь поправил заметку, записанную прямо перед падением, до
/// следующего открытия: на диске ни прочитанное, ни записанное содержимое.
/// Переписывать вслепую нельзя (после перестановки папок `[[Альфа/Встреча]]`
/// стала бы `[[Гамма/Встреча]]`) — заметка в `failed`, текст пользователя как
/// есть, повтора нет (найдено QA 0.2-4.5).
#[test]
fn user_edited_written_note_not_rewritten_on_resume() {
    let both = "[[Альфа/Встреча]] и [[Бета/Встреча]]\n";
    let mut fx = Fx::new(&[
        ("Альфа/Встреча.md", b"# A\n"),
        ("Бета/Встреча.md", b"# B\n"),
        ("X.md", both.as_bytes()),
        ("Y.md", both.as_bytes()),
    ]);
    let (plan, renames) = fx.rename(&[("Альфа", "Гамма"), ("Бета", "Альфа")]);
    crash_after(1);
    fx.run(&plan, &renames);
    let done = "[[Гамма/Встреча]] и [[Альфа/Встреча]]\n";
    let edited = format!("{done}ещё\n");
    fx.put("X.md", &edited);

    fx.reopen();
    let report = fx.resume().expect("доделка");

    assert_eq!(fx.text("X.md"), edited, "ссылка не переписана второй раз");
    assert_eq!(fx.text("Y.md"), done);
    assert_eq!(
        report.failed,
        [failed("X.md", RelinkFailureReason::Conflict)]
    );
    assert!(report.retry.notes.is_empty(), "вслепую не повторяется");
    assert!(!fx.journal().exists());
}

/// Отметка о начале записи есть, а замены не было (падение между ними): на
/// диске прочитанное содержимое — заметка переписывается доделкой.
#[test]
fn started_but_not_replaced_rewritten_on_resume() {
    let mut fx = meeting(&[("Другая.md", "[[Встреча]]\n".as_bytes())]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    let index = plan
        .notes
        .iter()
        .position(|n| n.path == vp("Список.md"))
        .expect("в плане");
    let before = blake3::hash(&fx.bytes("Список.md")).to_hex().to_string();
    let writer = crate::relink::journal::start(&fx.vault, &renames, &plan.notes).expect("журнал");
    writer
        .started(index, &before, "чужой-хэш")
        .expect("отметка");
    drop(writer);

    fx.reopen();
    let report = fx.resume().expect("доделка");

    assert_eq!(fx.text("Список.md"), "до [[Планёрка]] после\n");
    assert_eq!(fx.text("Другая.md"), "[[Планёрка]]\n");
    assert!(report.failed.is_empty());
}

/// Оборванная последняя строка отметки (падение посреди дописывания)
/// отбрасывается; доделка проходит.
#[test]
fn torn_last_mark_line_is_dropped() {
    let mut fx = meeting(&[
        ("A.md", "[[Встреча]]\n".as_bytes()),
        ("B.md", "[[Встреча]]\n".as_bytes()),
    ]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    crash_after(1);
    fx.run(&plan, &renames);
    let mut bytes = std::fs::read(fx.journal()).expect("журнал");
    bytes.extend_from_slice(br#"{"start":{"note":2,"bef"#);
    std::fs::write(fx.journal(), bytes).expect("журнал");

    fx.reopen();
    let report = fx.resume().expect("доделка");

    for path in ["A.md", "B.md"] {
        assert_eq!(fx.text(path), "[[Планёрка]]\n", "{path}");
    }
    assert_eq!(fx.text("Список.md"), "до [[Планёрка]] после\n");
    assert!(report.failed.is_empty());
    assert!(!fx.journal().exists());
}

/// Оборванная отметка предыдущего падения не должна портить отметки первой
/// доделки, если та тоже прервётся: следующее открытие завершает весь план.
#[test]
fn torn_tail_and_interrupted_resume_are_resumed_again() {
    use std::sync::{Arc, Mutex};

    let mut fx = meeting(&[
        ("A.md", "[[Встреча]]\n".as_bytes()),
        ("B.md", "[[Встреча]]\n".as_bytes()),
        ("C.md", "[[Встреча]]\n".as_bytes()),
    ]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    assert_eq!(plan.note_count(), 4);
    crash_after(1);
    let first = fx.run(&plan, &renames);
    assert_eq!(updated_paths(&first), vec!["A.md"]);
    assert_eq!(fx.text("A.md"), "[[Планёрка]]\n");
    assert_eq!(fx.text("B.md"), "[[Встреча]]\n");
    assert_eq!(fx.text("C.md"), "[[Встреча]]\n");
    assert!(fx.journal().is_file());
    let mut bytes = std::fs::read(fx.journal()).expect("журнал");
    bytes.extend_from_slice(br#"{"done":"#);
    std::fs::write(fx.journal(), bytes).expect("оборванная последняя отметка");

    fx.reopen();
    let writes = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&writes);
    fx.own.observe(Box::new(move |path, _, _| {
        seen.lock().expect("записи").push(path.clone())
    }));
    crash_after(2);
    let interrupted = fx.resume().expect("первая доделка");
    assert_eq!(updated_paths(&interrupted), vec!["A.md", "B.md"]);
    assert!(interrupted.failed.is_empty());
    assert_eq!(
        *writes.lock().expect("записи"),
        vec![vp("B.md")],
        "A уже записана до первого падения"
    );
    assert_eq!(fx.text("B.md"), "[[Планёрка]]\n");
    assert_eq!(
        fx.text("C.md"),
        "[[Встреча]]\n",
        "первая доделка не завершена"
    );
    assert_eq!(fx.text("Список.md"), "до [[Встреча]] после\n");
    assert!(fx.journal().is_file(), "после второго падения журнал нужен");

    fx.reopen();
    let seen = Arc::clone(&writes);
    fx.own.observe(Box::new(move |path, _, _| {
        seen.lock().expect("записи").push(path.clone())
    }));
    let finished = fx
        .resume()
        .expect("второе открытие доделывает оставшиеся ссылки");
    assert!(finished.failed.is_empty());
    for path in ["A.md", "B.md", "C.md"] {
        assert_eq!(fx.text(path), "[[Планёрка]]\n", "{path}");
    }
    assert_eq!(fx.text("Список.md"), "до [[Планёрка]] после\n");
    assert_eq!(
        *writes.lock().expect("записи"),
        vec![vp("B.md"), vp("C.md"), vp("Список.md")],
        "готовые заметки повторно не записаны"
    );
    assert!(!fx.journal().exists(), "весь план завершён, журнал удалён");
    assert!(fx.resume().is_none(), "доделывать больше нечего");
}
#[test]
fn torn_hardlinked_journal_is_refused_without_repair_or_note_writes() {
    let mut fx = meeting(&[("A.md", "[[Встреча]]\n".as_bytes())]);
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    crash_after(1);
    fx.run(&plan, &renames);
    let mut bytes = std::fs::read(fx.journal()).expect("журнал");
    bytes.extend_from_slice(br#"{"done":"#);
    std::fs::write(fx.journal(), &bytes).expect("оборванный хвост");
    let outside = fx.outside().join("journal-copy");
    std::fs::hard_link(fx.journal(), &outside).expect("жёсткая ссылка снаружи");
    fx.reopen();
    assert_eq!(fx.text("A.md"), "[[Планёрка]]\n");
    assert_eq!(fx.text("Список.md"), "до [[Встреча]] после\n");
    let before = fx.snapshot();
    assert!(
        fx.resume().is_none(),
        "журнал с двумя именами не открыт для записи"
    );
    assert_eq!(
        fx.snapshot(),
        before,
        "не исправлен ни журнал, ни заметки, ни внешние файлы"
    );
    assert_eq!(std::fs::read(outside).expect("внешнее имя журнала"), bytes);
}
/// Объём журнала на заметку — O(1): заголовок плюс две короткие отметки на
/// заметку. Замер на 10 000 заметках (`--ignored`, CI — шаг производительности).
#[test]
#[ignore = "замер: cargo test --release --lib relink::run -- --ignored --nocapture"]
fn journal_volume_10000_notes() {
    const N: usize = 10_000;
    let fx = meeting(&[]);
    for i in 0..N {
        fx.put(
            &format!("Папка/Заметка {i}.md"),
            format!("{i}: [[Встреча]]\n"),
        );
    }
    let (plan, renames) = fx.rename(&[("Встреча.md", "Планёрка.md")]);
    assert_eq!(plan.note_count(), N + 1);
    let links = fx.links();
    crate::relink::journal::reset_bytes_written();
    let started = std::time::Instant::now();

    let report = run(&fx.vault, &links.view(), &plan, &renames, &mut |_, _| {});

    let elapsed = started.elapsed();
    let bytes = crate::relink::journal::bytes_written();
    eprintln!(
        "journal_volume_10000_notes: {} заметок за {:.2} с, записано в журнал {} байт ({:.0} байт на заметку)",
        report.updated.len(),
        elapsed.as_secs_f64(),
        bytes,
        bytes as f64 / (N + 1) as f64
    );
    assert_eq!(report.updated.len(), N + 1);
    assert!(report.failed.is_empty());
    assert!(bytes < 1000 * (N as u64 + 1), "O(1) на заметку: {bytes}");
    assert!(!fx.journal().exists());
}
