use crate::{FileService, OperationService, RevisionService, Runtime, runtime::check_guard};
use agentdrive_model::*;
use agentdrive_ports::*;
use async_trait::async_trait;
use std::sync::{Arc, OnceLock, Weak};

mod collaboration;
mod shutdown;

pub struct MountService {
    runtime: Arc<Runtime>,
    revisions: Arc<RevisionService>,
    operations: Arc<OperationService>,
    files: Arc<FileService>,
    driver: Arc<dyn MountDriver>,
    identity: LocalIdentity,
    write_access: OnceLock<Weak<dyn WriteAccess>>,
}

impl std::fmt::Debug for MountService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MountService")
            .field("driver", &self.driver.capability())
            .finish_non_exhaustive()
    }
}

impl MountService {
    pub fn new(
        runtime: Arc<Runtime>,
        revisions: Arc<RevisionService>,
        operations: Arc<OperationService>,
        files: Arc<FileService>,
        driver: Arc<dyn MountDriver>,
        identity: LocalIdentity,
    ) -> Arc<Self> {
        Arc::new(Self {
            runtime,
            revisions,
            operations,
            files,
            driver,
            identity,
            write_access: OnceLock::new(),
        })
    }

    pub(crate) fn supports_shared_writable_mounts(&self) -> bool {
        self.driver.supports_shared_writable_mounts()
    }

    pub(crate) fn set_write_access(&self, access: Weak<dyn WriteAccess>) {
        let _ = self.write_access.set(access);
    }

    async fn prepare_revision_write(
        &self,
        actor: &Principal,
        target: BranchGuard,
        merge: Option<MergeId>,
    ) -> Result<BranchGuard> {
        match self.write_access.get().and_then(Weak::upgrade) {
            Some(access) => {
                access
                    .prepare_branch_write(
                        actor,
                        target,
                        if merge.is_some() {
                            Permission::Merge
                        } else {
                            Permission::Write
                        },
                    )
                    .await
            }
            None => Ok(target),
        }
    }

    async fn check_mount_access(&self, branch: &Branch) -> Result<()> {
        if self
            .write_access
            .get()
            .and_then(Weak::upgrade)
            .is_some_and(|access| access.automatic_enabled_for(branch.workspace))
            && self
                .runtime
                .state
                .collaboration(branch.id)
                .await?
                .is_some_and(|record| record.settings.enabled)
        {
            if branch.protected || branch.state == BranchState::Deleted {
                return Err(Error::new(
                    ErrorCode::ReadOnly,
                    "branch cannot accept collaborative changes",
                ));
            }
            return Ok(());
        }
        branch.check_write(self.runtime.location, branch.authority_epoch)
    }

    pub(crate) async fn plan(
        &self,
        actor: &Principal,
        request: &PrepareMount,
        generation: u64,
    ) -> Result<(Option<MountBinding>, MountBinding)> {
        let branch = request
            .branch
            .ok_or_else(|| Error::integrity("mount branch is unresolved"))?;
        let path = self.driver.normalize_path(&request.path).await?;
        let mounts = self.runtime.state.mounts().await?;
        let old = mounts
            .iter()
            .find(|mount| mount.path == path && mount.state != MountState::Released)
            .cloned();
        if let Some(old) = &old {
            self.runtime
                .authorize(actor, old.workspace, Some(old.branch), Permission::Manage)
                .await?;
        }
        if !self.supports_shared_writable_mounts()
            && request.access == AccessMode::ReadWrite
            && !self.runtime.is_sandbox_mount(&path, branch)
            && mounts.iter().any(|mount| {
                mount.branch == branch
                    && !self.runtime.is_sandbox_mount(&mount.path, branch)
                    && mount.access == AccessMode::ReadWrite
                    && mount.state != MountState::Released
                    && old.as_ref().is_none_or(|old| old.id != mount.id)
            })
        {
            return Err(Error::new(
                ErrorCode::MountBusy,
                "branch already has a writable mount",
            ));
        }
        // Keep one desktop directory attached to the local branch selection. Other
        // writable directories and Sandbox guests retain their explicit branch.
        let follows_selection = request.access == AccessMode::ReadWrite
            && !self.runtime.is_sandbox_mount(&path, branch)
            && self
                .runtime
                .state
                .selected_branch(request.workspace)
                .await?
                .is_none_or(|id| id == branch)
            && !mounts.iter().any(|m| {
                m.workspace == request.workspace
                    && m.follows_selection
                    && m.state != MountState::Released
            });
        let new = MountBinding {
            follows_selection,
            branch_generation: Some(generation),
            id: MountId::new(),
            workspace: request.workspace,
            branch,
            revision: request.revision,
            generation,
            path,
            principal: actor.clone(),
            identity: self.identity,
            durability: request.durability,
            access: request.access,
            state: MountState::Preparing,
        };
        Ok((old, new))
    }

