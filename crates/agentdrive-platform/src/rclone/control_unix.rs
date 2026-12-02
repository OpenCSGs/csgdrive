use super::*;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::PathBuf;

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

pub(super) fn configure(cmd: &mut Command, bucket: &str) -> Result<()> {
    let socket = socket_path(bucket)?;
    if socket.exists() {
        if is_listening(&socket)? {
            return Err(Error::new(
                ErrorCode::MountBusy,
                "rclone is already serving this mount",
            ));
        }
        std::fs::remove_file(&socket)?;
    }
    cmd.args(["--rc-no-auth", "--rc-addr"])
        .arg(format!("unix://{}", socket.display()));
    Ok(())
}

pub(super) fn connect(bucket: &str) -> Result<Control> {
    let client = client_builder()
        .unix_socket(socket_path(bucket)?)
        .build()
        .map_err(rc_error)?;
    Ok(Control {
        client,
        url: "http://localhost".to_owned(),
    })
}

pub(super) async fn running(bucket: &str) -> Result<bool> {
    is_listening(&socket_path(bucket)?)
}

fn is_listening(socket: &Path) -> Result<bool> {
    use std::io::ErrorKind;
    match std::os::unix::net::UnixStream::connect(socket) {
        Ok(_) => Ok(true),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => {
            Ok(false)
        }
        Err(e) => Err(e.into()),
    }
}
