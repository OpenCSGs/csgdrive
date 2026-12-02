use agentdrive_model::*;
use agentdrive_ports::*;
use async_trait::async_trait;
use std::{
    path::{Component, Path, PathBuf},
    sync::Arc,
};

#[cfg(agentdrive_native_mount)]
#[path = "s3_mount.rs"]
mod implementation;

pub struct NativeMountDriver {
    roots: Vec<PathBuf>,
    #[cfg(agentdrive_native_mount)]
    implementation: implementation::Driver,
}
impl std::fmt::Debug for NativeMountDriver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NativeMountDriver")
            .field("roots", &self.roots)
            .finish_non_exhaustive()
    }
}
impl NativeMountDriver {
    #[cfg(agentdrive_native_mount)]
    pub fn configure_s3_gateway(
        &self,
        endpoint: String,
        admin_endpoint: String,
        access_key: String,
        secret_key: String,
    ) -> Result<()> {
        self.implementation
            .configure(endpoint, admin_endpoint, access_key, secret_key)
    }

    pub fn new(roots: Vec<PathBuf>) -> Result<Arc<Self>> {
        let mut canonical = Vec::new();
        for root in roots {
            std::fs::create_dir_all(&root)?;
            canonical.push(root.canonicalize()?);
        }
        Ok(Arc::new(Self {
            roots: canonical,
            #[cfg(agentdrive_native_mount)]
            implementation: implementation::Driver::new()?,
        }))
    }
}

#[async_trait]
impl MountDriver for NativeMountDriver {
    fn supports_shared_writable_mounts(&self) -> bool {
        cfg!(agentdrive_native_mount)
    }

    async fn normalize_path(&self, path: &Path) -> Result<PathBuf> {
        if !path.is_absolute()
            || path
                .components()
                .any(|component| matches!(component, Component::ParentDir | Component::CurDir))
        {
            return Err(Error::invalid("mount path must be absolute and normalized"));
        }
        let parent = path
            .parent()
            .ok_or_else(|| Error::invalid("cannot mount over a filesystem root"))?
            .canonicalize()?;
        let name = path
            .file_name()
            .ok_or_else(|| Error::invalid("mount point needs a directory name"))?;
        let path = parent.join(name);
        if !self
            .roots
            .iter()
            .any(|root| path.starts_with(root) && &path != root)
        {
            return Err(Error::new(
                ErrorCode::PermissionDenied,
                "mount path is outside the configured mount roots",
            ));
        }
        // A disconnected NFS volume can block stat calls. The kernel mount table
        // already identifies this exact directory below the canonical, allowed parent.
        #[cfg(agentdrive_native_mount)]
        if implementation::is_mount_point(&path)? {
            return Ok(path);
        }
        if std::fs::symlink_metadata(&path).is_ok_and(|metadata| {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                metadata.file_attributes() & 0x400 != 0
            }
            #[cfg(not(windows))]
            {
                metadata.file_type().is_symlink()
            }
        }) {
            return Err(Error::new(
                ErrorCode::PermissionDenied,
                "mount path must not be a symbolic link",
            ));
        }
        Ok(path)
    }

    async fn mount(&self, spec: MountSpec, _file_system: Arc<dyn FileSystem>) -> Result<()> {
        self.normalize_path(&spec.binding.path).await?;
        #[cfg(agentdrive_native_mount)]
        {
            self.implementation.mount(&spec.binding).await
        }
        #[cfg(not(agentdrive_native_mount))]
        {
            Err(Error::new(
                ErrorCode::Unsupported,
                "native mounts are unavailable on this platform",
            ))
        }
    }

    #[cfg(agentdrive_native_mount)]
    async fn flush(&self, binding: &MountBinding) -> Result<()> {
        self.implementation.flush(binding).await
    }

    async fn unmount(&self, binding: &MountBinding) -> Result<()> {
        #[cfg(agentdrive_native_mount)]
        {
            self.implementation.unmount(binding).await
        }
        #[cfg(not(agentdrive_native_mount))]
        {
            let _ = binding;
            Err(Error::new(
                ErrorCode::Unsupported,
                "native mount support is not enabled",
            ))
        }
    }

    async fn status(&self, binding: &MountBinding) -> Result<NativeMountState> {
        #[cfg(agentdrive_native_mount)]
        {
            self.implementation.status(binding).await
        }
        #[cfg(not(agentdrive_native_mount))]
        {
            let _ = binding;
            Ok(NativeMountState::Absent)
        }
    }

    async fn detach_disconnected(&self, binding: &MountBinding) -> Result<bool> {
        self.normalize_path(&binding.path).await?;
        #[cfg(agentdrive_native_mount)]
        {
            self.implementation.detach_disconnected(binding).await
        }
        #[cfg(not(agentdrive_native_mount))]
        {
            Ok(false)
        }
    }

    fn capability(&self) -> &'static str {
        #[cfg(target_os = "macos")]
        {
            "rclone-nfs"
        }
        #[cfg(target_os = "linux")]
        {
            "rclone-fuse"
        }
        #[cfg(windows)]
        {
            "rclone-winfsp"
        }
        #[cfg(not(agentdrive_native_mount))]
        {
            "unsupported"
        }
    }
}
