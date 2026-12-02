use super::*;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::PathBuf;

pub(super) const CLIENT: &str = "rclone nfsmount";

fn socket_path(bucket: &str) -> Result<PathBuf> {
    // rclone's control API can operate on files. Keep its Unix sockets accessible only to this user.
    let uid = rustix::process::geteuid().as_raw();
    let dir = PathBuf::from(format!("/tmp/agentdrive-rclone-{uid}"));
    match std::fs::DirBuilder::new().mode(0o700).create(&dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.into()),
    }
    let meta = dir.symlink_metadata()?;
    if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o077 != 0 {
        return Err(Error::invalid(
            "rclone control directory must be private and owned by this user",
        ));
    }
    Ok(dir.join(format!("{bucket}.sock")))
}

fn control_client(bucket: &str) -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .no_proxy()
        .unix_socket(socket_path(bucket)?)
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| Error::new(ErrorCode::Io, e.to_string()))
}

fn control_running(bucket: &str) -> Result<bool> {
    use std::io::ErrorKind;
    match std::os::unix::net::UnixStream::connect(socket_path(bucket)?) {
        Ok(_) => Ok(true),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => {
            Ok(false)
        }
        Err(e) => Err(e.into()),
    }
}

pub(super) fn command(binding: &MountBinding, bucket: &str, endpoint: &str) -> Result<Command> {
    let socket = socket_path(bucket)?;
    if socket.exists() {
        if control_running(bucket)? {
            return Err(Error::new(
                ErrorCode::MountBusy,
                "rclone is already serving this mount",
            ));
        }
        std::fs::remove_file(&socket)?;
    }
    // A one-bucket combine remote gives NFS a unique export name for this binding and generation.
    // rclone keys its on-disk write cache by remote name. Isolate concurrent volumes.
    let remote = bucket.replace('-', "_");
    let config = format!("RCLONE_CONFIG_{}", remote.to_ascii_uppercase());
    let mut cmd = Command::new("rclone");
    cmd.env(format!("{config}_TYPE"), "combine")
        .env(
            format!("{config}_UPSTREAMS"),
            format!("{bucket}=:s3:{bucket}"),
        )
        .arg("nfsmount")
        .arg(format!("{remote}:"))
        .arg(&binding.path)
        .args([
            "--config",
            "/dev/null",
            "--addr",
            "127.0.0.1:0",
            "-o",
            "locallocks",
            "--s3-provider",
            "Other",
            "--s3-region",
            "us-east-1",
            "--s3-endpoint",
            endpoint,
            "--s3-env-auth",
            "--s3-force-path-style",
            "--s3-no-check-bucket",
            "--s3-directory-markers",
            "--dir-cache-time",
            "1s",
            "--attr-timeout",
            "0s",
            "--vfs-cache-mode",
            "writes",
            "--vfs-write-back",
            "0s",
            "--rc",
            "--rc-no-auth",
            "--rc-addr",
        ])
        .arg(format!("unix://{}", socket.display()))
        .arg("--nfs-mount-path")
        .arg(format!("/{bucket}"));
    if binding.access == AccessMode::ReadOnly {
        cmd.args(["--read-only", "-o", "ro"]);
    }
    Ok(cmd)
}

pub(super) async fn wait_for_uploads(bucket: &str) -> Result<()> {
    let client = control_client(bucket)?;
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let response = client
                .post("http://localhost/vfs/stats")
                .send()
                .await
                .and_then(reqwest::Response::error_for_status)
                .map_err(|e| {
                    Error::new(
                        ErrorCode::Unavailable,
                        format!("read rclone upload status: {e}"),
                    )
                })?;
            let stats: serde_json::Value = response
                .json()
                .await
                .map_err(|e| Error::new(ErrorCode::Io, e.to_string()))?;
            let cache = &stats["diskCache"];
            if cache["erroredFiles"].as_u64() != Some(0)
                || cache["outOfSpace"].as_bool() != Some(false)
            {
                return Err(Error::new(
                    ErrorCode::Io,
                    "rclone could not save cached writes",
                ));
            }
            if cache["uploadsQueued"].as_u64() == Some(0)
                && cache["uploadsInProgress"].as_u64() == Some(0)
            {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .map_err(|_| Error::new(ErrorCode::Busy, "rclone is still uploading branch files"))?
}

// Finder and diskutil can unmount NFS while rclone continues serving its private socket.
pub(super) async fn stop_detached(binding: &MountBinding, bucket: &str) -> Result<()> {
    if !control_running(bucket)? {
        return Ok(());
    }
    if mount_source(&binding.path)?.is_some() {
        return Err(Error::new(
            ErrorCode::MountBusy,
            "mount directory is in use",
        ));
    }
    if binding.access == AccessMode::ReadWrite {
        wait_for_uploads(bucket).await?;
    }
    stop_server(&binding.path, bucket).await
}

pub(super) async fn detach(path: &Path, bucket: &str) -> Result<()> {
    if control_running(bucket)? {
        return stop_server(path, bucket).await;
    }
    // A terminated helper can leave a disconnected NFS mount in the kernel.
    let result = Command::new("/sbin/umount")
        .arg("-f")
        .arg(path)
        .output()
        .await?;
    if !result.status.success() {
        return Err(Error::new(
            ErrorCode::Io,
            format!(
                "unmount NFS volume: {}",
                String::from_utf8_lossy(&result.stderr).trim()
            ),
        ));
    }
    Ok(())
}

async fn stop_server(path: &Path, bucket: &str) -> Result<()> {
    // rclone owns the NFS listener and performs the unmount during shutdown.
    let client = control_client(bucket)?;
    let info: serde_json::Value = client
        .post("http://localhost/core/pid")
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| Error::new(ErrorCode::Io, format!("read rclone PID: {e}")))?
        .json()
        .await
        .map_err(|e| Error::new(ErrorCode::Io, e.to_string()))?;
    let pid = info["pid"]
        .as_i64()
        .and_then(|n| i32::try_from(n).ok())
        .and_then(rustix::process::Pid::from_raw)
        .ok_or_else(|| Error::integrity("invalid rclone PID"))?;
    client
        .post("http://localhost/core/quit")
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| Error::new(ErrorCode::Io, format!("stop rclone: {e}")))?;
    tokio::time::timeout(Duration::from_secs(20), async {
        // rclone closes its listeners before finishing its unmount hooks.
        while rustix::process::test_kill_process(pid) != Err(rustix::io::Errno::SRCH)
            || mount_source(path)?.as_deref() == Some(bucket)
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Ok(())
    })
    .await
    .map_err(|_| {
        Error::new(
            ErrorCode::MountBusy,
            "rclone did not release the NFS volume",
        )
    })?
}

pub(super) fn disconnected(_path: &Path, bucket: &str) -> Result<bool> {
    Ok(!control_running(bucket)?)
}

#[allow(unsafe_code)]
pub(super) fn mount_source(path: &Path) -> Result<Option<String>> {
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
