//! Profile slots are selected by native code. No WebView, filesystem or
//! system-agent key discovery. User approval is scoped to one endpoint.
use super::approval::{Key, Owner};
use super::{
    ssh::{Identity, Profile},
    Endpoint, Refusal, Result, Role, Route, Selection,
};
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use tauri::WebviewWindow;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

#[derive(Clone, Copy, PartialEq)]
pub enum Action {
    Create,
    Use,
    Revoke,
}

async fn confirm(window: &WebviewWindow, text: String) -> Result<()> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .message(text)
        .title("Read On · SFTP")
        .buttons(MessageDialogButtons::OkCancel)
        .show(move |yes| {
            let _ = tx.send(yes);
        });
    if matches!(
        tokio::time::timeout(std::time::Duration::from_secs(90), rx).await,
        Ok(Ok(true))
    ) {
        Ok(())
    } else {
        Err(Refusal::Authentication)
    }
}

impl Owner {
    async fn choose(
        &self,
        window: &WebviewWindow,
        epoch: u64,
        profile: Profile,
        ep: &Endpoint,
        verified_pin: [u8; 32],
        action: Action,
    ) -> Result<Option<Selection<Key>>> {
        let role = match ep.role {
            Role::Jump => "跳板",
            Role::Target => "目标",
        };
        let verb = match action {
            Action::Use => "选择",
            Action::Create => "创建",
            Action::Revoke => "删除",
        };
        let slot = super::slot_id(profile.id, ep, verified_pin);
        let details = format!(
            "书库 {:032x}\n{role} {}@{}:{}\nSHA256:{}\n本机密钥槽 {:032x}",
            profile.id,
            ep.user,
            ep.host,
            ep.port,
            STANDARD_NO_PAD.encode(verified_pin),
            slot
        );
        self.check_epoch(epoch)?;
        confirm(window, format!("{verb}此端点的专用系统密钥？\n{details}")).await?;
        self.check_epoch(epoch)?;
        let id = profile.id;
        let which = ep.role;
        #[cfg(target_os = "android")]
        let android = Key::open_slot(window, id, which, slot).await?;
        let owner = self.clone();
        let result = tokio::task::spawn_blocking(move || -> Result<_> {
            owner.check_epoch(epoch)?;
            #[cfg(target_os = "windows")]
            let key = Key::select(id, which, slot, action == Action::Create)
                .map_err(|_| Refusal::MissingSelection)?;
            #[cfg(target_os = "android")]
            let key = android;
            #[cfg(target_os = "android")]
            if action != Action::Use {
                key.change_slot(action == Action::Create)?;
            }
            if action == Action::Revoke {
                #[cfg(target_os = "windows")]
                key.revoke().map_err(|_| Refusal::MissingSelection)?;
                return Ok(None);
            }
            let public = key.public()?;
            Ok(Some((key, public)))
        })
        .await
        .map_err(|_| Refusal::MissingSelection)??;
        self.check_epoch(epoch)?;
        let Some((key, public)) = result else {
            return Ok(None);
        };
        if action == Action::Create {
            use tauri_plugin_clipboard_manager::ClipboardExt;
            let text = public.to_openssh().map_err(|_| Refusal::Config)?;
            if confirm(
                window,
                format!("复制公钥到剪贴板？仅向测试账户登记。\n{details}\n{text}"),
            )
            .await
            .is_ok()
            {
                self.check_epoch(epoch)?;
                window
                    .clipboard()
                    .write_text(text)
                    .map_err(|_| Refusal::Config)?;
            }
            return Ok(None);
        }
        let mut selection = Selection::picked(ep.clone(), Some(key))?;
        // This input must come from an independently confirmed native profile.
        // The actual handshake rechecks the observed fingerprint before signing.
        selection.approve(verified_pin, verified_pin)?;
        Ok(Some(selection))
    }

    // Provision/revoke one specific role. Never proceed to login implicitly.
    pub async fn provision(
        &self,
        window: &WebviewWindow,
        profile: Profile,
        endpoint: &Endpoint,
        pin: [u8; 32],
        action: Action,
    ) -> Result<()> {
        if action == Action::Use {
            return Err(Refusal::Config);
        }
        let epoch = self.begin(window, profile)?;
        self.choose(window, epoch, profile, endpoint, pin, action)
            .await?;
        Ok(())
    }

