//! Журнал незавершённого обновления ссылок `.rhizomind/link-update.json`
//! (задача 0.2-4.5; С2-4, С2-5.4 шаги 3 и 5, «Отката нет», Р8, план 0.2, Т5).
//!
//! **Формат** — строки JSON, разделённые `\n`:
//! 1. заголовок: версия формата, переименования «откуда → куда» и все
//!    заметки плана с тройками (`old_target`, `new_target`, `points_to`) —
//!    без смещений, при доделке ссылки находятся заново; текста заметок нет;
//! 2. дальше — дописываемые отметки, по одной на строку:
//!    `{"start":{"note":i,"before":"…","after":"…"}}` — запись заметки `i`
//!    начата: хэши `blake3` прочитанного и нового содержимого (сброс на диск
//!    до замены файла); `{"done":i}` — заметка `i` готова (записана, менять
//!    нечего или её нет; без сброса на диск — потерянная отметка лишь
//!    заставит доделку сверить хэши).
//!
//! Объём на заметку — O(1): заголовок пишется один раз, отметки — около
//! 150 байт на заметку (замер `journal_volume_10000_notes`).
//!
//! **Где и как пишется.** Заголовок — атомарно через
//! [`Vault::write_service_file`] (временный файл в `.rhizomind/tmp/`, замена,
//! файл-ссылка не заменяется). Отметки — дописыванием в конец
//! ([`Vault::open_service_append`]): имя фиксированное
//! ([`ServiceFile::LinkUpdate`]), служебная папка и открытый файл проверены
//! по дескриптору до первой записи. Атомарность каждой отметки — при чтении:
//! строка после последнего `\n` (оборванная запись) отбрасывается.
//! Перед доделкой только при таком хвосте полные проверенные строки
//! атомарно восстанавливаются через ту же служебную запись Vault. Иначе
//! новые отметки склеились бы с хвостом при повторном прерывании.
//!
//! **Чтение** — с собственным пределом [`MAX_JOURNAL_BYTES`]. Журнал на диске
//! — недоверенные данные (его могли поправить руками или подменить):
//! разбирается в типы без `serde_json::Value`; лишние поля, другая версия,
//! испорченная строка в середине, отметка о заметке, которой нет в
//! заголовке, — журнал не годится целиком. Пути проверяет вызывающий
//! (`run::resume_on_open`), запись идёт только через контур хранилища.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::{NotePlan, PlannedLink};
use crate::commands::{CoreError, CoreResult, ErrorCode, PathRename, VaultPath};
use crate::vault::{ServiceAppend, ServiceFile, ServiceRead, Vault};

#[cfg(test)]
#[path = "start_lab.rs"]
mod start_lab;

/// Файл журнала.
const FILE: ServiceFile = ServiceFile::LinkUpdate;
/// Версия формата журнала.
pub const FORMAT_VERSION: u32 = 1;
/// Журнал больше этого не читается (и заголовок больше половины не пишется:
/// остаток — для отметок).
pub const MAX_JOURNAL_BYTES: u64 = 32 * 1024 * 1024;

/// Начатая запись заметки: хэши прочитанного и нового содержимого.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Started {
    pub before: String,
    pub after: String,
}

/// Прочитанный журнал.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Journal {
    pub renames: Vec<PathRename>,
    /// Заметки плана из заголовка (номера отметок — номера в этом списке).
    pub notes: Vec<NotePlan>,
    /// Готовые заметки.
    pub done: HashSet<usize>,
    /// Начатые записи по номеру заметки (при повторах — несколько).
    pub started: HashMap<usize, Vec<Started>>,
    /// Только при оборванном хвосте: все полные строки после успешного
    /// разбора заголовка и каждой отметки, вместе с последним переводом строки.
    repair_prefix: Option<Vec<u8>>,
}

/// Результат чтения журнала.
#[derive(Debug)]
pub enum Read {
    /// Журнала нет — доделывать нечего.
    Missing,
    /// Журнал есть, но не годится (не разбирается, другая версия, больше
    /// предела): доделать нельзя, журнал убирается.
    Unusable,
    /// Служебная папка недоступна или журнал — ссылка: не трогать.
    Refused,
    /// Журнал.
    Found(Journal),
}

