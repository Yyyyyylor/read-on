//! The native Android picker owns the alias. Hold a reference to the
//! SftpIdentity object, never to a Java PrivateKey or exported key bytes.
use super::{
    ssh::{rsa_public, Identity},
    Refusal, Result,
};
use jni::{
    objects::{GlobalRef, JByteArray, JObject, JValue},
    JNIEnv, JavaVM,
};
use russh::keys::PublicKey;
pub struct AndroidIdentity {
    vm: JavaVM,
    identity: GlobalRef,
}
impl AndroidIdentity {
    pub fn selected(env: &mut JNIEnv<'_>, object: &JObject<'_>) -> Result<Self> {
        if object.is_null()
            || !env
                .is_instance_of(object, "com/readest/native_bridge/SftpIdentity")
                .map_err(|_| Refusal::MissingSelection)?
        {
            return Err(Refusal::MissingSelection);
        }
        Ok(Self {
            vm: env.get_java_vm().map_err(|_| Refusal::MissingSelection)?,
            identity: env
                .new_global_ref(object)
                .map_err(|_| Refusal::MissingSelection)?,
        })
    }

    fn invoke(&self, transcript: Option<&[u8]>) -> Result<Vec<u8>> {
        let mut env = self
            .vm
            .attach_current_thread()
            .map_err(|_| Refusal::MissingSelection)?;
        let result = env.with_local_frame(8, |env| -> jni::errors::Result<Vec<u8>> {
            let value = if let Some(bytes) = transcript {
                let input = env.byte_array_from_slice(bytes)?;
                env.call_method(
                    self.identity.as_obj(),
                    "signUserAuth",
                    "([B)[B",
                    &[JValue::Object(&input)],
                )?
            } else {
                env.call_method(self.identity.as_obj(), "publicModulus", "()[B", &[])?
            };
            env.convert_byte_array(JByteArray::from(value.l()?))
        });
        if result.is_err() {
            let _ = env.exception_clear();
        }
        result.map_err(|_| Refusal::MissingSelection)
    }
}
impl Identity for AndroidIdentity {
    fn public(&self) -> Result<PublicKey> {
        rsa_public(&[1, 0, 1], &self.invoke(None)?)
    }
    fn sign(&self, transcript: &[u8]) -> Result<Vec<u8>> {
        self.invoke(Some(transcript))
    }
}

impl AndroidIdentity {
    pub async fn open_slot(
        window: &tauri::WebviewWindow,
        library: u128,
        role: super::Role,
        slot: u128,
    ) -> Result<Self> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        window.with_webview(move|view|{
            view.jni_handle().exec(move|env,_,_|{
                let result=env.with_local_frame(12,|env|->jni::errors::Result<_>{
                    let id=env.new_string(uuid::Uuid::from_u128(library).to_string())?;
                    let generation=env.new_string(uuid::Uuid::from_u128(slot).to_string())?;
                    let key=env.call_static_method("com/readest/native_bridge/SftpIdentity","slot",
                    "(Ljava/lang/String;ZLjava/lang/String;)Lcom/readest/native_bridge/SftpIdentity;",
                    &[JValue::Object(&id),JValue::Bool(u8::from(role==super::Role::Jump)),JValue::Object(&generation)])?.l()?;
                    Ok(Self::selected(env,&key))
                });
                if result.is_err(){let _=env.exception_clear();}
                let _=tx.send(result.unwrap_or(Err(Refusal::MissingSelection)));
            })
        }).map_err(|_|Refusal::MissingSelection)?;
        tokio::time::timeout(std::time::Duration::from_secs(10), rx)
            .await
            .map_err(|_| Refusal::Connection)?
            .map_err(|_| Refusal::Connection)?
    }
    pub fn change_slot(&self, create: bool) -> Result<()> {
        let mut env = self
            .vm
            .attach_current_thread()
            .map_err(|_| Refusal::MissingSelection)?;
        if env
            .call_method(
                self.identity.as_obj(),
                if create { "createSlot" } else { "revoke" },
                "()V",
                &[],
            )
            .is_err()
        {
            let _ = env.exception_clear();
            return Err(Refusal::MissingSelection);
        }
        Ok(())
    }
}
