//! Опыт только в тестовом процессе. Сбор готовых строк не требует замка файла.
//! Каждый участник затем берёт обычный замок файла и видит результат своей
//! группы либо сам выполняет запись. Нет ожидания ещё не пришедших участников.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use super::{CoreError, CoreResult, ErrorCode};

type Ticket = Arc<OnceLock<CoreResult<()>>>;

#[derive(Default, Debug)]
struct Pending {
    bytes: Vec<u8>,
    ticket: Ticket,
}

#[derive(Default, Debug)]
pub(super) struct Ready {
    pending: Mutex<Pending>,
    pub(super) synced: AtomicUsize,
}

impl Ready {
    pub(super) fn enqueue(&self, line: &[u8]) -> Ticket {
        let mut pending = self.pending.lock().unwrap();
        pending.bytes.extend_from_slice(line);
        pending.ticket.clone()
    }

    // Только под тем же замком файла, что и DONE. Пока идёт sync, новые
    // строки накапливаются в другой группе, с другим результатом.
    pub(super) fn flush<T>(
        &self,
        ticket: &Ticket,
        file: &mut Option<T>,
        append_and_sync: impl FnOnce(&mut T, &[u8]) -> CoreResult<()>,
    ) -> CoreResult<()> {
        if let Some(result) = ticket.get() {
            return result.clone();
        }
        let batch = std::mem::take(&mut *self.pending.lock().unwrap());
        assert!(Arc::ptr_eq(ticket, &batch.ticket));
        let result = file
            .as_mut()
            .ok_or_else(|| CoreError::new(ErrorCode::IoFailed))
            .and_then(|stream| append_and_sync(stream, &batch.bytes));
        if result.is_err() {
            *file = None;
        } else {
            self.synced.fetch_add(1, Ordering::Relaxed);
        }
        ticket.set(result.clone()).unwrap();
        result
    }

    pub(super) fn queued_lines(&self) -> usize {
        self.pending
            .lock()
            .unwrap()
            .bytes
            .iter()
            .filter(|&&b| b == b'\n')
            .count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arrivals_during_sync_belong_to_the_next_sync_and_error_stops_everyone() {
        let q = Ready::default();
        let mut file = Some(());
        let first = q.enqueue(b"1\n");
        let mut waiting = vec![];
        q.flush(&first, &mut file, |_, bytes| {
            assert_eq!(bytes, b"1\n");
            waiting.push(q.enqueue(b"2\n"));
            waiting.push(q.enqueue(b"3\n"));
            assert!(first.get().is_none());
            Ok(())
        })
        .unwrap();
        assert_eq!(first.get(), Some(&Ok(())));
        assert!(waiting.iter().all(|ticket| ticket.get().is_none()));

        let error = CoreError::new(ErrorCode::IoFailed);
        let mut next = None;
        let result = q.flush(&waiting[1], &mut file, |_, bytes| {
            assert_eq!(bytes, b"2\n3\n");
            assert!(waiting.iter().all(|ticket| ticket.get().is_none()));
            next = Some(q.enqueue(b"4\n"));
            Err(error.clone())
        });
        assert_eq!(result, Err(error.clone()));
        assert!(file.is_none());
        assert_eq!(first.get(), Some(&Ok(())));
        for ticket in [waiting.remove(0), next.unwrap(), q.enqueue(b"5\n")] {
            assert_eq!(
                q.flush(&ticket, &mut file, |_, _| panic!("запись после отказа")),
                Err(error.clone())
            );
        }
    }
}
