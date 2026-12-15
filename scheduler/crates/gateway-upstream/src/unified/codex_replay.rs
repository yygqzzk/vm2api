//! A kernel-selected WS prefix can be rejected even for a stateless HTTP request.
//! Retry only a first-event refusal with complete, locally replayable input.
use http::HeaderMap;
use serde_json::Value;
use std::collections::HashSet;

pub(super) const CODE: &str = "unsupported_persisted_item_context";

pub(super) fn rejected_incremental_context(headers: &HeaderMap, body: &[u8]) -> bool {
    let json_header =
        |key: &str| -> Option<Value> { serde_json::from_slice(headers.get(key)?.as_bytes()).ok() };
    let Some(timing) = json_header("x-tap-turn-timing") else {
        return false;
    };
    if timing["transport"] != "websocket"
        || timing["request_mode"] != "incremental"
        || timing["first_event_type"] != "error"
        || timing["outcome"] != "error"
        || timing["sent"] != "1"
        || !timing["first_generated_ms"].is_null()
        || !timing["first_generated_type"].is_null()
        || !timing["first_text_ms"].is_null()
        || headers.get("x-kin-upstream-sent").is_some_and(|v| v != "1")
    {
        return false;
    }
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return false;
    };
    let error = value.get("error").unwrap_or(&value["response"]["error"]);
    if !error["param"].is_null() && error["param"] != "previous_response_id" {
        return false;
    }
    error["code"] == CODE
        || (error["code"] == "upstream_status"
            && json_header("x-kin-upstream-error").is_some_and(|e| {
                e["stage"] == "websocket_first_event"
                    && e["status"] == 400
                    && e["code"] == CODE
                    && (e["param"].is_null() || e["param"] == "previous_response_id")
            }))
}

// Keep aligned with hasSelfContainedInput(..., { fullRetry: true }) in codex-ws-replay.mjs.
pub(super) fn has_full_history(body: &Value) -> bool {
    let Some(input) = body["input"].as_array() else {
        return false;
    };
    if input.len() < 2
        || !body["previous_response_id"].is_null()
        || !body["conversation"].is_null()
        || !body["conversation_id"].is_null()
        || body["background"] == true
        || body["store"] == true
        || body["generate"] == false
    {
        return false;
    }
    let mut calls = HashSet::new();
    let mut has_context = false;
    for item in input {
        let kind = item["type"].as_str().unwrap_or_default();
        if item.is_string()
            || (matches!(kind, "" | "message")
                && item["role"].is_string()
                && !item["content"].is_null())
        {
            has_context |= item.is_string() || item["role"] == "user";
            continue;
        }
        let encrypted = item["encrypted_content"]
            .as_str()
            .is_some_and(|s| !s.is_empty());
        match kind {
            "agent_message" if !item["content"].is_null() => {}
            "additional_tools" if item["tools"].is_array() => {}
            "web_search_call" if item["action"].is_object() => {}
            "reasoning" if encrypted || item["summary"].is_array() => {}
            "compaction" if encrypted => has_context = true,
            _ => {
                let id = if kind == "local_shell_call_output" && item["call_id"].is_null() {
                    item["id"].as_str()
                } else {
                    item["call_id"].as_str()
                };
                let Some(id) = id.filter(|s| !s.is_empty()) else {
                    return false;
                };
                if matches!(
                    kind,
                    "function_call" | "custom_tool_call" | "computer_call" | "local_shell_call"
                ) {
                    calls.insert((kind, id));
                    if kind == "local_shell_call"
                        && let Some(alias) = item["id"].as_str()
                    {
                        calls.insert((kind, alias));
                    }
                } else if !kind
                    .strip_suffix("_output")
                    .is_some_and(|call| calls.contains(&(call, id)))
                {
                    return false;
                }
            }
        }
    }
    has_context
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_explicit_incremental_first_event_errors_are_recoverable() {
        let mut headers = HeaderMap::new();
        let body = json!({"error":{"code":CODE,"param":"previous_response_id"}}).to_string();
        let check = |h: &HeaderMap| rejected_incremental_context(h, body.as_bytes());
        assert!(!check(&headers));
        let timing = json!({"transport":"websocket","request_mode":"incremental","outcome":"error","sent":"1","first_event_type":"error"});
        let set_timing = |h: &mut HeaderMap, t: &Value| {
            h.insert("x-tap-turn-timing", t.to_string().parse().unwrap());
        };
        set_timing(&mut headers, &timing);
        assert!(check(&headers));
        let wrapped = br#"{"error":{"code":"upstream_status"}}"#;
        assert!(!rejected_incremental_context(&headers, wrapped));
        headers.insert(
            "x-kin-upstream-error",
            json!({"stage":"websocket_first_event","status":400,"code":CODE})
                .to_string()
                .parse()
                .unwrap(),
        );
        assert!(rejected_incremental_context(&headers, wrapped));
        headers.remove("x-kin-upstream-error");
        for (k, v) in [
            ("transport", json!("http")),
            ("request_mode", json!("full")),
            ("first_event_type", json!("response.created")),
            ("first_text_ms", json!(0)),
            ("first_generated_type", json!("response.output_item.added")),
            ("sent", json!("unknown")),
        ] {
            let mut bad = timing.clone();
            bad[k] = v;
            set_timing(&mut headers, &bad);
            assert!(!check(&headers), "{k}");
        }
        set_timing(&mut headers, &timing);
        assert!(!rejected_incremental_context(
            &headers,
            br#"{"error":{"message":"unsupported_persisted_item_context"}}"#
        ));
        assert!(!rejected_incremental_context(
            &headers,
            body.replace("previous_response_id", "tools").as_bytes()
        ));
        headers.insert("x-kin-upstream-sent", "unknown".parse().unwrap());
        assert!(!check(&headers));
    }

    #[test]
    fn rejects_stateful_and_incomplete_history() {
        let valid = json!({"input":[
            {"role":"user","content":"hi"},
            {"type":"additional_tools","tools":[]},
            {"type":"agent_message","content":[]},
            {"type":"reasoning","summary":[]},
            {"type":"compaction","encrypted_content":"sealed"},
            {"type":"custom_tool_call","call_id":"c","name":"tool","input":"arg"},
            {"type":"custom_tool_call_output","call_id":"c","output":"done"}
        ]});
        assert!(has_full_history(&valid));
        for (key, value) in [
            ("previous_response_id", json!("resp_prev")),
            ("conversation", json!({"id":"conv"})),
            ("conversation_id", json!("conv")),
            ("store", json!(true)),
            ("background", json!(true)),
            ("generate", json!(false)),
        ] {
            let mut bad = valid.clone();
            bad[key] = value;
            assert!(!has_full_history(&bad), "{key}");
        }
        for item in [
            json!({"type":"item_reference","id":"rs_prev"}),
            json!({"type":"compaction"}),
            json!({"type":"function_call_output","call_id":"c","output":"unmatched"}),
            json!({"type":"custom_tool_call_output","call_id":"other","output":"unmatched"}),
        ] {
            let mut bad = valid.clone();
            bad["input"].as_array_mut().unwrap().push(item);
            assert!(!has_full_history(&bad));
        }
    }
}
