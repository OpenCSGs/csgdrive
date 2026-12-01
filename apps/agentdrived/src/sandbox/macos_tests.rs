use super::*;
use std::os::unix::fs::MetadataExt;

#[test]
fn rejects_a_kernel_for_another_boot_loader() {
    let kernel = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(kernel.path(), [0; 1024]).unwrap();
    assert_eq!(
        host::select_kernel(kernel.path()).unwrap_err().code,
        ErrorCode::InvalidArgument
    );
}

#[tokio::test]
async fn nat_slot_passes_the_same_addresses_to_guest_and_worker() {
    let network: SandboxNetwork =
        serde_json::from_value(json!({"mode": "nat", "dns": ["9.9.9.9"]})).unwrap();
    let mut cmdline = String::new();
    let device = network.configure(&mut cmdline).await.unwrap();
    assert_eq!(
        cmdline,
        format!(
            " agentdrive.ip={}/30 agentdrive.gateway={} agentdrive.dns=9.9.9.9",
            device["guest_ip"].as_str().unwrap(),
            device["gateway"].as_str().unwrap()
        )
    );
    assert!(serde_json::from_value::<SandboxNetwork>(json!({"tap": "adsb0"})).is_err());
}

#[tokio::test]
#[ignore = "requires a signed worker and native Linux template via AGENTDRIVE_TEST_SANDBOX_CONFIG"]
async fn native_vm_lifecycle() -> Result<()> {
    let root = tempfile::tempdir_in("/tmp")?;
    let config =
        std::env::var_os("AGENTDRIVE_TEST_SANDBOX_CONFIG").expect("Sandbox test configuration");
    let mut config: Config = serde_json::from_reader(std::fs::File::open(config)?)?;
    config.directory = root.path().join("instances");
    config.mount_root = root.path().join("mounts");
    let branch = BranchId::new();
    let id = branch.to_string();
    let disk = config.directory.join(&id).join("ubuntu.ext4");
    let path = config.mount_root.join(&id);
    std::fs::create_dir_all(&path)?;
    let launch = SandboxLaunch {
        id: id.clone(),
        template_id: std::env::var("AGENTDRIVE_TEST_TEMPLATE").ok(),
        binding: MountBinding {
            follows_selection: false,
            id: MountId::new(),
            workspace: WorkspaceId::new(),
            branch,
            revision: None,
            generation: 1,
            branch_generation: None,
            path: path.clone(),
            principal: Principal::try_from("sandbox-test".to_string())?,
            identity: agentdrive_platform::local_identity(),
            durability: Durability::Local,
            access: AccessMode::ReadWrite,
            state: MountState::Ready,
        },
    };
    let runtime = NativeSandbox::open(config, 17421)?;
    assert!(matches!(
        runtime.start(launch.clone()).await?.state,
        SandboxState::Ready
    ));
    let inode = std::fs::metadata(&disk)?.ino();
    runtime.stop(&id).await?;
    assert!(matches!(
        runtime.status(&id).await?.state,
        SandboxState::Stopped
    ));
    assert!(matches!(
        runtime.start(launch).await?.state,
        SandboxState::Ready
    ));
    assert_eq!(std::fs::metadata(&disk)?.ino(), inode);
    runtime.force_stop(&id).await?;
    runtime.delete(&id).await?;
    assert!(!disk.exists());
    assert!(path.is_dir());
    Ok(())
}
