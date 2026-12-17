//! SFTP v3 framing for a dedicated, authenticated SSH subsystem channel.
//! Never pass a raw socket. One outstanding request, bounded allocations.
//! A failed channel must be dropped; publication is a separate operation.
use std::io::{self, ErrorKind, Read, Write};
const BLOCK: usize = 32768;
const MAX: usize = 65536;
fn invalid() -> io::Error {
    ErrorKind::InvalidData.into()
}
fn string(out: &mut Vec<u8>, data: &[u8]) -> io::Result<()> {
    if data.len() > MAX {
        return Err(invalid());
    }
    out.extend((data.len() as u32).to_be_bytes());
    out.extend(data);
    Ok(())
}
fn number(input: &mut &[u8]) -> io::Result<u32> {
    let mut a = [0; 4];
    input.read_exact(&mut a)?;
    Ok(u32::from_be_bytes(a))
}
fn bytes<'a>(input: &mut &'a [u8]) -> io::Result<&'a [u8]> {
    let n = number(input)? as usize;
    let (value, rest) = input.split_at_checked(n).ok_or_else(invalid)?;
    *input = rest;
    Ok(value)
}
fn ok(packet: &[u8]) -> io::Result<()> {
    if packet.first() != Some(&101) || number(&mut &packet[1..])? != 0 {
        return Err(io::Error::other("SFTP operation refused"));
    }
    Ok(())
}
pub struct Channel<T> {
    io: T,
    id: u32,
    hardlink: bool,
}
impl<T: Read + Write> Channel<T> {
    pub fn start(io: T) -> io::Result<Self> {
        let mut c = Self {
            io,
            id: 0,
            hardlink: false,
        };
        let response = c.exchange(&[1, 0, 0, 0, 3])?;
        if !response.starts_with(&[2, 0, 0, 0, 3]) {
            return Err(invalid());
        }
        let mut ext = &response[5..];
        while !ext.is_empty() {
            let name = bytes(&mut ext)?;
            let version = bytes(&mut ext)?;
            if name == b"hardlink@openssh.com" && version == b"1" {
                c.hardlink = true;
            }
        }
        Ok(c)
    }
    fn exchange(&mut self, payload: &[u8]) -> io::Result<Vec<u8>> {
        if payload.len() > MAX {
            return Err(invalid());
        }
        self.io.write_all(&(payload.len() as u32).to_be_bytes())?;
        self.io.write_all(payload)?;
        self.io.flush()?;
        let mut size = [0; 4];
        self.io.read_exact(&mut size)?;
        let len = u32::from_be_bytes(size) as usize;
        if !(5..=MAX).contains(&len) {
            return Err(invalid());
        }
        let mut response = vec![0; len];
        self.io.read_exact(&mut response)?;
        Ok(response)
    }
    fn request(&mut self, op: u8, args: &[u8]) -> io::Result<Vec<u8>> {
        self.id = self.id.checked_add(1).ok_or_else(invalid)?;
        let mut packet = vec![op];
        packet.extend(self.id.to_be_bytes());
        packet.extend(args);
        let mut reply = self.exchange(&packet)?;
        if number(&mut &reply[1..])? != self.id {
            return Err(invalid());
        }
        reply.drain(1..5);
        Ok(reply)
    }
    fn open(&mut self, name: &str, flags: u32) -> io::Result<Vec<u8>> {
        // Only internal content-addressed objects, never a user-supplied path.
        let digest = name
            .strip_suffix(".part")
            .or_else(|| name.strip_suffix(".bin"))
            .or_else(|| name.strip_suffix(".next"))
            .ok_or_else(invalid)?;
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        let mut args = vec![];
        string(&mut args, name.as_bytes())?;
        args.extend(flags.to_be_bytes());
        args.extend(0u32.to_be_bytes());
        let reply = self.request(3, &args)?;
        if reply[0] == 101 && flags == 1 && number(&mut &reply[1..])? == 2 {
            return Err(ErrorKind::NotFound.into());
        }
        if reply[0] != 102 {
            return Err(io::Error::other("SFTP open refused"));
        }
        let mut input = &reply[1..];
        let handle = bytes(&mut input)?;
        if !input.is_empty() || handle.len() > 256 {
            return Err(invalid());
        }
        let mut encoded = vec![];
        string(&mut encoded, handle)?;
        Ok(encoded)
    }
    pub fn upload_stage(
        &mut self,
        id: &str,
        mut source: impl Read,
        expected: u64,
    ) -> io::Result<()> {
        let handle = self.open(&format!("{id}.part"), 2 | 8 | 32)?; // WRITE | CREAT | EXCL
        let mut offset = 0u64;
        let mut block = [0; BLOCK];
        loop {
            let n = source.read(&mut block)?;
            if n == 0 {
                break;
            }
            if n as u64 > expected - offset {
                return Err(invalid());
            }
            let mut args = handle.clone();
            args.extend(offset.to_be_bytes());
            string(&mut args, &block[..n])?;
            ok(&self.request(6, &args)?)?;
            offset += n as u64;
        }
        ok(&self.request(4, &handle)?)?;
        if offset != expected {
            return Err(ErrorKind::UnexpectedEof.into());
        }
        Ok(())
    }
    // Caller owns a fresh private staging sink, verifies the digest and only
    // then publishes it. A complete local file is never opened by this layer.
    pub fn download_stage(
        &mut self,
        id: &str,
        mut sink: impl Write,
        expected: u64,
    ) -> io::Result<()> {
        let handle = self.open(&format!("{id}.bin"), 1)?;
        let mut offset = 0u64;
        loop {
            let mut args = handle.clone();
            args.extend(offset.to_be_bytes());
            args.extend((BLOCK as u32).to_be_bytes());
            let reply = self.request(5, &args)?;
            let mut input = &reply[1..];
            if reply[0] == 101 && number(&mut input)? == 1 {
                break;
            }
            if reply[0] != 103 {
                return Err(invalid());
            }
            let data = bytes(&mut input)?;
            if !input.is_empty()
                || data.is_empty()
                || data.len() > BLOCK
                || data.len() as u64 > expected - offset
            {
                return Err(invalid());
            }
            sink.write_all(data)?;
            offset += data.len() as u64;
        }
        ok(&self.request(4, &handle)?)?;
        if offset != expected {
            return Err(ErrorKind::UnexpectedEof.into());
        }
        sink.flush()
    }
}