    // 调用方持有 lifecycle 锁，分支创建与本机选择在同一个事务中提交。
    async fn location_branch(&self, actor: &Principal, workspace: WorkspaceId) -> Result<Branch> {
        if let Some(id) = self.runtime.state.selected_branch(workspace).await? {
            let branch = self.runtime.branch(id).await?;
            branch.check_write(self.runtime.location, branch.authority_epoch)?;
            return Ok(branch);
        }
        let mut local: Vec<_> = self
            .runtime
            .state
            .branches(workspace)
            .await?
            .into_iter()
            .filter(|branch| {
                branch.owner == self.runtime.location
                    && branch.state == BranchState::Writable
                    && !branch.protected
            })
            .collect();
        let references = if local.is_empty() {
            let references = self.revisions.publisher.discover(workspace).await?;
            local = self
                .runtime
                .state
                .branches(workspace)
                .await?
                .into_iter()
                .filter(|branch| {
                    branch.owner == self.runtime.location
                        && branch.state == BranchState::Writable
                        && !branch.protected
                })
                .collect();
            references
        } else {
            Vec::new()
        };
        if local.len() == 1 {
            let branch = local.into_iter().next().unwrap();
            self.runtime
                .state
                .commit(LocalCommit {
                    selections: vec![WorkspaceSelection {
                        workspace,
                        branch: branch.id,
                    }],
                    ..Default::default()
                })
                .await?;
            return Ok(branch);
        }
        if !local.is_empty() {
            return Err(Error::invalid("select a local branch with branch_switch"));
        }
        let info = self
            .runtime
            .authorize(actor, workspace, None, Permission::Write)
            .await?;
        let initial = self
            .revisions
            .trees
            .revision(workspace, info.initial_revision)
            .await?;
        let source_branch = initial.branch.ok_or_else(|| {
            Error::new(
                ErrorCode::RecoveryRequired,
                "workspace has no root branch; select an explicit branch",
            )
        })?;
        info.authorize(actor, Some(source_branch), Permission::Read)?;
        let remote = references
            .into_iter()
            .find(|reference| reference.branch == source_branch && !reference.deleted)
            .ok_or_else(|| {
                Error::new(ErrorCode::NotFound, "workspace root branch is unavailable")
            })?;
        let source = remote.autosave_head.unwrap_or(remote.formal_head);
        let name = format!("location-{}", self.runtime.location);
        let context = match self
            .operations
            .start(
                RequestContext {
                    principal: actor.clone(),
                    request_id: OperationId::new().to_string(),
                },
                "location_branch_create",
                &(workspace, source, &name),
                Some(workspace),
                None,
            )
            .await?
        {
            OperationStart::New(context) => context,
            OperationStart::Existing(_) => {
                return Err(Error::integrity("generated request already exists"));
            }
        };
        let _protection = self.runtime.objects.read().await;
        let record = self
            .revisions
            .fork_locked(
                context.clone(),
                workspace,
                crate::revisions::ForkSource {
                    revision: source,
                    working_root: Some(remote.working_root),
                },
                name,
                Some(source_branch),
                true,
            )
            .await;
        match record {
            Ok(record) => match record.result {
                Some(CommandResult::Branch { branch }) => Ok(branch),
                _ => Err(Error::integrity("created branch result is missing")),
            },
            Err(error) => {
                self.operations.fail(&context, error.clone()).await?;
                Err(error)
            }
        }
    }

    async fn pause_old(&self, old: &MountBinding) -> Result<()> {
        let _gate = self.runtime.lock_branch(old.branch).await;
        self.runtime.check_mutation(old.branch)?;
        if self.runtime.is_sandbox_mount(&old.path, old.branch) {
            self.runtime.check_sandbox(old.branch)?;
        }
        let mut current = self
            .runtime
            .state
            .mount(old.id)
            .await?
            .ok_or_else(|| Error::new(ErrorCode::StaleBinding, "old mount is missing"))?;
        if current.generation != old.generation {
            return Err(Error::new(
                ErrorCode::StaleBinding,
                "old mount generation changed",
            ));
        }
        if !self.supports_shared_writable_mounts() && self.files.open_handles(old.id) != 0 {
            return Err(Error::new(
                ErrorCode::MountBusy,
                "close open file handles before releasing the mount",
            ));
        }
        if current.state != MountState::Released {
            current.state = MountState::Paused;
            self.runtime
                .state
                .commit(LocalCommit {
                    mounts: vec![current],
                    ..Default::default()
                })
                .await?;
        }
        Ok(())
    }

    async fn remove_old(&self, old: &MountBinding) -> Result<()> {
        self.pause_old(old).await?;
        let result = async {
            if old.access == AccessMode::ReadWrite
                && !self
                    .runtime
                    .state
                    .workspace(old.workspace)
                    .await?
                    .is_some_and(|w| w.deleted)
            {
                let branch = self.runtime.branch(old.branch).await?;
                if branch.state == BranchState::Writable
                    && branch.owner == self.runtime.location
                    && branch.mutation_seq != branch.saved_seq
                {
                    self.revisions
                        .flush(old.branch, old.principal.clone(), old.durability)
                        .await?;
                }
            }
            if self.driver.status(old).await? != NativeMountState::Absent {
                self.driver.unmount(old).await?;
            }
            let mut released = old.clone();
            released.state = MountState::Released;
            self.runtime
                .state
                .commit(LocalCommit {
                    mounts: vec![released],
                    ..Default::default()
                })
                .await
        }
        .await;
        if result.is_err() {
            let mut restored = old.clone();
            restored.state = if self.driver.status(old).await? == NativeMountState::Mounted {
                MountState::Ready
            } else {
                MountState::RecoveryRequired
            };
            self.runtime
                .state
                .commit(LocalCommit {
                    mounts: vec![restored],
                    ..Default::default()
                })
                .await?;
        }
        result
    }

