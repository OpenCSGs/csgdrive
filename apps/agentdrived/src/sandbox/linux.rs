use super::*;
use std::{net::Ipv4Addr, path::Path};

pub(super) const CONSOLE: &str = "ttyS0";
pub(super) const COPY_FLAGS: &[&str] = &["--reflink=auto", "--sparse=always", "--"];

pub(super) fn select_kernel(configured: &Path) -> Result<PathBuf> {
    kernel::HostMode::detect(Path::new("/sys/module"))?.select_kernel(configured)
}

pub(super) fn available_bytes() -> Result<u64> {
    let info = std::fs::read_to_string("/proc/meminfo")?;
    let available = info
        .lines()
        .find(|line| line.starts_with("MemAvailable:"))
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);
    Ok(available * 1024)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SandboxNetwork {
    pub tap: String,
    pub guest_ip: Ipv4Addr,
    pub gateway: Ipv4Addr,
    pub dns: Vec<Ipv4Addr>,
}
impl SandboxNetwork {
    fn validate(&self) -> Result<()> {
        let guest = u32::from(self.guest_ip);
        let gateway = u32::from(self.gateway);
        if self.tap.is_empty()
            || self.tap.len() > 15
            || !self
                .tap
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            || guest & !3 != gateway & !3
            || guest == gateway
            || !(1..=2).contains(&(guest & 3))
            || !(1..=2).contains(&(gateway & 3))
            || self.dns.is_empty()
        {
            return Err(Error::invalid(
                "Sandbox network requires a valid TAP, two hosts in one /30 subnet and DNS servers",
            ));
        }
        Ok(())
    }
    fn kernel_args(&self) -> String {
        network_args(self.guest_ip, self.gateway, &self.dns)
    }
}

pub(super) fn validate_networks(networks: &[SandboxNetwork]) -> Result<()> {
    for (index, network) in networks.iter().enumerate() {
        network.validate()?;
        if networks[..index].iter().any(|other| {
            other.tap == network.tap
                || (u32::from(other.guest_ip) & !3) == (u32::from(network.guest_ip) & !3)
        }) {
            return Err(Error::invalid(
                "Sandbox networks must use distinct TAPs and subnets",
            ));
        }
    }
    Ok(())
}
impl SandboxNetwork {
    pub(super) async fn configure(&self, cmdline: &mut String) -> Result<serde_json::Value> {
        let flags = tokio::fs::read_to_string(format!("/sys/class/net/{}/flags", self.tap))
            .await
            .map_err(|_| {
                Error::new(
                    ErrorCode::Unavailable,
                    "Sandbox TAP is missing; run prepare-network.sh",
                )
            })?;
        if u32::from_str_radix(flags.trim().trim_start_matches("0x"), 16).unwrap_or(0) & 1 == 0 {
            return Err(Error::new(
                ErrorCode::Unavailable,
                "Sandbox TAP is down; run prepare-network.sh",
            ));
        }
        cmdline.push_str(&self.kernel_args());
        Ok(json!({"tap":self.tap, "num_queues":2}))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn network_requires_distinct_hosts_in_the_same_subnet() {
        let mut network = SandboxNetwork {
            tap: "adsb0".into(),
            guest_ip: "172.30.80.2".parse().unwrap(),
            gateway: "172.30.80.1".parse().unwrap(),
            dns: vec!["223.5.5.5".parse().unwrap()],
        };
        assert!(network.validate().is_ok());
        assert!(
            network
                .kernel_args()
                .contains("agentdrive.ip=172.30.80.2/30")
        );
        network.gateway = network.guest_ip;
        assert!(network.validate().is_err());
        network.gateway = "172.30.80.5".parse().unwrap();
        assert!(network.validate().is_err());
        network.gateway = "172.30.80.1".parse().unwrap();
        network.guest_ip = "172.30.80.3".parse().unwrap();
        assert!(network.validate().is_err());
        network.guest_ip = "172.30.80.2".parse().unwrap();
        network.tap = "../eth0".into();
        assert!(network.validate().is_err());
    }
}
