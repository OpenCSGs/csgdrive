#[cfg(target_os = "linux")]
#[path = "geesefs.rs"]
mod platform;
#[cfg(target_os = "macos")]
#[path = "rclone.rs"]
mod platform;
use agentdrive_model::{AccessMode, Error, ErrorCode, MountBinding, Result};
use agentdrive_ports::NativeMountState;
use platform::{CLIENT, detach, mount_source};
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
struct MountStartup(Option<rustix::process::Pid>);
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

#[cfg(target_os = "macos")]
pub(super) fn is_mount_point(path: &Path) -> Result<bool> {
    Ok(mount_source(path)?.is_some())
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
        tokio::fs::create_dir_all(&binding.path).await?;
        if tokio::fs::read_dir(&binding.path)
            .await?
            .next_entry()
            .await?
            .is_some()
        {
            return Err(Error::invalid("mount directory must be empty"));
        }
        let bucket = alias(binding);
        #[cfg(target_os = "macos")]
        platform::stop_detached(binding, &bucket).await?;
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
        let mut child = platform::command(binding, &bucket, &gateway.endpoint)?
            .env("AWS_ACCESS_KEY_ID", &gateway.access_key)
            .env("AWS_SECRET_ACCESS_KEY", &gateway.secret_key)
            .env_remove("AWS_SESSION_TOKEN")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .process_group(0)
            .spawn()
            .map_err(|e| Error::new(ErrorCode::Io, format!("start {CLIENT}: {e}")))?;
        let mut group = MountStartup(
            child
                .id()
                .and_then(|id| rustix::process::Pid::from_raw(id as i32)),
        );
        let startup = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if let Some(status) = child.try_wait()? {
                    return Err(Error::new(ErrorCode::Io, format!("{CLIENT} exited before mounting (status {status}); check the daemon log")));
                }
                if mount_source(&binding.path)?.as_deref() == Some(bucket.as_str()) {
                    return Ok(());
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }).await.unwrap_or_else(|_| Err(Error::new(ErrorCode::Unavailable,
            format!("{CLIENT} mount timed out; check mount permissions and the daemon log"))));
        if let Err(error) = startup {
            if child.id().is_none() {
                group.0 = None;
            }
            drop(group);
            let _ = child.wait().await;
            if mount_source(&binding.path)?.as_deref() == Some(bucket.as_str()) {
                detach(&binding.path, &alias(binding)).await?;
            }
            return Err(error);
        }
        group.0 = None;
        tokio::spawn(async move {
            if let Ok(status) = child.wait().await
                && !status.success()
            {
                tracing::warn!(%bucket, %status, client = CLIENT, "mount client stopped");
            }
        });
        Ok(())
    }

    pub async fn status(&self, binding: &MountBinding) -> Result<NativeMountState> {
        let Some(source) = mount_source(&binding.path)? else {
            return Ok(NativeMountState::Absent);
        };
        if source != alias(binding) {
            return Ok(NativeMountState::Unknown);
        }
        if platform::disconnected(&binding.path, &source)? {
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
        let path = binding.path.clone();
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            Ok(rustix::fs::fsync(std::fs::File::open(path)?)?)
        })
        .await
        .map_err(|e| Error::new(ErrorCode::Io, e.to_string()))??;
        #[cfg(target_os = "macos")]
        platform::wait_for_uploads(&alias(binding)).await?;
        Ok(())
    }

    pub async fn unmount(&self, binding: &MountBinding) -> Result<()> {
        match self.status(binding).await? {
            NativeMountState::Absent => {
                #[cfg(target_os = "macos")]
                platform::stop_detached(binding, &alias(binding)).await?;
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
        if mount_source(&binding.path)?.as_deref() != Some(bucket.as_str())
            || !platform::disconnected(&binding.path, &bucket)?
        {
            return Ok(false);
        }
        detach(&binding.path, &alias(binding)).await?;
        Ok(true)
    }
}
