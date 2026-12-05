//! The pen engine: a `.pen` document, where everything in it is, what it looks like, and the editor
//! that changes it.
//!
//! - [`doc`]: the file, held so an item is found by id and written back as it was read; changed
//!   only by JSON Patch operations.
//! - [`edit`]: edits said by id, the operations they become, and the person's own undo.
//! - [`patch`]: operations read past each other, so two writers end the same.
//! - [`values`]: variables, themes and colours.
//! - [`geom`], [`text`]: boxes, matrices and paths; words into lines.
//! - [`scene`]: instances expanded and everything laid out, one top-level item at a time.
//! - [`display`]: the picture as a flat list a canvas plays back; [`export`] plays it into SVG.
//! - [`hit`]: what is under a point, in a box, or ready for a drop.
//! - [`engine`], [`gesture`], [`tools`], [`commands`], [`inspect`]: the editor.
//! - `web`: the engine as a WebAssembly module for the Canvas app.
//!
//! The engine draws nothing and measures no fonts itself: the page gives it a measurer and plays
//! back its display list. Natively (tests, a future Core that lays out for agents) the measurer is
//! an estimate.

pub mod boolean;
pub mod commands;
pub mod display;
pub mod doc;
pub mod edit;
pub mod engine;
pub mod export;
pub mod geom;
pub mod gesture;
pub mod hit;
pub mod inspect;
pub mod patch;
pub mod points;
pub mod scene;
pub mod text;
pub mod tools;
pub mod values;
#[cfg(target_arch = "wasm32")]
pub mod web;

pub use doc::Document;
pub use edit::Edit;
pub use engine::{Engine, Tool};
pub use gesture::Mods;