    async fn install_new(&self, binding: &MountBinding) -> Result<MountBinding> {
        self.runtime
            .authorize(
                &binding.principal,
                binding.workspace,
                Some(binding.branch),
                Permission::Read,
            )
            .await?;
        let mut ready = binding.clone();
        ready.state = MountState::Ready;
        self.runtime
            .state
            .commit(LocalCommit {
                mounts: vec![ready.clone()],
                ..Default::default()
            })
            .await?;
        let installed = async {
            let state = self.driver.status(&ready).await?;
            if state == NativeMountState::Mounted {
                return Ok(());
            }
            if state == NativeMountState::Unknown
                && !self.driver.detach_disconnected(&ready).await?
            {
                return Err(Error::new(
                    ErrorCode::MountBusy,
                    "native mount identity cannot be confirmed",
                ));
            }
            self.driver
                .mount(
                    MountSpec {
                        binding: ready.clone(),
                    },
                    self.files.clone(),
                )
                .await
        }
        .await;
        if let Err(error) = installed {
            let mut failed = ready;
            failed.state = MountState::RecoveryRequired;
            self.runtime
                .state
                .commit(LocalCommit {
                    mounts: vec![failed],
                    ..Default::default()
                })
                .await?;
            return Err(error);
        }
        Ok(ready)
    }

    async fn execute(&self, mut operation: OperationRecord) -> Result<OperationRecord> {
        let pending = operation
            .pending
            .clone()
            .ok_or_else(|| Error::invalid("operation has no pending mount action"))?;
        let result = async {
            match pending {
                PendingAction::BranchSwitch {
                    selection,
                    previous,
                    old,
                    new,
                } => {
                    let selected = self
                        .runtime
                        .state
                        .selected_branch(selection.workspace)
                        .await?;
                    if selected.is_some_and(|id| id != previous) {
                        return Err(Error::new(
                            ErrorCode::TargetMoved,
                            "workspace selection changed",
                        ));
                    }
                    let branch = self.runtime.branch(selection.branch).await?;
                    branch.check_write(self.runtime.location, branch.authority_epoch)?;
                    if new.as_ref().is_some_and(|new| {
                        new.branch_generation.unwrap_or(new.generation) != branch.generation
                    }) {
                        return Err(Error::new(
                            ErrorCode::TargetMoved,
                            "target branch generation changed",
                        ));
                    }
                    if let Some(old) = &old {
                        self.remove_old(old).await?;
                    }
                    let binding = match &new {
                        Some(new) => Some(self.install_new(new).await?),
                        None => None,
                    };
                    operation.pending = None;
                    operation.phase = OperationPhase::Complete;
                    operation.local_saved = true;
                    operation.mount_ready = binding.as_ref().map(|_| true);
                    operation.error = None;
                    operation.result = Some(CommandResult::Branch { branch });
                    self.runtime
                        .state
                        .commit(LocalCommit {
                            selections: vec![selection],
                            operations: vec![operation.clone()],
                            ..Default::default()
                        })
                        .await?;
                    Ok(operation.clone())
                }
                PendingAction::MountChange { old, new } => {
                    if let (Some(old), Some(new)) = (&old, &new)
                        && old.id == new.id
                    {
                        return self.execute_rebind(operation.clone(), old, new).await;
                    }
                    if let Some(new) = &new {
                        let branch = self.runtime.branch(new.branch).await?;
                        if branch.generation != new.branch_generation.unwrap_or(new.generation)
                            || self
                                .runtime
                                .state
                                .mount(new.id)
                                .await?
                                .is_some_and(|mount| {
                                    mount.state == MountState::Released
                                        || mount.generation != new.generation
                                })
                        {
                            return Err(Error::new(
                                ErrorCode::StaleBinding,
                                "pending mount binding has changed",
                            ));
                        }
                        if new.access == AccessMode::ReadWrite {
                            self.check_mount_access(&branch).await?;
                        }
                        if self.runtime.state.mounts().await?.iter().any(|mount| {
                            mount.state != MountState::Released
                                && mount.id != new.id
                                && old.as_ref().is_none_or(|old| old.id != mount.id)
                                && (mount.path == new.path
                                    || (!self.supports_shared_writable_mounts()
                                        && new.access == AccessMode::ReadWrite
                                        && mount.access == AccessMode::ReadWrite
                                        && mount.branch == new.branch
                                        && !self
                                            .runtime
                                            .is_sandbox_mount(&mount.path, mount.branch)
                                        && !self.runtime.is_sandbox_mount(&new.path, new.branch)))
                        }) {
                            return Err(Error::new(
                                ErrorCode::MountBusy,
                                "pending mount conflicts with an active binding",
                            ));
                        }
                    }
                    if let Some(old) = &old {
                        self.remove_old(old).await?;
                    }
                    let binding = match new {
                        Some(new) => Some(self.install_new(&new).await?),
                        None => None,
                    };
                    let mut commit = LocalCommit::default();
                    if let Some(binding) = binding {
                        operation.result = Some(CommandResult::Mount { binding });
                    } else {
                        operation.result = Some(CommandResult::Updated);
                    }
                    operation.phase = OperationPhase::Complete;
                    operation.pending = None;
                    operation.local_saved = true;
                    operation.mount_ready = Some(true);
                    operation.error = None;
                    commit.operations.push(operation.clone());
                    self.runtime.state.commit(commit).await?;
                    Ok(operation.clone())
                }
                PendingAction::ApplyRevision {
                    target,
                    revision,
                    merge,
                    mount,
                    durability,
                } => {
                    if !operation.local_saved {
                        if let Some(old) = &mount {
                            self.remove_old(old).await?;
                        }
                        operation = self
                            .apply_replacement(operation.clone(), target, revision, merge)
                            .await?;
                    }
                    if let Some(old) = mount {
                        let branch = self.runtime.branch(target.branch).await?;
                        let mut new = old;
                        new.generation = crate::runtime::increment(new.generation)?;
                        new.branch_generation = Some(branch.generation);
                        new.state = MountState::Preparing;
                        self.install_new(&new).await?;
                    }
                    let mut commit = LocalCommit::default();
                    if let Some(id) = merge {
                        let mut candidate = self
                            .runtime
                            .state
                            .merge(id)
                            .await?
                            .ok_or_else(|| Error::integrity("merge candidate is missing"))?;
                        if let Some(CommandResult::Revision { revision, .. }) = operation.result {
                            candidate.applied_revision = Some(revision);
                        }
                        commit.merges.push(candidate);
                    }
                    let mut records = self
                        .operations
                        .update(&[operation.id], commit, |current| {
                            current.pending = None;
                            current.error = None;
                            current.mount_ready = Some(true);
                            current.phase = if current.remote_confirmed {
                                OperationPhase::Complete
                            } else {
                                OperationPhase::LocalSaved
                            };
                        })
                        .await?;
                    self.revisions
                        .finish_durability(records.remove(0), durability)
                        .await
                }
                PendingAction::Transfer { .. } => {
                    Err(Error::invalid("ownership transfer is not a mount action"))
                }
            }
        }
        .await;
        match result {
            Ok(record) => Ok(record),
            Err(error) => {
                let current = self
                    .runtime
                    .state
                    .operation(operation.id)
                    .await?
                    .ok_or_else(|| Error::integrity("mount operation is missing"))?;
                if !current.local_saved
                    && let Some(PendingAction::ApplyRevision {
                        mount: Some(old), ..
                    }) = &current.pending
                {
                    let branch = self.runtime.branch(old.branch).await?;
                    if branch.generation == old.branch_generation.unwrap_or(old.generation)
                        && branch.state == BranchState::Writable
                        && let Err(restore_error) = self.install_new(old).await
                    {
                        tracing::warn!(error = %restore_error, "previous mount requires recovery");
                    }
                }
                let mut records = self.operations.update(
                    &[operation.id], LocalCommit::default(), |current| {
                        let branch_switch = matches!(current.pending, Some(PendingAction::BranchSwitch { .. }));
                        let mut error = error.clone();
                        if branch_switch && error.code == ErrorCode::MountBusy {
                            error.message = format!(
                                "{}; close files and processes using the mounted directory, or restart the Agent, then retry branch_switch with the same request_id",
                                error.message
                            );
                            error.retryable = true;
                        }
                        let needs_recovery = branch_switch && error.code != ErrorCode::MountBusy;
                        current.error = Some(error);
                        current.mount_ready = Some(false);
                        current.phase = if current.local_saved {
                            OperationPhase::CommittedMountPending
                        } else if needs_recovery {
                            OperationPhase::RecoveryRequired
                        } else {
                            OperationPhase::WaitingForQuiesce
                        };
                    }
                ).await?;
                Ok(records.remove(0))
            }
        }
    }

