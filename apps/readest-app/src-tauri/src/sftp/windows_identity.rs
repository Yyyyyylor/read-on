//! Windows x64 only. Named user-scoped CNG keys, never a key file or IPC
//! private-key blob. User scope is NOT proof of app-only isolation.
use super::Role;
use std::ffi::c_void;
use std::ptr::null;
type Result<T> = std::result::Result<T, i32>;
type Handle = usize;
const PAD_PKCS1: u32 = 2;
const SIGN_ONLY: u32 = 2;
const SILENT: u32 = 0x40;
#[repr(C)]
struct Padding {
    algorithm: *const u16,
}

#[link(name = "ncrypt")]
unsafe extern "system" {
    fn NCryptOpenStorageProvider(out: *mut Handle, name: *const u16, flags: u32) -> i32;
    fn NCryptCreatePersistedKey(
        provider: Handle,
        out: *mut Handle,
        algorithm: *const u16,
        name: *const u16,
        spec: u32,
        flags: u32,
    ) -> i32;
    fn NCryptOpenKey(
        provider: Handle,
        out: *mut Handle,
        name: *const u16,
        spec: u32,
        flags: u32,
    ) -> i32;
    fn NCryptSetProperty(
        key: Handle,
        name: *const u16,
        value: *const u8,
        len: u32,
        flags: u32,
    ) -> i32;
    fn NCryptGetProperty(
        key: Handle,
        name: *const u16,
        value: *mut u8,
        len: u32,
        written: *mut u32,
        flags: u32,
    ) -> i32;
    fn NCryptFinalizeKey(key: Handle, flags: u32) -> i32;
    fn NCryptExportKey(
        key: Handle,
        wrapping: Handle,
        kind: *const u16,
        params: *const c_void,
        out: *mut u8,
        len: u32,
        written: *mut u32,
        flags: u32,
    ) -> i32;
    fn NCryptSignHash(
        key: Handle,
        padding: *const Padding,
        digest: *const u8,
        size: u32,
        out: *mut u8,
        len: u32,
        written: *mut u32,
        flags: u32,
    ) -> i32;
    fn NCryptDeleteKey(key: Handle, flags: u32) -> i32;
    fn NCryptFreeObject(handle: Handle) -> i32;
}
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}
fn check(status: i32) -> Result<()> {
    if status == 0 {
        Ok(())
    } else {
        Err(status)
    }
}
struct Owned(Handle);
impl Drop for Owned {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                NCryptFreeObject(self.0);
            }
        }
    }
}
pub struct Identity {
    key: Owned,
    _provider: Owned,
}
impl Identity {
    pub fn select(library: u128, role: Role, generation: u128, create: bool) -> Result<Self> {
        let label = match role {
            Role::Jump => "jump",
            Role::Target => "target",
        };
        let name = wide(&format!(
            "read-on.sftp.{library:032x}.{label}.{generation:032x}"
        ));
        let mut provider = Owned(0);
        let mut key = Owned(0);
        // SAFETY: all handles are owned until drop. Strings include a terminator;
        // byte counts match the scalar properties and fixed-size output buffers.
        unsafe {
            check(NCryptOpenStorageProvider(
                &mut provider.0,
                wide("Microsoft Software Key Storage Provider").as_ptr(),
                0,
            ))?;
            if create {
                check(NCryptCreatePersistedKey(
                    provider.0,
                    &mut key.0,
                    wide("RSA").as_ptr(),
                    name.as_ptr(),
                    0,
                    0,
                ))?;
                for (property, value) in [
                    ("Length", 3072u32),
                    ("Key Usage", SIGN_ONLY),
                    ("Export Policy", 0),
                ] {
                    check(NCryptSetProperty(
                        key.0,
                        wide(property).as_ptr(),
                        value.to_le_bytes().as_ptr(),
                        4,
                        0,
                    ))?;
                }
                check(NCryptFinalizeKey(key.0, SILENT))?;
            } else {
                check(NCryptOpenKey(
                    provider.0,
                    &mut key.0,
                    name.as_ptr(),
                    0,
                    SILENT,
                ))?;
            }
            for (property, expected) in [
                ("Length", 3072u32),
                ("Key Usage", SIGN_ONLY),
                ("Export Policy", 0),
            ] {
                let mut got = [0; 4];
                let mut written = 0;
                check(NCryptGetProperty(
                    key.0,
                    wide(property).as_ptr(),
                    got.as_mut_ptr(),
                    4,
                    &mut written,
                    SILENT,
                ))?;
                if written != 4 || u32::from_le_bytes(got) != expected {
                    return Err(-1);
                }
            }
        }
        Ok(Self {
            key,
            _provider: provider,
        })
    }
    pub fn public_blob(&self) -> Result<Vec<u8>> {
        let mut out = vec![0; 1024];
        let mut written = 0;
        // SAFETY: the blob type is fixed to the public exponent and modulus only.
        unsafe {
            check(NCryptExportKey(
                self.key.0,
                0,
                wide("RSAPUBLICBLOB").as_ptr(),
                null(),
                out.as_mut_ptr(),
                out.len() as u32,
                &mut written,
                SILENT,
            ))?
        }
        if written < 24 || written as usize > out.len() || &out[..4] != b"RSA1" {
            return Err(-1);
        }
        out.truncate(written as usize);
        Ok(out)
    }
    pub fn sign_user_auth(&self, sha256: &[u8; 32]) -> Result<[u8; 384]> {
        let alg = wide("SHA256");
        let padding = Padding {
            algorithm: alg.as_ptr(),
        };
        let mut out = [0; 384];
        let mut written = 0;
        // SAFETY: the algorithm string outlives the call and both sizes are fixed.
        unsafe {
            check(NCryptSignHash(
                self.key.0,
                &padding,
                sha256.as_ptr(),
                32,
                out.as_mut_ptr(),
                384,
                &mut written,
                PAD_PKCS1 | SILENT,
            ))?
        }
        if written != 384 {
            return Err(-1);
        }
        Ok(out)
    }
    pub fn revoke(mut self) -> Result<()> {
        // NCryptDeleteKey frees the key handle on success.
        unsafe { check(NCryptDeleteKey(self.key.0, SILENT))? }
        self.key.0 = 0;
        Ok(())
    }
}
