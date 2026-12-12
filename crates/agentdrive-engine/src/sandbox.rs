use crate::Runtime;
use agentdrive_model::*;
use agentdrive_ports::*;
use async_trait::async_trait;
use std::{path::PathBuf, sync::Arc};
use tokio::sync::Mutex;

pub struct SandboxService {
    runtime: Arc<Runtime>,
    services: Services,
    driver: Arc<dyn SandboxRuntime>,
    mount_root: PathBuf,
    operations: Mutex<()>,
}
impl std::fmt::Debug for SandboxService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SandboxService").finish_non_exhaustive()
    }
}
impl SandboxService {
    pub async fn reconcile_exited(&self) -> Result<()> {
        let Ok(_operation) = self.operations.try_lock() else {
            return Ok(());
        };
        let branches: Vec<_> = self.runtime.sandbox_pins.lock().iter().copied().collect();
        for branch in branches {
            match self.driver.status(&branch.to_string()).await {
                Ok(status) if matches!(status.state, SandboxState::Stopped) => {
                    self.runtime.sandbox_pins.lock().remove(&branch);
                }
                Err(error) if error.code == ErrorCode::NotFound => {
                    self.runtime.sandbox_pins.lock().remove(&branch);
                }
                Err(error) => return Err(error),
                _ => {}
            }
        }
        Ok(())
    }

    pub fn new(
        runtime: Arc<Runtime>,
        services: Services,
        driver: Arc<dyn SandboxRuntime>,
        mount_root: PathBuf,
    ) -> Arc<Self> {
        let mount_root = mount_root.canonicalize().unwrap_or(mount_root);
        let _ = runtime.sandbox_mount_root.set(mount_root.clone());
        Arc::new(Self {
            runtime,
            services,
            driver,
            mount_root,
            operations: Mutex::new(()),
        })
    }
}
#[async_trait]
impl SandboxApi for SandboxService {
    async fn proxy_config(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
    ) -> Result<SandboxProxyConfig> {
        self.runtime
            .authorize(actor, workspace, Some(branch), Permission::Write)
            .await?;
        self.driver.proxy_config(&branch.to_string()).await
    }
    async fn set_proxy_config(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
        config: SandboxProxyConfig,
    ) -> Result<()> {
        let _operation = self.operations.lock().await;
        self.runtime
            .authorize(actor, workspace, Some(branch), Permission::Manage)
            .await?;
        self.driver
            .set_proxy_config(&branch.to_string(), config)
            .await
    }

    async fn delete(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
    ) -> Result<()> {
        let _operation = self.operations.lock().await;
        self.runtime
            .authorize(actor, workspace, Some(branch), Permission::Manage)
            .await?;
        match self.driver.status(&branch.to_string()).await {
            Ok(status) if !matches!(status.state, SandboxState::Stopped | SandboxState::Error) => {
                return Err(Error::new(
                    ErrorCode::Busy,
                    "请先停止 Sandbox，再删除系统磁盘",
                ));
            }
            Err(error) if error.code != ErrorCode::NotFound => return Err(error),
            _ => {}
        }
        if let Some(binding) = self
            .runtime
            .state
            .mounts()
            .await?
            .into_iter()
            .find(|binding| {
                binding.branch == branch
                    && binding.state == MountState::Ready
                    && binding.access == AccessMode::ReadWrite
            })
        {
            let saved = self
                .services
                .mounts
                .save(
                    RequestContext {
                        principal: actor.clone(),
                        request_id: format!("sandbox-delete-{}", OperationId::new()),
                    },
                    SaveMount {
                        message: Some("Save branch before deleting Sandbox".into()),
                        mount: binding.id,
                        expected_binding_generation: binding.generation,
                        durability: Durability::Local,
                        wait_for_remote_ms: None,
                    },
                )
                .await?;
            if let Some(error) = saved.error {
                return Err(error);
            }
            if !saved.local_saved {
                return Err(Error::new(
                    ErrorCode::Busy,
                    "分支文件尚未保存，请稍后重试删除",
                ));
            }
        }
        for record in self.runtime.state.operations(workspace).await? {
            if record.phase == OperationPhase::WaitingForQuiesce
                && self.is_initial_mount_prepare(&record, actor, workspace, branch)
            {
                self.services.operations.cancel(actor, record.id).await?;
            }
        }
        self.driver.delete(&branch.to_string()).await?;
        self.runtime.sandbox_pins.lock().remove(&branch);
        Ok(())
    }

