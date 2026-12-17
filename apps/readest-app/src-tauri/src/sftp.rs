//! Native-only SSH route and trust policy. No IPC export. The platform
//! picker, restricted signer and SSH transport must be implemented together.
use std::collections::BTreeMap;
#[cfg(all(target_os = "android", not(test)))]
#[path = "sftp/android_identity.rs"]
mod android_identity;
#[cfg(all(not(test), any(target_os = "android", target_os = "windows")))]
#[path = "sftp/approval.rs"]
pub(crate) mod approval;
#[cfg(all(not(test), any(target_os = "android", target_os = "windows")))]
#[path = "sftp/picker.rs"]
pub(crate) mod picker;
#[cfg(not(test))]
pub fn slot_id(library: u128, ep: &Endpoint, pin: [u8; 32]) -> u128 {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(b"read-on.sftp.key.v1");
    hash.update(library.to_be_bytes());
    hash.update([u8::from(ep.role == Role::Jump)]);
    hash.update(ep.port.to_be_bytes());
    hash.update(ep.host.as_bytes());
    hash.update([0]);
    hash.update(ep.user.as_bytes());
    hash.update(pin);
    u128::from_be_bytes(hash.finalize()[..16].try_into().unwrap())
}
#[cfg(not(test))]
#[path = "sftp/ssh.rs"]
pub(crate) mod ssh;
#[path = "sftp/stream.rs"]
mod stream;
#[cfg(target_os = "windows")]
#[path = "sftp/windows_identity.rs"]
mod windows_identity;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Refusal {
    Connection,
    Authentication,
    Config,
    MissingSelection,
    UnconfirmedHost,
    WrongHost,
    ReusedIdentity,
}

type Result<T> = std::result::Result<T, Refusal>;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Jump,
    Target,
}

#[derive(Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub role: Role,
    pub host: String,
    pub port: u16,
    pub user: String,
    // Pure display hint for a native picker. Never resolve or open this path.
    pub identity_hint: Option<String>,
    pub identities_only: bool,
}

pub struct Route {
    pub jump: Option<Endpoint>,
    pub target: Endpoint,
}

fn label(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn port(value: &str) -> Result<u16> {
    value
        .parse::<u16>()
        .ok()
        .filter(|p| *p > 0)
        .ok_or(Refusal::Config)
}

fn entry(line: &str) -> Result<(String, String)> {
    let at = line.find([' ', '\t', '=']).ok_or(Refusal::Config)?;
    let field = line[..at].to_ascii_lowercase();
    let rest = line[at..].trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest).trim_start();
    let (value, tail) = if let Some(rest) = rest.strip_prefix('"') {
        rest.split_once('"').ok_or(Refusal::Config)?
    } else {
        rest.split_at(rest.find(char::is_whitespace).unwrap_or(rest.len()))
    };
    if value.is_empty()
        || value.chars().any(char::is_control)
        || !(tail.trim().is_empty() || tail.trim_start().starts_with('#'))
    {
        return Err(Refusal::Config);
    }
    Ok((field, value.to_string()))
}

