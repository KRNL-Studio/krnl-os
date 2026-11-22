//! Read-only delivery for an authenticated endpoint whose enrollment has ended.
use super::*;
use krnl_identity::SignedEntry;

const CONTROL: V2HistoryRoute = V2HistoryRoute::Control;

impl Transport {
    pub(super) async fn serve_removal(
        self: &Arc<Self>,
        conn: &Connection,
        lease: &Arc<RoundLease>,
        removal: (DeviceId, Hash32),
    ) -> Result<()> {
        let remote = conn.remote_id();
        let (send, recv) = conn.accept_bi().await?;
        let mut channel = Channel::new(send, recv);
        let Packet::Open { request, staged } = channel.read().await? else { bail!("expected v2 page request") };
        only_control(&request)?;

        let mut page = self.blocking(Some(lease), move |t| t.removal_page(remote, removal, staged)).await?;
        let target = &request.targets[0];
        let yield_at = Instant::now() + ROUND * 3 / 4;
        let mut committed = 0;
        while page.more() && channel.can_send_item() && (committed == 0 || Instant::now() < yield_at) {
            let Some(item) = page.next() else { break };
            let chunk = self.blocking(Some(lease), move |t| t.removal_chunk(remote, removal, item)).await?;
            let end = chunk.continuation();
            let item = PageItem::Chunk(chunk);
            item.against(target)?;
            channel.write(Packet::Data { route: 0, item }).await?;
            ensure!(matches!(channel.read().await?, Packet::Ack(n) if n == committed), "invalid removal ACK");

            page.advance(end.offset);
            let cursor = page.cursor;
            self.blocking(Some(lease), move |t| {
                t.require_removal(remote, removal)?;
                t.db.kv_set(&cursor_key(removal), &postcard::to_stdvec(&cursor)?)
            })
            .await?;
            committed += 1;
        }
        channel.write(Packet::End(Continuation { more: page.more(), next_route: 0, committed })).await?;
        channel.send.finish()?;
        ensure!(matches!(channel.read().await?, Packet::Done), "v2 peer did not close the removal page");
        Ok(())
    }

    fn require_removal(&self, remote: EndpointId, removal: (DeviceId, Hash32)) -> Result<()> {
        ensure!(self.host.removed_peer(remote)? == Some(removal), "authenticated removal has changed");
        Ok(())
    }

    fn removal_page(
        &self,
        remote: EndpointId,
        removal: (DeviceId, Hash32),
        staged: Option<Resume>,
    ) -> Result<RemovalPage> {
        self.require_removal(remote, removal)?;
        let (device, hash) = removal;
        let mut chain = causal_order(hash, |hash| self.db.removal_control(hash))?;
        let prior = self.db.v2_peer_cursor(device, &CONTROL)?;
        // Normal history ACKs prove that this peer already stored any full entry through this
        // position. The terminal record is always sent here, even if it was previously staged.
        let acknowledged = prior.position - i64::from(prior.offset != 0);
        if acknowledged > 0 {
            let mut missing = Vec::with_capacity(chain.len());
            for entry in chain {
                if entry == hash || self.control_chunk(entry, 0)?.position > acknowledged {
                    missing.push(entry);
                }
            }
            chain = missing;
        }

        let mut cursor: RemovalCursor = self
            .db
            .kv_get(&cursor_key(removal))?
            .map(|bytes| postcard::from_bytes(&bytes))
            .transpose()?
            .unwrap_or_default();
        ensure!(cursor.index <= chain.len(), "removal cursor exceeds its causal history");
        if cursor.offset != 0 {
            let next = *chain.get(cursor.index).context("partial removal cursor has no entry")?;
            let chunk = self.control_chunk(next, 0)?;
            ensure!(cursor.offset < chunk.total, "removal cursor exceeds its entry size");
            cursor.offset = staged
                .filter(|resume| resume.matches(&Target::History(CONTROL), &chunk))
                .map_or(0, |resume| resume.next.min(cursor.offset));
        }
        Ok(RemovalPage { chain, cursor })
    }

    fn removal_chunk(
        &self,
        remote: EndpointId,
        removal: (DeviceId, Hash32),
        (hash, offset): (Hash32, usize),
    ) -> Result<V2Chunk> {
        self.require_removal(remote, removal)?;
        self.control_chunk(hash, offset)
    }

    fn control_chunk(&self, hash: Hash32, offset: usize) -> Result<V2Chunk> {
        let chunk =
            self.db.v2_chunk_by_hash(&CONTROL, hash, offset, PART_BYTES)?.context("missing signed removal ancestor")?;
        ensure!(chunk.total <= MAX_LOGICAL_ITEM, "oversized signed removal ancestor");
        Ok(chunk)
    }
}

fn only_control(request: &PageRequest) -> Result<()> {
    ensure!(
        request.start_at == 0 && request.targets == [Target::History(CONTROL)],
        "removed endpoints can only read their signed removal"
    );
    Ok(())
}

fn causal_order(root: Hash32, mut entry: impl FnMut(Hash32) -> Result<SignedEntry>) -> Result<Vec<Hash32>> {
    // Iterative postorder keeps parent delivery ahead of the removal, even when the sender
    // retained entries out of order. Each hash occurs once and no siblings are traversed.
    let mut walked = BTreeSet::new();
    let mut order = Vec::new();
    let mut todo = vec![(root, false)];
    while let Some((hash, expanded)) = todo.pop() {
        if expanded {
            order.push(hash);
        } else if walked.insert(hash) {
            let signed = entry(hash)?;
            ensure!(signed.hash() == hash, "causal removal entry has a different hash");
            todo.push((hash, true));
            todo.extend(signed.open()?.parents.into_iter().map(|parent| (parent, false)));
        }
    }
    Ok(order)
}

fn cursor_key((device, removal): (DeviceId, Hash32)) -> String {
    format!("removed-cursor/2/{}/{}", hex::encode(device.0 .0), removal.hex())
}

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
struct RemovalCursor {
    index: usize,
    offset: usize,
}

struct RemovalPage {
    chain: Vec<Hash32>,
    cursor: RemovalCursor,
}

impl RemovalPage {
    fn more(&self) -> bool {
        self.cursor.index < self.chain.len()
    }

    fn next(&self) -> Option<(Hash32, usize)> {
        self.chain.get(self.cursor.index).map(|&hash| (hash, self.cursor.offset))
    }

    fn advance(&mut self, offset: usize) {
        self.cursor.index += usize::from(offset == 0);
        self.cursor.offset = offset;
    }
}