    async fn apply_replacement(
        &self,
        operation: OperationRecord,
        target: BranchGuard,
        revision: RevisionId,
        merge: Option<MergeId>,
    ) -> Result<OperationRecord> {
        let _gate = self.runtime.lock_branch(target.branch).await;
        self.runtime.check_mutation(target.branch)?;
        if !self.supports_shared_writable_mounts() {
            self.runtime.check_sandbox(target.branch)?;
        }
        let _protection = self.runtime.objects.read().await;
        let branch = self.runtime.branch(target.branch).await?;
        check_guard(&branch, &target)?;
        if merge.is_none() {
            self.revisions
                .preserve_working_locked(&branch, &operation.principal)
                .await?;
        }
        let revision = self
            .revisions
            .trees
            .revision(branch.workspace, revision)
            .await?;
        self.files.replace(branch.id, &revision.root).await?;
        let parents = if let Some(id) = merge {
            let candidate =
                self.runtime.state.merge(id).await?.ok_or_else(|| {
                    Error::new(ErrorCode::NotFound, "merge candidate does not exist")
                })?;
            if candidate.revision != revision.id
                || (BranchGuard {
                    authority_epoch: target.authority_epoch,
                    ..candidate.target
                }) != target
            {
                return Err(Error::new(
                    ErrorCode::CandidateMoved,
                    "merge candidate changed",
                ));
            }
            if branch.dirty {
                return Err(Error::new(
                    ErrorCode::DirtyWorktree,
                    "merge target has uncommitted changes",
                ));
            }
            if !candidate.conflicts.is_empty() {
                return Err(Error::new(
                    ErrorCode::UnresolvedConflict,
                    "merge has unresolved conflicts",
                ));
            }
            Some(vec![target.expected_head, candidate.source])
        } else {
            None
        };
        self.revisions
            .save_locked(
                OperationContext { operation },
                SaveRevision {
                    message: None,
                    guard: target,
                    kind: RevisionKind::Commit,
                    parents,
                    replace_root: Some(revision.root),
                    durability: Durability::Local,
                },
            )
            .await
    }
}