    async fn template(&self, actor: &Principal) -> Result<Option<SandboxTemplate>> {
        self.services.workspace.list(actor).await?;
        self.driver.template().await
    }

    async fn templates(&self, actor: &Principal) -> Result<Vec<SandboxTemplate>> {
        self.services.workspace.list(actor).await?;
        self.driver.templates().await
    }

    async fn service(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
        service: &str,
    ) -> Result<SandboxConnection> {
        self.runtime
            .authorize(actor, workspace, Some(branch), Permission::Write)
            .await?;
        let status = self.driver.status(&branch.to_string()).await?;
        if !matches!(status.state, SandboxState::Ready)
            || !status.services.iter().any(|item| item.id == service)
        {
            return Err(Error::new(ErrorCode::Unavailable, "助手服务尚未就绪"));
        }
        let port = match service {
            "csgclaw" => 7011,
            _ => return Err(Error::invalid("未知的助手服务")),
        };
        self.driver.connect(&branch.to_string(), port).await
    }

    async fn mcp_config(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
    ) -> Result<SandboxMcpConfig> {
        self.runtime
            .authorize(actor, workspace, Some(branch), Permission::Write)
            .await?;
        self.driver.mcp_config(&branch.to_string()).await
    }

    async fn desktop_asset(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
        path: &str,
    ) -> Result<bytes::Bytes> {
        self.runtime
            .authorize(actor, workspace, Some(branch), Permission::Write)
            .await?;
        self.driver.desktop_asset(path).await
    }

    async fn desktop(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
    ) -> Result<SandboxConnection> {
        self.runtime
            .authorize(actor, workspace, Some(branch), Permission::Write)
            .await?;
        self.driver.connect(&branch.to_string(), 6080).await
    }

    async fn create(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
    ) -> Result<SandboxStatus> {
        self.create_with_template(actor, workspace, branch, None)
            .await
    }

    async fn create_with_template(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
        template_id: Option<String>,
    ) -> Result<SandboxStatus> {
        let _operation = self.operations.lock().await;
        self.runtime
            .authorize(actor, workspace, Some(branch), Permission::Write)
            .await?;
        let result = self
            .create_inner(actor, workspace, branch, template_id)
            .await;
        if let Err(error) = &result
            && let Ok(mut status) = self.driver.status(&branch.to_string()).await
        {
            if !matches!(
                status.state,
                SandboxState::Creating | SandboxState::Starting
            ) {
                return result;
            }
            status.state = SandboxState::Error;
            status.message = Some(error.message.clone());
            self.driver.report_progress(status).await;
        }
        result
    }
    async fn status(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
    ) -> Result<Option<SandboxStatus>> {
        self.runtime
            .authorize(actor, workspace, Some(branch), Permission::Read)
            .await?;
        self.reconcile_exited().await?;
        match self.driver.status(&branch.to_string()).await {
            Ok(status) => Ok(Some(status)),
            Err(error) if error.code == ErrorCode::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }
    async fn stop(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
    ) -> Result<SandboxStatus> {
        self.stop_inner(actor, workspace, branch, false).await
    }
    async fn force_stop(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
    ) -> Result<SandboxStatus> {
        self.stop_inner(actor, workspace, branch, true).await
    }
}

impl SandboxService {
    async fn stop_inner(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
        force: bool,
    ) -> Result<SandboxStatus> {
        let _operation = self.operations.lock().await;
        self.runtime
            .authorize(actor, workspace, Some(branch), Permission::Write)
            .await?;
        if force {
            self.driver.force_stop(&branch.to_string()).await?;
        } else {
            self.driver.stop(&branch.to_string()).await?;
        }
        self.runtime.sandbox_pins.lock().remove(&branch);
        if let Some(binding) = self.runtime.state.mounts().await?.into_iter().find(|m| {
            m.branch == branch && m.state == MountState::Ready && m.access == AccessMode::ReadWrite
        }) {
            let saved = self
                .services
                .mounts
                .save(
                    RequestContext {
                        principal: actor.clone(),
                        request_id: format!("sandbox-stop-{}", OperationId::new()),
                    },
                    SaveMount {
                        message: Some("Save Sandbox files".into()),
                        mount: binding.id,
                        expected_binding_generation: binding.generation,
                        durability: Durability::Local,
                        wait_for_remote_ms: None,
                    },
                )
                .await?;
            if let Some(error) = saved.error {
                return Err(error);
            }
            if !saved.local_saved {
                return Err(Error::new(
                    ErrorCode::Busy,
                    "Sandbox 已停止，但分支保存尚未完成，请稍后重试保存",
                ));
            }
        }
        self.driver.status(&branch.to_string()).await
    }
}

struct PendingPin {
    runtime: Arc<Runtime>,
    branch: BranchId,
    retained: bool,
}
impl Drop for PendingPin {
    fn drop(&mut self) {
        if !self.retained {
            self.runtime.sandbox_pins.lock().remove(&self.branch);
        }
    }
}

impl SandboxService {
    fn is_initial_mount_prepare(
        &self,
        record: &OperationRecord,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
    ) -> bool {
        record.name == "mount_prepare"
            && &record.principal == actor
            && record
                .request_id
                .starts_with(&format!("sandbox-mount-{branch}-"))
            && !record.local_saved
            && matches!(&record.pending, Some(PendingAction::MountChange { old: None, new: Some(new) })
                if new.workspace == workspace && new.branch == branch && &new.principal == actor
                    && new.path == self.mount_root.join(branch.to_string())
                    && new.access == AccessMode::ReadWrite && new.revision.is_none())
    }

