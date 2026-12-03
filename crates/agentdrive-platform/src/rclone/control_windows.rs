use super::*;
use std::{fs, io::Write, net::TcpListener, path::PathBuf};
use uuid::Uuid;

// Per-user state lets a restarted daemon reconnect to the original rclone process.
fn record(bucket: &str) -> Result<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")
        .ok_or_else(|| Error::invalid("LOCALAPPDATA is unavailable"))?;
    Ok(PathBuf::from(local)
        .join("AgentDrive")
        .join("rclone-control")
        .join(bucket))
}

pub(super) fn configure(cmd: &mut Command, bucket: &str) -> Result<()> {
    let path = record(bucket)?;
    let dir = path.parent().expect("control record has a parent");
    fs::create_dir_all(dir)?;
    let port = TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port();
    let password = Uuid::new_v4();
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(file.as_file_mut(), &(port, password))
        .map_err(|e| Error::new(ErrorCode::Io, e.to_string()))?;
    file.flush()?;
    file.persist(path).map_err(|e| e.error)?;
    cmd.arg("--rc-addr")
        .arg(format!("127.0.0.1:{port}"))
        .args(["--rc-baseurl", bucket])
        .env("RCLONE_RC_USER", "agentdrive")
        .env("RCLONE_RC_PASS", password.to_string());
    Ok(())
}

fn load(bucket: &str) -> Result<Option<Control>> {
    let bytes = match fs::read(record(bucket)?) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let (port, password): (u16, Uuid) = serde_json::from_slice(&bytes)
        .map_err(|_| Error::integrity("invalid rclone control record"))?;
    Ok(Some(Control {
        client: client_builder().build().map_err(rc_error)?,
        url: format!("http://127.0.0.1:{port}/{bucket}"),
        password,
    }))
}
pub(super) fn connect(bucket: &str) -> Result<Control> {
    load(bucket)?
        .ok_or_else(|| Error::new(ErrorCode::Unavailable, "rclone control record is missing"))
}

pub(super) async fn running(bucket: &str) -> Result<bool> {
    let Some(control) = load(bucket)? else {
        return Ok(false);
    };
    match control.request("core/pid").send().await {
        Ok(response)
            if matches!(
                response.status(),
                reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::NOT_FOUND
            ) =>
        {
            Ok(false)
        }
        Ok(response) => Ok(response
            .error_for_status()
            .map_err(rc_error)?
            .status()
            .is_success()),
        Err(e) if e.is_connect() => Ok(false),
        Err(e) => Err(rc_error(e)),
    }
}

pub(super) fn forget(bucket: &str) -> Result<()> {
    match fs::remove_file(record(bucket)?) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => Ok(result?),
    }
}
