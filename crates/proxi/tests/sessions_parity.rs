//! Replays the Node session goldens against the Rust server (AC1/AC2/AC4).
//!
//! Same flow as `captureSessions` of `app/test/capture-golden.ts` on the same two temp folders:
//! create, poll idle, SSE, message, collect to the idle status, get, list, shutdown, state file.
//! Every output goes through a port of `normaliseSession`, then value and compact serialisation
//! (key order) are compared. One golden per engine: claude, agy, opencode.

mod common;

use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use reqwest::header::CONTENT_TYPE;
use reqwest::{Client, Response, StatusCode};
use serde_json::{Value, json};

use common::cli_golden;
use common::session_golden::{
    Roots, assert_same, case, golden_file, replace_engine_id, replace_pid_counter,
    replace_step_ids, replace_uuids, root_variants, write_data_seed, write_seed,
};
use common::sessions::{
    body_json, data_events, fake_engine_options, fake_script_args, post, read_until,
    require_fake_engine, wait_for,
};
use proxi::server::{ServerOptions, start};

#[test]
fn uuid_scanner_matches_the_js_regex() {
    assert_eq!(
        replace_uuids("l:3f4c7a91-2b0e-4c51-9a8d-1f2e3d4c5b6a"),
        "l:<uuid>"
    );
    assert_eq!(
        replace_uuids("3F4C7A91-2B0E-4C51-9A8D-1F2E3D4C5B6A"),
        "3F4C7A91-2B0E-4C51-9A8D-1F2E3D4C5B6A"
    );
    assert_eq!(
        replace_uuids("3f4c7a91-2b0e-4c51-9a8d-1f2e3d4c5b6g"),
        "3f4c7a91-2b0e-4c51-9a8d-1f2e3d4c5b6g"
    );
    assert_eq!(
        replace_uuids("t:msg_1_1 3f4c7a91-2b0e-4c51-9a8d-1f2e3d4c5b6a!"),
        "t:msg_1_1 <uuid>!"
    );
}

#[test]
fn pid_normaliser_matches_the_js_regex() {
    assert_eq!(replace_pid_counter("msg_123_1", "msg_"), "msg_<pid>_1");
    assert_eq!(replace_pid_counter("msg_x_1", "msg_"), "msg_x_1");
    assert_eq!(
        replace_pid_counter("toolu_fake_42_2", "toolu_fake_"),
        "toolu_fake_<pid>_2"
    );
}

#[test]
fn engine_id_normalisers_match_the_js_regex() {
    assert_eq!(replace_engine_id("conv-123", "conv-"), "conv-<pid>");
    assert_eq!(replace_engine_id("conv-x", "conv-"), "conv-x");
    assert_eq!(replace_engine_id("a:conv-7:b", "conv-"), "a:conv-<pid>:b");
    assert_eq!(replace_step_ids("t:a12_3_1:0"), "t:a<pid>_<run>_1:0");
    assert_eq!(replace_step_ids("t:a12_x"), "t:a12_x");
    assert_eq!(replace_engine_id("ses-9.", "ses-"), "ses-<pid>.");
}

