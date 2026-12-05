//! The cryptography of private shares (spec §8.2 "Privacy", milestone M9): the web Core passes a
//! private share's updates on and cannot read them, and cannot make or alter one.
//!
//! - **A share's keys come in epochs.** An epoch has a content key (everyone in the share has it:
//!   XChaCha20-Poly1305) and a writers' key pair (Ed25519: everyone has the public half, Editors
//!   and the Owner the private half). An update is encrypted under the content key and signed
//!   with the writers' key, so who may write is decided by who holds a key, not by the web Core.
//! - **Keys reach a member in an envelope** sealed to that member's own key (X25519, a one-time
//!   key, HKDF-SHA256, XChaCha20-Poly1305) and signed by the Owner. The web Core carries
//!   envelopes and cannot open or make them.
//! - **The Owner's Core knows a member's key is theirs** by the invitation: it carries a secret the
//!   web Core never sees, and whoever takes it up proves they hold it (HMAC-SHA256 over their
//!   account and keys). A member the web Core put in by itself has no proof, and gets no envelope.
//! - **Taking someone out, or lowering them, starts a new epoch**: new keys, in envelopes to those
//!   who stay. What is written afterwards cannot be read, or written, with the old keys.
//!
//! What the web Core still sees: who is in a share and in what role, who pushes and when, and how
//! large each update is. It does not see the file's name, its app, its content or its notes.

use rand::RngCore;

/// Why something could not be sealed or opened. `code` is one of the Core's error codes
/// (`no_capability`), so a Core passes it on as it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealError {
	pub code: &'static str,
	pub message: String,
}

impl std::fmt::Display for SealError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.write_str(&self.message)
	}
}

impl std::error::Error for SealError {}

pub type SealResult<T> = Result<T, SealError>;

fn random_bytes(n: usize) -> Vec<u8> {
	let mut bytes = vec![0u8; n];
	rand::rng().fill_bytes(&mut bytes);
	bytes
}

/// A string field of a JSON object, or "".
fn s<'a>(v: &'a Value, key: &str) -> &'a str {
	v.get(key).and_then(Value::as_str).unwrap_or("")
}
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};

const V: &str = "zimmo-private-v1";

fn b64(bytes: &[u8]) -> String {
	base64::engine::general_purpose::STANDARD.encode(bytes)
}
fn unb64(text: &str) -> SealResult<Vec<u8>> {
	base64::engine::general_purpose::STANDARD.decode(text).map_err(|_| unreadable())
}
fn url64(bytes: &[u8]) -> String {
	base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}
fn key32(bytes: &[u8]) -> SealResult<[u8; 32]> {
	bytes.try_into().map_err(|_| unreadable())
}
fn fresh32() -> [u8; 32] {
	random_bytes(32).try_into().expect("32 bytes")
}

/// What is said when something sealed does not open: it was not made with this share's keys, or
/// it was changed on the way. Never more than that: the reason is not the reader's to learn.
pub fn unreadable() -> SealError {
	SealError { code: "no_capability", message: "That was not sealed with this share's keys, or was changed on the way".into() }
}

pub fn seal(key: &[u8; 32], aad: &str, plain: &[u8]) -> Vec<u8> {
	let nonce = random_bytes(24);
	let sealed = XChaCha20Poly1305::new(key.into()).encrypt(XNonce::from_slice(&nonce), Payload { msg: plain, aad: aad.as_bytes() }).expect("a message this small seals");
	[nonce, sealed].concat()
}
pub fn open(key: &[u8; 32], aad: &str, sealed: &[u8]) -> SealResult<Vec<u8>> {
	if sealed.len() < 24 + 16 {
		return Err(unreadable());
	}
	let (nonce, body) = sealed.split_at(24);
	XChaCha20Poly1305::new(key.into()).decrypt(XNonce::from_slice(nonce), Payload { msg: body, aad: aad.as_bytes() }).map_err(|_| unreadable())
}

// ── a Core's own keys on a web Core ──────────────────────────────────────────

