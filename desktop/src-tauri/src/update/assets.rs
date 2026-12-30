//! Retire only exact copies of previously shipped Vite assets. Never follow a
//! directory link or turn an on-disk manifest into a list of paths to delete.
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    ffi::OsStr,
    fs::{self, File},
    io,
    mem::size_of_val,
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::Path,
};
use windows_sys::Win32::Storage::FileSystem::{
    FileDispositionInfo, FileStandardInfo, FileStreamInfo, GetFileInformationByHandleEx,
    SetFileInformationByHandle, DELETE, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_ATTRIBUTE_SYSTEM, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
    FILE_SHARE_WRITE, FILE_STANDARD_INFO, FILE_STREAM_INFO,
};

type Asset<'a> = (&'a str, u64, &'a str);
const INDEX: (&[Asset], &[Asset]) = include!(concat!(env!("OUT_DIR"), "/assets.rs"));

pub(super) fn prune_installed() {
    if let Some(root) = super::quiet::current_install() {
        let _ = prune(&root, INDEX.0, INDEX.1);
    }
}

fn pin_dir(path: &Path) -> Option<File> {
    let dir = File::options()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .ok()?;
    let meta = dir.metadata().ok()?;
    (meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0).then_some(dir)
}

// A content hash covers only the default stream. Keep files with additional
// streams, hard links, or a filesystem that cannot establish these properties.
fn single_stream_file(file: &File) -> bool {
    let mut info = FILE_STANDARD_INFO::default();
    let mut streams = [0u64; 8];
    // SAFETY: live handle, aligned writable buffers with their exact byte sizes.
    // A larger stream list fails the query or has a nonzero NextEntryOffset.
    unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileStandardInfo,
            (&raw mut info).cast(),
            size_of_val(&info) as u32,
        ) != 0
            && info.NumberOfLinks == 1
            && GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileStreamInfo,
                streams.as_mut_ptr().cast(),
                size_of_val(&streams) as u32,
            ) != 0
            && (*streams.as_ptr().cast::<FILE_STREAM_INFO>()).NextEntryOffset == 0
    }
}

fn verified(path: &Path, size: u64, expected: &str, retire: bool) -> Option<File> {
    let mut file = File::options()
        .access_mode(FILE_GENERIC_READ | if retire { DELETE } else { 0 })
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file()
        || meta.len() != size
        || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || retire
            && (meta.permissions().readonly()
                || meta.file_attributes() & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM) != 0
                || !single_stream_file(&file))
    {
        return None;
    }
    let mut hash = Sha256::new();
    io::copy(&mut file, &mut hash).ok()?;
    (format!("{:x}", hash.finalize()) == expected).then_some(file)
}

fn prune(root: &Path, current: &[Asset], old: &[Asset]) -> Option<usize> {
    let payload = root.join("payload");
    let assets = payload.join("pages/assets");
    if old.is_empty()
        || !current.iter().any(|a| a.0 == "pages/index.html")
        || !current.iter().any(|a| a.0.starts_with("pages/assets/"))
    {
        return None;
    }
    // Lock ancestors top-down, without sharing DELETE, before opening any child.
    let mut dirs: BTreeSet<_> = assets.ancestors().map(Path::to_owned).collect();
    for &(name, _, _) in current {
        dirs.extend(payload.join(name).ancestors().skip(1).map(Path::to_owned));
    }
    let _parents: Vec<File> = dirs.iter().map(|d| pin_dir(d)).collect::<Option<_>>()?;
    // Demand the original spelling as well as the hash. Only direct directory
    // entries are eligible, even on case-insensitive filesystems with 8.3 aliases.
    let names: BTreeSet<_> = fs::read_dir(&assets)
        .ok()?
        .filter_map(|entry| entry.ok().map(|e| e.file_name()))
        .collect();
    let stale: Vec<_> = old
        .iter()
        .filter(|row| names.contains(OsStr::new(row.0)))
        .filter_map(|&(name, size, hash)| verified(&assets.join(name), size, hash, true))
        .collect();
    if stale.is_empty() {
        return Some(0);
    }
    // Retain read handles until the last deletion. An interrupted or modified
    // installation must never lose files that the previous page may still use.
    let _live: Vec<File> = current
        .iter()
        .map(|&(name, size, hash)| verified(&payload.join(name), size, hash, false))
        .collect::<Option<_>>()?;
    let delete = FILE_DISPOSITION_INFO { DeleteFile: true };
    let mut removed = 0;
    for file in stale {
        // SAFETY: dispose of the exact handle hashed above, never reopen by path.
        let done = unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfo,
                (&raw const delete).cast(),
                size_of_val(&delete) as u32,
            )
        };
        removed += usize::from(done != 0);
    }
    Some(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_every_current_file_before_retiring_a_known_asset() {
        let root = std::env::temp_dir().join(format!("DD upgrade {}", uuid::Uuid::new_v4()));
        let pages = root.join("payload/pages");
        let assets = pages.join("assets");
        fs::create_dir_all(&assets).unwrap();
        let previous = assets.join("index-OLD12345.js");
        let current = assets.join("index-NEW12345.js");
        let user = assets.join("third-party.js");
        let index = pages.join("index.html");
        let digest = format!("{:x}", Sha256::digest(b"original"));
        let old = [("index-OLD12345.js", 8, digest.as_str())];
        let live = [
            ("pages/index.html", 8, digest.as_str()),
            ("pages/assets/index-NEW12345.js", 8, digest.as_str()),
        ];
        for path in [&previous, &index, &user] {
            fs::write(path, b"original").unwrap();
        }
        assert_eq!(prune(&root, &live, &old), None); // interrupted before last file
        fs::write(&current, b"modified").unwrap();
        assert_eq!(prune(&root, &live, &old), None); // same length, wrong bytes
        assert_eq!(fs::read(&previous).unwrap(), b"original");
        fs::write(&current, b"original").unwrap();
        fs::write(&previous, b"modified").unwrap();
        assert_eq!(prune(&root, &live, &old), Some(0));
        assert_eq!(fs::read(&previous).unwrap(), b"modified");
        fs::write(&previous, b"original").unwrap();
        let locked = File::options()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&previous)
            .unwrap();
        assert_eq!(prune(&root, &live, &old), Some(0));
        drop(locked);
        let link = root.join("retained.js");
        fs::hard_link(&previous, &link).unwrap();
        assert_eq!(prune(&root, &live, &old), Some(0));
        fs::remove_file(link).unwrap();
        assert_eq!(prune(&root, &live, &old), Some(1));
        assert!(!previous.exists());
        assert_eq!(prune(&root, &live, &old), Some(0));
        for path in [&current, &index, &user] {
            assert_eq!(fs::read(path).unwrap(), b"original");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn embedded_cleanup_entries_cannot_target_the_active_release() {
        for &(name, _, _) in INDEX.1 {
            assert_eq!(Path::new(name).file_name(), Some(OsStr::new(name)));
            assert!(!INDEX.0.iter().any(|entry| entry
                .0
                .eq_ignore_ascii_case(&format!("pages/assets/{name}"))));
        }
    }
}