#[async_trait]
impl MountApi for MountService {
    async fn switch_branch(
        &self,
        context: RequestContext,
        request: SwitchBranch,
    ) -> Result<OperationRecord> {
        let _lifecycle = self.runtime.lifecycle.lock().await;
        self.runtime
            .authorize(
                &context.principal,
                request.workspace,
                Some(request.branch),
                Permission::Manage,
            )
            .await?;
        let operation = match self
            .operations
            .start(
                context,
                "branch_switch",
                &request,
                Some(request.workspace),
                Some(request.branch),
            )
            .await?
        {
            OperationStart::Existing(record) => {
                return if matches!(record.pending, Some(PendingAction::BranchSwitch { .. })) {
                    self.execute(record).await
                } else {
                    Ok(record)
                };
            }
            OperationStart::New(context) => context,
        };
        let result = async {
            let branch = self.runtime.branch(request.branch).await?;
            branch.check_write(self.runtime.location, branch.authority_epoch)?;
            let selected = self
                .runtime
                .state
                .selected_branch(request.workspace)
                .await?;
            let previous = selected.unwrap_or(request.branch);
            if self
                .runtime
                .state
                .operations(request.workspace)
                .await?
                .iter()
                .any(|record| matches!(record.pending, Some(PendingAction::BranchSwitch { .. })))
            {
                return Err(Error::new(
                    ErrorCode::Busy,
                    "workspace has a pending branch switch",
                ));
            }
            if selected == Some(request.branch) {
                return self
                    .operations
                    .finish(
                        operation.clone(),
                        CommandResult::Branch { branch },
                        LocalCommit::default(),
                    )
                    .await;
            }
            let old = self
                .runtime
                .state
                .mounts()
                .await?
                .into_iter()
                .filter(|mount| {
                    mount.branch == previous
                        && !self.runtime.is_sandbox_mount(&mount.path, mount.branch)
                        && mount.access == AccessMode::ReadWrite
                        && mount.state != MountState::Released
                })
                .min_by_key(|mount| (!mount.follows_selection, mount.path.clone()));
            let (old, new) = if let Some(old) = old {
                let (old, mut new) = self
                    .plan(
                        &operation.operation.principal,
                        &PrepareMount {
                            automatic: false,
                            workspace: request.workspace,
                            branch: Some(request.branch),
                            revision: None,
                            path: old.path,
                            access: AccessMode::ReadWrite,
                            durability: old.durability,
                        },
                        branch.generation,
                    )
                    .await?;
                new.follows_selection = true;
                (old, Some(new))
            } else {
                (None, None)
            };
            if let Some(old) = &old {
                self.driver.flush(old).await?;
            }
            {
                let _gate = self.runtime.lock_branch(previous).await;
                self.runtime.check_mutation(previous)?;
                let _protection = self.runtime.objects.read().await;
                let previous_branch = self.runtime.branch(previous).await?;
                self.revisions
                    .preserve_working_locked(&previous_branch, &operation.operation.principal)
                    .await?;
            }
            let mut record = operation.operation.clone();
            record.pending = Some(PendingAction::BranchSwitch {
                selection: WorkspaceSelection {
                    workspace: request.workspace,
                    branch: request.branch,
                },
                previous,
                old: old.clone(),
                new,
            });
            record.phase = if old.is_some() {
                OperationPhase::WaitingForQuiesce
            } else {
                OperationPhase::Saving
            };
            record.mount_ready = old.as_ref().map(|_| false);
            self.runtime
                .state
                .commit(LocalCommit {
                    operations: vec![record.clone()],
                    ..Default::default()
                })
                .await?;
            self.execute(record).await
        }
        .await;
        match result {
            Ok(record) => Ok(record),
            Err(error) => self.operations.fail(&operation, error).await,
        }
    }