/// A Core's own keys for private shares: one to sign with (an Owner signs envelopes), one that
/// envelopes are sealed to. Made once, kept in this Core's own store, never sent anywhere.
pub struct Identity {
	sign: SigningKey,
	open: StaticSecret,
}

impl Identity {
	pub fn new() -> Identity {
		Identity { sign: SigningKey::from_bytes(&fresh32()), open: StaticSecret::from(fresh32()) }
	}
	pub fn from_value(kept: &Value) -> Option<Identity> {
		let sign = key32(&hex::decode(s(&kept, "sign")).ok()?).ok()?;
		let open = key32(&hex::decode(s(&kept, "open")).ok()?).ok()?;
		Some(Identity { sign: SigningKey::from_bytes(&sign), open: StaticSecret::from(open) })
	}
	pub fn to_value(&self) -> Value {
		json!({ "sign": hex::encode(self.sign.to_bytes()), "open": hex::encode(self.open.to_bytes()) })
	}
	/// The public halves, as the web Core keeps them beside the account's membership.
	pub fn public(&self) -> Value {
		json!({ "sign": b64(self.sign.verifying_key().as_bytes()), "box": b64(PublicKey::from(&self.open).as_bytes()) })
	}
	pub fn sign_public(&self) -> [u8; 32] {
		self.sign.verifying_key().to_bytes()
	}
}

impl Default for Identity {
	fn default() -> Self {
		Self::new()
	}
}

// ── an epoch of a share's keys ───────────────────────────────────────────────

/// One epoch of a share's keys, as one member holds it.
#[derive(Clone)]
pub struct Epoch {
	pub n: u64,
	key: [u8; 32],
	writers: [u8; 32],
	/// The writers' private half: an Editor's and the Owner's.
	writer: Option<[u8; 32]>,
}

impl Epoch {
	/// A new epoch, as its Owner makes it.
	pub fn new(n: u64) -> Epoch {
		let writer = SigningKey::from_bytes(&fresh32());
		Epoch { n, key: fresh32(), writers: writer.verifying_key().to_bytes(), writer: Some(writer.to_bytes()) }
	}
	pub fn may_write(&self) -> bool {
		self.writer.is_some()
	}
	/// As a member without the writers' private half holds it.
	pub fn for_reading(&self) -> Epoch {
		Epoch { writer: None, ..self.clone() }
	}
	pub fn from_value(kept: &Value) -> Option<Epoch> {
		Some(Epoch {
			n: kept.get("n")?.as_u64()?,
			key: key32(&hex::decode(s(&kept, "key")).ok()?).ok()?,
			writers: key32(&hex::decode(s(&kept, "writers")).ok()?).ok()?,
			writer: kept.get("writer").and_then(Value::as_str).and_then(|w| hex::decode(w).ok()).and_then(|w| key32(&w).ok()),
		})
	}
	pub fn to_value(&self) -> Value {
		json!({ "n": self.n, "key": hex::encode(self.key), "writers": hex::encode(self.writers), "writer": self.writer.map(hex::encode) })
	}

	fn update_aad(&self, share: &str, author: &str) -> String {
		format!("{V}|update|{share}|{}|{author}", self.n)
	}

	/// Seals one update of the share's document (or a whole copy of it), as `author`. Only a holder
	/// of the writers' key can: the answer is the sealed update and its signature, both base64.
	pub fn seal_update(&self, share: &str, author: &str, update: &[u8]) -> SealResult<(String, String)> {
		let writer = self.writer.ok_or_else(|| SealError { code: "no_capability", message: "You can look at this file, not change it".into() })?;
		let aad = self.update_aad(share, author);
		let sealed = seal(&self.key, &aad, update);
		let signed = SigningKey::from_bytes(&writer).sign(&[aad.as_bytes(), &sealed].concat());
		Ok((b64(&sealed), b64(&signed.to_bytes())))
	}