#[derive(Serialize)]
struct LinkOut<'a> {
    old_target: &'a str,
    new_target: &'a str,
    points_to: &'a VaultPath,
}

#[derive(Serialize)]
struct NoteOut<'a> {
    path: &'a VaultPath,
    links: Vec<LinkOut<'a>>,
}

#[derive(Serialize)]
struct HeaderOut<'a> {
    format_version: u32,
    renames: &'a [PathRename],
    notes: Vec<NoteOut<'a>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LinkIn {
    old_target: String,
    new_target: String,
    points_to: VaultPath,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoteIn {
    path: VaultPath,
    links: Vec<LinkIn>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HeaderIn {
    format_version: u32,
    renames: Vec<PathRename>,
    notes: Vec<NoteIn>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StartMark<S> {
    note: usize,
    before: S,
    after: S,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum Mark<S> {
    Start(StartMark<S>),
    Done(usize),
}

/// Журнал, открытый для отметок.
#[derive(Debug)]
pub struct Writer {
    file: std::sync::Mutex<Option<ServiceAppend>>,
    #[cfg(test)]
    mark_bytes: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    lab: Option<start_lab::Ready>,
}

impl Writer {
    /// Запись заметки `note` начата: хэши прочитанного и нового содержимого.
    /// Сбрасывается на диск до возврата — до замены файла заметки.
    pub fn started(&self, note: usize, before: &str, after: &str) -> CoreResult<()> {
        self.mark(
            &Mark::Start(StartMark {
                note,
                before,
                after,
            }),
            true,
        )
    }

    /// Заметка `note` готова. Без сброса на диск; ошибка не важна (доделка
    /// сверит хэши).
    pub fn done(&self, note: usize) {
        let _ = self.mark(&Mark::<&str>::Done(note), false);
    }

    fn mark(&self, mark: &Mark<&str>, sync: bool) -> CoreResult<()> {
        let mut line = serde_json::to_vec(mark).map_err(|_| CoreError::new(ErrorCode::IoFailed))?;
        line.push(b'\n');
        // Одна целая строка и её sync под одним замком для обеих заметок.
        // После частичной записи дописывать нельзя до восстановления хвоста.
        #[cfg(test)]
        let ready = self
            .lab
            .as_ref()
            .filter(|_| sync)
            .map(|lab| (lab, lab.enqueue(&line)));
        #[cfg(test)]
        let waiting = crate::relink_probe::WaitingStart::before_lock(sync);
        let mut file =
            relink_phase!("journal.mutex", self.file.lock()).unwrap_or_else(|err| err.into_inner());
        #[cfg(test)]
        drop(waiting);
        #[cfg(test)]
        if let Some((lab, ticket)) = ready {
            return lab.flush(&ticket, &mut file, |stream, bytes| {
                relink_phase!("journal.start_io", stream.append(bytes, true))?;
                self.mark_bytes
                    .fetch_add(bytes.len(), std::sync::atomic::Ordering::Relaxed);
                Ok(())
            });
        }
        let stream = file
            .as_mut()
            .ok_or_else(|| CoreError::new(ErrorCode::IoFailed))?;
        if let Err(error) = if sync {
            relink_phase!("journal.start_io", stream.append(&line, sync))
        } else {
            relink_phase!("journal.done_io", stream.append(&line, sync))
        } {
            *file = None;
            return Err(error);
        }
        #[cfg(test)]
        self.mark_bytes
            .fetch_add(line.len(), std::sync::atomic::Ordering::Relaxed);
        Ok(())
    }
}

#[cfg(test)]
impl Drop for Writer {
    fn drop(&mut self) {
        // Учёт замера — в потоке владельца журнала, включая строки помощника.
        count(*self.mark_bytes.get_mut());
    }
}

/// Начинает журнал: заголовок с планом `notes` атомарно, затем файл
/// открывается для отметок. Заголовок больше половины
/// [`MAX_JOURNAL_BYTES`] — ошибка (журнал не прочитать при доделке).
pub fn start(vault: &Vault, renames: &[PathRename], notes: &[NotePlan]) -> CoreResult<Writer> {
    let header = HeaderOut {
        format_version: FORMAT_VERSION,
        renames,
        notes: notes
            .iter()
            .map(|note| NoteOut {
                path: &note.path,
                links: note
                    .links
                    .iter()
                    .map(|link| LinkOut {
                        old_target: &link.old_target,
                        new_target: &link.new_target,
                        points_to: &link.points_to,
                    })
                    .collect(),
            })
            .collect(),
    };
    let mut bytes = serde_json::to_vec(&header).map_err(|_| CoreError::new(ErrorCode::IoFailed))?;
    bytes.push(b'\n');
    if bytes.len() as u64 > MAX_JOURNAL_BYTES / 2 {
        return Err(CoreError::new(ErrorCode::IoFailed));
    }
    vault.write_service_file(FILE.name(), &bytes)?;
    count(bytes.len());
    #[cfg(test)]
    if crate::relink_probe::start_lab_enabled(vault.root()) {
        let mut writer = open_writer(vault)?;
        writer.lab = Some(start_lab::Ready::default());
        return Ok(writer);
    }
    open_writer(vault)
}

/// Открывает проверенный журнал для доделки. Оборванный хвост заменяется
/// полными проверенными строками атомарно: иначе следующая отметка склеится
/// с хвостом и после повторного падения испортит журнал целиком.
pub fn reopen(vault: &Vault, journal: &Journal) -> CoreResult<Writer> {
    // Даже перед восстановлением сохраняются все проверки append:
    // контур, файл-ссылка и единственное имя (не жёсткая ссылка).
    let writer = open_writer(vault)?;
    let Some(prefix) = journal.repair_prefix.as_deref() else {
        return Ok(writer);
    };
    drop(writer);
    vault.write_service_file(FILE.name(), prefix)?;
    open_writer(vault)
}

fn open_writer(vault: &Vault) -> CoreResult<Writer> {
    Ok(Writer {
        file: std::sync::Mutex::new(Some(vault.open_service_append(FILE)?)),
        #[cfg(test)]
        mark_bytes: std::sync::atomic::AtomicUsize::new(0),
        #[cfg(test)]
        lab: None,
    })
}

/// Читает журнал с пределом [`MAX_JOURNAL_BYTES`].
pub fn read(vault: &Vault) -> Read {
    match vault.read_service_file_limited(FILE.name(), MAX_JOURNAL_BYTES) {
        Err(_) => Read::Refused,
        Ok(ServiceRead::Missing) => Read::Missing,
        Ok(ServiceRead::TooLarge) => Read::Unusable,
        Ok(ServiceRead::Bytes(bytes)) => match parse(bytes) {
            Some(journal) => Read::Found(journal),
            None => Read::Unusable,
        },
    }
}

/// Разбор байтов журнала; не тот формат — `None`. Всё после последнего
/// `\n` — оборванная запись, отбрасывается.
fn parse(mut bytes: Vec<u8>) -> Option<Journal> {
    let complete_end = bytes.iter().rposition(|&b| b == b'\n')? + 1;
    let complete = &bytes[..complete_end - 1];
    let mut lines = complete.split(|&b| b == b'\n');
    let header: HeaderIn = serde_json::from_slice(lines.next()?).ok()?;
    if header.format_version != FORMAT_VERSION {
        return None;
    }
    let total = header.notes.len();
    let mut done = HashSet::new();
    let mut started: HashMap<usize, Vec<Started>> = HashMap::new();
    for line in lines {
        match serde_json::from_slice::<Mark<String>>(line).ok()? {
            Mark::Done(note) if note < total => {
                done.insert(note);
            }
            Mark::Start(mark) if mark.note < total => {
                started.entry(mark.note).or_default().push(Started {
                    before: mark.before,
                    after: mark.after,
                });
            }
            _ => return None,
        }
    }
    Some(Journal {
        renames: header.renames,
        notes: header
            .notes
            .into_iter()
            .map(|note| NotePlan {
                path: note.path,
                links: note
                    .links
                    .into_iter()
                    .map(|link| PlannedLink {
                        old_target: link.old_target,
                        new_target: link.new_target,
                        points_to: link.points_to,
                    })
                    .collect(),
            })
            .collect(),
        done,
        started,
        repair_prefix: (complete_end < bytes.len()).then(|| {
            bytes.truncate(complete_end);
            bytes
        }),
    })
}

/// Удаляет журнал (план выполнен или журнал не годится).
pub fn remove(vault: &Vault) -> CoreResult<()> {
    vault.remove_service_file(FILE)
}

#[cfg(test)]
thread_local! {
    static BYTES_WRITTEN: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Учёт записанного в журнал в этом потоке (замер; вне тестов — ничего).
fn count(bytes: usize) {
    #[cfg(test)]
    BYTES_WRITTEN.with(|cell| cell.set(cell.get() + bytes as u64));
    let _ = bytes;
}

/// Сбрасывает счётчик записанного в журнал (замер).
#[cfg(test)]
pub fn reset_bytes_written() {
    BYTES_WRITTEN.with(|cell| cell.set(0));
}

/// Сколько байт записано в журнал в этом потоке с последнего сброса.
#[cfg(test)]
pub fn bytes_written() -> u64 {
    BYTES_WRITTEN.with(std::cell::Cell::get)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(path: &str) -> VaultPath {
        VaultPath::from_components(path.split('/'))
    }

    #[test]
    fn lab_only_ready_starts_share_one_sync() {
        use std::sync::atomic::Ordering::SeqCst;
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        let notes: Vec<_> = (0..3)
            .map(|i| NotePlan {
                path: p(&format!("{i}.md")),
                links: vec![],
            })
            .collect();
        let mut writer = start(&vault, &[], &notes).unwrap();
        assert!(writer.lab.is_none());
        writer.lab = Some(start_lab::Ready::default());
        let lab = writer.lab.as_ref().unwrap();
        let blocked = writer.file.lock().unwrap();
        std::thread::scope(|scope| {
            let writer = &writer;
            let calls: Vec<_> = (0..3)
                .map(|i| {
                    scope.spawn(move || writer.started(i, &format!("from{i}"), &format!("to{i}")))
                })
                .collect();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while lab.queued_lines() < 3 {
                assert!(std::time::Instant::now() < deadline);
                std::thread::yield_now();
            }
            assert!(calls.iter().all(|c| !c.is_finished()));
            drop(blocked);
            for call in calls {
                call.join().unwrap().unwrap();
            }
        });
        assert_eq!(lab.synced.load(SeqCst), 1);
        writer.started(0, "retry", "final").unwrap();
        assert_eq!(lab.synced.load(SeqCst), 2);
        writer.done(1);
        assert_eq!(lab.synced.load(SeqCst), 2);
        drop(writer);
        let Read::Found(journal) = read(&vault) else {
            panic!("журнал не прочитан")
        };
        for i in 0..3 {
            let rows = &journal.started[&i];
            assert_eq!(rows.len(), if i == 0 { 2 } else { 1 });
            assert_eq!(
                rows[0],
                Started {
                    before: format!("from{i}"),
                    after: format!("to{i}")
                }
            );
        }
        assert_eq!(
            journal.started[&0][1],
            Started {
                before: "retry".into(),
                after: "final".into()
            }
        );
        assert_eq!(journal.done, HashSet::from([1]));
    }

    #[test]
    fn lab_partial_batch_poisons_writer_until_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        let notes = [
            NotePlan {
                path: p("a.md"),
                links: vec![],
            },
            NotePlan {
                path: p("b.md"),
                links: vec![],
            },
        ];
        let mut writer = start(&vault, &[], &notes).unwrap();
        writer.lab = Some(start_lab::Ready::default());
        let lab = writer.lab.as_ref().unwrap();
        let a = lab.enqueue(b"{\"start\":{\"note\":0,\"before\":\"a\",\"after\":\"b\"}}\n");
        let b = lab.enqueue(b"{\"start\":{\"note\":1,\"before\":\"x\",\"after\":\"y\"}}\n");
        let mut file = writer.file.lock().unwrap();
        let failure = lab.flush(&a, &mut file, |stream, bytes| {
            stream.append(&bytes[..bytes.len() - 5], true)?;
            Err(CoreError::new(ErrorCode::IoFailed))
        });
        assert_eq!(failure, Err(CoreError::new(ErrorCode::IoFailed)));
        assert_eq!(b.get(), Some(&failure));
        assert!(file.is_none());
        drop(file);
        assert!(writer.started(1, "late", "late").is_err());
        writer.done(0);
        drop(writer);
        let Read::Found(journal) = read(&vault) else {
            panic!("потерян заголовок")
        };
        assert!(journal.done.is_empty());
        assert_eq!(journal.started.len(), 1);
        assert!(journal.repair_prefix.is_some());
        let repaired = reopen(&vault, &journal).unwrap();
        assert!(repaired.lab.is_none());
        repaired.started(1, "x", "y").unwrap();
        drop(repaired);
        let Read::Found(complete) = read(&vault) else {
            panic!("ошибка восстановления")
        };
        assert_eq!(complete.started.len(), 2);
        assert_eq!(complete.started[&0], journal.started[&0]);
        assert_eq!(
            complete.started[&1],
            [Started {
                before: "x".into(),
                after: "y".into()
            }]
        );
        assert!(complete.repair_prefix.is_none());
    }

    #[test]
    fn round_trip_keeps_renames_marks_and_triples() {
        let dir = tempfile::tempdir().expect("папка");
        let vault = Vault::open(dir.path()).expect("хранилище");
        let renames = [PathRename {
            from: p("Альфа"),
            to: p("Гамма"),
        }];
        let notes = [NotePlan {
            path: p("X.md"),
            links: vec![PlannedLink {
                old_target: "Альфа/Встреча".into(),
                new_target: "Гамма/Встреча".into(),
                points_to: p("Гамма/Встреча.md"),
            }],
        }];

        let writer = start(&vault, &renames, &notes).expect("заголовок");
        writer.started(0, "aaa", "bbb").expect("отметка");
        writer.done(0);
        drop(writer);

        let Read::Found(journal) = read(&vault) else {
            panic!("журнал не прочитан");
        };
        assert_eq!(journal.renames, renames);
        assert_eq!(journal.notes, notes);
        assert_eq!(journal.done, HashSet::from([0]));
        assert_eq!(
            journal.started[&0],
            [Started {
                before: "aaa".into(),
                after: "bbb".into()
            }]
        );
        let text =
            std::fs::read_to_string(dir.path().join(".rhizomind").join(FILE.name())).expect("файл");
        assert!(text.starts_with(r#"{"format_version":1,"#), "{text}");
        assert!(text.ends_with("{\"done\":0}\n"), "{text}");
        remove(&vault).expect("удаление");
        assert!(matches!(read(&vault), Read::Missing));
    }

    #[test]
    fn healthy_reopen_keeps_file_identity_and_appends_after_original_bytes() {
        let dir = tempfile::tempdir().expect("папка");
        let vault = Vault::open(dir.path()).expect("хранилище");
        let notes = [NotePlan {
            path: p("X.md"),
            links: vec![],
        }];
        drop(start(&vault, &[], &notes).expect("журнал"));
        let path = dir.path().join(".rhizomind").join(FILE.name());
        let identity = file_id::get_file_id(&path).expect("идентичность");
        let mut expected = std::fs::read(&path).expect("исходный журнал");
        let Read::Found(journal) = read(&vault) else {
            panic!("журнал не прочитан")
        };
        let writer = reopen(&vault, &journal).expect("дописывание");
        writer.done(0);
        drop(writer);
        expected.extend_from_slice(b"{\"done\":0}\n");
        assert_eq!(
            file_id::get_file_id(&path).expect("идентичность"),
            identity,
            "здоровый журнал не заменяется"
        );
        assert_eq!(std::fs::read(path).expect("журнал с отметкой"), expected);
    }
    #[test]
    fn torn_last_line_is_dropped_and_middle_garbage_rejected() {
        let header = br#"{"format_version":1,"renames":[],"notes":[{"path":["X.md"],"links":[]}]}"#;
        let mut ok = header.to_vec();
        ok.extend_from_slice(b"\n{\"done\":0}\n{\"start\":{\"no");
        let journal = parse(ok).expect("оборванная строка отброшена");
        assert_eq!(journal.done, HashSet::from([0]));
        assert!(journal.started.is_empty());

        let mut bad = header.to_vec();
        bad.extend_from_slice(b"\n{\"don\n{\"done\":0}\n");
        assert!(parse(bad).is_none(), "испорченная строка в середине");
        assert!(
            parse(header.to_vec()).is_none(),
            "заголовок без конца строки — оборван"
        );
    }
}
