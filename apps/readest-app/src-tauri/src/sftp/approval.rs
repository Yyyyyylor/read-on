//! Controlled-build wiring only. No invoke handler or state is registered in
//! the production app. Only the native profile owner can start this dialog.
#[cfg(target_os = "android")]
pub(super) use super::android_identity::AndroidIdentity as Key;
#[cfg(target_os = "windows")]
pub(super) use super::windows_identity::Identity as Key;
use super::{
    ssh::{LibraryGrant, Profile},
    Refusal, Route, Selection,
};
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

struct Pending {
    tag: String,
    window: String,
    profile: Profile,
    grant: Arc<LibraryGrant<Key>>,
    revision: String,
    started: bool,
}
impl Drop for Pending {
    fn drop(&mut self) {
        self.grant.close()
    }
}

#[derive(Default, Clone)]
pub struct Owner(Arc<Mutex<(u64, Option<Pending>)>>);
impl Owner {
    // The profile owner must call this before changing library, credential,
    // pins or window. It also invalidates outstanding confirmation callbacks.
    pub fn invalidate(&self) {
        if let Ok(mut state) = self.0.lock() {
            state.0 = state.0.wrapping_add(1);
            state.1 = None;
        }
    }
    pub(super) fn check_epoch(&self, epoch: u64) -> super::Result<()> {
        if self.0.lock().map_err(|_| Refusal::Authentication)?.0 != epoch {
            return Err(Refusal::Authentication);
        }
        Ok(())
    }
    pub(super) fn begin(&self, window: &WebviewWindow, profile: Profile) -> super::Result<u64> {
        if profile.id == 0 || profile.generation == 0 {
            return Err(Refusal::Config);
        }
        let epoch = {
            let mut state = self.0.lock().map_err(|_| Refusal::Authentication)?;
            state.1 = None;
            state.0 = state.0.wrapping_add(1);
            state.0
        };
        let weak = Arc::downgrade(&self.0);
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                if let Some(owner) = weak.upgrade() {
                    if let Ok(mut state) = owner.lock() {
                        if state.0 == epoch {
                            state.0 = state.0.wrapping_add(1);
                            state.1 = None;
                        }
                    }
                }
            }
        });

        Ok(epoch)
    }
    pub(super) fn prompt(
        &self,
        window: WebviewWindow,
        epoch: u64,
        profile: Profile,
        route: Route,
        jump: Option<Selection<Key>>,
        target: Selection<Key>,
        checkpoint: ([u8; 32], u64),
    ) -> super::Result<()> {
        fn label(selection: &Selection<Key>) -> super::Result<String> {
            let ep = &selection.endpoint;
            let pin = selection.pin.ok_or(Refusal::UnconfirmedHost)?;
            Ok(format!(
                "{}@{}:{}\nSHA256:{}",
                ep.user,
                ep.host,
                ep.port,
                STANDARD_NO_PAD.encode(pin)
            ))
        }
        let mut message = format!("只读检查书库 {:032x} 的已确认索引？", profile.id);
        if let Some(relay) = &jump {
            message.push_str(&format!("\n跳板 {}", label(relay)?));
        }
        message.push_str(&format!("\n目标 {}", label(&target)?));
        self.check_epoch(epoch)?;
        let owner = self.clone();
        let dialog = window
            .dialog()
            .message(message)
            .title("Read On · SFTP")
            .buttons(MessageDialogButtons::OkCancel);
        dialog.show(move |approved| {
            if !approved {
                return;
            }
            let Ok(grant) =
                LibraryGrant::authorize(profile, route, jump, target, Some(checkpoint), approved)
            else {
                return;
            };
            let tag = uuid::Uuid::new_v4().to_string();
            {
                let Ok(mut state) = owner.0.lock() else {
                    return;
                };
                if state.0 != epoch {
                    return;
                }
                state.1 = Some(Pending {
                    tag: tag.clone(),
                    window: window.label().to_owned(),
                    profile,
                    grant: Arc::new(grant),
                    revision: checkpoint.0.iter().map(|b| format!("{b:02x}")).collect(),
                    started: false,
                });
            }
            // Drop unattended approvals even if the WebView has no listener.
            let weak = Arc::downgrade(&owner.0);
            let expiry_tag = tag.clone();
            let label = window.label().to_owned();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(90)).await;
                if let Some(inner) = weak.upgrade() {
                    Owner(inner).close(&label, &expiry_tag);
                }
            });
            if window
                .emit_to(window.label(), "sftp-library-approved", &tag)
                .is_err()
            {
                owner.close(window.label(), &tag)
            }
        });
        Ok(())
    }
    fn close(&self, window: &str, tag: &str) {
        if let Ok(mut state) = self.0.lock() {
            if state
                .1
                .as_ref()
                .is_some_and(|p| p.window == window && p.tag == tag)
            {
                state.1 = None;
            }
        }
    }
}

#[derive(serde::Serialize)]
pub struct Snapshot {
    body: String,
    revision: String,
}

// Only a single bounded snapshot per confirmation. The correlation ID does
// not name a connection, a remote path, a signing key or a profile.
#[tauri::command]
pub async fn sftp_read_approved(
    window: WebviewWindow,
    owner: State<'_, Owner>,
    tag: String,
) -> Result<Snapshot, ()> {
    let (profile, grant, revision) = {
        let mut state = owner.0.lock().map_err(|_| ())?;
        let p = state
            .1
            .as_mut()
            .filter(|p| p.window == window.label() && p.tag == tag && !p.started)
            .ok_or(())?;
        p.started = true;
        (p.profile, p.grant.clone(), p.revision.clone())
    };
    let result = grant.library(profile).await;
    let mut state = owner.0.lock().map_err(|_| ())?;
    if !state
        .1
        .as_ref()
        .is_some_and(|p| p.window == window.label() && p.tag == tag)
    {
        return Err(());
    }
    state.1 = None;
    Ok(Snapshot {
        body: result.map_err(|_| ())?,
        revision,
    })
}

#[tauri::command]
pub fn sftp_close_approved(window: WebviewWindow, owner: State<'_, Owner>, tag: String) {
    owner.close(window.label(), &tag)
}

// A root change invalidates the whole native profile, including dialogs
// which have not emitted an approval yet. No identity input from the UI.
#[tauri::command]
pub fn sftp_invalidate_profile(owner: State<'_, Owner>) {
    owner.invalidate();
}

#[cfg(feature = "sftp-trial")]
impl Owner {
    pub(super) async fn trial_snapshot(
        &self,
        epoch: u64,
        window: &WebviewWindow,
        profile: Profile,
        grant: LibraryGrant<Key>,
        sync: bool,
    ) -> super::Result<Snapshot> {
        let grant = Arc::new(grant);
        let tag = uuid::Uuid::new_v4().to_string();
        {
            let mut state = self.0.lock().map_err(|_| Refusal::Authentication)?;
            if state.0 != epoch {
                return Err(Refusal::Authentication);
            }
            state.1 = Some(Pending {
                tag: tag.clone(),
                window: window.label().to_owned(),
                profile,
                grant: grant.clone(),
                revision: String::new(),
                started: true,
            });
        }
        let writer = super::ssh::TrialWriter(grant);
        let peer = if cfg!(target_os = "windows") {
            "windows"
        } else {
            "android"
        };
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(120),
            writer.sample(profile, peer, sync),
        )
        .await;
        self.close(window.label(), &tag);
        self.check_epoch(epoch)?;
        let (revision, body) = result.map_err(|_| Refusal::Connection)??;
        Ok(Snapshot { body, revision })
    }
}
