//! Reserve the directory rclone needs while the mount is starting.
use agentdrive_model::{Error, ErrorCode, Result};
use std::path::Path;

pub(crate) struct Placeholder<'a> {
    restore: Option<&'a Path>,
}
impl Placeholder<'_> {
    pub fn mounted(mut self) {
        self.restore = None;
    }
}
impl Drop for Placeholder<'_> {
    fn drop(&mut self) {
        if let Some(path) = self.restore
            && let Err(e) = std::fs::create_dir(path)
            && e.kind() != std::io::ErrorKind::AlreadyExists
        {
            tracing::warn!(%e, ?path, "could not restore mount directory");
        }
    }
}

pub(crate) fn prepare(path: &Path) -> Result<Placeholder<'_>> {
    std::fs::create_dir_all(path)?;
    let metadata = std::fs::symlink_metadata(path)?;
    #[cfg(windows)]
    let reparse = {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    };
    #[cfg(unix)]
    let reparse = metadata.file_type().is_symlink();
    if !metadata.is_dir() || reparse || std::fs::read_dir(path)?.next().transpose()?.is_some() {
        return Err(Error::new(
            ErrorCode::MountBusy,
            "mount path must be an empty regular directory",
        ));
    }
    #[cfg(windows)]
    {
        // WinFsp creates the junction itself. remove_dir also checks for concurrent additions.
        std::fs::remove_dir(path)?;
        Ok(Placeholder {
            restore: Some(path),
        })
    }
    #[cfg(unix)]
    Ok(Placeholder { restore: None })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_start_preserves_directory_and_existing_files() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("volume");
        drop(prepare(&path).unwrap());
        assert!(path.is_dir());
        std::fs::write(path.join("file"), b"keep").unwrap();
        assert!(prepare(&path).is_err());
        assert_eq!(std::fs::read(path.join("file")).unwrap(), b"keep");
    }
}