// Exact aliases only. No wildcard expansion, Include, Match, shell, agent or
// system config. Reject unsupported directives even in unselected stanzas.
pub fn parse_route(config: &str, selected: &str) -> Result<Route> {
    let mut hosts = BTreeMap::<String, BTreeMap<String, String>>::new();
    let mut name = String::new();
    for line in config
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('#'))
    {
        let (field, value) = entry(line)?;
        match field.as_str() {
            "host" if label(&value) => {
                name = value.to_ascii_lowercase();
                if hosts.insert(name.clone(), BTreeMap::new()).is_some() {
                    return Err(Refusal::Config);
                }
            }
            "hostname" | "user" | "port" | "identityfile" | "identitiesonly" | "proxyjump" => {
                if hosts
                    .get_mut(&name)
                    .ok_or(Refusal::Config)?
                    .insert(field, value)
                    .is_some()
                {
                    return Err(Refusal::Config);
                }
            }
            _ => return Err(Refusal::Config),
        }
    }
    let resolve = |alias: &str, role: Role| -> Result<(Endpoint, Option<String>)> {
        let fields = hosts
            .get(&alias.to_ascii_lowercase())
            .ok_or(Refusal::Config)?;
        let get = |key: &str| fields.get(key).map(String::as_str);
        let host = get("hostname").unwrap_or(alias);
        let user = get("user").ok_or(Refusal::Config)?;
        if !(label(host) || host.parse::<std::net::Ipv6Addr>().is_ok()) || !label(user) {
            return Err(Refusal::Config);
        }
        let identities_only = match get("identitiesonly")
            .unwrap_or("no")
            .to_ascii_lowercase()
            .as_str()
        {
            "yes" => true,
            "no" => false,
            _ => return Err(Refusal::Config),
        };
        let jump = get("proxyjump")
            .filter(|j| !j.eq_ignore_ascii_case("none"))
            .map(str::to_owned);
        Ok((
            Endpoint {
                role,
                host: host.to_owned(),
                port: port(get("port").unwrap_or("22"))?,
                user: user.to_owned(),
                identity_hint: fields.get("identityfile").cloned(),
                identities_only,
            },
            jump,
        ))
    };
    let (target, via) = resolve(selected, Role::Target)?;
    let jump = if let Some(spec) = via {
        let (user, addr) = spec
            .split_once('@')
            .map_or((None, spec.as_str()), |(u, a)| (Some(u), a));
        let (alias, override_port) = addr
            .split_once(':')
            .map_or((addr, None), |(a, p)| (a, Some(p)));
        if !label(alias) || alias.eq_ignore_ascii_case(selected) {
            return Err(Refusal::Config);
        }
        let (mut relay, nested) = resolve(alias, Role::Jump)?;
        if nested.is_some() {
            return Err(Refusal::Config);
        }
        if let Some(u) = user {
            if !label(u) {
                return Err(Refusal::Config);
            }
            relay.user = u.to_owned();
        }
        if let Some(p) = override_port {
            relay.port = port(p)?
        }
        Some(relay)
    } else {
        None
    };
    Ok(Route { jump, target })
}

// This type is deliberately neither serializable nor printable. H is an opaque
// platform credential reference, not a private key or a path from SSH Config.
pub struct Selection<H> {
    endpoint: Endpoint,
    handle: H,
    pin: Option<[u8; 32]>,
}

impl<H> Selection<H> {
    pub fn picked(endpoint: Endpoint, handle: Option<H>) -> Result<Self> {
        Ok(Self {
            endpoint,
            handle: handle.ok_or(Refusal::MissingSelection)?,
            pin: None,
        })
    }

    // Called only by a native confirmation dialog with the independently
    // supplied SHA-256 digest, never automatically from a host-key callback.
    pub fn approve(&mut self, observed: [u8; 32], confirmed: [u8; 32]) -> Result<()> {
        if observed != confirmed {
            return Err(Refusal::WrongHost);
        }
        self.pin = Some(observed);
        Ok(())
    }

    // Called after SSH key exchange, before public-key authentication.
    fn verified(&self, endpoint: &Endpoint, observed: [u8; 32]) -> Result<&H> {
        if self.endpoint != *endpoint {
            return Err(Refusal::WrongHost);
        }
        if self.pin.ok_or(Refusal::UnconfirmedHost)? != observed {
            return Err(Refusal::WrongHost);
        }
        Ok(&self.handle)
    }
}

pub trait Transport<H> {
    type Connection;
    fn exchange(
        &mut self,
        endpoint: &Endpoint,
        via: Option<&Self::Connection>,
    ) -> Result<(Self::Connection, [u8; 32])>;
    fn authenticate(&mut self, connection: &mut Self::Connection, selected: &H) -> Result<()>;
}

pub fn connect<H: Eq, T: Transport<H>>(
    route: &Route,
    jump: Option<&Selection<H>>,
    target: &Selection<H>,
    transport: &mut T,
) -> Result<(Option<T::Connection>, T::Connection)> {
    let relay = match (&route.jump, jump) {
        (Some(endpoint), Some(selection)) => {
            if selection.handle == target.handle {
                return Err(Refusal::ReusedIdentity);
            }
            let (mut conn, observed) = transport.exchange(endpoint, None)?;
            transport.authenticate(&mut conn, selection.verified(endpoint, observed)?)?;
            Some(conn)
        }
        (None, None) => None,
        _ => return Err(Refusal::MissingSelection),
    };
    let (mut conn, observed) = transport.exchange(&route.target, relay.as_ref())?;
    transport.authenticate(&mut conn, target.verified(&route.target, observed)?)?;
    Ok((relay, conn))
}