    pub async fn inspect(
        &self,
        window: WebviewWindow,
        profile: Profile,
        route: Route,
        jump_pin: Option<[u8; 32]>,
        target_pin: [u8; 32],
        checkpoint: ([u8; 32], u64),
    ) -> Result<()> {
        let epoch = self.begin(&window, profile)?;
        let jump = match (&route.jump, jump_pin) {
            (Some(e), Some(pin)) => {
                self.choose(&window, epoch, profile, e, pin, Action::Use)
                    .await?
            }
            (None, None) => None,
            _ => return Err(Refusal::UnconfirmedHost),
        };
        let target = self
            .choose(
                &window,
                epoch,
                profile,
                &route.target,
                target_pin,
                Action::Use,
            )
            .await?
            .ok_or(Refusal::MissingSelection)?;
        self.prompt(window, epoch, profile, route, jump, target, checkpoint)
    }
}

#[cfg(feature = "sftp-trial")]
#[tauri::command]
pub async fn sftp_trial(
    window: WebviewWindow,
    owner: tauri::State<'_, Owner>,
    config: String,
    jump: String,
    target: String,
    action: String,
) -> std::result::Result<Option<super::approval::Snapshot>, ()> {
    trial(window, &owner, &config, &jump, &target, &action)
        .await
        .map_err(|_| ())
}

#[cfg(feature = "sftp-trial")]
async fn trial(
    window: WebviewWindow,
    owner: &Owner,
    config: &str,
    jump: &str,
    target: &str,
    action: &str,
) -> Result<Option<super::approval::Snapshot>> {
    use super::ssh::{LibraryGrant, SAMPLE};
    use sha2::{Digest, Sha256};
    fn pin(value: &str) -> Result<[u8; 32]> {
        value
            .strip_prefix("SHA256:")
            .and_then(|v| STANDARD_NO_PAD.decode(v).ok())
            .and_then(|v| v.try_into().ok())
            .ok_or(Refusal::UnconfirmedHost)
    }
    if config.len() > 8192 || jump == target {
        return Err(Refusal::Config);
    }
    let route = super::parse_route(config, "trial")?;
    let relay = route.jump.as_ref().ok_or(Refusal::Config)?;
    if route.target.host != "127.0.0.1" || !route.target.identities_only || !relay.identities_only {
        return Err(Refusal::Config);
    }
    let jp = pin(jump)?;
    let tp = pin(target)?;
    let digest: [u8; 32] = Sha256::digest(SAMPLE.as_bytes()).into();
    let id = super::slot_id(
        super::slot_id(
            u128::from_be_bytes(digest[..16].try_into().unwrap()),
            relay,
            jp,
        ),
        &route.target,
        tp,
    );
    let profile = Profile { id, generation: 1 };
    match action {
        "createJump" | "createTarget" | "removeJump" | "removeTarget" => {
            let (ep, p) = if action.ends_with("Jump") {
                (relay, jp)
            } else {
                (&route.target, tp)
            };
            let op = if action.starts_with("create") {
                Action::Create
            } else {
                Action::Revoke
            };
            owner.provision(&window, profile, ep, p, op).await?;
            return Ok(None);
        }
        "read" | "sync" => {}
        _ => return Err(Refusal::Config),
    }
    let epoch = owner.begin(&window, profile)?;
    let jump = owner
        .choose(&window, epoch, profile, relay, jp, Action::Use)
        .await?;
    let target = owner
        .choose(&window, epoch, profile, &route.target, tp, Action::Use)
        .await?
        .ok_or(Refusal::MissingSelection)?;
    let sync = action == "sync";
    let op = if sync {
        "写入本机合成样本并回读"
    } else {
        "只读检查"
    };
    confirm(
        &window,
        format!(
            "{op}？\n专用测试书库 {id:032x}\n经 {}@{}:{} 至 {}@127.0.0.1:{}",
            relay.user, relay.host, relay.port, route.target.user, route.target.port
        ),
    )
    .await?;
    owner.check_epoch(epoch)?;
    let grant = LibraryGrant::authorize(
        profile,
        route,
        jump,
        target,
        Some((digest, SAMPLE.len() as u64)),
        true,
    )?;
    owner
        .trial_snapshot(epoch, &window, profile, grant, sync)
        .await
        .map(Some)
}
