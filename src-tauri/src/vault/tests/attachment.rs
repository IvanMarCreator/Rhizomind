use super::*;
use crate::commands::{AttachmentOutcome, Settings};
use crate::vault::AttachmentInput;

#[test]
fn attachment_rules_choose_internal_folders_and_never_overwrite_or_link_after_failure() {
    let t = TestVault::new();
    t.put("Протокол.md", b"draft");
    t.put("Media/Скриншот.png", b"keep");
    t.vault
        .write_settings(&Settings {
            attachment_folders: [("png".into(), vp("Media"))].into(),
            ..Default::default()
        })
        .unwrap();
    let insert = |name| {
        t.vault.insert_attachment(
            &vp("Протокол.md"),
            AttachmentInput::Png(b"direct screenshot bytes"),
            name,
        )
    };
    assert!(
        matches!(insert("Скриншот.PNG").unwrap(), AttachmentOutcome::Created {path: Some(p), ..} if p == vp("Media/Скриншот 2.PNG"))
    );
    assert_eq!(t.bytes("Media/Скриншот.png"), b"keep");
    assert_eq!(t.bytes("Media/Скриншот 2.PNG"), b"direct screenshot bytes");
    assert!(
        t.vault
            .own_writes
            .is_own(&vp("Media/Скриншот 2.PNG"), &t.file("Media/Скриншот 2.PNG"))
    );
    assert!(insert("плохо#имя.png").is_err());
    assert!(!t.file("Media/плохо#имя.png").exists());
    std::fs::rename(t.file("Media"), t.file("Архив")).unwrap();
    assert!(insert("Фото.png").is_err());
    assert!(!t.file("Фото.png").exists());
    assert!(!t.file("Media").exists());
    assert_eq!(t.bytes("Протокол.md"), b"draft");
}

#[test]
fn attachment_same_name_created_just_before_publication_is_preserved() {
    let t = TestVault::new();
    t.put("Заметка.md", b"draft");
    let occupied = t.file("Вложение.png");
    crate::vault::atomic::after_temp_written(Box::new(move || {
        std::fs::write(occupied, b"other").unwrap()
    }));
    let result = t
        .vault
        .insert_attachment(
            &vp("Заметка.md"),
            AttachmentInput::Png(b"mine"),
            "Вложение.png",
        )
        .unwrap();
    assert!(
        matches!(result,AttachmentOutcome::Created {path:Some(path),..} if path == vp("Вложение 2.png"))
    );
    assert_eq!(t.bytes("Вложение.png"), b"other");
    assert_eq!(t.bytes("Вложение 2.png"), b"mine");
    assert!(
        !t.vault
            .own_writes
            .is_own(&vp("Вложение.png"), &t.file("Вложение.png"))
    );
}

#[test]
fn attachment_does_not_follow_a_directory_link_outside_the_vault() {
    let t = TestVault::new();
    t.put("План.md", b"original");
    let link = t.file("Другие");
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&link)
            .arg(t.outside())
            .status()
            .unwrap();
        assert!(status.success());
    }
    #[cfg(target_os = "linux")]
    symlink_dir(&t.outside(), &link);
    assert!(
        t.vault
            .insert_attachment(
                &vp("План.md"),
                AttachmentInput::File(&vp("Другие/secret.md")),
                "Секрет.txt"
            )
            .is_err()
    );
    assert!(!t.file("Секрет.txt").exists());
}

#[test]
fn attachment_observes_a_second_filename_that_appears_during_publication() {
    let t = TestVault::new();
    t.put("Работа/План.md", b"note");
    t.put("Исходники/Список.txt", b"other");
    let added = t.file("Исходники/Фото.png");
    crate::vault::atomic::after_temp_written(Box::new(move || {
        std::fs::write(added, b"other").unwrap()
    }));
    let outcome = t
        .vault
        .insert_attachment(
            &vp("Работа/План.md"),
            AttachmentInput::Png(b"mine"),
            "Фото.png",
        )
        .unwrap();
    assert!(
        matches!(outcome, AttachmentOutcome::Created {target:Some(target),..} if target == "Работа/Фото.png")
    );
    assert_eq!(t.bytes("Исходники/Фото.png"), b"other");
    assert_eq!(t.bytes("Работа/Фото.png"), b"mine");
}

