//! Native SSH only. No agent, local config, shell or password fallback.
use super::{stream::Channel, Endpoint, Refusal, Result, Route, Selection};
use russh::{
    client,
    keys::{agent::AgentIdentity, HashAlg, PublicKey},
    ChannelMsg,
};
use sha2::{Digest, Sha256};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_util::io::SyncIoBridge;

pub trait Identity: Send + Sync {
    fn public(&self) -> Result<PublicKey>;
    fn sign(&self, transcript: &[u8]) -> Result<Vec<u8>>;
}

fn string(buf: &mut Vec<u8>, v: &[u8]) {
    buf.extend((v.len() as u32).to_be_bytes());
    buf.extend(v);
}

pub fn rsa_public(exponent: &[u8], modulus: &[u8]) -> Result<PublicKey> {
    if modulus.len() != 384 || modulus[0] & 128 == 0 || exponent != [1, 0, 1] {
        return Err(Refusal::Config);
    }
    let mut blob = vec![];
    string(&mut blob, b"ssh-rsa");
    string(&mut blob, exponent);
    let mut positive = vec![0];
    positive.extend(modulus);
    string(&mut blob, &positive);
    PublicKey::from_bytes(&blob).map_err(|_| Refusal::Config)
}

#[cfg(target_os = "windows")]
impl Identity for super::windows_identity::Identity {
    fn public(&self) -> Result<PublicKey> {
        let blob = self.public_blob().map_err(|_| Refusal::MissingSelection)?;
        if blob.len() != 411
            || blob[8..12] != 3u32.to_le_bytes()
            || blob[12..16] != 384u32.to_le_bytes()
        {
            return Err(Refusal::Config);
        }
        rsa_public(&blob[24..27], &blob[27..])
    }
    fn sign(&self, t: &[u8]) -> Result<Vec<u8>> {
        self.sign_user_auth(&Sha256::digest(t).into())
            .map(|s| s.to_vec())
            .map_err(|_| Refusal::MissingSelection)
    }
}
struct Auth<'a, H> {
    identity: &'a H,
    public: PublicKey,
    user: &'a str,
}
impl From<russh::SendError> for Refusal {
    fn from(_: russh::SendError) -> Self {
        Self::Connection
    }
}
impl<H: Identity> russh::Signer for Auth<'_, H> {
    type Error = Refusal;
    async fn auth_sign(
        &mut self,
        key: &AgentIdentity,
        hash: Option<HashAlg>,
        mut data: Vec<u8>,
    ) -> Result<Vec<u8>> {
        if !matches!(key,AgentIdentity::PublicKey{key,..} if key==&self.public)
            || hash != Some(HashAlg::Sha256)
        {
            return Err(Refusal::WrongHost);
        }
        // Sign only a userauth request for this username, algorithm and public key.
        let mut request = vec![50];
        string(&mut request, self.user.as_bytes());
        string(&mut request, b"ssh-connection");
        string(&mut request, b"publickey");
        request.push(1);
        string(&mut request, b"rsa-sha2-256");
        string(
            &mut request,
            &self.public.to_bytes().map_err(|_| Refusal::Config)?,
        );
        let len =
            u32::from_be_bytes(data.get(..4).ok_or(Refusal::Config)?.try_into().unwrap()) as usize;
        if !matches!(len, 32 | 48 | 64) || data.get(4 + len..) != Some(&request[..]) {
            return Err(Refusal::Config);
        }
        let sig = self.identity.sign(&data)?;
        if sig.len() != 384 {
            return Err(Refusal::MissingSelection);
        }
        let mut envelope = vec![];
        string(&mut envelope, b"rsa-sha2-256");
        string(&mut envelope, &sig);
        string(&mut data, &envelope);
        Ok(data)
    }
}
struct Pinned {
    pin: Option<[u8; 32]>,
    observed: Arc<Mutex<Option<[u8; 32]>>>,
}
impl client::Handler for Pinned {
    type Error = russh::Error;
    async fn check_server_key(
        &mut self,
        key: &russh::keys::PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        let russh::keys::PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            return Ok(false);
        };
        let digest: [u8; 32] =
            Sha256::digest(key.to_bytes().map_err(|_| russh::Error::Disconnect)?).into();
        *self.observed.lock().map_err(|_| russh::Error::Disconnect)? = Some(digest);
        Ok(self.pin == Some(digest))
    }
}
type Connection = client::Handle<Pinned>;
async fn login<H: Identity, S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    io: S,
    ep: &Endpoint,
    selected: &Selection<H>,
    observed: &mut Option<[u8; 32]>,
) -> Result<Connection> {
    if selected.endpoint != *ep {
        return Err(Refusal::WrongHost);
    }
    let seen = Arc::new(Mutex::new(None));
    let config = client::Config {
        inactivity_timeout: Some(Duration::from_secs(45)),
        ..Default::default()
    };
    let connected = client::connect_stream(
        Arc::new(config),
        io,
        Pinned {
            pin: selected.pin,
            observed: seen.clone(),
        },
    )
    .await;
    *observed = *seen.lock().map_err(|_| Refusal::Connection)?;
    let identity = selected.verified(ep, observed.ok_or(Refusal::Connection)?)?;
    let mut session = connected.map_err(|_| Refusal::Connection)?;
    let public = identity.public()?;
    let mut signer = Auth {
        identity,
        public: public.clone(),
        user: &ep.user,
    };
    let auth = session
        .authenticate_publickey_with(ep.user.clone(), public, Some(HashAlg::Sha256), &mut signer)
        .await?;
    if !auth.success() {
        return Err(Refusal::Authentication);
    }
    Ok(session)
}
type Stream = SyncIoBridge<russh::ChannelStream<client::Msg>>;
pub async fn transfer<
    H: Identity,
    F: FnOnce(&mut Channel<Stream>) -> std::io::Result<()> + Send + 'static,
