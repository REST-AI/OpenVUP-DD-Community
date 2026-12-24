//! Desktop preferences and a bounded record of published media. Paths are
//! supplied by the native folder dialog or the worker, never by web content.
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

// The desktop and the clipper are different processes. Every accepted export
// holds a shared lock from queue admission through publication. The updater
// takes the exclusive lock before installing. A crashed process leaves no lease.
fn activity_file(data: &Path) -> io::Result<fs::File> {
    fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(data.join("clip-activity.lock"))
}

pub(crate) fn begin_export(data: &Path) -> io::Result<fs::File> {
    let file = activity_file(data)?;
    file.try_lock_shared()?;
    Ok(file)
}

pub fn try_begin_update(data: &Path) -> io::Result<Option<fs::File>> {
    let file = activity_file(data)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(e)) => Err(e),
    }
}

fn store(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    serde_json::to_writer(&mut tmp, value)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

pub fn destination(data: &Path, default: &Path) -> io::Result<PathBuf> {
    match fs::read(data.join("clip-folder.json")) {
        Ok(bytes) => {
            let dir: PathBuf = serde_json::from_slice(&bytes)?;
            if !dir.is_absolute() {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            Ok(dir)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(default.to_owned()),
        Err(e) => Err(e),
    }
}

pub fn select(data: &Path, dir: Option<&Path>) -> io::Result<()> {
    let prefs = data.join("clip-folder.json");
    if let Some(dir) = dir {
        if !dir.is_absolute() || !dir.is_dir() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        tempfile::NamedTempFile::new_in(dir)?;
        store(&prefs, &dir)
    } else {
        match fs::remove_file(prefs) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub job_id: String,
    pub directory: PathBuf,
    pub files: Vec<String>,
    pub created_at: i64,
}

pub fn history(data: &Path) -> io::Result<Vec<Entry>> {
    match fs::read(data.join("clip-history.json")) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

// Called by the single desktop worker, serialized by its job publication lock.
pub(crate) fn record(data: &Path, entry: Entry) -> io::Result<()> {
    let mut entries = history(data)?;
    entries.insert(0, entry);
    entries.truncate(100);
    store(&data.join("clip-history.json"), &entries)
}

impl Entry {
    pub fn media(&self, index: usize) -> io::Result<PathBuf> {
        let name = self.files.get(index).ok_or(io::ErrorKind::NotFound)?;
        if !self.directory.is_absolute()
            || Path::new(name).file_name() != Some(name.as_ref())
            || !(name.ends_with(".mp4") || name.ends_with(".mov"))
            || name.contains(['/', '\\', ':'])
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let path = self.directory.join(name);
        if !path.symlink_metadata()?.is_file() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn update_waits_for_every_export_and_blocks_new_admission() -> io::Result<()> {
        let data = tempfile::tempdir()?;
        let root = data.path();
        let running = begin_export(root)?;
        let queued = begin_export(root)?;
        assert!(try_begin_update(root)?.is_none());
        drop(running);
        assert!(try_begin_update(root)?.is_none());
        drop(queued);
        let installing = try_begin_update(root)?.expect("idle");
        assert_eq!(
            begin_export(root).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        assert!(try_begin_update(root)?.is_none());
        drop(installing);
        assert!(begin_export(root).is_ok());
        assert!(try_begin_update(&root.join("missing")).is_err());
        Ok(())
    }

    #[test]
    fn folder_switch_keeps_old_results_and_validates_open_targets() -> io::Result<()> {
        let data = tempfile::tempdir()?;
        let root = data.path();
        let custom = root.join("自定义");
        fs::create_dir(&custom)?;
        select(root, Some(&custom))?;
        assert_eq!(destination(root, root)?, custom);
        assert!(select(root, Some(Path::new("relative"))).is_err());
        fs::write(custom.join("a.mp4"), b"fixture")?;
        record(
            root,
            Entry {
                job_id: "job".into(),
                directory: custom.clone(),
                files: vec!["a.mp4".into(), "../a.mp4".into(), "a.exe".into()],
                created_at: 1,
            },
        )?;
        select(root, None)?;
        assert_eq!(destination(root, root)?, root);
        let entries = history(root)?;
        assert_eq!(entries[0].media(0)?, custom.join("a.mp4"));
        for i in 1..4 {
            assert!(entries[0].media(i).is_err())
        }
        fs::remove_file(custom.join("a.mp4"))?;
        assert!(entries[0].media(0).is_err());
        Ok(())
    }
}