#[tokio::test(flavor = "multi_thread")]
async fn sessions_match_the_node_golden() {
    replay("sessions.json", |options| {
        options.bins.claude = Some(PathBuf::from("node"));
        options.bins.claude_args = fake_script_args("fake-claude.mjs", &[]);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agy_sessions_match_the_node_golden() {
    replay("sessions-agy.json", |options| {
        options.bins.claude = Some(PathBuf::from("node"));
        options.bins.claude_args = fake_script_args("fake-claude.mjs", &[]);
        options.bins.agy = Some(PathBuf::from("node"));
        options.bins.agy_args = fake_script_args("fake-agy.mjs", &[]);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn opencode_sessions_match_the_node_golden() {
    replay("sessions-opencode.json", |options| {
        options.bins.claude = Some(PathBuf::from("node"));
        options.bins.claude_args = fake_script_args("fake-claude.mjs", &[]);
        options.bins.opencode = Some(PathBuf::from("node"));
        options.bins.opencode_args = fake_script_args("fake-opencode.mjs", &[]);
    })
    .await;
}

/// The whole `captureSessions` flow for one golden; `configure` picks the engine bins.
async fn replay(golden: &str, configure: impl FnOnce(&mut ServerOptions)) {
    require_fake_engine();
    let file = golden_file(golden);
    let raw = fs::read_to_string(&file)
        .unwrap_or_else(|error| panic!("read {}: {error}", file.display()));
    let golden: Value = serde_json::from_str(&raw).expect("parse sessions golden");

    let dir = common::temp_dir("sessions-parity");
    let repo = dir.0.join("repo");
    let data = dir.0.join("data");
    fs::create_dir_all(&repo).expect("create repo");
    fs::create_dir_all(&data).expect("create data");
    write_seed(&repo, &golden["seed"]);
    write_data_seed(&data, &golden["dataSeed"]);

    let roots = Roots {
        repo: root_variants(&repo),
        data: root_variants(&data),
    };

    let mut options = fake_engine_options(&repo, &data);
    // Long enough that only the turn's events can appear in the stream, like the Node capture.
    options.keep_alive = Duration::from_secs(120);
    configure(&mut options);
    let server = start(options).await.expect("start Rust server");
    let client = Client::new();

    let create = case(&golden, "create");
    let response = post(
        &client,
        &server,
        create["request"]["path"].as_str().expect("create path"),
        &create["request"]["body"].to_string(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK, "POST /api/sessions");
    let created = body_json(response).await;
    let session_id = created["id"]
        .as_str()
        .unwrap_or_else(|| panic!("no id in {created}"))
        .to_string();
    assert_same(
        "create",
        &created,
        &create["response"]["body"],
        &roots,
        &session_id,
    );

    wait_for(&client, &server, &session_id, "idle").await;

    let mut stream = client
        .get(format!("{}/api/sessions/{session_id}/events", server.url))
        .send()
        .await
        .expect("GET events");
    assert_eq!(stream.status(), StatusCode::OK);
    let mut raw = read_until(&mut stream, Duration::from_secs(10), |buffer| {
        buffer.contains("\n\n")
    })
    .await;
    let snapshot_events = data_events(&raw).len();
    assert_eq!(
        snapshot_events, 1,
        "one snapshot before the message: {raw:?}"
    );

    let message = case(&golden, "message");
    let response = post(
        &client,
        &server,
        &format!("/api/sessions/{session_id}/message"),
        &message["request"]["body"].to_string(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK, "POST message");
    let message_body = body_json(response).await;
    assert_same(
        "message response",
        &message_body,
        &message["response"]["body"],
        &roots,
        &session_id,
    );

    // Poll the stream until the turn's idle status has arrived after the snapshot.
    let live = read_until(&mut stream, Duration::from_secs(30), |buffer| {
        data_events(buffer)
            .iter()
            .any(|event| event["type"] == "status" && event["status"] == "idle")
    })
    .await;
    raw.push_str(&live);
    drop(stream);

    let events = data_events(&raw);
    let expected = message["events"].as_array().expect("golden events");
    assert_eq!(
        events.len(),
        expected.len(),
        "event count: {}",
        serde_json::to_string(&events).expect("serialise events")
    );
    for (index, (event, expected)) in events.into_iter().zip(expected).enumerate() {
        assert_same(
            &format!("message event {index}"),
            &event,
            expected,
            &roots,
            &session_id,
        );
    }

    let got = case(&golden, "get");
    let response = client
        .get(format!(
            "{}{}",
            server.url,
            got["request"]["path"]
                .as_str()
                .expect("get path")
                .replace("<session>", &session_id)
        ))
        .send()
        .await
        .expect("GET session");
    assert_eq!(response.status(), StatusCode::OK, "GET session");
    assert_same(
        "get",
        &body_json(response).await,
        &got["response"]["body"],
        &roots,
        &session_id,
    );

    let list = case(&golden, "list");
    let response = client
        .get(format!(
            "{}{}",
            server.url,
            list["request"]["path"].as_str().expect("list path")
        ))
        .send()
        .await
        .expect("GET sessions");
    assert_eq!(response.status(), StatusCode::OK, "GET sessions");
    assert_same(
        "list",
        &body_json(response).await,
        &list["response"]["body"],
        &roots,
        &session_id,
    );

    server.shutdown().await;

    let file = repo
        .join(".learner")
        .join("sessions")
        .join(&session_id)
        .join("state.json");
    let text = fs::read_to_string(&file)
        .unwrap_or_else(|error| panic!("read {}: {error}", file.display()));
    let state_file: Value = serde_json::from_str(&text)
        .unwrap_or_else(|error| panic!("parse {} ({error}): {text}", file.display()));
    assert_same(
        "stateFile",
        &state_file,
        &golden["stateFile"],
        &roots,
        &session_id,
    );

    // The state file's top-level keys are the contract of AC4: no `pendingStart`/`lastTurn` after
    // a successful turn, `canRetry` last.
    let keys: Vec<&str> = state_file
        .as_object()
        .expect("state file object")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(keys, ["state", "provider", "resume", "canRetry"], "{text}");
}

/// A response body as JSON, or the empty string a notification's 202 carries.
async fn response_body(response: Response) -> Value {
    let text = response.text().await.expect("read body");
    if text.is_empty() {
        Value::String(String::new())
    } else {
        serde_json::from_str(&text).unwrap_or_else(|error| panic!("not JSON ({error}): {text}"))
    }
}

/// One `/mcp/<session>` POST with the server's token; owned arguments so a blocking call can run
/// detached while the test answers its card.
async fn mcp_request(
    client: Client,
    url: String,
    path: String,
    body: String,
    token: String,
) -> Response {
    client
        .post(format!("{url}{path}"))
        .header(CONTENT_TYPE, "application/json")
        .header("x-learner-token", token)
        .body(body)
        .send()
        .await
        .unwrap_or_else(|error| panic!("POST {path}: {error}"))
}

/// Polls `GET /api/sessions/:id` every 50 ms until the blocking tool's card is pending (10 s cap),
/// like the capture's `pendingCard`: the answer needs its live requestId.
async fn pending_card(client: &Client, url: &str, session_id: &str) -> String {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let response = client
            .get(format!("{url}/api/sessions/{session_id}"))
            .send()
            .await
            .expect("GET session");
        let state = body_json(response).await;
        if let Some(id) = state["pendingRequestId"].as_str() {
            return id.to_string();
        }
        assert!(
            std::time::Instant::now() < deadline,
            "no pending card within 10 s: {state}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// AC1/AC2/AC6: the `/mcp` surface replayed from the Node capture (app/test/capture-mcp-golden.ts).
///
/// Every case is the request the capture sent, against the same seeds: statuses, bodies and key order
/// first, then the writing tools' data-folder files and session.
#[tokio::test(flavor = "multi_thread")]
async fn mcp_matches_the_node_golden() {
    require_fake_engine();
    let golden = cli_golden::golden("mcp");
    assert_eq!(golden["route"].as_str(), Some("mcp"), "golden route");

    let dir = common::temp_dir("mcp-parity");
    let repo = dir.0.join("repo");
    let data = dir.0.join("data");
    fs::create_dir_all(&repo).expect("create repo");
    fs::create_dir_all(&data).expect("create data");
    write_seed(&repo, &golden["seed"]);
    write_data_seed(&data, &golden["dataSeed"]);

    let roots = Roots {
        repo: root_variants(&repo),
        data: root_variants(&data),
    };

    let options = fake_engine_options(&repo, &data);
    let server = start(options).await.expect("start Rust server");
    let client = Client::new();

    let response = post(
        &client,
        &server,
        "/api/sessions",
        &golden["createBody"].to_string(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK, "POST /api/sessions");
    let created = body_json(response).await;
    let session_id = created["id"]
        .as_str()
        .unwrap_or_else(|| panic!("no id in {created}"))
        .to_string();
    wait_for(&client, &server, &session_id, "idle").await;

    let token = server.sessions.token();
    let in_scope: Vec<String> = golden["inScope"]
        .as_array()
        .expect("golden inScope")
        .iter()
        .map(|name| name.as_str().expect("tool name").to_string())
        .collect();

    for case in golden["cases"].as_array().expect("cases array") {
        let name = case["name"].as_str().expect("case name");
        let request = &case["request"];
        let path = request["path"]
            .as_str()
            .expect("case path")
            .replace("<session>", &session_id);
        let body = match request.get("rawBody").and_then(Value::as_str) {
            Some(raw) => raw.to_string(),
            None => request["body"].to_string(),
        };
        // The capture snapshots before the call and again a second later, after the board debounce.
        let before = case.get("files").map(|_| cli_golden::snapshot(&data));

        let mut builder = client
            .post(format!("{}{path}", server.url))
            .header(CONTENT_TYPE, "application/json")
            .body(body);
        if request["headers"].get("x-learner-token").is_some() {
            builder = builder.header("x-learner-token", token.as_str());
        }
        let response = builder
            .send()
            .await
            .unwrap_or_else(|error| panic!("{name}: POST {path}: {error}"));
        assert_eq!(
            u64::from(response.status().as_u16()),
            case["response"]["status"].as_u64().expect("golden status"),
            "{name}: status"
        );
        let reply = response_body(response).await;

        if name == "unknown-tool" {
            // Node names the out-of-scope tools too (D11): only `inScope`, in Node's order, may appear.
            assert_eq!(
                reply["result"]["isError"],
                Value::Bool(true),
                "{name}: isError"
            );
            let text = reply["result"]["content"][0]["text"]
                .as_str()
                .unwrap_or_else(|| panic!("{name}: no text content in {reply}"));
            let prefix = case["response"]["body"]["textStartsWith"]
                .as_str()
                .expect("golden prefix");
            assert!(text.starts_with(prefix), "{name}: {text}");
            assert_eq!(
                text,
                format!("{prefix} {}.", in_scope.join(", ")),
                "{name}: available tools"
            );
        } else if name == "tools-list" {
            let tools = &reply["result"]["tools"];
            let expected = &case["response"]["body"]["result"]["tools"];
            assert_eq!(tools, expected, "{name}: tools");
            assert_eq!(
                serde_json::to_string(tools).expect("serialise Rust tools"),
                serde_json::to_string(expected).expect("serialise golden tools"),
                "{name}: key order"
            );
            let names: Vec<&str> = tools
                .as_array()
                .expect("tools array")
                .iter()
                .map(|tool| tool["name"].as_str().expect("tool name"))
                .collect();
            let expected_names: Vec<&str> = in_scope.iter().map(String::as_str).collect();
            assert_eq!(names, expected_names, "{name}: names");
        } else {
            assert_same(name, &reply, &case["response"]["body"], &roots, &session_id);
        }

        let Some(before) = before else { continue };
        tokio::time::sleep(Duration::from_secs(1)).await;
        let after = cli_golden::snapshot(&data);
        let mut files = cli_golden::changes(&before, &after);
        // The progress log is the quiz tests' business; the board's index.html is already excluded.
        files
            .as_object_mut()
            .expect("changes object")
            .remove("courses/demo/progress.jsonl");
        let expected = &case["files"];
        if let Some(detail) = cli_golden::describe_files(expected, &files) {
            panic!("{name}: files differ: {detail}");
        }
        assert_eq!(&files, expected, "{name}: files");

        let response = client
            .get(format!("{}/api/sessions/{session_id}", server.url))
            .send()
            .await
            .unwrap_or_else(|error| panic!("{name}: GET session: {error}"));
        assert_eq!(response.status(), StatusCode::OK, "{name}: GET session");
        let state = body_json(response).await;
        let items: Vec<Value> = state["items"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter(|item| matches!(item["kind"].as_str(), Some("node" | "finish")))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let got = json!({
            "lessonPath": state["lessonPath"].clone(),
            "plan": state["plan"].clone(),
            "pendingRequestId": state["pendingRequestId"].clone(),
            "items": items,
        });
        assert_same(
            &format!("{name} session"),
            &got,
            &case["session"],
            &roots,
            &session_id,
        );
    }

    server.shutdown().await;
}

/// AC1/AC2/AC3/AC5: the whole registry replayed from the Node capture
/// (app/test/capture-mcp-tools-golden.ts): one server and data root, a plan, a teach and a practice
/// session, the blocking cards answered through `/api/sessions/:id/answer`.
///
/// Per case: status and body (key order too), then for a tools/call the data-folder changes after
/// the board debounce and the session slice the tools touch.
#[tokio::test(flavor = "multi_thread")]
async fn mcp_tools_match_the_node_golden() {
    require_fake_engine();
    let golden = cli_golden::golden("mcp-tools");
    assert_eq!(golden["route"].as_str(), Some("mcp-tools"), "golden route");

    let dir = common::temp_dir("mcp-tools-parity");
    let repo = dir.0.join("repo");
    let data = dir.0.join("data");
    fs::create_dir_all(&repo).expect("create repo");
    fs::create_dir_all(&data).expect("create data");
    write_seed(&repo, &golden["seed"]);
    write_data_seed(&data, &golden["dataSeed"]);
    // Rust's `load_template` has no module-dir fallback (Node's third path), so the temp repo gets
    // the engine's template as an installed app has it next to the repo.
    let template = common::repo_root()
        .join("assets")
        .join("lesson-template.html");
    fs::create_dir_all(repo.join("assets")).expect("create the repo assets dir");
    fs::copy(&template, repo.join("assets").join("lesson-template.html"))
        .unwrap_or_else(|error| panic!("copy {}: {error}", template.display()));

    let roots = Roots {
        repo: root_variants(&repo),
        data: root_variants(&data),
    };

    let options = fake_engine_options(&repo, &data);
    let server = start(options).await.expect("start Rust server");
    let client = Client::new();
    let token = server.sessions.token();

    for session in golden["sessions"].as_array().expect("sessions array") {
        let label = session["name"].as_str().expect("session name");
        let response = post(
            &client,
            &server,
            "/api/sessions",
            &session["createBody"].to_string(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK, "{label}: POST /api/sessions");
        let created = body_json(response).await;
        let session_id = created["id"]
            .as_str()
            .unwrap_or_else(|| panic!("{label}: no id in {created}"))
            .to_string();
        wait_for(&client, &server, &session_id, "idle").await;

        for case in session["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().expect("case name");
            let request = &case["request"];
            let path = request["path"]
                .as_str()
                .expect("case path")
                .replace("<session>", &session_id);
            let body = request["body"].to_string();
            // Only a tools/call writes; the list cases leave no files or session slice to check.
            let before = case.get("files").map(|_| cli_golden::snapshot(&data));

            let reply = match case.get("answer") {
                None => {
                    let response = mcp_request(
                        client.clone(),
                        server.url.clone(),
                        path,
                        body,
                        token.clone(),
                    )
                    .await;
                    assert_eq!(
                        u64::from(response.status().as_u16()),
                        case["response"]["status"].as_u64().expect("golden status"),
                        "{name}: status"
                    );
                    response_body(response).await
                }
                Some(answer) => {
                    // The call waits on its card: send it detached, answer, then read the reply.
                    let pending = tokio::spawn(mcp_request(
                        client.clone(),
                        server.url.clone(),
                        path,
                        body,
                        token.clone(),
                    ));
                    let request_id = pending_card(&client, &server.url, &session_id).await;
                    let mut payload = serde_json::Map::new();
                    payload.insert("requestId".to_string(), json!(request_id));
                    for (key, value) in answer.as_object().expect("answer object") {
                        payload.insert(key.clone(), value.clone());
                    }
                    let response = post(
                        &client,
                        &server,
                        &format!("/api/sessions/{session_id}/answer"),
                        &Value::Object(payload).to_string(),
                    )
                    .await;
                    assert_eq!(response.status(), StatusCode::OK, "{name}: POST answer");
                    let response = pending.await.expect("the blocking call never finished");
                    assert_eq!(
                        u64::from(response.status().as_u16()),
                        case["response"]["status"].as_u64().expect("golden status"),
                        "{name}: status"
                    );
                    response_body(response).await
                }
            };

            if name == "tools-list" {
                let tools = &reply["result"]["tools"];
                let expected = &case["response"]["body"]["result"]["tools"];
                assert_eq!(tools, expected, "{name}: tools");
                assert_eq!(
                    serde_json::to_string(tools).expect("serialise Rust tools"),
                    serde_json::to_string(expected).expect("serialise golden tools"),
                    "{name}: key order"
                );
                continue;
            }
            assert_same(name, &reply, &case["response"]["body"], &roots, &session_id);

            let Some(before) = before else { continue };
            // The capture waits the board debounce out (300 ms) before its after-snapshot.
            tokio::time::sleep(Duration::from_secs(1)).await;
            let after = cli_golden::snapshot(&data);
            let mut files = cli_golden::changes(&before, &after);
            files
                .as_object_mut()
                .expect("changes object")
                .remove("courses/demo/progress.jsonl");
            let expected = &case["files"];
            if let Some(detail) = cli_golden::describe_files(expected, &files) {
                panic!("{name}: files differ: {detail}");
            }
            assert_eq!(&files, expected, "{name}: files");

            let response = client
                .get(format!("{}/api/sessions/{session_id}", server.url))
                .send()
                .await
                .unwrap_or_else(|error| panic!("{name}: GET session: {error}"));
            assert_eq!(response.status(), StatusCode::OK, "{name}: GET session");
            let state = body_json(response).await;
            let items: Vec<Value> = state["items"]
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter(|item| {
                            matches!(
                                item["kind"].as_str(),
                                Some("plan" | "curriculum" | "exercise" | "problem" | "notice")
                            )
                        })
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            let got = json!({
                "lessonPath": state["lessonPath"].clone(),
                "plan": state["plan"].clone(),
                "pendingRequestId": state["pendingRequestId"].clone(),
                "exercises": state["exercises"].clone(),
                "items": items,
            });
            assert_same(
                &format!("{name} session"),
                &got,
                &case["session"],
                &roots,
                &session_id,
            );
        }
    }

    server.shutdown().await;
}

/// AC2/AC4/AC5 over HTTP: tutor-graded explain quiz, refusal of quiz/finish while ungraded,
/// `grade_answer` recording to session + `progress.jsonl`, and `short-answer` with revealed options.
#[tokio::test(flavor = "multi_thread")]
async fn tutor_graded_quiz_records_outcome_and_diagnosis() {
    require_fake_engine();
    let golden = cli_golden::golden("mcp-tools");

    let dir = common::temp_dir("tutor-graded-quiz");
    let repo = dir.0.join("repo");
    let data = dir.0.join("data");
    fs::create_dir_all(&repo).expect("create repo");
    fs::create_dir_all(&data).expect("create data");
    write_seed(&repo, &golden["seed"]);
    write_data_seed(&data, &golden["dataSeed"]);
    let template = common::repo_root()
        .join("assets")
        .join("lesson-template.html");
    fs::create_dir_all(repo.join("assets")).expect("create the repo assets dir");
    fs::copy(&template, repo.join("assets").join("lesson-template.html"))
        .unwrap_or_else(|error| panic!("copy {}: {error}", template.display()));

    let server = start(fake_engine_options(&repo, &data))
        .await
        .expect("start Rust server");
    let client = Client::new();
    let token = server.sessions.token();

    let mut create_body = golden["sessions"][1]["createBody"].clone();
    create_body["ankiOptIn"] = json!(false);
    let response = post(&client, &server, "/api/sessions", &create_body.to_string()).await;
    assert_eq!(response.status(), StatusCode::OK, "POST /api/sessions");
    let created = body_json(response).await;
    let session_id = created["id"]
        .as_str()
        .unwrap_or_else(|| panic!("no id in {created}"))
        .to_string();
    wait_for(&client, &server, &session_id, "idle").await;

    let mcp_path = format!("/mcp/{session_id}");
    let rpc = |id: u64, name: &str, arguments: Value| {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": { "name": name, "arguments": arguments },
        })
        .to_string()
    };

    // (a) Explain quiz answered with free text -> awaitingGrade: true.
    let typed_text = "Per la diffusione della luce";
    let pending = tokio::spawn(mcp_request(
        client.clone(),
        server.url.clone(),
        mcp_path.clone(),
        rpc(
            1,
            "quiz",
            json!({
                "kind": "probe",
                "type": "explain",
                "question": "Perché il cielo è blu?",
                "explanation": "Diffusione di Rayleigh.",
            }),
        ),
        token.clone(),
    ));
    let request_id = pending_card(&client, &server.url, &session_id).await;
    let answer_body = json!({
        "requestId": request_id,
        "kind": "quiz",
        "answer": {
            "selected": [],
            "dontKnow": false,
            "confidence": 70,
            "text": typed_text,
        },
    });
    let response = post(
        &client,
        &server,
        &format!("/api/sessions/{session_id}/answer"),
        &answer_body.to_string(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK, "(a) POST answer");
    let reply = response_body(pending.await.expect("(a) pending quiz")).await;
    assert_eq!(reply["result"]["isError"], json!(false), "(a) {reply}");
    let text = reply["result"]["content"][0]["text"]
        .as_str()
        .expect("(a) text");
    assert!(text.contains("\"awaitingGrade\":true"), "(a) {text}");
    assert!(text.contains(typed_text), "(a) {text}");

    // (b) A second quiz is refused while ungraded and leaves no pending card.
    let response = mcp_request(
        client.clone(),
        server.url.clone(),
        mcp_path.clone(),
        rpc(
            2,
            "quiz",
            json!({
                "kind": "probe",
                "question": "Quanto fa 2+2?",
                "options": [{"label": "3"}, {"label": "4"}],
                "correctAnswer": "4",
                "explanation": "Fa 4.",
            }),
        ),
        token.clone(),
    )
    .await;
    let reply = response_body(response).await;
    assert_eq!(reply["result"]["isError"], json!(true), "(b) {reply}");
    let text = reply["result"]["content"][0]["text"]
        .as_str()
        .expect("(b) text");
    assert!(text.contains("grade_answer"), "(b) {text}");
    let state = body_json(
        client
            .get(format!("{}/api/sessions/{session_id}", server.url))
            .send()
            .await
            .expect("(b) GET session"),
    )
    .await;
    assert_eq!(state["pendingRequestId"], Value::Null, "(b) pendingRequestId");

    // (c) finish_lesson is also refused while ungraded.
    let response = mcp_request(
        client.clone(),
        server.url.clone(),
        mcp_path.clone(),
        rpc(
            3,
            "finish_lesson",
            json!({
                "recordTitle": "r",
                "summary": "s",
                "evidence": "e",
                "implications": "i",
            }),
        ),
        token.clone(),
    )
    .await;
    let reply = response_body(response).await;
    assert_eq!(reply["result"]["isError"], json!(true), "(c) {reply}");
    let text = reply["result"]["content"][0]["text"]
        .as_str()
        .expect("(c) text");
    assert!(text.contains("grade_answer"), "(c) {text}");

    // (d) grade_answer settles the item and appends to progress.jsonl.
    let diagnosis = "Hai colto la diffusione ma non la dipendenza dalla lunghezza d'onda.";
    let response = mcp_request(
        client.clone(),
        server.url.clone(),
        mcp_path.clone(),
        rpc(
            4,
            "grade_answer",
            json!({
                "outcome": "partial",
                "diagnosis": diagnosis,
            }),
        ),
        token.clone(),
    )
    .await;
    let reply = response_body(response).await;
    assert_eq!(reply["result"]["isError"], json!(false), "(d) {reply}");

    let state = body_json(
        client
            .get(format!("{}/api/sessions/{session_id}", server.url))
            .send()
            .await
            .expect("(d) GET session"),
    )
    .await;
    let explain_item = state["items"]
        .as_array()
        .expect("items array")
        .iter()
        .find(|item| {
            item["kind"] == "quiz" && item["input"]["type"].as_str() == Some("explain")
        })
        .unwrap_or_else(|| panic!("no explain quiz item in {state}"));
    assert_eq!(explain_item["result"]["outcome"], json!("partial"));
    assert_eq!(explain_item["result"]["correct"], json!(false));
    assert_eq!(explain_item["result"]["diagnosis"], json!(diagnosis));
    assert_eq!(explain_item["result"]["text"], json!(typed_text));

    let ledger_path = data.join("courses").join("demo").join("progress.jsonl");
    let ledger_raw = fs::read_to_string(&ledger_path)
        .unwrap_or_else(|error| panic!("read {}: {error}", ledger_path.display()));
    let last_line = ledger_raw
        .lines()
        .rfind(|line| !line.trim().is_empty())
        .expect("non-empty progress.jsonl line");
    let entry: Value = serde_json::from_str(last_line).expect("parse progress.jsonl line");
    assert_eq!(entry["outcome"], json!("partial"));
    assert_eq!(entry["diagnosis"], json!(diagnosis));
    assert_eq!(entry["type"], json!("explain"));
    assert_eq!(entry["correct"], json!(false));

    // (e) short-answer with revealedOptions is graded partial by the app; no grade_answer needed.
    let pending = tokio::spawn(mcp_request(
        client.clone(),
        server.url.clone(),
        mcp_path.clone(),
        rpc(
            5,
            "quiz",
            json!({
                "kind": "probe",
                "type": "short-answer",
                "question": "Quanto fa 2+2?",
                "options": [{"label": "3"}, {"label": "4"}],
                "correctAnswer": "4",
                "explanation": "Fa 4.",
            }),
        ),
        token.clone(),
    ));
    let request_id = pending_card(&client, &server.url, &session_id).await;
    let answer_body = json!({
        "requestId": request_id,
        "kind": "quiz",
        "answer": {
            "selected": ["4"],
            "dontKnow": false,
            "revealedOptions": true,
        },
    });
    let response = post(
        &client,
        &server,
        &format!("/api/sessions/{session_id}/answer"),
        &answer_body.to_string(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK, "(e) POST answer");
    let reply = response_body(pending.await.expect("(e) pending quiz")).await;
    assert_eq!(reply["result"]["isError"], json!(false), "(e) {reply}");
    let text = reply["result"]["content"][0]["text"]
        .as_str()
        .expect("(e) text");
    assert!(text.contains("\"outcome\":\"partial\""), "(e) {text}");

    let ledger_raw = fs::read_to_string(&ledger_path).expect("read progress.jsonl after (e)");
    let last_line = ledger_raw
        .lines()
        .rfind(|line| !line.trim().is_empty())
        .expect("non-empty progress.jsonl line after (e)");
    let entry: Value = serde_json::from_str(last_line).expect("parse progress.jsonl line (e)");
    assert_eq!(entry["outcome"], json!("partial"));

    let response = mcp_request(
        client.clone(),
        server.url.clone(),
        mcp_path,
        rpc(
            6,
            "grade_answer",
            json!({
                "outcome": "correct",
                "diagnosis": "Non dovrebbe servire.",
            }),
        ),
        token,
    )
    .await;
    let reply = response_body(response).await;
    assert_eq!(reply["result"]["isError"], json!(true), "(e) grade_answer {reply}");

    server.shutdown().await;
}