>(
    route: &Route,
    jump: Option<&Selection<H>>,
    target: &Selection<H>,
    observed: &mut [Option<[u8; 32]>; 2],
    operation: F,
) -> Result<()> {
    *observed = [None, None];
    // A dropped future alone cannot stop a blocking SFTP read. Retain the
    // OS socket until completion so cancellation tears down both SSH hops.
    struct Disconnect(Option<std::net::TcpStream>);
    impl Drop for Disconnect {
        fn drop(&mut self) {
            if let Some(socket) = self.0.take() {
                let _ = socket.shutdown(std::net::Shutdown::Both);
            }
        }
    }
    let mut guard = Disconnect(None);
    let (relay, server, stream) = tokio::time::timeout(Duration::from_secs(30), async {
        let first = route.jump.as_ref().unwrap_or(&route.target);
        let socket = tokio::net::TcpStream::connect((first.host.as_str(), first.port))
            .await
            .and_then(|s| s.into_std())
            .map_err(|_| Refusal::Connection)?;
        guard.0 = Some(socket.try_clone().map_err(|_| Refusal::Connection)?);
        let tcp = tokio::net::TcpStream::from_std(socket).map_err(|_| Refusal::Connection)?;
        let (relay, server) = match (&route.jump, jump) {
            (None, None) => (
                None,
                login(tcp, &route.target, target, &mut observed[1]).await?,
            ),
            (Some(ep), Some(id)) => {
                if id.handle.public()? == target.handle.public()? {
                    return Err(Refusal::ReusedIdentity);
                }
                let relay = login(tcp, ep, id, &mut observed[0]).await?;
                let forward = relay
                    .channel_open_direct_tcpip(
                        route.target.host.clone(),
                        route.target.port.into(),
                        "127.0.0.1",
                        0,
                    )
                    .await
                    .map_err(|_| Refusal::Connection)?;
                let server = login(
                    forward.into_stream(),
                    &route.target,
                    target,
                    &mut observed[1],
                )
                .await?;
                (Some(relay), server)
            }
            _ => return Err(Refusal::MissingSelection),
        };
        let mut ch = server
            .channel_open_session()
            .await
            .map_err(|_| Refusal::Connection)?;
        ch.request_subsystem(true, "sftp")
            .await
            .map_err(|_| Refusal::Connection)?;
        if !matches!(ch.wait().await, Some(ChannelMsg::Success)) {
            return Err(Refusal::Connection);
        }
        Ok((relay, server, SyncIoBridge::new(ch.into_stream())))
    })
    .await
    .map_err(|_| Refusal::Connection)??;
    let result = tokio::task::spawn_blocking(move || operation(&mut Channel::start(stream)?))
        .await
        .map_err(|_| Refusal::Connection)?;
    drop((server, relay));
    result.map_err(|_| Refusal::Connection)
}

