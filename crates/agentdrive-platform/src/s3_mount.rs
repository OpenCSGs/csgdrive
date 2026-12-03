#[path = "rclone.rs"]
mod rclone;
use agentdrive_model::{AccessMode, Error, ErrorCode, MountBinding, Result};
use agentdrive_ports::NativeMountState;
use rclone::{detach, mount_source, source_name};
use std::{path::Path, process::Stdio, sync::OnceLock, time::Duration};
use tokio::process::Command;

pub(super) struct Driver {
    gateway: OnceLock<Gateway>,
}
struct Gateway {
    endpoint: String,
    admin_endpoint: String,
    access_key: String,
    secret_key: String,
    client: reqwest::Client,
}

/// Until the kernel reports a mount, cancellation must also stop helper processes.
#[cfg(unix)]
struct MountStartup(Option<rustix::process::Pid>);
#[cfg(unix)]
impl Drop for MountStartup {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            let _ = rustix::process::kill_process_group(pid, rustix::process::Signal::KILL);
        }
    }
}

fn alias(binding: &MountBinding) -> String {
    format!("drive-{}-{:x}", binding.id, binding.generation)
}

pub(super) fn is_mount_point(path: &Path) -> Result<bool> {
    Ok(mount_source(path)?.is_some_and(|source| !source.is_empty()))
}

impl Driver {
    pub fn new() -> Result<Self> {
        Ok(Self {
            gateway: OnceLock::new(),
        })
    }

    pub fn configure(
        &self,
        endpoint: String,
        admin_endpoint: String,
        access_key: String,
        secret_key: String,
    ) -> Result<()> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| Error::new(ErrorCode::Io, e.to_string()))?;
        self.gateway
            .set(Gateway {
                endpoint,
                admin_endpoint,
                access_key,
                secret_key,
                client,
            })
            .map_err(|_| Error::invalid("S3 mount gateway is already configured"))
    }

    pub async fn mount(&self, binding: &MountBinding) -> Result<()> {
        let gateway = self
            .gateway
            .get()
            .ok_or_else(|| Error::invalid("local S3 mount gateway is not configured"))?;
        let bucket = alias(binding);
        rclone::stop_detached(binding, &bucket).await?;
        if mount_source(&binding.path)?.is_some() {
            return Err(Error::new(
                ErrorCode::MountBusy,
                "mount directory is in use",
            ));
        }
        let placeholder = crate::mount_point::prepare(&binding.path)?;
        let response = gateway.client.post(format!("{}/mounts", gateway.admin_endpoint.trim_end_matches('/')))
            .json(&serde_json::json!({
                "action": "bind_ids", "bucket": bucket, "workspace_id": binding.workspace,
                "branch_id": binding.branch, "revision": binding.revision, "read_only": binding.access == AccessMode::ReadOnly
            })).send().await.map_err(|e| Error::new(ErrorCode::Io, format!("bind S3 volume: {e}")))?;
        if !response.status().is_success() {
            return Err(Error::new(
                ErrorCode::Conflict,
                format!(
                    "bind S3 volume: {} {}",
                    response.status(),
                    response.text().await.unwrap_or_default()
                ),
            ));
        }
        let mut cmd = rclone::command(binding, &bucket, &gateway.endpoint)?;
        cmd.env("AWS_ACCESS_KEY_ID", &gateway.access_key)
            .env("AWS_SECRET_ACCESS_KEY", &gateway.secret_key)
            .env_remove("AWS_SESSION_TOKEN")
            .stdin(Stdio::null())
            .stdout(Stdio::null());
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        let mut child = cmd
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| Error::new(ErrorCode::Io, format!("start rclone: {e}")))?;
        #[cfg(unix)]
        let mut group = MountStartup(
            child
                .id()
                .and_then(|id| rustix::process::Pid::from_raw(id as i32)),
        );
        let startup = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if let Some(status) = child.try_wait()? {
                    return Err(Error::new(
                        ErrorCode::Io,
                        format!(
                            "rclone exited before mounting (status {status}); check the daemon log"
                        ),
                    ));
                }
                if mount_source(&binding.path)?.as_deref() == Some(source_name(&bucket).as_str()) {
                    return Ok(());
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap_or_else(|_| {
            Err(Error::new(
                ErrorCode::Unavailable,
                "rclone mount timed out; check mount permissions and the daemon log",
            ))
        });
        if let Err(error) = startup {
            #[cfg(unix)]
            {
                if child.id().is_none() {
                    group.0 = None;
                }
                drop(group);
            }
            let _ = child.start_kill();
            let _ = child.wait().await;
            if mount_source(&binding.path)?.as_deref() == Some(source_name(&bucket).as_str()) {
                detach(&binding.path, &alias(binding)).await?;
            }
            return Err(error);
        }
        placeholder.mounted();
        #[cfg(unix)]
        {
            group.0 = None;
        }
        tokio::spawn(async move {
            if let Ok(status) = child.wait().await
                && !status.success()
            {
                tracing::warn!(%bucket, %status, "rclone stopped");
            }
        });
        Ok(())
    }

    pub async fn status(&self, binding: &MountBinding) -> Result<NativeMountState> {
        let Some(source) = mount_source(&binding.path)? else {
            return Ok(NativeMountState::Absent);
        };
        if source != source_name(&alias(binding)) {
            return Ok(NativeMountState::Unknown);
        }
        if rclone::disconnected(&binding.path, &alias(binding)).await? {
            return Ok(NativeMountState::Unknown);
        }
        Ok(NativeMountState::Mounted)
    }

    pub async fn flush(&self, binding: &MountBinding) -> Result<()> {
        if binding.access == AccessMode::ReadOnly {
            return Ok(());
        }
        if self.status(binding).await? != NativeMountState::Mounted {
            return Err(Error::new(
                ErrorCode::StaleBinding,
                "S3 branch mount is unavailable",
            ));
        }
        #[cfg(unix)]
        {
            let path = binding.path.clone();
            tokio::task::spawn_blocking(move || -> std::io::Result<()> {
                let mount = std::fs::File::open(path)?;
                // mount2 does not implement fsync on directory handles.
                #[cfg(target_os = "linux")]
                rustix::fs::syncfs(mount)?;
                #[cfg(not(target_os = "linux"))]
                rustix::fs::fsync(mount)?;
                Ok(())
            })
            .await
            .map_err(|e| Error::new(ErrorCode::Io, e.to_string()))??;
        }
        rclone::wait_for_uploads(&alias(binding)).await?;
        Ok(())
    }

    pub async fn unmount(&self, binding: &MountBinding) -> Result<()> {
        match self.status(binding).await? {
            NativeMountState::Absent => {
                rclone::stop_detached(binding, &alias(binding)).await?;
                return Ok(());
            }
            NativeMountState::Unknown => {
                return Err(Error::new(
                    ErrorCode::Conflict,
                    "mount directory belongs to another filesystem",
                ));
            }
            NativeMountState::Mounted => self.flush(binding).await?,
        }
        detach(&binding.path, &alias(binding)).await
    }

    pub async fn detach_disconnected(&self, binding: &MountBinding) -> Result<bool> {
        let bucket = alias(binding);
        if mount_source(&binding.path)?.as_deref() != Some(source_name(&bucket).as_str())
            || !rclone::disconnected(&binding.path, &bucket).await?
        {
            return Ok(false);
        }
        detach(&binding.path, &alias(binding)).await?;
        Ok(true)
    }
}
