// Test driver only. The parent process supplies an authenticated subsystem.
#[path = "../../apps/readest-app/src-tauri/src/sftp/stream.rs"]
mod stream;
use std::io::{self, Read, Write};
struct Pipes;
impl Read for Pipes {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        io::stdin().read(b)
    }
}
impl Write for Pipes {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        io::stdout().write(b)
    }
    fn flush(&mut self) -> io::Result<()> {
        io::stdout().flush()
    }
}
fn main() -> io::Result<()> {
    let mut c = stream::Channel::start(Pipes)?;
    let data = vec![37; 1048593];
    let id = "a".repeat(64);
    if std::env::args().nth(1).as_deref() == Some("upload") {
        c.upload_stage(&id, &data[..], data.len() as u64)
    } else {
        let mut staged = vec![];
        c.download_stage(&id, &mut staged, data.len() as u64)?;
        assert_eq!(staged, data);
        Ok(())
    }
}