// Internal immutable index records. Never fall back to rename/replace.
// The link operation must be atomic and create-only on the actual server.
impl<T: Read + Write> Channel<T> {
    pub(super) fn read_record(&mut self, name: &str) -> io::Result<Option<Vec<u8>>> {
        let handle = match self.open(name, 1) {
            Ok(h) => h,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        let mut out = Vec::new();
        loop {
            let mut args = handle.clone();
            args.extend((out.len() as u64).to_be_bytes());
            args.extend((BLOCK as u32).to_be_bytes());
            let reply = self.request(5, &args)?;
            let mut body = &reply[1..];
            if reply[0] == 101 && number(&mut body)? == 1 {
                break;
            }
            if reply[0] != 103 {
                return Err(invalid());
            }
            let data = bytes(&mut body)?;
            if !body.is_empty()
                || data.is_empty()
                || data.len() > BLOCK
                || out.len() + data.len() > 8 * 1024 * 1024 + 64
            {
                return Err(invalid());
            }
            out.extend(data);
        }
        ok(&self.request(4, &handle)?)?;
        Ok(Some(out))
    }
    pub(super) fn publish_record(
        &mut self,
        stage: &str,
        parent: &str,
        frame: &[u8],
        cancelled: impl Fn() -> bool,
    ) -> io::Result<bool> {
        if !self.hardlink || cancelled() {
            return Err(ErrorKind::Unsupported.into());
        }
        let part = format!("{stage}.part");
        let slot = format!("{parent}.next");
        self.upload_stage(stage, frame, frame.len() as u64)?;
        if self.read_record(&part)?.as_deref() != Some(frame) || cancelled() {
            return Err(invalid());
        }
        let mut args = vec![];
        for value in ["hardlink@openssh.com", &part, &slot] {
            string(&mut args, value.as_bytes())?;
        }
        let reply = self.request(200, &args)?;
        let installed = ok(&reply).is_ok();
        // A server refusal is a conflict only if another full record exists.
        let actual = self.read_record(&slot)?.ok_or_else(invalid)?;
        if installed && actual != frame {
            return Err(invalid());
        }
        let mut remove = vec![];
        string(&mut remove, part.as_bytes())?;
        ok(&self.request(13, &remove)?)?;
        Ok(actual == frame)
    }
}
