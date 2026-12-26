use std::fmt;

/// An error with a message for the log and for Settings > Debug.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(pub String);

pub type Result<T> = std::result::Result<T, Error>;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

pub fn err<T>(message: impl Into<String>) -> Result<T> {
    Err(Error(message.into()))
}

/// Names the step that failed in front of a Windows error.
pub trait Context<T> {
    fn context(self, step: &str) -> Result<T>;
}

impl<T> Context<T> for windows::core::Result<T> {
    fn context(self, step: &str) -> Result<T> {
        self.map_err(|e| Error(format!("{step}: {} ({:#010x})", e.message(), e.code().0)))
    }
}
