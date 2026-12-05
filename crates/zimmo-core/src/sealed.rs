//! Private shares' cryptography (spec §8.2 "Privacy", M9) lives in the shared crate `zimmo-seal`
//! (spec §11.7): desktops seal and open, the cloud keeps what they seal without being able to read
//! it, and both must use the very same formats. This module only lets the Core's code keep saying
//! `crate::sealed`, and turns a seal's error into the Core's own.

pub use zimmo_seal::*;

impl From<SealError> for crate::error::ZError {
	fn from(e: SealError) -> Self {
		crate::error::ZError::new(e.code, e.message)
	}
}