    async fn pending_mount_operations(
        &self,
        workspace: WorkspaceId,
        branch: BranchId,
        binding: Option<&MountBinding>,
    ) -> Result<Vec<OperationRecord>> {
        let path = self.mount_root.join(branch.to_string());
        Ok(self
            .runtime
            .state
            .operations(workspace)
            .await?
            .into_iter()
            .filter(|record| match &record.pending {
                Some(PendingAction::MountChange { old, new }) => {
                    old.iter().chain(new.iter()).any(|mount| {
                        binding.map_or_else(
                            || mount.path == path,
                            |binding| {
                                mount.id == binding.id && mount.generation == binding.generation
                            },
                        )
                    })
                }
                Some(PendingAction::BranchSwitch { .. }) => true,
                Some(PendingAction::ApplyRevision { target, .. }) => target.branch == branch,
                Some(PendingAction::Transfer { .. }) => record.branch == Some(branch),
                None => false,
            })
            .collect())
    }

    async fn create_inner(
        &self,
        actor: &Principal,
        workspace: WorkspaceId,
        branch: BranchId,
        template_id: Option<String>,
    ) -> Result<SandboxStatus> {
        self.runtime
            .authorize(actor, workspace, Some(branch), Permission::Write)
            .await?;
        let id = branch.to_string();
        let existing = match self.driver.status(&id).await {
            Ok(status) => Some(status),
            Err(error) if error.code == ErrorCode::NotFound => None,
            Err(error) => return Err(error),
        };
        if let Some(id) = &template_id
            && existing
                .as_ref()
                .is_none_or(|status| &status.template_id != id)
            && !self
                .driver
                .templates()
                .await?
                .iter()
                .any(|item| &item.id == id)
        {
            return Err(Error::invalid("模板不存在"));
        }
        if let Some(status) = &existing {
            if template_id
                .as_ref()
                .is_some_and(|id| id != &status.template_id)
            {
                return Err(Error::new(
                    ErrorCode::Busy,
                    "已有 Sandbox 使用其他模板，请删除后重新创建",
                ));
            }
            if matches!(
                status.state,
                SandboxState::Ready | SandboxState::Starting | SandboxState::Creating
            ) {
                return Ok(status.clone());
            }
        }
        let template_id = template_id.or_else(|| existing.map(|status| status.template_id));
        let progress_template = match &template_id {
            Some(id) => id.clone(),
            None => self
                .driver
                .template()
                .await?
                .map(|template| template.id)
                .unwrap_or_else(default_sandbox_template),
        };
        self.driver
            .report_progress(SandboxStatus {
                template_id: progress_template,
                services: Vec::new(),
                id: id.clone(),
                workspace,
                branch,
                state: SandboxState::Creating,
                desktop_url: None,
                message: None,
                startup_step: Some("prepare_branch".into()),
            })
            .await;
        let value = self.runtime.branch(branch).await?;
        if value.owner != self.runtime.location || value.state != BranchState::Writable {
            return Err(Error::new(
                ErrorCode::BranchBusy,
                "Sandbox requires local branch write authority",
            ));
        }
        let path = self.mount_root.join(&id);
        let binding = self.runtime.state.mounts().await?.into_iter().find(|m| {
            m.path == path
                && m.branch == branch
                && m.access == AccessMode::ReadWrite
                && m.state != MountState::Released
        });
        let needs_recovery = binding.as_ref().is_some_and(|binding| {
            matches!(
                binding.state,
                MountState::RecoveryRequired | MountState::Suspended
            )
        });
        if binding.is_none() || needs_recovery {
            let pending = self
                .pending_mount_operations(workspace, branch, binding.as_ref())
                .await?;
            let request_id = match pending.as_slice() {
                [] => format!("sandbox-mount-{id}-{}", OperationId::new()),
                [record] if self.is_initial_mount_prepare(record, actor, workspace, branch) => {
                    record.request_id.clone()
                }
                _ => return Err(pending_mount_error()),
            };
            let prepared = self
                .services
                .mounts
                .prepare(
                    RequestContext {
                        principal: actor.clone(),
                        request_id,
                    },
                    PrepareMount {
                        automatic: false,
                        workspace,
                        branch: Some(branch),
                        revision: None,
                        path: path.clone(),
                        access: AccessMode::ReadWrite,
                        durability: binding
                            .as_ref()
                            .map_or(Durability::Local, |binding| binding.durability),
                    },
                )
                .await;
            let prepared = prepared.and_then(|record| match record.error {
                Some(error) => Err(error),
                None if record.mount_ready == Some(true) => Ok(record),
                None => Err(Error::new(
                    ErrorCode::MountBusy,
                    "挂载操作尚未完成，请在挂载管理中检查操作状态",
                )),
            });
            prepared.map_err(|mut error| {
                error.message = format!(
                    "分支目录挂载失败（{}）：{}。处理后点击“恢复挂载”重试。",
                    path.display(),
                    error.message
                );
                error
            })?;
        }
        let _lifecycle = self.runtime.lifecycle.lock().await;
        let binding = self
            .runtime
            .state
            .mounts()
            .await?
            .into_iter()
            .find(|m| {
                m.path == path
                    && m.branch == branch
                    && m.access == AccessMode::ReadWrite
                    && m.state == MountState::Ready
            })
            .ok_or_else(|| {
                Error::new(
                    ErrorCode::MountBusy,
                    "分支挂载尚未就绪，请在挂载管理中完成未结束的操作，再点击“恢复挂载”重试",
                )
            })?;
        if needs_recovery
            && !self
                .pending_mount_operations(workspace, branch, Some(&binding))
                .await?
                .is_empty()
        {
            return Err(pending_mount_error());
        }
        {
            let _branch = self.runtime.lock_branch(branch).await;
            let current = self.runtime.branch(branch).await?;
            current.check_write(self.runtime.location, value.authority_epoch)?;
            if binding
                .branch_generation
                .is_some_and(|generation| generation != current.generation)
            {
                return Err(Error::new(
                    ErrorCode::StaleBinding,
                    "Branch binding changed before Sandbox startup",
                ));
            }
            self.runtime.sandbox_pins.lock().insert(branch);
        }
        let mut pin = PendingPin {
            runtime: self.runtime.clone(),
            branch,
            retained: false,
        };
        match self
            .driver
            .start(SandboxLaunch {
                id,
                binding,
                template_id,
            })
            .await
        {
            Ok(status) => {
                pin.retained = true;
                Ok(status)
            }
            Err(error) => {
                self.runtime.sandbox_pins.lock().remove(&branch);
                Err(error)
            }
        }
    }
}

fn pending_mount_error() -> Error {
    Error::new(
        ErrorCode::Busy,
        "当前分支有未完成操作，请在挂载管理中完成该操作后重试",
    )
}
