/// What the stand-in hub does with a call.
enum Answer {
    /// Reads the call and closes the connection without a word.
    Drop,
    Reply(u16, Value),
}

type Answers = dyn Fn(&Value, usize) -> Answer + Send + Sync;

/// A call the stand-in hub was sent: its Authorization header and its JSON body.
#[derive(Clone)]
struct Call {
    auth: String,
    body: Value,
}

/// KRNL OS's `/api/agent`, answering each call with `answer(body, how many calls to the same
/// action came before it)`.
struct FakeHub {
    url: String,
    calls: Arc<Mutex<Vec<Call>>>,
}

impl FakeHub {
    async fn start(answer: impl Fn(&Value, usize) -> Answer + Send + Sync + 'static) -> FakeHub {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let calls: Arc<Mutex<Vec<Call>>> = Arc::default();
        let answer: Arc<Answers> = Arc::new(answer);
        let seen = calls.clone();
        tokio::spawn(async move {
            while let Ok((mut conn, _)) = listener.accept().await {
                let (seen, answer) = (seen.clone(), answer.clone());
                tokio::spawn(async move {
                    let request = read_request(&mut conn);
                    let size = std::mem::size_of_val(&request);
                    assert!(size < 4096, "reading a test hub request takes a {size}-byte future");
                    let Some((head, body)) = request.await else { return };
                    if head.starts_with("GET /api/config HTTP/1.1\r\n") {
                        let _ = conn.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}").await;
                        return;
                    }
                    assert!(head.starts_with("POST /api/agent HTTP/1.1\r\n"), "{head}");
                    let auth = header(&head, "authorization").unwrap_or_default();
                    let body: Value = serde_json::from_slice(&body).unwrap();
                    let n = {
                        let mut seen = seen.lock().unwrap();
                        let n = seen.iter().filter(|c| c.body["action"] == body["action"]).count();
                        seen.push(Call { auth, body: body.clone() });
                        n
                    };
                    let (status, reply) = match answer(&body, n) {
                        Answer::Drop => return,
                        Answer::Reply(status, reply) => (status, reply.to_string()),
                    };
                    let head = format!(
                        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        reply.len()
                    );
                    let _ = conn.write_all(head.as_bytes()).await;
                    let _ = conn.write_all(reply.as_bytes()).await;
                });
            }
        });
        FakeHub { url, calls }
    }

    /// The arguments of each call to `action`, in order.
    fn args(&self, action: &str) -> Vec<Value> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.body["action"] == action)
            .map(|c| c.body["args"].clone())
            .collect()
    }
}

async fn read_request(conn: &mut tokio::net::TcpStream) -> Option<(String, Vec<u8>)> {
    let mut got = Vec::new();
    let mut buf = vec![0u8; 4096];
    let end = loop {
        if let Some(i) = got.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        match conn.read(&mut buf).await {
            Ok(0) | Err(_) => return None,
            Ok(n) => got.extend_from_slice(&buf[..n]),
        }
    };
    let head = String::from_utf8_lossy(&got[..end]).into_owned();
    let len: usize = header(&head, "content-length").and_then(|l| l.parse().ok()).unwrap_or(0);
    while got.len() < end + len {
        match conn.read(&mut buf).await {
            Ok(0) | Err(_) => return None,
            Ok(n) => got.extend_from_slice(&buf[..n]),
        }
    }
    Some((head, got[end..end + len].to_vec()))
}

fn header(head: &str, name: &str) -> Option<String> {
    head.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.trim().eq_ignore_ascii_case(name).then(|| v.trim().to_string())
    })
}