    async fn prepare(
        &self,
        context: RequestContext,
        mut request: PrepareMount,
    ) -> Result<OperationRecord> {
        request.path = self.driver.normalize_path(&request.path).await?;
        self.revisions
            .publisher
            .load_workspace(&context.principal, request.workspace)
            .await?;
        let write_access = self.write_access.get().and_then(Weak::upgrade);
        let automatic = request.automatic
            || (request.access == AccessMode::ReadWrite
                && request.revision.is_none()
                && write_access
                    .as_ref()
                    .is_some_and(|access| access.automatic_enabled_for(request.workspace)));
        let automatic_branch = if automatic {
            if request.access != AccessMode::ReadWrite || request.revision.is_some() {
                return Err(Error::invalid(
                    "automatic collaboration requires a writable working branch",
                ));
            }
            let branch = self.automatic_mount_branch(&request).await?;
            let access = write_access.ok_or_else(|| {
                Error::new(
                    ErrorCode::Unavailable,
                    "automatic collaboration is not configured",
                )
            })?;
            access
                .prepare_mount(&context.principal, request.workspace, branch)
                .await?;
            Some(branch)
        } else {
            None
        };
        let permission = if request.access == AccessMode::ReadWrite {
            Permission::Write
        } else {
            Permission::Read
        };
        self.runtime
            .authorize(
                &context.principal,
                request.workspace,
                request.branch,
                permission,
            )
            .await?;
        if request.revision.is_some() && request.access == AccessMode::ReadWrite {
            return Err(Error::invalid("revision mounts must be read-only"));
        }
        let _lifecycle = self.runtime.lifecycle.lock().await;
        let operation = match self
            .operations
            .start(
                context,
                "mount_prepare",
                &request,
                Some(request.workspace),
                request.branch,
            )
            .await?
        {
            OperationStart::Existing(record) => {
                return if matches!(
                    record.pending,
                    Some(PendingAction::MountChange { old: None, .. })
                ) {
                    self.execute(record).await
                } else {
                    Ok(record)
                };
            }
            OperationStart::New(context) => context,
        };
        let result = async {
            if self
                .runtime
                .state
                .operations(request.workspace)
                .await?
                .iter()
                .any(|record| matches!(record.pending, Some(PendingAction::BranchSwitch { .. })))
            {
                return Err(Error::new(
                    ErrorCode::Busy,
                    "workspace has a pending branch switch",
                ));
            }
            let old = self
                .runtime
                .state
                .mounts()
                .await?
                .into_iter()
                .find(|mount| mount.path == request.path && mount.state != MountState::Released);
            if old
                .as_ref()
                .is_some_and(|mount| mount.workspace != request.workspace)
            {
                return Err(Error::new(
                    ErrorCode::MountBusy,
                    "mount path belongs to another workspace",
                ));
            }
            let branch = match automatic_branch.or(request.branch) {
                Some(id) => self.runtime.branch(id).await?,
                None if request.access == AccessMode::ReadWrite => {
                    self.location_branch(&operation.operation.principal, request.workspace)
                        .await?
                }
                None => {
                    let id = self
                        .runtime
                        .state
                        .selected_branch(request.workspace)
                        .await?
                        .ok_or_else(|| {
                            Error::invalid("read-only mount requires an explicit branch")
                        })?;
                    self.runtime.branch(id).await?
                }
            };
            if branch.workspace != request.workspace {
                return Err(Error::invalid("branch belongs to another workspace"));
            }
            let workspace = self
                .runtime
                .authorize(
                    &operation.operation.principal,
                    request.workspace,
                    Some(branch.id),
                    permission,
                )
                .await?;
            if request.access == AccessMode::ReadWrite {
                self.check_mount_access(&branch).await?;
            }
            if let Some(revision) = request.revision {
                self.revisions
                    .trees
                    .readable_revision(&operation.operation.principal, &workspace, revision)
                    .await?;
            }
            request.branch = Some(branch.id);
            let selections = if automatic_branch.is_some()
                && self
                    .runtime
                    .state
                    .selected_branch(request.workspace)
                    .await?
                    .is_none()
            {
                vec![WorkspaceSelection {
                    workspace: request.workspace,
                    branch: branch.id,
                }]
            } else {
                Vec::new()
            };
            if let Some(old) = old {
                if old.branch != branch.id
                    || old.revision != request.revision
                    || old.access != request.access
                    || old.durability != request.durability
                {
                    return Err(Error::new(
                        ErrorCode::MountBusy,
                        "mount path has a different binding; switch or unmount it explicitly",
                    ));
                }
                if old.principal != operation.operation.principal {
                    return Err(Error::new(
                        ErrorCode::PermissionDenied,
                        "mount belongs to another principal",
                    ));
                }
                if old.branch_generation.unwrap_or(old.generation) != branch.generation {
                    return Err(Error::new(
                        ErrorCode::StaleBinding,
                        "mount generation changed",
                    ));
                }
                let ready = self.install_new(&old).await?;
                let mut record = operation.operation.clone();
                record.branch = Some(branch.id);
                record.local_saved = true;
                record.mount_ready = Some(true);
                record.phase = OperationPhase::Complete;
                record.result = Some(CommandResult::Mount { binding: ready });
                self.runtime
                    .state
                    .commit(LocalCommit {
                        operations: vec![record.clone()],
                        selections,
                        ..Default::default()
                    })
                    .await?;
                return Ok(record);
            }
            let (_, new) = self
                .plan(&operation.operation.principal, &request, branch.generation)
                .await?;
            let mut record = operation.operation.clone();
            record.branch = Some(branch.id);
            record.pending = Some(PendingAction::MountChange {
                old: None,
                new: Some(new),
            });
            record.mount_ready = Some(false);
            record.phase = OperationPhase::Saving;
            self.runtime
                .state
                .commit(LocalCommit {
                    operations: vec![record.clone()],
                    selections,
                    ..Default::default()
                })
                .await?;
            self.execute(record).await
        }
        .await;
        match result {
            Ok(record) => Ok(record),
            Err(error) => self.operations.fail(&operation, error).await,
        }
    }

