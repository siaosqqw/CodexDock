const OFFICIAL_WAKEUP_MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const OFFICIAL_WAKEUP_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const OFFICIAL_WAKEUP_TOTAL_TIMEOUT: Duration = Duration::from_secs(15 * 60);

#[derive(Default)]
struct OfficialWakeupSseDecoder {
    pending: Vec<u8>,
    scanned: usize,
    data: String,
    received: usize,
    reply: String,
    completed: Option<Value>,
    last_event: Option<String>,
    event_name: Option<String>,
}

// Extract only diagnostic fields, never the response output or complete SSE payload.
fn official_wakeup_event_failure(event: &Value) -> String {
    let mut fields = Vec::new();
    for (label, pointer) in [
        ("event", "/type"),
        ("status", "/response/status"),
        ("message", "/response/error/message"),
        ("code", "/response/error/code"),
        ("type", "/response/error/type"),
        ("message", "/error/message"),
        ("code", "/error/code"),
        ("type", "/error/type"),
        ("message", "/message"),
        ("code", "/code"),
        ("reason", "/response/incomplete_details/reason"),
        ("reason", "/incomplete_details/reason"),
    ] {
        if let Some(value) = event.pointer(pointer).and_then(Value::as_str) {
            if !value.trim().is_empty() {
                fields.push(format!("{label}={value}"));
            }
        }
    }
    if let Some(message) = event.get("error").and_then(Value::as_str) {
        fields.push(format!("message={message}"));
    }
    format!("OFFICIAL_WAKEUP_STREAM_INCOMPLETE: {}", fields.join("; "))
}