// Native-only, read-only qualification scope. The trusted local profile
// manager must rotate generation on switch, key rebinding or revocation.
// Neither the selections nor the cancellation token are returned to JS.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Profile {
    pub id: u128,
    pub generation: u64,
}

pub struct LibraryGrant<H> {
    profile: Profile,
    route: Route,
    jump: Option<Selection<H>>,
    target: Selection<H>,
    keys: [Option<PublicKey>; 2],
    checkpoint: [u8; 32],
    size: u64,
    cancelled: tokio_util::sync::CancellationToken,
}
impl<H: Identity> LibraryGrant<H> {
    // Called only with an explicit native decision and a separately confirmed
    // library snapshot. A remote listing must never create its own checkpoint.
    pub fn authorize(
        profile: Profile,
        route: Route,
        jump: Option<Selection<H>>,
        target: Selection<H>,
        checkpoint: Option<([u8; 32], u64)>,
        approved: bool,
    ) -> Result<Self> {
        if !approved || profile.id == 0 || profile.generation == 0 {
            return Err(Refusal::Authentication);
        }
        let (checkpoint, size) = checkpoint.ok_or(Refusal::Authentication)?;
        if size == 0 || size > 8 * 1024 * 1024 {
            return Err(Refusal::Config);
        }
        fn bound<H: Identity>(e: &Endpoint, s: &Selection<H>) -> Result<PublicKey> {
            if &s.endpoint != e {
                return Err(Refusal::WrongHost);
            }
            s.pin.ok_or(Refusal::UnconfirmedHost)?;
            s.handle.public()
        }
        let target_key = bound(&route.target, &target)?;
        let relay_key = match (&route.jump, &jump) {
            (None, None) => None,
            (Some(e), Some(s)) => Some(bound(e, s)?),
            _ => return Err(Refusal::MissingSelection),
        };
        if relay_key.as_ref() == Some(&target_key) {
            return Err(Refusal::ReusedIdentity);
        }
        Ok(Self {
            profile,
            route,
            jump,
            target,
            keys: [relay_key, Some(target_key)],
            checkpoint,
            size,
            cancelled: tokio_util::sync::CancellationToken::new(),
        })
    }
    pub fn close(&self) {
        self.cancelled.cancel()
    }
    pub async fn library(&self, current: Profile) -> Result<String> {
        if current != self.profile || self.cancelled.is_cancelled() {
            self.close();
            return Err(Refusal::Authentication);
        }
        let keys = [
            self.jump.as_ref().map(|s| s.handle.public()).transpose()?,
            Some(self.target.handle.public()?),
        ];
        if self.keys != keys {
            self.close();
            return Err(Refusal::MissingSelection);
        }
        let digest = self.checkpoint;
        let size = self.size;
        let name = format!("{:x}", sha2::digest::Output::<Sha256>::from(digest));
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut seen = [None, None];
        let task = transfer(
            &self.route,
            self.jump.as_ref(),
            &self.target,
            &mut seen,
            move |channel| {
                let mut staged = Vec::new();
                channel.download_stage(&name, &mut staged, size)?;
                if <[u8; 32]>::from(Sha256::digest(&staged)) != digest {
                    return Err(std::io::ErrorKind::InvalidData.into());
                }
                let _ = tx.send(staged);
                Ok(())
            },
        );
        match self.cancelled.run_until_cancelled(task).await {
            Some(Ok(())) if !self.cancelled.is_cancelled() => {}
            Some(Err(err)) => {
                self.close();
                return Err(err);
            }
            _ => return Err(Refusal::Authentication),
        }
        String::from_utf8(rx.await.map_err(|_| Refusal::Connection)?).map_err(|_| Refusal::Config)
    }
}
impl<H> Drop for LibraryGrant<H> {
    fn drop(&mut self) {
        self.cancelled.cancel()
    }
}