    async fn save(&self, context: RequestContext, request: SaveMount) -> Result<OperationRecord> {
        let lifecycle = self.runtime.lifecycle.lock().await;
        let wait_ms = request.wait_for_remote_ms.unwrap_or(30_000);
        if wait_ms > 120_000 {
            return Err(Error::invalid("remote wait exceeds 120000 ms"));
        }
        let mount = self
            .runtime
            .state
            .mount(request.mount)
            .await?
            .ok_or_else(|| Error::new(ErrorCode::NotFound, "mount does not exist"))?;
        self.runtime
            .authorize(
                &context.principal,
                mount.workspace,
                Some(mount.branch),
                Permission::Write,
            )
            .await?;
        let mut operation = match self
            .operations
            .start(
                context,
                "mount_save",
                &request,
                Some(mount.workspace),
                Some(mount.branch),
            )
            .await?
        {
            OperationStart::Existing(record) if record.can_retry_request() => {
                OperationContext { operation: record }
            }
            OperationStart::Existing(record) => return self.operations.progress(record).await,
            OperationStart::New(context) => context,
        };
        let result = async {
            if mount.state != MountState::Ready
                || mount.generation != request.expected_binding_generation
            {
                return Err(Error::new(
                    ErrorCode::StaleBinding,
                    "mount is no longer ready at the requested generation",
                ));
            }
            if mount.access != AccessMode::ReadWrite {
                return Err(Error::new(ErrorCode::ReadOnly, "mount is read-only"));
            }
            // Authority recovery can rebind the mount and needs the lifecycle lock itself.
            drop(lifecycle);
            if let Some(access) = self.write_access.get().and_then(Weak::upgrade) {
                access.prepare_write(mount.id, mount.generation).await?;
            }
            let record = {
                let _lifecycle = self.runtime.lifecycle.lock().await;
                let current = self
                    .operations
                    .get(&operation.operation.principal, operation.operation.id)
                    .await?;
                if current.local_saved {
                    return self.operations.progress(current).await;
                }
                if self.runtime.state.mount(mount.id).await?.as_ref() != Some(&mount) {
                    return Err(Error::new(
                        ErrorCode::StaleBinding,
                        "mount changed while acquiring write authority",
                    ));
                }
                operation.operation = current;
                operation.operation.error = None;
                self.driver.flush(&mount).await?;
                let _gate = self.runtime.lock_branch(mount.branch).await;
                self.runtime.check_mutation(mount.branch)?;
                let _protection = self.runtime.objects.read().await;
                let branch = self.runtime.branch(mount.branch).await?;
                if branch.generation != mount.branch_generation.unwrap_or(mount.generation) {
                    return Err(Error::new(
                        ErrorCode::StaleBinding,
                        "branch generation changed",
                    ));
                }
                self.revisions
                    .save_locked(
                        operation.clone(),
                        SaveRevision {
                            message: request.message,
                            guard: BranchGuard::from(&branch),
                            kind: RevisionKind::Commit,
                            parents: None,
                            replace_root: None,
                            durability: request.durability,
                        },
                    )
                    .await?
            };
            self.revisions
                .finish_bounded(record, request.durability, wait_ms)
                .await
        }
        .await;
        match result {
            Ok(record) => Ok(record),
            Err(error) => {
                let _lifecycle = self.runtime.lifecycle.lock().await;
                self.operations.fail(&operation, error).await
            }
        }
    }

    async fn release(
        &self,
        context: RequestContext,
        request: ReleaseMount,
    ) -> Result<OperationRecord> {
        let lifecycle = self.runtime.lifecycle.lock().await;
        let target = self
            .operations
            .get(&context.principal, request.operation)
            .await?;
        let start = if let Some(mut history) = target.merge_history.clone() {
            history.events.clear();
            history.resolutions.clear();
            history.candidate_before = None;
            self.operations
                .start_merge(
                    context,
                    "mount_release",
                    &request,
                    target
                        .workspace
                        .ok_or_else(|| Error::integrity("merge workspace is missing"))?,
                    history,
                )
                .await?
        } else {
            self.operations
                .start(
                    context,
                    "mount_release",
                    &request,
                    target.workspace,
                    target.branch,
                )
                .await?
        };
        let operation = match start {
            OperationStart::Existing(record)
                if matches!(
                    record.phase,
                    OperationPhase::Complete | OperationPhase::Cancelled
                ) =>
            {
                return Ok(record);
            }
            OperationStart::Existing(record) => OperationContext { operation: record },
            OperationStart::New(context) => context,
        };
        let result = async {
            let old = match &target.pending {
                Some(
                    PendingAction::MountChange { old, .. }
                    | PendingAction::BranchSwitch { old, .. },
                ) => old.as_ref(),
                Some(PendingAction::ApplyRevision { mount, .. }) => mount.as_ref(),
                Some(PendingAction::Transfer { .. }) => {
                    return Err(Error::invalid("operation is an ownership transfer"));
                }
                None => {
                    return self
                        .operations
                        .finish(
                            operation.clone(),
                            CommandResult::Operation {
                                operation: target.id,
                            },
                            LocalCommit::default(),
                        )
                        .await;
                }
            };
            if old.is_some_and(|old| old.generation != request.expected_binding_generation) {
                return Err(Error::new(
                    ErrorCode::StaleBinding,
                    "release acknowledged a different binding generation",
                ));
            }
            drop(lifecycle);
            let prepared = match &target.pending {
                Some(PendingAction::ApplyRevision {
                    target: guard,
                    merge,
                    ..
                }) if !target.local_saved => Some(
                    self.prepare_revision_write(&target.principal, *guard, *merge)
                        .await?,
                ),
                _ => None,
            };
            let _lifecycle = self.runtime.lifecycle.lock().await;
            let mut current = self.operations.get(&target.principal, target.id).await?;
            if let Some(guard) = prepared
                && !current.local_saved
                && let Some(PendingAction::ApplyRevision { target, mount, .. }) =
                    &mut current.pending
            {
                if (BranchGuard {
                    authority_epoch: guard.authority_epoch,
                    ..*target
                }) != guard
                {
                    return Err(Error::new(
                        ErrorCode::TargetMoved,
                        "pending revision target changed",
                    ));
                }
                if let Some(bound) = mount
                    && let Some(active) = self.runtime.state.mount(bound.id).await?
                    && active.generation > bound.generation
                {
                    // Handoff rotates native handles even if the directory and branch contents
                    // stay identical. Resume only the same mount after verifying the content guard.
                    let mut prior = active.clone();
                    prior.generation = bound.generation;
                    if prior.state == MountState::RecoveryRequired {
                        prior.state = bound.state;
                    }
                    if prior == *bound {
                        bound.generation = active.generation;
                    }
                }
                *target = guard;
                let pending = current.pending.clone();
                current = self
                    .operations
                    .update(&[current.id], LocalCommit::default(), |record| {
                        record.pending = pending.clone();
                    })
                    .await?
                    .remove(0);
            }
            let resumed = self.execute(current).await?;
            if let Some(error) = resumed.error {
                return Err(error);
            }
            self.operations
                .finish(
                    operation.clone(),
                    CommandResult::Operation {
                        operation: target.id,
                    },
                    LocalCommit::default(),
                )
                .await
        }
        .await;
        match result {
            Ok(record) => Ok(record),
            Err(error) => self.operations.fail(&operation, error).await,
        }
    }

