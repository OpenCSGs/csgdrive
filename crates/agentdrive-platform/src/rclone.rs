use super::*;
#[cfg_attr(windows, path = "rclone/control_windows.rs")]
#[cfg_attr(unix, path = "rclone/control_unix.rs")]
mod control;
#[cfg_attr(windows, path = "rclone/windows.rs")]
#[cfg_attr(target_os = "macos", path = "rclone/macos.rs")]
#[cfg_attr(target_os = "linux", path = "rclone/linux.rs")]
mod host;
pub(super) use host::{detach, mount_source};

#[cfg(unix)]
pub(super) fn source_name(bucket: &str) -> String {
    bucket.to_owned()
}
#[cfg(windows)]
pub(super) use host::source_name;

pub(super) fn command(binding: &MountBinding, bucket: &str, endpoint: &str) -> Result<Command> {
    // A distinct remote per generation also isolates the rclone write cache.
    let remote = bucket.replace('-', "_");
    let config = format!("RCLONE_CONFIG_{}", remote.to_ascii_uppercase());
    let mut cmd = Command::new("rclone");
    #[cfg(target_os = "macos")]
    {
        cmd.env(format!("{config}_TYPE"), "combine")
            .env(
                format!("{config}_UPSTREAMS"),
                format!("{bucket}=:s3:{bucket}"),
            )
            .args([
                "nfsmount",
                "--addr",
                "127.0.0.1:0",
                "-o",
                "locallocks",
                "-o",
                "actimeo=1",
                "-o",
                "nonegnamecache",
                "--dir-cache-time",
                "1s",
                "--nfs-mount-path",
            ])
            .arg(format!("/{bucket}"));
    }
    #[cfg(not(target_os = "macos"))]
    {
        cmd.env(format!("{config}_TYPE"), "s3");
        #[cfg(target_os = "linux")]
        cmd.args(["mount2", "--attr-timeout", "250ms"]);
        #[cfg(windows)]
        cmd.args(["mount", "--attr-timeout", "0s"]);
        cmd.args(["--devname", bucket, "--dir-cache-time", "250ms"]);
    }
    #[cfg(windows)]
    cmd.arg("--volname").arg(source_name(bucket));
    let remote_path = if cfg!(target_os = "macos") {
        format!("{remote}:")
    } else {
        format!("{remote}:{bucket}")
    };
    // WinFsp interprets verbatim drive paths as mount-manager requests.
    #[cfg(windows)]
    let mount_path = dunce::simplified(&binding.path);
    #[cfg(not(windows))]
    let mount_path = &binding.path;
    cmd.arg(remote_path).arg(mount_path).args([
        "--config",
        if cfg!(windows) { "NUL" } else { "/dev/null" },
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
        "--poll-interval",
        "0s",
        "--vfs-cache-mode",
        "writes",
        "--vfs-write-back",
        "0s",
        "--rc",
    ]);
    control::configure(&mut cmd, bucket)?;
    if binding.access == AccessMode::ReadOnly {
        cmd.arg("--read-only");
        #[cfg(target_os = "macos")]
        cmd.args(["-o", "ro"]);
    }
    Ok(cmd)
}

fn client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
}
fn rc_error(e: reqwest::Error) -> Error {
    Error::new(
        ErrorCode::Unavailable,
        format!("rclone control request failed: {e}"),
    )
}
struct Control {
    client: reqwest::Client,
    url: String,
    #[cfg(windows)]
    password: uuid::Uuid,
}
impl Control {
    fn request(&self, method: &str) -> reqwest::RequestBuilder {
        let request = self.client.post(format!("{}/{method}", self.url));
        #[cfg(windows)]
        let request = request.basic_auth("agentdrive", Some(self.password));
        request
    }
    async fn post(&self, method: &str) -> Result<reqwest::Response> {
        self.request(method)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(rc_error)
    }
}
pub(super) async fn wait_for_uploads(bucket: &str) -> Result<()> {
    let control = control::connect(bucket)?;
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let response = control.post("vfs/stats").await?;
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

pub(super) async fn stop_detached(binding: &MountBinding, bucket: &str) -> Result<()> {
    if !control::running(bucket).await? {
        #[cfg(windows)]
        control::forget(bucket)?;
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

async fn stop_server(path: &Path, bucket: &str) -> Result<()> {
    let control = control::connect(bucket)?;
    #[cfg(windows)]
    let volume_attached = {
        // WinFsp cancels volume I/O during teardown. Track the original host junction instead.
        let original = host::junction_target(path)?;
        move || Ok(original.is_some() && host::junction_target(path)? == original)
    };
    #[cfg(unix)]
    let volume_attached = || Ok(mount_source(path)?.as_deref() == Some(bucket));
    #[cfg(unix)]
    let pid = {
        let info: serde_json::Value = control
            .post("core/pid")
            .await?
            .json()
            .await
            .map_err(rc_error)?;
        info["pid"]
            .as_i64()
            .and_then(|v| i32::try_from(v).ok())
            .and_then(rustix::process::Pid::from_raw)
            .ok_or_else(|| Error::integrity("invalid rclone PID"))?
    };
    control.post("core/quit").await?;
    #[cfg(target_os = "linux")]
    if mount_source(path)?.as_deref() == Some(bucket) {
        // Detach from the namespace even when another process retains its working directory.
        if let Err(error) = run_unmount("fusermount3", "-uz", path).await
            && mount_source(path)?.as_deref() == Some(bucket)
        {
            return Err(error);
        }
    }
    wait_for_exit(bucket, volume_attached).await?;
    #[cfg(unix)]
    tokio::time::timeout(Duration::from_secs(20), async {
        while rustix::process::test_kill_process(pid) != Err(rustix::io::Errno::SRCH) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .map_err(|_| Error::new(ErrorCode::MountBusy, "rclone process did not exit"))?;
    #[cfg(windows)]
    control::forget(bucket)?;
    Ok(())
}

async fn wait_for_exit(bucket: &str, volume_attached: impl Fn() -> Result<bool>) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(20), async {
        while volume_attached()? || control::running(bucket).await? {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Ok(())
    })
    .await
    .map_err(|_| Error::new(ErrorCode::MountBusy, "rclone did not release the volume"))?
}

pub(super) async fn disconnected(_path: &Path, bucket: &str) -> Result<bool> {
    #[cfg(target_os = "linux")]
    if std::fs::symlink_metadata(_path).is_err_and(|e| e.raw_os_error() == Some(libc::ENOTCONN)) {
        return Ok(true);
    }
    Ok(!control::running(bucket).await?)
}

#[cfg(unix)]
async fn run_unmount(program: &str, flag: &str, path: &Path) -> Result<()> {
    let output = Command::new(program).arg(flag).arg(path).output().await?;
    if !output.status.success() {
        return Err(Error::new(
            ErrorCode::Io,
            format!(
                "{program}: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        ));
    }
    Ok(())
}