#[test]
fn attachment_clipboard_references_stay_in_the_open_root() {
    let t = TestVault::new();
    t.put("Заметка.md", b"note");
    let source = t.put("Исходники/Схема +ёж.png", b"\x89PNG\x00\xff");
    let note = vp("Заметка.md");
    let plain = source.to_str().unwrap();
    let uri = url::Url::from_file_path(&source).unwrap().to_string();
    for (index, name) in [plain, &uri].into_iter().enumerate() {
        let result = t.vault.insert_clipboard_file(&note, name).unwrap();
        let expected = if index == 0 {
            "Схема +ёж.png"
        } else {
            "Схема +ёж 2.png"
        };
        assert!(
            matches!(result, AttachmentOutcome::Created { path:Some(path),.. } if path == vp(expected))
        );
        assert_eq!(t.bytes(expected), b"\x89PNG\x00\xff");
    }
    let prefix = format!("{}-копия", t.vault.root().display());
    for value in [
        format!("{prefix}/Схема.png"),
        t.outside().join("secret.md").display().to_string(),
        "file://external-server/share/a.png".into(),
        format!("{uri}/%2e%2e/x"),
        format!("{uri}%2fsecret"),
        format!("{uri}%5csecret"),
    ] {
        assert!(
            matches!(
                t.vault.insert_clipboard_file(&note, &value).unwrap(),
                AttachmentOutcome::ExternalPath
            ),
            "{value}"
        );
    }
    let invalid = t.put("Исходники/Фото#1.png", b"keep");
    assert!(
        matches!(t.vault.insert_clipboard_file(&note,invalid.to_str().unwrap()).unwrap(),
        AttachmentOutcome::ChooseName { path } if path == vp("Исходники/Фото#1.png"))
    );
    assert!(!t.file("Фото#1.png").exists());
}

#[cfg(windows)]
#[test]
fn attachment_clipboard_accepts_real_short_root_and_preserves_neighbor() {
    use crate::vault::contour::short_root_name;
    use std::fs;

    let area = tempfile::tempdir().unwrap();
    let primary = area.path().join("Clipboard archive alpha");
    let neighbor = area.path().join("Clipboard archive beta");
    fs::create_dir(&primary).unwrap();
    fs::create_dir(&neighbor).unwrap();
    let long = dunce::canonicalize(&primary).unwrap();
    let short = short_root_name(&long).unwrap();
    let other = short_root_name(&dunce::canonicalize(&neighbor).unwrap()).unwrap();
    if short.file_name() == long.file_name() {
        eprintln!("Том временной папки не предоставляет имя 8.3 для тестовых каталогов");
        return;
    }
    assert_ne!(short.file_name(), other.file_name());
    fs::create_dir(primary.join("media")).unwrap();
    fs::create_dir(neighbor.join("media")).unwrap();
    fs::write(primary.join("note.md"), b"note").unwrap();
    fs::write(primary.join("media/pixel.bin"), [0, 0xff, 13]).unwrap();
    fs::write(neighbor.join("media/pixel.bin"), b"outside").unwrap();
    let vault = Vault::open(&short).unwrap();

    // Приложения Windows смешивают короткие и длинные написания компонентов:
    // TEMP на runner содержит короткое имя пользователя и длинные дочерние имена.
    let parent_short = short.parent().unwrap().join(long.file_name().unwrap());
    let leaf_short = long.parent().unwrap().join(short.file_name().unwrap());
    let source = |dir: &std::path::Path| dir.join("media").join("pixel.bin");
    let uri = |dir: &std::path::Path| url::Url::from_file_path(source(dir)).unwrap().to_string();
    let inputs = [
        source(&short).display().to_string(),
        source(&parent_short).display().to_string(),
        source(&leaf_short).display().to_string(),
        uri(&leaf_short),
    ];
    for (index, input) in inputs.iter().enumerate() {
        let outcome = vault.insert_clipboard_file(&vp("note.md"), input).unwrap();
        let name = if index == 0 {
            "pixel.bin".to_owned()
        } else {
            format!("pixel {}.bin", index + 1)
        };
        assert!(
            matches!(&outcome, AttachmentOutcome::Created { path: Some(path), .. } if path == &vp(&name)),
            "{outcome:?}"
        );
        assert_eq!(fs::read(primary.join(name)).unwrap(), [0, 0xff, 13]);
    }
    for input in [source(&other).display().to_string(), uri(&other)] {
        assert_eq!(
            vault.insert_clipboard_file(&vp("note.md"), &input).unwrap(),
            AttachmentOutcome::ExternalPath
        );
    }
    assert!(!primary.join("pixel 5.bin").exists());
    assert_eq!(
        fs::read(neighbor.join("media/pixel.bin")).unwrap(),
        b"outside"
    );
}

#[test]
fn attachment_disk_error_preserves_source_and_leaves_no_copy() {
    let t = TestVault::new();
    t.put("Заметка.md", b"draft");
    t.put("Исходники/Фото.png", b"unchanged");
    std::fs::rename(t.file(".rhizomind/tmp"), t.file(".rhizomind/saved-tmp")).unwrap();
    std::fs::write(t.file(".rhizomind/tmp"), b"no writable staging directory").unwrap();
    assert!(
        t.vault
            .insert_attachment(
                &vp("Заметка.md"),
                AttachmentInput::File(&vp("Исходники/Фото.png")),
                "Фото.png"
            )
            .is_err()
    );
    assert_eq!(t.bytes("Исходники/Фото.png"), b"unchanged");
    assert_eq!(t.bytes("Заметка.md"), b"draft");
    assert!(!t.file("Фото.png").exists());
}