    async fn unmount(
        &self,
        context: RequestContext,
        id: MountId,
        generation: u64,
    ) -> Result<OperationRecord> {
        let _lifecycle = self.runtime.lifecycle.lock().await;
        let mount = self
            .runtime
            .state
            .mount(id)
            .await?
            .ok_or_else(|| Error::new(ErrorCode::NotFound, "mount does not exist"))?;
        self.runtime
            .authorize(
                &context.principal,
                mount.workspace,
                Some(mount.branch),
                Permission::Manage,
            )
            .await?;
        if mount.generation != generation {
            return Err(Error::new(
                ErrorCode::StaleBinding,
                "mount generation changed",
            ));
        }
        let operation = match self
            .operations
            .start(
                context,
                "mount_unmount",
                &(id, generation),
                Some(mount.workspace),
                Some(mount.branch),
            )
            .await?
        {
            OperationStart::Existing(record) => return Ok(record),
            OperationStart::New(context) => context,
        };
        let mut record = operation.operation.clone();
        record.pending = Some(PendingAction::MountChange {
            old: Some(mount),
            new: None,
        });
        record.phase = OperationPhase::WaitingForQuiesce;
        record.mount_ready = Some(false);
        self.runtime
            .state
            .commit(LocalCommit {
                operations: vec![record.clone()],
                ..Default::default()
            })
            .await?;
        self.execute(record).await
    }
}

#[async_trait]
impl RevisionTransition for MountService {
    async fn replace_revision(
        &self,
        context: OperationContext,
        target: BranchGuard,
        revision: RevisionId,
        merge: Option<MergeId>,
        durability: Durability,
    ) -> Result<OperationRecord> {
        let target = self
            .prepare_revision_write(&context.operation.principal, target, merge)
            .await?;
        let _lifecycle = self.runtime.lifecycle.lock().await;
        let current = self
            .operations
            .get(&context.operation.principal, context.operation.id)
            .await?;
        if current.local_saved
            || current.pending.is_some()
            || current.phase == OperationPhase::Cancelled
        {
            return Ok(current);
        }
        let mounts = self.runtime.state.mounts().await?;
        let live: Vec<_> = mounts
            .into_iter()
            .filter(|m| {
                m.branch == target.branch
                    && m.access == AccessMode::ReadWrite
                    && m.state != MountState::Released
            })
            .collect();
        // Shared clients keep their branch alias through a restore or merge. Flush
        // before taking the branch lock because the native mount client writes through the gateway.
        let mount = if self.supports_shared_writable_mounts() {
            for binding in live.iter().filter(|m| m.state == MountState::Ready) {
                self.driver.flush(binding).await?;
            }
            None
        } else {
            live.into_iter().next()
        };
        let record = {
            let _gate = self.runtime.lock_branch(target.branch).await;
            self.runtime.check_mutation(target.branch)?;
            if !self.supports_shared_writable_mounts() {
                self.runtime.check_sandbox(target.branch)?;
            }
            let branch = self.runtime.branch(target.branch).await?;
            check_guard(&branch, &target)?;
            self.revisions
                .trees
                .revision(branch.workspace, revision)
                .await?;
            if merge.is_none() {
                branch.check_write(self.runtime.location, target.authority_epoch)?;
            }
            let mut record = current;
            record.error = None;
            record.pending = Some(PendingAction::ApplyRevision {
                target,
                revision,
                merge,
                mount: mount.clone(),
                durability,
            });
            record.phase = if mount.is_some() {
                OperationPhase::WaitingForQuiesce
            } else {
                OperationPhase::Saving
            };
            record.mount_ready = Some(false);
            record.record_merge_event(self.runtime.clock.now_ns());
            self.runtime
                .state
                .commit(LocalCommit {
                    operations: vec![record.clone()],
                    ..Default::default()
                })
                .await?;
            record
        };
        if matches!(
            &record.pending,
            Some(PendingAction::ApplyRevision { mount: Some(_), .. })
        ) {
            Ok(record)
        } else {
            self.execute(record).await
        }
    }
}