	/// Opens an update that came through the web Core. It must be signed with this epoch's writers'
	/// key and sealed with its content key, for this share and by the author the web Core names.
	pub fn open_update(&self, share: &str, author: &str, sealed: &str, signature: &str) -> SealResult<Vec<u8>> {
		let (sealed, signature) = (unb64(sealed)?, unb64(signature)?);
		let aad = self.update_aad(share, author);
		let writers = VerifyingKey::from_bytes(&self.writers).map_err(|_| unreadable())?;
		let signature = Signature::from_slice(&signature).map_err(|_| unreadable())?;
		writers.verify(&[aad.as_bytes(), &sealed].concat(), &signature).map_err(|_| unreadable())?;
		open(&self.key, &aad, &sealed)
	}

	/// Seals words everyone in the share may write and read: its name and app, a note.
	pub fn seal_words(&self, share: &str, what: &str, words: &Value) -> String {
		b64(&seal(&self.key, &format!("{V}|{what}|{share}|{}", self.n), words.to_string().as_bytes()))
	}
	pub fn open_words(&self, share: &str, what: &str, sealed: &str) -> SealResult<Value> {
		let plain = open(&self.key, &format!("{V}|{what}|{share}|{}", self.n), &unb64(sealed)?)?;
		serde_json::from_slice(&plain).map_err(|_| unreadable())
	}
}

// ── envelopes: an epoch's keys, for one member ───────────────────────────────

fn envelope_aad(share: &str, account: &str, epoch: u64) -> String {
	format!("{V}|envelope|{share}|{account}|{epoch}")
}

fn envelope_key(shared: &[u8; 32], one_time: &[u8; 32], to: &[u8; 32]) -> [u8; 32] {
	let mut key = [0u8; 32];
	Hkdf::<Sha256>::new(Some(V.as_bytes()), shared).expand(&[one_time.as_slice(), to.as_slice()].concat(), &mut key).expect("32 bytes is a length HKDF gives");
	key
}

/// The Owner seals an epoch's keys to one member's key, with the writers' private half only when
/// the member may write, and signs it: `{ epoch, sealed, sig, role }`.
pub fn envelope(owner: &Identity, share: &str, account: &str, member_box: &str, epoch: &Epoch, may_write: bool) -> SealResult<Value> {
	let to = key32(&unb64(member_box)?)?;
	let one_time = StaticSecret::from(fresh32());
	let one_time_public = PublicKey::from(&one_time).to_bytes();
	let shared = one_time.diffie_hellman(&PublicKey::from(to)).to_bytes();
	let aad = envelope_aad(share, account, epoch.n);
	let inside = if may_write { epoch.clone() } else { epoch.for_reading() };
	let sealed = [one_time_public.to_vec(), seal(&envelope_key(&shared, &one_time_public, &to), &aad, inside.to_value().to_string().as_bytes())].concat();
	let signed = owner.sign.sign(&[aad.as_bytes(), &sealed].concat());
	Ok(json!({ "epoch": epoch.n, "sealed": b64(&sealed), "sig": b64(&signed.to_bytes()), "write": may_write }))
}

/// A member opens an envelope: it must be signed by the share's Owner (whose key the member has
/// from the invitation, not from the web Core) and sealed to this member, for this share.
pub fn open_envelope(me: &Identity, owner_sign: &[u8; 32], share: &str, account: &str, envelope: &Value) -> SealResult<Epoch> {
	let n = envelope.get("epoch").and_then(Value::as_u64).ok_or_else(unreadable)?;
	let (sealed, signature) = (unb64(s(&envelope, "sealed"))?, unb64(s(&envelope, "sig"))?);
	let aad = envelope_aad(share, account, n);
	let owner = VerifyingKey::from_bytes(owner_sign).map_err(|_| unreadable())?;
	owner.verify(&[aad.as_bytes(), &sealed].concat(), &Signature::from_slice(&signature).map_err(|_| unreadable())?).map_err(|_| unreadable())?;
	if sealed.len() < 32 {
		return Err(unreadable());
	}
	let (one_time, body) = sealed.split_at(32);
	let one_time = key32(one_time)?;
	let mine = PublicKey::from(&me.open).to_bytes();
	let shared = me.open.diffie_hellman(&PublicKey::from(one_time)).to_bytes();
	let plain = open(&envelope_key(&shared, &one_time, &mine), &aad, body)?;
	let epoch = serde_json::from_slice::<Value>(&plain).ok().and_then(|v| Epoch::from_value(&v)).ok_or_else(unreadable)?;
	if epoch.n != n {
		return Err(unreadable());
	}
	Ok(epoch)
}

