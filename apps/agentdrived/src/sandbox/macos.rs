use super::*;
use std::{net::Ipv4Addr, os::unix::fs::FileExt, path::Path};

pub(super) const CONSOLE: &str = "hvc0";
pub(super) const COPY_FLAGS: &[&str] = &["-c"];

pub(super) fn select_kernel(configured: &Path) -> Result<PathBuf> {
    if !configured.is_file() {
        return Err(Error::invalid(format!(
            "Missing macOS Sandbox guest kernel: {}",
            configured.display()
        )));
    }
    #[cfg(target_arch = "aarch64")]
    let (offset, expected, format) = (0x38, b"ARM\x64", "ARM64 Linux Image");
    #[cfg(target_arch = "x86_64")]
    let (offset, expected, format) = (0x202, b"HdrS", "x86_64 Linux bzImage");
    let mut magic = [0; 4];
    let file = std::fs::File::open(configured)?;
    if file.read_at(&mut magic, offset)? != magic.len() || &magic != expected {
        return Err(Error::invalid(format!(
            "Expected {format} at {}",
            configured.display()
        )));
    }
    Ok(configured.into())
}

pub(super) fn available_bytes() -> Result<u64> {
    let output = std::process::Command::new("/usr/bin/vm_stat")
        .env("LC_ALL", "C")
        .output()?;
    let report = String::from_utf8_lossy(&output.stdout);
    let invalid = || {
        Error::new(
            ErrorCode::Unavailable,
            "Unable to read macOS memory statistics",
        )
    };
    let page_size: u64 = report
        .lines()
        .next()
        .and_then(|line| {
            line.split("page size of ")
                .nth(1)?
                .split_whitespace()
                .next()?
                .parse()
                .ok()
        })
        .ok_or_else(invalid)?;
    let mut pages = 0u64;
    for key in ["Pages free", "Pages inactive", "Pages speculative"] {
        pages += report
            .lines()
            .find_map(|line| {
                let (name, count) = line.split_once(':')?;
                (name == key)
                    .then(|| count.trim().trim_end_matches('.').parse::<u64>().ok())
                    .flatten()
            })
            .ok_or_else(invalid)?;
    }
    Ok(pages * page_size)
}

#[derive(Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
pub enum SandboxNetwork {
    Nat {
        #[serde(default = "default_dns")]
        dns: Vec<Ipv4Addr>,
    },
}

fn default_dns() -> Vec<Ipv4Addr> {
    vec![Ipv4Addr::new(1, 1, 1, 1), Ipv4Addr::new(8, 8, 8, 8)]
}

pub(super) fn validate_networks(networks: &[SandboxNetwork]) -> Result<()> {
    for SandboxNetwork::Nat { dns } in networks {
        if dns.is_empty() {
            return Err(Error::invalid("Sandbox NAT requires a DNS server"));
        }
    }
    Ok(())
}

impl SandboxNetwork {
    pub(super) async fn configure(&self, cmdline: &mut String) -> Result<serde_json::Value> {
        let Self::Nat { dns } = self;
        // Each worker has its own private network.
        let guest_ip = Ipv4Addr::new(10, 0, 2, 2);
        let gateway = Ipv4Addr::new(10, 0, 2, 1);
        cmdline.push_str(&network_args(guest_ip, gateway, dns));
        Ok(json!({"mode": "nat", "guest_ip": guest_ip, "gateway": gateway}))
    }
}
