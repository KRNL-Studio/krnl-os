//! An in-memory GitHub credential store for a deliberately opted-in H4 subprocess.

use super::*;

#[derive(Default)]
struct Memory(Mutex<Option<String>>);

impl Keychain for Memory {
    fn load(&self) -> Result<Option<String>, GitHubKeychainError> {
        Ok(self.0.lock().unwrap().clone())
    }

    fn save(&self, record: &str) -> Result<(), GitHubKeychainError> {
        *self.0.lock().unwrap() = Some(record.into());
        Ok(())
    }

    fn remove(&self) -> Result<(), GitHubKeychainError> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

impl App {
    /// Used only when the H4 executable has an explicit fixture database key.
    #[doc(hidden)]
    pub fn install_h4_github(&mut self) {
        self.github_desktop = true;
        self.github_device = Device::new("H4FixtureClient", Memory::default(), |_| false);
    }
}