// ── invitations: a secret the web Core never sees ────────────────────────────

/// The invitation as the person hands it on: the web Core's code, then a secret and the Owner's
/// key that only the two people's Cores see. `ABCD1234.<secret and key>`.
pub fn invitation(code: &str, secret: &[u8], owner_sign: &[u8; 32]) -> String {
	format!("{code}.{}", url64(&[secret, owner_sign.as_slice()].concat()))
}

/// Reads an invitation: the code for the web Core, and for a private share the secret and the
/// Owner's key. `None` when it is not an invitation at all.
pub fn read_invitation(given: &str) -> Option<(String, Option<(Vec<u8>, [u8; 32])>)> {
	let given = given.trim();
	let Some((code, rest)) = given.split_once('.') else { return Some((given.to_uppercase(), None)) };
	let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(rest.trim()).ok()?;
	if bytes.len() != 16 + 32 {
		return None;
	}
	Some((code.to_uppercase(), Some((bytes[..16].to_vec(), key32(&bytes[16..]).ok()?))))
}

/// Proof that whoever holds these keys on this account was handed the invitation.
pub fn proof(secret: &[u8], account: &str, keys: &Value) -> String {
	let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret).expect("any key length");
	mac.update(format!("{V}|invited|{account}|{}|{}", s(&keys, "sign"), s(&keys, "box")).as_bytes());
	b64(&mac.finalize().into_bytes())
}

