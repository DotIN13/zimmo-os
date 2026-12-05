//! A ZimmoOS file as a merging document (spec §2.1, §11.5).
//!
//! - `patch`: JSON Patch operations and the `text` splice, applying them, undoing them, and carrying
//!   a change made on an old revision past what happened since.
//! - `schema`: the small JSON Schema checker for app state, and each field's merge rule.
//! - `doc`: one file's state held in a Loro document, so concurrent typing merges and replicas sync.
//!
//! Shared by the Core and, built to WebAssembly, by anything that keeps a replica of a file.

mod held;

pub mod doc;
pub mod patch;
pub mod schema;

pub use doc::{have_advance, have_covers, have_same, Change, Doc, Rules, SchemaRules, Unchecked};
pub use patch::{normalize, Op, PatchError, PatchResult, Rule};