#[cfg(test)]
mod tests {
    use super::*;
    const SAMPLE: &str = r#"Host relay
 HostName relay.invalid
 User forward
 IdentityFile "C:\sample files\relay"
 IdentitiesOnly yes
 Host shelf
 HostName=127.0.0.1
 User reader
 Port 2211
 IdentityFile selected-locally
 ProxyJump forward@relay:2222"#;

    #[test]
    fn subset() {
        let route = parse_route(SAMPLE, "shelf").unwrap();
        let jump = route.jump.unwrap();
        assert_eq!(jump.host, "relay.invalid");
        assert_eq!(jump.port, 2222);
        assert_eq!(
            jump.identity_hint.as_deref(),
            Some(r"C:\sample files\relay")
        );
        assert!(jump.identities_only);
        assert_eq!(route.target.port, 2211);
        assert_eq!(route.target.user, "reader");
        assert!(parse_route(SAMPLE, "relay").unwrap().jump.is_none());
        for extra in [
            "ProxyCommand unsupported",
            "Host extra\nProxyJump shelf\nUser example",
            "Port 0",
            "IdentityFile duplicate",
        ] {
            let selected = if extra.starts_with("Host") {
                "extra"
            } else {
                "shelf"
            };
            assert!(parse_route(&format!("{SAMPLE}\n{extra}"), selected).is_err());
        }
    }
    struct Local {
        keys: [[u8; 32]; 2],
        auth: Vec<u8>,
    }
    impl Transport<u8> for Local {
        type Connection = usize;
        fn exchange(
            &mut self,
            endpoint: &Endpoint,
            via: Option<&usize>,
        ) -> Result<(usize, [u8; 32])> {
            let i = usize::from(endpoint.role == Role::Target);
            assert_eq!(via.copied(), if i == 1 { Some(0) } else { None });
            Ok((i, self.keys[i]))
        }
        fn authenticate(&mut self, _: &mut usize, h: &u8) -> Result<()> {
            self.auth.push(*h);
            Ok(())
        }
    }
    #[test]
    fn pins_precede_each_authentication() {
        let route = parse_route(SAMPLE, "shelf").unwrap();
        let mut jump = Selection::picked(route.jump.clone().unwrap(), Some(10)).unwrap();
        let mut target = Selection::picked(route.target.clone(), Some(20)).unwrap();
        let mut t = Local {
            keys: [[1; 32], [2; 32]],
            auth: vec![],
        };
        assert_eq!(
            connect(&route, Some(&jump), &target, &mut t),
            Err(Refusal::UnconfirmedHost)
        );
        assert!(t.auth.is_empty());
        assert_eq!(jump.approve([1; 32], [2; 32]), Err(Refusal::WrongHost));
        jump.approve([1; 32], [1; 32]).unwrap();
        assert_eq!(
            connect(&route, Some(&jump), &target, &mut t),
            Err(Refusal::UnconfirmedHost)
        );
        assert_eq!(t.auth, vec![10]);
        target.approve([2; 32], [2; 32]).unwrap();
        t.auth.clear();
        connect(&route, Some(&jump), &target, &mut t).unwrap();
        assert_eq!(t.auth, vec![10, 20]);
        for i in [0, 1] {
            t.auth.clear();
            t.keys[i] = [3; 32];
            assert_eq!(
                connect(&route, Some(&jump), &target, &mut t),
                Err(Refusal::WrongHost)
            );
            assert_eq!(t.auth, if i == 0 { vec![] } else { vec![10] });
            t.keys[i] = [(i + 1) as u8; 32];
        }
        let same = Selection::picked(route.target.clone(), Some(10)).unwrap();
        assert_eq!(
            connect(&route, Some(&jump), &same, &mut t),
            Err(Refusal::ReusedIdentity)
        );
        assert!(Selection::<u8>::picked(route.target, None).is_err());
    }
}
