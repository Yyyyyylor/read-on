// Linux fixture: two in-memory, generated RSA keys. Only public keys leave.
#[path = "../../apps/readest-app/src-tauri/src/sftp.rs"]
mod sftp;
use rsa::{traits::PublicKeyParts, RsaPrivateKey};
use sftp::{
    ssh::{self, Identity},
    Refusal, Selection,
};
use sha2::{Digest, Sha256};
use std::io::{self, Write};
use std::sync::atomic::{AtomicUsize, Ordering};
static COUNTS: [AtomicUsize; 2] = [AtomicUsize::new(0), AtomicUsize::new(0)];
struct Generated(RsaPrivateKey, usize);
impl Identity for Generated {
    fn public(&self) -> Result<russh::keys::PublicKey, Refusal> {
        ssh::rsa_public(&self.0.e().to_bytes_be(), &self.0.n().to_bytes_be())
    }
    fn sign(&self, t: &[u8]) -> Result<Vec<u8>, Refusal> {
        COUNTS[self.1].fetch_add(1, Ordering::SeqCst);
        self.0
            .sign_with_rng(
                &mut rand::rngs::OsRng,
                rsa::Pkcs1v15Sign::new::<Sha256>(),
                &Sha256::digest(t),
            )
            .map_err(|_| Refusal::Authentication)
    }
}
fn line() -> String {
    let mut s = String::new();
    io::stdin().read_line(&mut s).unwrap();
    s.trim().to_owned()
}
fn pin(s: String) -> [u8; 32] {
    std::array::from_fn(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).unwrap())
}
#[tokio::main(worker_threads = 2)]
async fn main() {
    let key = |index| {
        Generated(
            RsaPrivateKey::new(&mut rand::rngs::OsRng, 3072).unwrap(),
            index,
        )
    };
    let (a, b) = (key(0), key(1));
    for k in [&a, &b] {
        println!("{}", k.public().unwrap().to_openssh().unwrap())
    }
    io::stdout().flush().unwrap();
    let port1 = line().parse::<u16>().unwrap();
    let port2 = line().parse::<u16>().unwrap();
    let pins = [pin(line()), pin(line())];
    let route=sftp::parse_route(&format!("Host relay\nHostName 127.0.0.1\nPort {port1}\nUser forward\nHost shelf\nHostName 127.0.0.1\nPort {port2}\nUser reader\nProxyJump relay"),"shelf").unwrap();
    let ep = route.jump.as_ref().unwrap();
    let slot = sftp::slot_id(21, ep, pins[0]);
    assert_ne!(slot, sftp::slot_id(22, ep, pins[0]));
    assert_ne!(slot, sftp::slot_id(21, ep, pins[1]));
    let mut changed = ep.clone();
    changed.role = sftp::Role::Target;
    assert_ne!(slot, sftp::slot_id(21, &changed, pins[0]));
    changed.role = sftp::Role::Jump;
    changed.user = "other".into();
    assert_ne!(slot, sftp::slot_id(21, &changed, pins[0]));
    let mut relay = Selection::picked(route.jump.clone().unwrap(), Some(a)).unwrap();
    let mut target = Selection::picked(route.target.clone(), Some(b)).unwrap();
    let mode = std::env::args().nth(1);
    if matches!(mode.as_deref(), Some("profile" | "trial")) {
        // Test-only native confirmation. Server pins and checkpoint come
        // from the isolated test owner independently of the SSH handshake.
        let checkpoint = pin(line());
        let size = line().parse::<u64>().unwrap();
        relay.approve(pins[0], pins[0]).unwrap();
        target.approve(pins[1], pins[1]).unwrap();
        let current = ssh::Profile {
            id: 21,
            generation: 1,
        };
        let grant = std::sync::Arc::new(
            ssh::LibraryGrant::authorize(
                current,
                route,
                Some(relay),
                target,
                Some((checkpoint, size)),
                true,
            )
            .unwrap(),
        );
        if mode.as_deref() == Some("trial") {
            let trial =
                ssh::TrialWriter::isolated(std::sync::Arc::try_unwrap(grant).ok().unwrap(), true)
                    .unwrap();
            println!("ready");
            loop {
                let op = line();
                if matches!(op.as_str(), "windows" | "android" | "inspect") {
                    match trial.sample(current, &op, op != "inspect").await {
                        Ok((_, body)) => println!("{body}"),
                        Err(_) => println!("failed"),
                    }
                    continue;
                }
                let change = match op.as_str() {
                    "close" | "" => break,
                    "read" => None,
                    "commit" => Some((line(), line(), rand::random())),
                    _ => panic!("unexpected operation"),
                };
                match trial.index(current, change).await {
                    Ok((revision, body, ok)) if op == "read" && ok => println!("{revision} {body}"),
                    Ok((_, _, true)) => println!("ok"),
                    Ok((_, _, false)) => println!("conflict"),
                    Err(_) => println!("failed"),
                }
            }
            return;
        }
        println!("ready");
        let command = line();
        let selected = match command.as_str() {
            "read" => current,
            "switch" => ssh::Profile { id: 22, ..current },
            "revoke" => ssh::Profile {
                generation: 2,
                ..current
            },
            "close" => {
                grant.close();
                return;
            }
            _ => panic!("Unknown test operation"),
        };
        let task = grant.clone();
        let read = tokio::spawn(async move {
            match task.library(selected).await {
                Ok(json) => println!("{json}"),
                Err(_) => println!("refused"),
            }
        });
        match line().as_str() {
            "close" => grant.close(),
            "switch-active" => assert_eq!(
                grant.library(ssh::Profile { id: 22, ..current }).await,
                Err(Refusal::Authentication)
            ),
            "revoke-active" => assert_eq!(
                grant
                    .library(ssh::Profile {
                        generation: 2,
                        ..current
                    })
                    .await,
                Err(Refusal::Authentication)
            ),
            _ => panic!("unexpected lifecycle event"),
        }
        read.await.unwrap();
        assert!(grant.library(current).await.is_err());
        println!("closed");
        return;
    }
    let mut seen = [None, None];
    for i in 0..2 {
        let result = ssh::transfer(&route, Some(&relay), &target, &mut seen, |_| {
            panic!("unapproved")
        })
        .await;
        assert_eq!(result, Err(Refusal::UnconfirmedHost));
        assert_eq!(seen[i], Some(pins[i]));
        let selected = if i == 0 { &mut relay } else { &mut target };
        selected.approve(seen[i].unwrap(), pins[i]).unwrap();
    }
    // Model a saved pin from before rotation; verify rejection precedes signing.
    for i in 0..2 {
        let stale = [7u8; 32];
        {
            let selected = if i == 0 { &mut relay } else { &mut target };
            selected.approve(stale, stale).unwrap();
        }
        let before = COUNTS[i].load(Ordering::SeqCst);
        let result = ssh::transfer(&route, Some(&relay), &target, &mut seen, |_| {
            panic!("untrusted")
        })
        .await;
        assert_eq!(result, Err(Refusal::WrongHost));
        assert_eq!(COUNTS[i].load(Ordering::SeqCst), before);
        if i == 0 {
            assert!(seen[1].is_none())
        }
        let selected = if i == 0 { &mut relay } else { &mut target };
        assert_eq!(
            selected.approve(seen[i].unwrap(), stale),
            Err(Refusal::WrongHost)
        );
        selected.approve(seen[i].unwrap(), pins[i]).unwrap();
    }
    // Server intentionally closes the first upload and download mid-stream.
    for upload in [true, false] {
        let interrupted = ssh::transfer(&route, Some(&relay), &target, &mut seen, move |channel| {
            if upload {
                channel.upload_stage(&"c".repeat(64), &vec![71; 1048593][..], 1048593)
            } else {
                channel.download_stage(&"b".repeat(64), io::sink(), 1048593)
            }
        })
        .await;
        assert_eq!(interrupted, Err(Refusal::Connection));
        assert_eq!(seen, pins.map(Some));

        ssh::transfer(&route, Some(&relay), &target, &mut seen, move |channel| {
            let data = vec![71; 1048593];
            let id = "b".repeat(64);
            if upload {
                channel.upload_stage(&id, &data[..], data.len() as u64)?
            } else {
                let mut out = vec![];
                channel.download_stage(&id, &mut out, data.len() as u64)?;
                assert_eq!(out, data)
            }
            Ok(())
        })
        .await
        .unwrap();
        if upload {
            println!("staged");
            io::stdout().flush().unwrap();
            assert_eq!(line(), "published")
        }
    }
    println!("verified");
}
