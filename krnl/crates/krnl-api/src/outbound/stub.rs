//! A local stand-in for GitHub (`krnl-serve --github-stub`, the `github-stub` feature): plain HTTP/1.1 to
//! a loopback address, one request per connection. It is for checking the GitHub dialog in a browser
//! against a stub server, never for a build anyone runs.

use std::io::{Read, Write};
use std::net::TcpStream;

use super::{Failure, Request, Response, ResponseFailure};

pub(super) fn send(base: &str, request: &Request) -> Result<Response, ResponseFailure> {
    let fail = |why: &str| ResponseFailure::Request(Failure::Network(why.into()));
    let url = if let Some(rest) = request.url.strip_prefix("https://api.github.com") {
        format!("{base}/api{rest}")
    } else if let Some(rest) = request.url.strip_prefix("https://github.com") {
        format!("{base}/web{rest}")
    } else {
        return Err(fail("the GitHub stand-in takes only GitHub's addresses"));
    };
    let url = url::Url::parse(&url).map_err(|_| fail("bad address"))?;
    let host = url.host_str().unwrap_or_default();
    let port = url.port().unwrap_or(80);
    let mut tcp = TcpStream::connect((host, port)).map_err(|e| fail(&e.to_string()))?;
    tcp.set_read_timeout(Some(request.timeout)).map_err(|e| fail(&e.to_string()))?;
    let path = &url[url::Position::BeforePath..];
    let body = request.body.clone().unwrap_or_default();
    let mut head = format!("{} {path} HTTP/1.1\r\nhost: {host}:{port}\r\nconnection: close\r\n", request.method);
    for (name, value) in &request.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str(&format!("content-length: {}\r\n\r\n", body.len()));
    tcp.write_all(head.as_bytes()).and_then(|()| tcp.write_all(&body)).map_err(|e| fail(&e.to_string()))?;
    let mut raw = Vec::new();
    tcp.read_to_end(&mut raw).map_err(|_| ResponseFailure::Request(Failure::Timeout))?;
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| fail("no response head"))?;
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .and_then(|line| line.split(' ').nth(1))
        .and_then(|code| code.parse().ok())
        .ok_or_else(|| fail("no status"))?;
    request.check_redirect(status)?;
    let headers = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    let body = raw[split + 4..].to_vec();
    if body.len() > request.limit {
        return Err(ResponseFailure::Body(Failure::TooLarge));
    }
    Ok(Response { status, headers, body })
}
