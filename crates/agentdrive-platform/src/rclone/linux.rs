use super::*;

pub(in super::super) fn mount_source(path: &Path) -> Result<Option<String>> {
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
            return Ok(Some(if kind == Some("fuse.rclone") {
                source.to_owned()
            } else {
                String::new()
            }));
        }
    }
    Ok(None)
}

pub(in super::super) async fn detach(path: &Path, bucket: &str) -> Result<()> {
    if control::running(bucket).await? {
        return stop_server(path, bucket).await;
    }
    run_unmount("fusermount3", "-uz", path).await?;
    wait_for_exit(
        bucket,
        || Ok(mount_source(path)?.as_deref() == Some(bucket)),
    )
    .await
}