/// The Owner's Core checks a member's proof against the invitation it made.
pub fn proven(secret: &[u8], account: &str, keys: &Value, given: &str) -> bool {
	let Ok(given) = unb64(given) else { return false };
	let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret).expect("any key length");
	mac.update(format!("{V}|invited|{account}|{}|{}", s(&keys, "sign"), s(&keys, "box")).as_bytes());
	mac.verify_slice(&given).is_ok()
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn an_update_opens_for_a_member_and_for_nobody_else() {
		let epoch = Epoch::new(1);
		let (sealed, sig) = epoch.seal_update("sh_1", "acct_ana", b"an update").unwrap();
		// a reader opens it; what is sealed says nothing of what is inside
		assert_eq!(epoch.for_reading().open_update("sh_1", "acct_ana", &sealed, &sig).unwrap(), b"an update");
		assert!(!String::from_utf8_lossy(&unb64(&sealed).unwrap()).contains("an update"));
		// another share, another author, another epoch, a changed byte: none opens
		assert!(epoch.open_update("sh_2", "acct_ana", &sealed, &sig).is_err());
		assert!(epoch.open_update("sh_1", "acct_ben", &sealed, &sig).is_err(), "the web Core cannot say someone else wrote it");
		assert!(Epoch::new(1).open_update("sh_1", "acct_ana", &sealed, &sig).is_err());
		let mut changed = unb64(&sealed).unwrap();
		*changed.last_mut().unwrap() ^= 1;
		assert!(epoch.open_update("sh_1", "acct_ana", &b64(&changed), &sig).is_err());
	}

	#[test]
	fn a_reader_cannot_write_even_with_the_content_key() {
		let epoch = Epoch::new(1);
		let reader = epoch.for_reading();
		assert_eq!(reader.seal_update("sh_1", "acct_carla", b"mine").unwrap_err().code, "no_capability");
		// a reader who seals with the content key and signs with a key of their own is not believed
		let forged_key = SigningKey::from_bytes(&fresh32());
		let aad = reader.update_aad("sh_1", "acct_carla");
		let sealed = seal(&reader.key, &aad, b"mine");
		let sig = forged_key.sign(&[aad.as_bytes(), &sealed].concat());
		assert!(epoch.open_update("sh_1", "acct_carla", &b64(&sealed), &b64(&sig.to_bytes())).is_err());
	}

	#[test]
	fn an_envelope_opens_for_its_member_only_and_only_from_the_owner() {
		let (ana, ben, carla) = (Identity::new(), Identity::new(), Identity::new());
		let epoch = Epoch::new(3);
		let for_ben = envelope(&ana, "sh_1", "acct_ben", s(&ben.public(), "box"), &epoch, true).unwrap();
		let got = open_envelope(&ben, &ana.sign_public(), "sh_1", "acct_ben", &for_ben).unwrap();
		assert_eq!(got.n, 3);
		assert!(got.may_write());
		let (sealed, sig) = got.seal_update("sh_1", "acct_ben", b"hello").unwrap();
		assert_eq!(epoch.open_update("sh_1", "acct_ben", &sealed, &sig).unwrap(), b"hello");
		// not for Carla, not for another share or account, not from someone who is not the Owner
		assert!(open_envelope(&carla, &ana.sign_public(), "sh_1", "acct_ben", &for_ben).is_err());
		assert!(open_envelope(&ben, &ana.sign_public(), "sh_2", "acct_ben", &for_ben).is_err());
		assert!(open_envelope(&ben, &carla.sign_public(), "sh_1", "acct_ben", &for_ben).is_err());
		let by_carla = envelope(&carla, "sh_1", "acct_ben", s(&ben.public(), "box"), &Epoch::new(3), true).unwrap();
		assert!(open_envelope(&ben, &ana.sign_public(), "sh_1", "acct_ben", &by_carla).is_err(), "the web Core cannot hand out keys of its own");
		// a viewer's envelope has no writers' key in it
		let for_carla = envelope(&ana, "sh_1", "acct_carla", s(&carla.public(), "box"), &epoch, false).unwrap();
		assert!(!open_envelope(&carla, &ana.sign_public(), "sh_1", "acct_carla", &for_carla).unwrap().may_write());
	}

	#[test]
	fn an_invitation_carries_a_secret_and_proves_who_took_it_up() {
		let ana = Identity::new();
		let secret = random_bytes(16);
		let given = invitation("ABCD1234", &secret, &ana.sign_public());
		let (code, private) = read_invitation(&format!("  {given} ")).unwrap();
		assert_eq!(code, "ABCD1234");
		let (read, owner) = private.unwrap();
		assert_eq!((read.as_slice(), owner), (secret.as_slice(), ana.sign_public()));
		assert_eq!(read_invitation("abcd1234").unwrap(), ("ABCD1234".to_string(), None), "an open share's invitation is its code alone");
		assert!(read_invitation("ABCD1234.nonsense").is_none());
		let ben = Identity::new();
		let shown = proof(&secret, "acct_ben", &ben.public());
		assert!(proven(&secret, "acct_ben", &ben.public(), &shown));
		assert!(!proven(&secret, "acct_mole", &ben.public(), &shown), "a proof is for one account");
		assert!(!proven(&secret, "acct_ben", &Identity::new().public(), &shown), "and for one set of keys");
		assert!(!proven(&random_bytes(16), "acct_ben", &ben.public(), &shown), "and from one invitation");
	}

	#[test]
	fn a_new_epoch_shuts_the_old_keys_out() {
		let (old, new) = (Epoch::new(1), Epoch::new(2));
		let (sealed, sig) = new.seal_update("sh_1", "acct_ana", b"after").unwrap();
		assert!(old.open_update("sh_1", "acct_ana", &sealed, &sig).is_err());
		let words = new.seal_words("sh_1", "meta", &json!({ "name": "Trip.md" }));
		assert_eq!(new.open_words("sh_1", "meta", &words).unwrap()["name"], "Trip.md");
		assert!(old.open_words("sh_1", "meta", &words).is_err());
		assert!(new.open_words("sh_1", "note", &words).is_err(), "what was sealed as one thing does not open as another");
	}
}