fn official_wakeup_stream_read_error(error: reqwest::Error, stage: &str) -> String {
    // reqwest's outer Display includes the request URL unless explicitly removed.
    let error = error.without_url();
    let mut detail = format!("OFFICIAL_WAKEUP_STREAM_INCOMPLETE: stage={stage}; {error}");
    let mut source = std::error::Error::source(&error);
    for _ in 0..8 {
        let Some(cause) = source else { break };
        detail.push_str(&format!("; caused by: {cause}"));
        source = cause.source();
    }
    detail
        .split_whitespace()
        .map(|part| {
            if part.contains("://") {
                "[url removed]"
            } else {
                part
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

impl OfficialWakeupSseDecoder {
    fn incomplete(&self, reason: &str) -> String {
        format!(
            "OFFICIAL_WAKEUP_STREAM_INCOMPLETE: {reason}; last_event={}; received_bytes={}",
            self.last_event.as_deref().unwrap_or("none"),
            self.received
        )
    }

    fn push(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.received = self.received.saturating_add(bytes.len());
        if self.received > OFFICIAL_WAKEUP_MAX_RESPONSE_BYTES {
            return Err("OFFICIAL_WAKEUP_RESPONSE_TOO_LARGE".into());
        }
        self.pending.extend_from_slice(bytes);
        let mut consumed = 0;
        while let Some(relative_end) = self.pending[self.scanned..]
            .iter()
            .position(|byte| *byte == b'\n')
        {
            let end = self.scanned + relative_end;
            let line = std::str::from_utf8(&self.pending[consumed..=end])
                .map_err(|_| self.incomplete("invalid UTF-8 in SSE line"))?
                .trim_end_matches(['\r', '\n'])
                .to_owned();
            consumed = end + 1;
            self.scanned = consumed;
            if line.is_empty() {
                self.event()?;
            } else if let Some(value) = line.strip_prefix("event:") {
                self.event_name = Some(value.trim().to_owned());
            } else if let Some(value) = line.strip_prefix("data:") {
                if !self.data.is_empty() {
                    self.data.push('\n');
                }
                self.data.push_str(value.strip_prefix(' ').unwrap_or(value));
            }
        }
        // Compact once per chunk, and never rescan the old part of a long line.
        self.pending.drain(..consumed);
        self.scanned = self.pending.len();
        Ok(())
    }

    fn event(&mut self) -> Result<(), String> {
        let data = std::mem::take(&mut self.data);
        let event_name = self.event_name.take();
        if data.is_empty() || data.trim() == "[DONE]" {
            return Ok(());
        }
        let mut event: Value = serde_json::from_str(&data)
            .map_err(|_| self.incomplete("invalid JSON in SSE event"))?;
        if event.get("type").and_then(Value::as_str).is_none() {
            if let (Some(name), Some(object)) = (event_name, event.as_object_mut()) {
                if matches!(
                    name.as_str(),
                    "error" | "response.failed" | "response.incomplete"
                ) {
                    object.insert("type".into(), Value::String(name));
                }
            }
        }
        self.last_event = event.get("type").and_then(Value::as_str).map(str::to_owned);
        match event.get("type").and_then(Value::as_str) {
            Some("response.output_text.delta" | "response.refusal.delta") => {
                if self.completed.is_none() {
                    if let Some(delta) = event.get("delta").and_then(Value::as_str) {
                        self.reply.push_str(delta);
                    }
                }
            }
            Some("response.completed") => {
                let response = event
                    .get("response")
                    .filter(|value| value.is_object())
                    .ok_or_else(|| self.incomplete("response.completed missing response object"))?;
                if response
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s != "completed")
                {
                    return Err(official_wakeup_event_failure(&event));
                }
                self.completed = Some(response.clone());
            }
            Some("response.failed" | "response.incomplete" | "error") => {
                return Err(official_wakeup_event_failure(&event));
            }
            _ => {
                // Preserve errors on bare/unrecognized events without changing the
                // existing completed/delta success rules or accepting response.done.
                if ["/error", "/response/error", "/response/incomplete_details"]
                    .iter()
                    .any(|pointer| event.pointer(pointer).is_some_and(|value| !value.is_null()))
                {
                    return Err(official_wakeup_event_failure(&event));
                }
            }
        }
        Ok(())
    }

    fn finish(mut self) -> Result<String, String> {
        // Accept an unterminated final SSE line, but never infer success from EOF/[DONE].
        if !self.pending.is_empty() {
            self.push(b"\n")?;
        }
        self.event()?;
        let response = self
            .completed
            .take()
            .ok_or_else(|| self.incomplete("stream ended before response.completed"))?;
        let final_text = official_wakeup_final_text(&response);
        if self.reply.is_empty() && final_text.is_empty() {
            return Err(self.incomplete("response.completed contained no output text"));
        }
        let reply = if final_text.is_empty() {
            self.reply
        } else {
            final_text
        };
        Ok(reply)
    }
}

fn official_wakeup_final_text(response: &Value) -> String {
    response
        .get("output")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("message"))
        .flat_map(|item| {
            item.get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
        })
        .filter_map(|part| match part.get("type").and_then(Value::as_str) {
            Some("output_text") => part.get("text").and_then(Value::as_str),
            Some("refusal") => part.get("refusal").and_then(Value::as_str),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

async fn official_wakeup_read_error_body(
    mut response: reqwest::Response,
) -> Result<String, String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = timeout(OFFICIAL_WAKEUP_IDLE_TIMEOUT, response.chunk())
        .await
        .map_err(|_| "OFFICIAL_WAKEUP_TIMEOUT: stage=reading HTTP error body".to_string())?
        .map_err(|error| official_wakeup_stream_read_error(error, "reading HTTP error body"))?
    {
        let remaining = 64 * 1024 - bytes.len();
        bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        if bytes.len() >= 64 * 1024 {
            break;
        }
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

async fn official_wakeup_consume_response(
    mut response: reqwest::Response,
    idle_timeout: Duration,
) -> Result<String, String> {
    let mut decoder = OfficialWakeupSseDecoder::default();
    while let Some(chunk) = timeout(idle_timeout, response.chunk())
        .await
        .map_err(|_| {
            format!(
                "OFFICIAL_WAKEUP_TIMEOUT: stage=waiting for SSE data; received_bytes={}",
                decoder.received
            )
        })?
        .map_err(|error| official_wakeup_stream_read_error(error, "reading SSE data"))?
    {
        for part in chunk.chunks(64 * 1024) {
            decoder.push(part)?;
            tokio::task::yield_now().await;
        }
        if decoder.completed.is_some() {
            break;
        }
    }
    decoder.finish()
}

#[cfg(test)]
mod official_wakeup_stream_tests {
    use super::OfficialWakeupSseDecoder;

    #[test]
    fn official_wakeup_accepts_fragmented_text_only_after_completion() {
        let mut decoder = OfficialWakeupSseDecoder::default();
        decoder
            .push(br#"data: {"type":"response.output_te"#)
            .unwrap();
        decoder
            .push(b"xt.delta\",\"delta\":\"hello\"}\n\n")
            .unwrap();
        decoder
            .push(br#"data: {"type":"response.completed","response":{"status":"completed"}}"#)
            .unwrap();
        assert_eq!(decoder.finish().unwrap(), "hello");
    }

    #[test]
    fn official_wakeup_does_not_accept_partial_or_failed_output() {
        let mut decoder = OfficialWakeupSseDecoder::default();
        decoder
            .push(b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n")
            .unwrap();
        assert!(decoder.finish().is_err());
        let mut decoder = OfficialWakeupSseDecoder::default();
        assert!(decoder
            .push(b"event: response.failed\ndata: {\"error\":\"busy\"}\n\n")
            .is_err());
    }
}
