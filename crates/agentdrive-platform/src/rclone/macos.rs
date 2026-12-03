use super::*;

#[allow(unsafe_code)]
pub(in super::super) fn mount_source(path: &Path) -> Result<Option<String>> {
    use std::ffi::{CStr, OsStr};
    use std::os::unix::ffi::OsStrExt;
    // SAFETY: A null buffer asks for the mount count without writing records.
    let count = unsafe { libc::getfsstat(std::ptr::null_mut(), 0, libc::MNT_NOWAIT) };
    if count < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let mut capacity = count as usize + 8;
    loop {
        let mut mounts: Vec<libc::statfs> = Vec::with_capacity(capacity);
        let bytes = i32::try_from(capacity * size_of::<libc::statfs>())
            .map_err(|_| Error::integrity("mount table is too large"))?;
        // SAFETY: The allocation has space for bytes bytes; getfsstat initializes each record it returns.
        let filled = unsafe { libc::getfsstat(mounts.as_mut_ptr(), bytes, libc::MNT_NOWAIT) };
        if filled < 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        if filled as usize >= capacity {
            capacity *= 2;
            continue;
        }
        // SAFETY: Only the first filled records were written by getfsstat.
        unsafe {
            mounts.set_len(filled as usize);
        }
        for record in mounts {
            // SAFETY: Darwin's statfs stores both mount names as nul-terminated strings.
            let target = unsafe { CStr::from_ptr(record.f_mntonname.as_ptr()) };
            if path.as_os_str() == OsStr::from_bytes(target.to_bytes()) {
                // SAFETY: As above for the mounted-from name.
                let source = unsafe { CStr::from_ptr(record.f_mntfromname.as_ptr()) };
                // SAFETY: f_fstypename is the nul-terminated filesystem type in this record.
                let kind = unsafe { CStr::from_ptr(record.f_fstypename.as_ptr()) };
                let alias = source
                    .to_str()
                    .ok()
                    .and_then(|s| s.strip_prefix("localhost:/"));
                return Ok(Some(
                    if kind.to_bytes() == b"nfs" {
                        alias.unwrap_or("")
                    } else {
                        ""
                    }
                    .into(),
                ));
            }
        }
        return Ok(None);
    }
}

pub(in super::super) async fn detach(path: &Path, bucket: &str) -> Result<()> {
    if control::running(bucket).await? {
        return stop_server(path, bucket).await;
    }
    run_unmount("/sbin/umount", "-f", path).await
}
