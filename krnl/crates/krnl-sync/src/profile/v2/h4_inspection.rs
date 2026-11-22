//! Bounded inspection of the actual retained and decrypted v2 history for H4.

use super::*;

impl V2Profile {
    #[doc(hidden)]
    pub fn h4_history_store(&self) -> &SyncDb {
        self.db()
    }

    #[doc(hidden)]
    pub fn h4_fixture_streams(&self) -> Result<Vec<V2Stream>> {
        let page = self.db().v2_stream_page(0, 64)?;
        ensure!(page.len() < 64, "fixture stream list exceeds 63 streams");
        Ok(page.into_iter().map(|(_, stream)| stream).collect())
    }

    #[doc(hidden)]
    pub fn h4_fixture_policy(&self, scope: &Scope) -> Result<serde_json::Value> {
        scope.validate()?;
        let _gate = self.profile.busy.lock().unwrap();
        let (state, _) = self.graph()?;
        let right = state.scope_right(&self.profile.device.id(), &v2_address(scope), scope.epoch);
        Ok(serde_json::json!({"waiting": state.waiting.len(), "right": right}))
    }

    /// Count markers in decrypted envelopes without returning rows, keys or marker values.
    #[doc(hidden)]
    pub fn h4_decrypted_markers(&self, markers: &[String]) -> Result<serde_json::Value> {
        ensure!(!markers.is_empty() && markers.len() <= 16, "provide between 1 and 16 fixture markers");
        ensure!(markers.iter().all(|marker| (8..=512).contains(&marker.len())), "invalid fixture marker length");
        let _gate = self.profile.busy.lock().unwrap();
        let (state, log) = self.graph()?;
        let mut stream_position = 0;
        let mut batches = 0;
        let mut mutations = 0;
        let mut local_sign_ins = 0;
        let mut protected_fields = 0;
        let mut counts = vec![0; markers.len()];
        loop {
            let streams = self.db().v2_stream_page(stream_position, 32)?;
            if streams.is_empty() {
                break;
            }
            for (position, stream) in streams {
                stream_position = position;
                let mut cursor = crate::store::V2Cursor::default();
                let route = V2HistoryRoute::Batch(stream.clone());
                while let Some(chunk) = self.db().v2_chunk(&route, cursor, 1)? {
                    cursor = crate::store::V2Cursor { position: chunk.position, offset: 0 };
                    ensure!(batches < 4096, "fixture scan exceeds 4096 retained batches");
                    let batch = self.batch_bytes(&stream, chunk.hash)?;
                    let opened = batch
                        .authenticate(&state, &log)
                        .map_err(batch_error)?
                        .open_payload(|scope, id| self.batch_key(scope, id).ok().flatten())
                        .map_err(batch_error)?;
                    batches += 1;
                    mutations += opened.mutations.len();
                    let plaintext = serde_json::to_string(&opened.mutations)?;
                    if plaintext.contains("local|") {
                        local_sign_ins += 1;
                    }
                    if ["token", "tokenHash", "tokenIdentifier", "previousTokenIdentifier", "credential", "tokenId"]
                        .iter()
                        .any(|field| {
                            plaintext.contains(&format!("\"{field}\":"))
                                || plaintext.contains(&format!("\"column\":\"{field}\""))
                        })
                    {
                        protected_fields += 1;
                    }
                    for (marker, count) in markers.iter().zip(&mut counts) {
                        if plaintext.contains(marker.as_str()) {
                            *count += 1;
                        }
                    }
                }
            }
        }
        Ok(serde_json::json!({
            "batches": batches, "mutations": mutations, "markerBatches": counts, "localSignInBatches": local_sign_ins,
            "protectedFieldBatches": protected_fields,
        }))
    }
}
