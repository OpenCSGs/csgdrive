use super::*;
pub(super) const CLIENT: &str = "GeeseFS";

pub(super) fn command(binding: &MountBinding, bucket: &str, endpoint: &str) -> Result<Command> {
    let mut command = Command::new("geesefs");
    command.args([
        "--endpoint",
        endpoint,
        "--region",
        "us-east-1",
        "--list-type",
        "2",
        "--stat-cache-ttl",
        "0s",
        "--fsync-on-close",
    ]);
    if binding.access == AccessMode::ReadOnly {
        command.args(["-o", "ro"]);
    }
    command.arg("-f").arg(bucket).arg(&binding.path);
    Ok(command)
}
pub(super) fn disconnected(path: &Path, _bucket: &str) -> Result<bool> {
    Ok(std::fs::symlink_metadata(path).is_err_and(|e| e.raw_os_error() == Some(libc::ENOTCONN)))
}

pub(super) async fn detach(path: &Path, _bucket: &str) -> Result<()> {
    let (program, flag) = ("fusermount3", "-uz");
    let output = Command::new(program).arg(flag).arg(path).output().await?;
    if !output.status.success() {
        return Err(Error::new(
            ErrorCode::Io,
            format!(
                "{program} failed ({}): {}",
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        ));
    }
    Ok(())
}

pub(super) fn mount_source(path: &Path) -> Result<Option<String>> {
    use std::os::unix::ffi::OsStrExt;
    let table = std::fs::read_to_string("/proc/self/mountinfo")?;
    for line in table.lines() {
        let Some((left, right)) = line.split_once(" - ") else {
            continue;
        };
        let fields: Vec<_> = left.split_whitespace().collect();
        if fields.len() < 5 {
            continue;
        }
        let mut decoded = Vec::new();
        let bytes = fields[4].as_bytes();
        let mut index = 0;
        while index < bytes.len() {
            if bytes[index] == b'\\'
                && index + 3 < bytes.len()
                && bytes[index + 1..index + 4]
                    .iter()
                    .all(|byte| matches!(byte, b'0'..=b'7'))
            {
                decoded.push(
                    (bytes[index + 1] - b'0') * 64
                        + (bytes[index + 2] - b'0') * 8
                        + bytes[index + 3]
                        - b'0',
                );
                index += 4;
            } else {
                decoded.push(bytes[index]);
                index += 1;
            }
        }
        if decoded == path.as_os_str().as_bytes() {
            let mut fields = right.split_whitespace();
            let kind = fields.next();
            let source = fields.next().unwrap_or("");
            return Ok(Some(if kind == Some("fuse.geesefs") {
                source.to_owned()
            } else {
                String::new()
            }));
        }
    }
    Ok(None)
}
