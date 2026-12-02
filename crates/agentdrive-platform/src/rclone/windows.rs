use super::*;
use sha2::{Digest, Sha256};
use std::io;
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
use std::path::PathBuf;
use windows_sys::Win32::Foundation::ERROR_NOT_A_REPARSE_POINT;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES,
    GetVolumeInformationByHandleW,
};

pub(in super::super) fn source_name(bucket: &str) -> String {
    // WinFsp volume labels hold at most 32 UTF-16 characters.
    format!(
        "AD-{}",
        &format!("{:x}", Sha256::digest(bucket.as_bytes()))[..28]
    )
}

// Read the junction on the host filesystem without opening the WinFsp volume.
pub(super) fn junction_target(path: &Path) -> io::Result<Option<PathBuf>> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
        return Ok(None);
    }
    match std::fs::read_link(path) {
        Ok(target) => Ok(Some(target)),
        // The junction can disappear or become a regular directory between the two reads.
        Err(e)
            if e.kind() == io::ErrorKind::NotFound
                || e.raw_os_error() == Some(ERROR_NOT_A_REPARSE_POINT as i32) =>
        {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

#[allow(unsafe_code)]
pub(in super::super) fn mount_source(path: &Path) -> Result<Option<String>> {
    let Some(target) = junction_target(path)? else {
        return Ok(None);
    };
    // Do not follow user junctions or symbolic links into another directory.
    let target = target.to_string_lossy();
    let volume = target
        .trim_end_matches('\\')
        .strip_prefix(r"\Device\Volume{")
        .and_then(|s| s.strip_suffix('}'));
    if !volume.is_some_and(|s| uuid::Uuid::try_parse(s).is_ok()) {
        return Ok(Some(String::new()));
    }
    let handle = std::fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    let (mut label, mut kind) = ([0u16; 256], [0u16; 256]);
    // SAFETY: The handle stays open and both output buffers have the specified sizes.
    let ok = unsafe {
        GetVolumeInformationByHandleW(
            handle.as_raw_handle(),
            label.as_mut_ptr(),
            label.len() as u32,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            kind.as_mut_ptr(),
            kind.len() as u32,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let name = |buf: &[u16]| {
        String::from_utf16_lossy(&buf[..buf.iter().position(|v| *v == 0).unwrap_or(buf.len())])
    };
    let label = name(&label);
    let owned_label = label
        .strip_prefix("AD-")
        .is_some_and(|hash| hash.len() == 28 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()));
    Ok(Some(
        if owned_label && name(&kind).eq_ignore_ascii_case("FUSE-rclone") {
            label
        } else {
            String::new()
        },
    ))
}

pub(in super::super) async fn detach(path: &Path, bucket: &str) -> Result<()> {
    // A shell can retain the root directory as its working directory during branch switching.
    match std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
    {
        Ok(handle) => drop(handle),
        Err(e)
            if e.raw_os_error()
                == Some(windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION as i32) =>
        {
            return Err(
                Error::new(ErrorCode::MountBusy, "Windows mount directory is in use").retryable(),
            );
        }
        Err(e) => return Err(e.into()),
    }
    stop_server(path, bucket).await
}