// Only the isolated harness constructs this writer. It never enters the
// read-only window state and it exposes no remote pathname or deletion API.
pub struct TrialWriter<H>(pub(super) std::sync::Arc<LibraryGrant<H>>);
impl<H: Identity> TrialWriter<H> {
    pub fn isolated(grant: LibraryGrant<H>, approved: bool) -> Result<Self> {
        if !approved
            || grant.route.target.host != "127.0.0.1"
            || grant
                .route
                .jump
                .as_ref()
                .is_none_or(|j| j.host != "127.0.0.1")
        {
            return Err(Refusal::Authentication);
        }
        Ok(Self(std::sync::Arc::new(grant)))
    }
    pub async fn index(
        &self,
        current: Profile,
        change: Option<(String, String, [u8; 32])>,
    ) -> Result<(String, String, bool)> {
        let g = &self.0;
        let mut body = g.library(current).await?;
        let mut digest = g.checkpoint;
        let cancel = g.cancelled.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut seen = [None, None];
        let work = transfer(
            &g.route,
            g.jump.as_ref(),
            &g.target,
            &mut seen,
            move |channel| {
                let invalid = || std::io::Error::from(std::io::ErrorKind::InvalidData);
                for _ in 0..64 {
                    let revision = format!("{:x}", sha2::digest::Output::<Sha256>::from(digest));
                    if let Some(frame) = channel.read_record(&format!("{revision}.next"))? {
                        if frame.len() <= 64
                            || frame[..32] != digest
                            || frame[32..64] != Sha256::digest(&frame[64..])[..]
                        {
                            return Err(invalid());
                        }
                        digest = Sha256::digest(&frame).into();
                        body = String::from_utf8(frame[64..].to_vec()).map_err(|_| invalid())?;
                        continue;
                    }
                    let success = if let Some((expected, value, nonce)) = change {
                        if expected != revision {
                            false
                        } else {
                            if value.is_empty() || value.len() > 8 * 1024 * 1024 {
                                return Err(invalid());
                            }
                            let mut frame = digest.to_vec();
                            frame.extend(Sha256::digest(value.as_bytes()));
                            frame.extend(value.as_bytes());
                            let stage = format!("{:x}", Sha256::digest(nonce));
                            channel.publish_record(&stage, &revision, &frame, || {
                                cancel.is_cancelled()
                            })?
                        }
                    } else {
                        true
                    };
                    let _ = tx.send((revision, body, success));
                    return Ok(());
                }
                Err(invalid())
            },
        );
        g.cancelled
            .run_until_cancelled(work)
            .await
            .ok_or(Refusal::Authentication)??;
        if g.cancelled.is_cancelled() {
            return Err(Refusal::Authentication);
        }
        rx.await.map_err(|_| Refusal::Connection)
    }
}

pub const SAMPLE: &str = r#"{"schemaVersion":1,"updatedAt":1,"books":[]}"#;

// Exactly four canonical states. A foreign or malformed index is never rewritten.
fn sample_state(windows: bool, android: bool) -> String {
    let mut rows = Vec::new();
    for (present, name) in [(windows, "windows"), (android, "android")] {
        if present {
            rows.push(format!(r#"{{"hash":"{name}","updatedAt":1}}"#));
        }
    }
    SAMPLE.replace("[]", &format!("[{}]", rows.join(",")))
}

impl<H: Identity> TrialWriter<H> {
    pub async fn sample(
        &self,
        profile: Profile,
        peer: &str,
        sync: bool,
    ) -> Result<(String, String)> {
        for attempt in 0..3 {
            let (revision, body, _) = self.index(profile, None).await?;
            let (w, a) = [(false, false), (true, false), (false, true), (true, true)]
                .into_iter()
                .find(|&(w, a)| sample_state(w, a) == body)
                .ok_or(Refusal::Config)?;
            let next = sample_state(w || peer == "windows", a || peer == "android");
            if !sync || next == body {
                return Ok((revision, body));
            }
            if attempt == 2 {
                break;
            }
            #[cfg(any(target_os = "windows", target_os = "android"))]
            let nonce: [u8; 32] = Sha256::digest(uuid::Uuid::new_v4().as_bytes()).into();
            #[cfg(not(any(target_os = "windows", target_os = "android")))]
            let nonce: [u8; 32] = rand::random();
            // A lost race and a successful publish both require a fresh read.
            self.index(profile, Some((revision, next, nonce))).await?;
        }
        Err(Refusal::Connection)
    }
}
