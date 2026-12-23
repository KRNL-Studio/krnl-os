use std::path::Path;
use std::sync::Barrier;
use std::thread;

use anyhow::Result;

#[test]
fn concurrent_first_opens_use_encryption() -> Result<()> {
    // This is the only test in its executable, so SQLCipher starts cold.
    const OPENS: usize = 8;
    let start = Barrier::new(OPENS);
    thread::scope(|scope| {
        let opens: Vec<_> = (0..OPENS)
            .map(|_| {
                scope.spawn(|| -> Result<()> {
                    start.wait();
                    let conn = krnl_store::open_encrypted_connection(Path::new(":memory:"), &[0x42; 32])?;
                    let encrypted: String = conn.pragma_query_value(None, "cipher_status", |row| row.get(0))?;
                    assert_eq!(encrypted, "1");
                    Ok(())
                })
            })
            .collect();
        for open in opens {
            open.join().unwrap()?;
        }
        Ok(())
    })
}
