//! The `quiz` tool and its grading (port of app/server/tools/quiz.ts).

use serde_json::{Map, Value, json};

use crate::concepts;
use crate::js;
use crate::lesson::artifact;
use crate::sessions::{invalid_type, issue};
use crate::tools::util;
use crate::tools::{Cancelled, ToolDef, ToolFuture, ToolHost, ToolOutcome};

/// Node's `quizTool`.
pub const TOOL: ToolDef = ToolDef {
    name: "quiz",
    description: "Ask the learner one question as a card; blocks until answered. type mcq (default): clickable options graded by the app; returns the graded result with his confidence and optional note. type ordering (steps) or classification (categories, cases): graded by the app with partial credit. type short-answer, explain, find-error or fill-in (text with ___ blanks, blanks): he types or dictates the answer, which comes back for you to grade with grade_answer. Use for probes, predictions and checks.",
    schema,
    validate,
    run,
    writes: false,
};

fn schema() -> Value {
    serde_json::from_str(include_str!("schemas/quiz.json")).expect("the quiz schema parses")
}

const TOO_SMALL_ONE: &str = "Too small: expected string to have >=1 characters";
const MISSING_STRING: &str = "Invalid input: expected string, received undefined";
const BAD_KIND: &str = "Invalid option: expected one of \"probe\"|\"predict\"|\"check\"";
const BAD_TYPE: &str = "Invalid option: expected one of \"mcq\"|\"short-answer\"|\"explain\"|\"find-error\"|\"ordering\"|\"fill-in\"|\"classification\"";

/// Node's `quizSchema`, hand-rolled: the cleaned data or one `"<path>: <message>"` per issue.
fn validate(input: &Value) -> Result<Value, Vec<String>> {
    let Some(object) = input.as_object() else {
        return Err(vec![issue("(input)", &invalid_type("object", Some(input)))]);
    };
    let mut issues = Vec::new();
    let mut data = Map::new();

    match object.get("kind") {
        Some(Value::String(kind)) if matches!(kind.as_str(), "probe" | "predict" | "check") => {
            data.insert("kind".to_string(), Value::String(kind.clone()));
        }
        _ => issues.push(issue("kind", BAD_KIND)),
    }

    match object.get("type") {
        None => {}
        Some(Value::String(quiz_type))
            if matches!(
                quiz_type.as_str(),
                "mcq"
                    | "short-answer"
                    | "explain"
                    | "find-error"
                    | "ordering"
                    | "fill-in"
                    | "classification"
            ) =>
        {
            data.insert("type".to_string(), Value::String(quiz_type.clone()));
        }
        Some(_) => issues.push(issue("type", BAD_TYPE)),
    }
    let mcq = !matches!(
        object.get("type").and_then(Value::as_str),
        Some(
            "short-answer"
                | "explain"
                | "find-error"
                | "ordering"
                | "fill-in"
                | "classification"
        )
    );

    if let Some(node_id) = object.get("nodeId") {
        match node_id {
            Value::String(value) if is_plan_node(value) => {
                data.insert("nodeId".to_string(), node_id.clone());
            }
            Value::String(_) => issues.push(issue(
                "nodeId",
                "Invalid string: must match pattern /^N\\d+$/",
            )),
            other => issues.push(issue("nodeId", &invalid_type("string", Some(other)))),
        }
    }

    match object.get("question") {
        Some(Value::String(question)) if question.is_empty() => {
            issues.push(issue("question", TOO_SMALL_ONE));
        }
        Some(Value::String(question)) => {
            data.insert("question".to_string(), Value::String(question.clone()));
        }
        Some(other) => issues.push(issue("question", &invalid_type("string", Some(other)))),
        None => issues.push(issue("question", MISSING_STRING)),
    }

    if let Some(options) = object.get("options") {
        match options.as_array() {
            None => issues.push(issue("options", &invalid_type("array", Some(options)))),
            Some(items) if items.len() > 6 => {
                issues.push(issue("options", "Too big: expected array to have <=6 items"));
            }
            Some(items) => {
                let mut clean = Vec::with_capacity(items.len());
                for (index, item) in items.iter().enumerate() {
                    let path = format!("options.{index}");
                    match item.as_object() {
                        None => issues.push(issue(&path, &invalid_type("object", Some(item)))),
                        Some(option) => clean.push(read_option(option, &path, &mut issues)),
                    }
                }
                // zod checks the items, then the minimum.
                if items.len() < 2 {
                    issues.push(issue("options", "Too small: expected array to have >=2 items"));
                }
                data.insert("options".to_string(), Value::Array(clean));
            }
        }
    } else if mcq {
        issues.push(issue("options", &invalid_type("array", None)));
    }

    if let Some(multi_select) = object.get("multiSelect") {
        match multi_select {
            Value::Bool(_) => {
                data.insert("multiSelect".to_string(), multi_select.clone());
            }
            other => issues.push(issue("multiSelect", &invalid_type("boolean", Some(other)))),
        }
    }

    match object.get("explanation") {
        Some(Value::String(explanation)) if explanation.is_empty() => {
            issues.push(issue("explanation", TOO_SMALL_ONE));
        }
        Some(Value::String(explanation)) => {
            data.insert("explanation".to_string(), Value::String(explanation.clone()));
        }
        Some(other) => issues.push(issue("explanation", &invalid_type("string", Some(other)))),
        None => issues.push(issue("explanation", MISSING_STRING)),
    }

    match object.get("correctAnswer") {
        None if !mcq => {}
        Some(Value::String(_)) => {
            data.insert("correctAnswer".to_string(), object["correctAnswer"].clone());
        }
        Some(Value::Array(items)) if items.iter().all(Value::is_string) => {
            data.insert("correctAnswer".to_string(), object["correctAnswer"].clone());
        }
        // zod's union reports one "Invalid input" for every failed branch together.
        _ => issues.push(issue("correctAnswer", "Invalid input")),
    }

    if let Some(misconceptions) = object.get("misconceptions") {
        match misconceptions.as_array() {
            None => issues.push(issue(
                "misconceptions",
                &invalid_type("array", Some(misconceptions)),
            )),
            Some(items) => {
                let mut clean = Vec::with_capacity(items.len());
                for (index, item) in items.iter().enumerate() {
                    let path = format!("misconceptions.{index}");
                    match item.as_object() {
                        None => issues.push(issue(&path, &invalid_type("object", Some(item)))),
                        Some(misconception) => {
                            clean.push(read_misconception(misconception, &path, &mut issues))
                        }
                    }
                }
                data.insert("misconceptions".to_string(), Value::Array(clean));
            }
        }
    }

    if let Some(also_tests) = object.get("alsoTests") {
        match also_tests.as_array() {
            None => issues.push(issue(
                "alsoTests",
                &invalid_type("array", Some(also_tests)),
            )),
            Some(items) => {
                let mut clean = Vec::with_capacity(items.len());
                for (index, item) in items.iter().enumerate() {
                    match item {
                        Value::String(_) => clean.push(item.clone()),
                        other => issues.push(issue(
                            &format!("alsoTests.{index}"),
                            &invalid_type("string", Some(other)),
                        )),
                    }
                }
                data.insert("alsoTests".to_string(), Value::Array(clean));
            }
        }
    }

    read_strings(object, "steps", 2, 8, &mut issues, &mut data);

    match object.get("text") {
        None => {}
        Some(Value::String(text)) if text.is_empty() => {
            issues.push(issue("text", TOO_SMALL_ONE));
        }
        Some(Value::String(text)) => {
            data.insert("text".to_string(), Value::String(text.clone()));
        }
        Some(other) => issues.push(issue("text", &invalid_type("string", Some(other)))),
    }

    read_strings(object, "blanks", 1, 8, &mut issues, &mut data);
    read_strings(object, "categories", 2, 4, &mut issues, &mut data);

    if let Some(cases) = object.get("cases") {
        match cases.as_array() {
            None => issues.push(issue("cases", &invalid_type("array", Some(cases)))),
            Some(items) if items.len() > 8 => {
                issues.push(issue("cases", "Too big: expected array to have <=8 items"));
            }
            Some(items) => {
                let mut clean = Vec::with_capacity(items.len());
                for (index, item) in items.iter().enumerate() {
                    let path = format!("cases.{index}");
                    match item.as_object() {
                        None => issues.push(issue(&path, &invalid_type("object", Some(item)))),
                        Some(case) => clean.push(read_case(case, &path, &mut issues)),
                    }
                }
                if items.len() < 2 {
                    issues.push(issue("cases", "Too small: expected array to have >=2 items"));
                }
                data.insert("cases".to_string(), Value::Array(clean));
            }
        }
    }

    if issues.is_empty() {
        Ok(Value::Object(data))
    } else {
        Err(issues)
    }
}

fn read_option(option: &Map<String, Value>, path: &str, issues: &mut Vec<String>) -> Value {
    let mut clean = Map::new();
    match option.get("label") {
        Some(Value::String(label)) if label.is_empty() => {
            issues.push(issue(&format!("{path}.label"), TOO_SMALL_ONE));
        }
        Some(Value::String(label)) => {
            clean.insert("label".to_string(), Value::String(label.clone()));
        }
        Some(other) => issues.push(issue(
            &format!("{path}.label"),
            &invalid_type("string", Some(other)),
        )),
        None => issues.push(issue(&format!("{path}.label"), MISSING_STRING)),
    }
    match option.get("value") {
        None => {}
        Some(Value::String(value)) if value.is_empty() => {
            issues.push(issue(&format!("{path}.value"), TOO_SMALL_ONE));
        }
        Some(Value::String(value)) => {
            clean.insert("value".to_string(), Value::String(value.clone()));
        }
        Some(other) => issues.push(issue(
            &format!("{path}.value"),
            &invalid_type("string", Some(other)),
        )),
    }
    Value::Object(clean)
}

fn read_misconception(
    item: &Map<String, Value>,
    path: &str,
    issues: &mut Vec<String>,
) -> Value {
    let mut clean = Map::new();
    for key in ["value", "misconception"] {
        match item.get(key) {
            Some(Value::String(_)) => {
                clean.insert(key.to_string(), item[key].clone());
            }
            Some(other) => issues.push(issue(
                &format!("{path}.{key}"),
                &invalid_type("string", Some(other)),
            )),
            None => issues.push(issue(&format!("{path}.{key}"), MISSING_STRING)),
        }
    }
    Value::Object(clean)
}

fn read_strings(
    object: &Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
    issues: &mut Vec<String>,
    data: &mut Map<String, Value>,
) {
    let Some(value) = object.get(key) else {
        return;
    };
    let Some(items) = value.as_array() else {
        issues.push(issue(key, &invalid_type("array", Some(value))));
        return;
    };
    if items.len() > max {
        issues.push(issue(
            key,
            &format!("Too big: expected array to have <={max} items"),
        ));
        return;
    }
    let mut clean = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let path = format!("{key}.{index}");
        match item {
            Value::String(text) if text.is_empty() => {
                issues.push(issue(&path, TOO_SMALL_ONE));
            }
            Value::String(_) => clean.push(item.clone()),
            other => issues.push(issue(&path, &invalid_type("string", Some(other)))),
        }
    }
    if items.len() < min {
        issues.push(issue(
            key,
            &format!("Too small: expected array to have >={min} items"),
        ));
    }
    data.insert(key.to_string(), Value::Array(clean));
}

fn read_case(item: &Map<String, Value>, path: &str, issues: &mut Vec<String>) -> Value {
    let mut clean = Map::new();
    for key in ["text", "category"] {
        match item.get(key) {
            Some(Value::String(value)) if value.is_empty() => {
                issues.push(issue(&format!("{path}.{key}"), TOO_SMALL_ONE));
            }
            Some(Value::String(value)) => {
                clean.insert(key.to_string(), Value::String(value.clone()));
            }
            Some(other) => issues.push(issue(
                &format!("{path}.{key}"),
                &invalid_type("string", Some(other)),
            )),
            None => issues.push(issue(&format!("{path}.{key}"), MISSING_STRING)),
        }
    }
    Value::Object(clean)
}

/// `^N\d+$`, JS `\d` being ASCII digits.
fn is_plan_node(text: &str) -> bool {
    match text.strip_prefix('N') {
        Some(digits) => !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()),
        None => false,
    }
}

/// Node's `validate`: the semantic checks the schema cannot express, in the same order.
fn validate_quiz(input: &Value, dag: Option<&str>) -> Vec<String> {
    let mut errs = Vec::new();
    let options = option_list(input);
    let values: Vec<String> = options.iter().map(util::option_value).collect();
    if util::unique_count(&values) != values.len() {
        errs.push("option values must be unique".to_string());
    }
    let correct = as_strings(input.get("correctAnswer"));
    for value in &correct {
        if !values.contains(value) {
            errs.push(format!("correctAnswer \"{value}\" is not an option value"));
        }
    }
    if util::unique_count(&correct) > 1 && !js::truthy(input.get("multiSelect")) {
        errs.push("more than one correct answer requires multiSelect: true".to_string());
    }
    for misconception in input
        .get("misconceptions")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
    {
        let value = js::js_string(misconception.get("value"));
        if !values.contains(&value) {
            errs.push(format!(
                "misconception value \"{value}\" is not an option value"
            ));
        }
    }
    let kind = js::js_string(input.get("kind"));
    let node_id = input.get("nodeId").and_then(Value::as_str);
    if matches!(kind.as_str(), "predict" | "check") && node_id.is_none() {
        errs.push(format!("kind \"{kind}\" requires nodeId"));
    }
    if let (Some(node_id), Some(dag)) = (node_id, dag) {
        let ids = artifact::parse_dag_ids(dag);
        if !ids.iter().any(|id| id == node_id) {
            errs.push(format!(
                "nodeId {node_id} is not in the approved plan ({})",
                ids.join(", ")
            ));
        }
    }
    let quiz_type = util::quiz_type(input);
    if matches!(
        quiz_type,
        "explain" | "find-error" | "ordering" | "fill-in" | "classification"
    ) && ["options", "correctAnswer", "multiSelect", "misconceptions"]
        .iter()
        .any(|key| input.get(*key).is_some())
    {
        errs.push(format!(
            "type \"{quiz_type}\" takes no options, correctAnswer, multiSelect or misconceptions"
        ));
    }
    if quiz_type == "short-answer" && input.get("options").is_some() != input.get("correctAnswer").is_some() {
        errs.push(
            "type \"short-answer\" needs both options and correctAnswer, or neither".to_string(),
        );
    }
    let allowed: &[&str] = match quiz_type {
        "ordering" => &["steps"],
        "fill-in" => &["text", "blanks"],
        "classification" => &["categories", "cases"],
        _ => &[],
    };
    let extra: Vec<&str> = ["steps", "text", "blanks", "categories", "cases"]
        .into_iter()
        .filter(|key| !allowed.contains(key) && input.get(*key).is_some())
        .collect();
    if !extra.is_empty() {
        errs.push(format!(
            "type \"{quiz_type}\" takes no {}",
            extra.join(", ")
        ));
    }
    if quiz_type == "ordering" {
        match input.get("steps").and_then(Value::as_array) {
            None => errs.push("type \"ordering\" needs steps".to_string()),
            Some(steps) => {
                let texts: Vec<String> = steps.iter().map(|v| js::js_string(Some(v))).collect();
                if util::unique_count(&texts) != texts.len() {
                    errs.push("steps must be unique".to_string());
                }
            }
        }
    }
    if quiz_type == "fill-in" {
        match (
            input.get("text").and_then(Value::as_str),
            input.get("blanks").and_then(Value::as_array),
        ) {
            (Some(text), Some(blanks)) => {
                let k = count_blanks(text);
                if k != blanks.len() {
                    errs.push(format!(
                        "text has {k} blanks (___) but blanks has {} answers",
                        blanks.len()
                    ));
                }
            }
            _ => errs.push("type \"fill-in\" needs text and blanks".to_string()),
        }
    }
    if quiz_type == "classification" {
        match (
            input.get("categories").and_then(Value::as_array),
            input.get("cases").and_then(Value::as_array),
        ) {
            (Some(categories), Some(cases)) => {
                let cats: Vec<String> = categories
                    .iter()
                    .map(|v| js::js_string(Some(v)))
                    .collect();
                if util::unique_count(&cats) != cats.len() {
                    errs.push("categories must be unique".to_string());
                }
                for case in cases {
                    let text = js::js_string(case.get("text"));
                    let category = js::js_string(case.get("category"));
                    if !cats.contains(&category) {
                        errs.push(format!(
                            "case \"{text}\" has category \"{category}\", not one of the categories"
                        ));
                    }
                }
            }
            _ => errs.push("type \"classification\" needs categories and cases".to_string()),
        }
    }
    errs
}

fn count_blanks(text: &str) -> usize {
    let mut count = 0;
    let mut run = 0;
    for byte in text.bytes() {
        if byte == b'_' {
            run += 1;
        } else {
            if run >= 3 {
                count += 1;
            }
            run = 0;
        }
    }
    if run >= 3 {
        count += 1;
    }
    count
}

fn list_len(input: &Value, key: &str) -> usize {
    input.get(key).and_then(Value::as_array).map_or(0, Vec::len)
}

fn unsolved_shuffle(n: usize) -> Vec<usize> {
    loop {
        let order = shuffled(n);
        if n < 2 || order.iter().enumerate().any(|(i, &v)| v != i) {
            return order;
        }
    }
}

/// Fisher-Yates: `displayOrder` for the card, a permutation of `0..n`.
pub fn shuffled(n: usize) -> Vec<usize> {
    let mut order: Vec<usize> = (0..n).collect();
    for i in (1..n).rev() {
        let j = draw(i + 1);
        order.swap(i, j);
    }
    order
}

/// `Math.floor(Math.random() * bound)`.
fn draw(bound: usize) -> usize {
    let mut bytes = [0u8; 4];
    getrandom::fill(&mut bytes).expect("system randomness");
    (u32::from_le_bytes(bytes) as usize) % bound
}

fn run(input: Value, host: &dyn ToolHost) -> ToolFuture<'_> {
    Box::pin(quiz(input, host))
}

async fn quiz(mut input: Value, host: &dyn ToolHost) -> ToolOutcome {
    if host.ungraded_quiz().is_some() {
        return util::fail(util::UNGRADED);
    }
    let plan = host.plan();
    let dag = if plan.is_null() {
        None
    } else {
        plan.get("dag").and_then(Value::as_str).map(str::to_string)
    };
    let errs = validate_quiz(&input, dag.as_deref());
    if !errs.is_empty() {
        return util::fail(format!("Invalid quiz: {}. Fix and call again.", errs.join("; ")));
    }

    let also_ids = as_strings(input.get("alsoTests"));
    let also = if also_ids.is_empty() {
        Vec::new()
    } else {
        let own = util::lesson_key_prefix(host);
        let data_root = host.data_root().to_path_buf();
        match tokio::task::spawn_blocking(move || {
            let cat = concepts::load_catalog(&data_root);
            concepts::resolve_earlier_concepts(&cat, &also_ids, own.as_deref())
        })
        .await
        {
            Ok(Ok(keys)) => keys,
            Ok(Err(message)) => {
                return util::fail(format!("Invalid quiz: {message}. Fix and call again."));
            }
            Err(error) => return util::fail(error.to_string()),
        }
    };
    if !also.is_empty()
        && let Some(object) = input.as_object_mut()
    {
        object.insert(
            "alsoTests".to_string(),
            Value::Array(also.into_iter().map(Value::String).collect()),
        );
    }

    let options = option_list(&input);
    let display = match util::quiz_type(&input) {
        "ordering" => unsolved_shuffle(list_len(&input, "steps")),
        "classification" => shuffled(list_len(&input, "cases")),
        _ => shuffled(options.len()),
    };
    let display_order = Value::Array(display.into_iter().map(|i| json!(i)).collect());
    let answer = match host.request(json!({
        "kind": "quiz",
        "input": input.clone(),
        "displayOrder": display_order,
    })) {
        Ok(receiver) => match receiver.await {
            Ok(Ok(answer)) => answer,
            _ => return util::fail(util::CANCELLED),
        },
        Err(Cancelled) => return util::fail(util::CANCELLED),
    };

    let result = util::settle_answer(&input, &answer);
    if util::awaiting_grade(&input, &result) {
        let mut out = Map::new();
        out.insert(
            "type".to_string(),
            Value::String(util::quiz_type(&input).to_string()),
        );
        if util::quiz_type(&input) == "fill-in" {
            out.insert(
                "blanks".to_string(),
                result.get("blanks").cloned().unwrap_or_else(|| json!([])),
            );
        } else {
            out.insert(
                "text".to_string(),
                result
                    .get("text")
                    .cloned()
                    .unwrap_or_else(|| Value::String(String::new())),
            );
        }
        if let Some(confidence) = result.get("confidence") {
            out.insert("confidence".to_string(), confidence.clone());
        }
        if js::truthy(result.get("note")) {
            out.insert("note".to_string(), result["note"].clone());
        }
        if js::truthy(answer.get("thinkingWhileReading")) {
            out.insert(
                "thinkingWhileReading".to_string(),
                answer["thinkingWhileReading"].clone(),
            );
        }
        out.insert("awaitingGrade".to_string(), Value::Bool(true));
        out.insert(
            "next".to_string(),
            Value::String(
                "Grade it now: call grade_answer with outcome (correct | partial | wrong) and a one-paragraph Italian diagnosis."
                    .to_string(),
            ),
        );
        return util::json(&Value::Object(out));
    }

    if let Err(message) = util::log_quiz_progress(&input, &result, host) {
        return util::fail(message);
    }
    util::recompute_plan(host);

    let mut out = Map::new();
    if util::is_structured_quiz(&input) {
        let quiz_type = util::quiz_type(&input);
        out.insert("type".to_string(), Value::String(quiz_type.to_string()));
        out.insert("outcome".to_string(), result["outcome"].clone());
        out.insert("correct".to_string(), result["correct"].clone());
        if let Some(dont_know) = result.get("dontKnow") {
            out.insert("dontKnow".to_string(), dont_know.clone());
        }
        let (right, total) = util::structured_score(&input, &result);
        out.insert("right".to_string(), json!(right));
        out.insert("total".to_string(), json!(total));
        if quiz_type == "ordering" {
            if let Some(order) = result.get("order").and_then(Value::as_array) {
                let steps = input.get("steps").and_then(Value::as_array);
                let labels: Vec<Value> = order
                    .iter()
                    .filter_map(|v| {
                        v.as_u64()
                            .and_then(|i| steps.and_then(|s| s.get(i as usize)))
                            .cloned()
                    })
                    .collect();
                out.insert("order".to_string(), Value::Array(labels));
            }
        } else if let Some(assignments) = result.get("assignments").and_then(Value::as_array) {
            let cases = input
                .get("cases")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let items: Vec<Value> = cases
                .iter()
                .enumerate()
                .map(|(i, case)| {
                    json!({
                        "case": js::js_string(case.get("text")),
                        "chosen": assignments.get(i).cloned().unwrap_or(Value::Null),
                    })
                })
                .collect();
            out.insert("assignments".to_string(), Value::Array(items));
        }
        if let Some(confidence) = result.get("confidence") {
            out.insert("confidence".to_string(), confidence.clone());
        }
        if js::truthy(result.get("note")) {
            out.insert("note".to_string(), result["note"].clone());
        }
        if js::truthy(answer.get("thinkingWhileReading")) {
            out.insert(
                "thinkingWhileReading".to_string(),
                answer["thinkingWhileReading"].clone(),
            );
        }
        if result.get("outcome").and_then(Value::as_str) != Some("correct") {
            let solution = if quiz_type == "ordering" {
                input.get("steps").cloned().unwrap_or_else(|| json!([]))
            } else {
                let cases = input
                    .get("cases")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                Value::Array(
                    cases
                        .iter()
                        .map(|case| {
                            json!({
                                "case": js::js_string(case.get("text")),
                                "category": js::js_string(case.get("category")),
                            })
                        })
                        .collect(),
                )
            };
            out.insert("solution".to_string(), solution);
        }
    } else if util::is_free_quiz(&input) {
        out.insert(
            "type".to_string(),
            Value::String(util::quiz_type(&input).to_string()),
        );
        out.insert("outcome".to_string(), result["outcome"].clone());
        out.insert("correct".to_string(), result["correct"].clone());
        if let Some(dont_know) = result.get("dontKnow") {
            out.insert("dontKnow".to_string(), dont_know.clone());
        }
        if js::truthy(result.get("revealedOptions")) {
            out.insert(
                "revealedOptions".to_string(),
                result["revealedOptions"].clone(),
            );
            out.insert(
                "selected".to_string(),
                Value::Array(labels(&options, result.get("selected"))),
            );
        }
        if let Some(confidence) = result.get("confidence") {
            out.insert("confidence".to_string(), confidence.clone());
        }
        if js::truthy(result.get("note")) {
            out.insert("note".to_string(), result["note"].clone());
        }
        if js::truthy(answer.get("thinkingWhileReading")) {
            out.insert(
                "thinkingWhileReading".to_string(),
                answer["thinkingWhileReading"].clone(),
            );
        }
        if result.get("outcome").and_then(Value::as_str) != Some("correct") && !options.is_empty() {
            let correct = as_strings(input.get("correctAnswer"))
                .iter()
                .map(|value| util::label_of(&options, &Value::String(value.clone())))
                .collect();
            out.insert("correctAnswer".to_string(), Value::Array(correct));
        }
    } else {
        out.insert("correct".to_string(), result["correct"].clone());
        if let Some(dont_know) = result.get("dontKnow") {
            out.insert("dontKnow".to_string(), dont_know.clone());
        }
        out.insert(
            "selected".to_string(),
            Value::Array(labels(&options, result.get("selected"))),
        );
        if let Some(confidence) = result.get("confidence") {
            out.insert("confidence".to_string(), confidence.clone());
        }
        if js::truthy(result.get("note")) {
            out.insert("note".to_string(), result["note"].clone());
        }
        if js::truthy(answer.get("thinkingWhileReading")) {
            out.insert(
                "thinkingWhileReading".to_string(),
                answer["thinkingWhileReading"].clone(),
            );
        }
        if result.get("correct") != Some(&Value::Bool(true)) {
            let correct = as_strings(input.get("correctAnswer"))
                .iter()
                .map(|value| util::label_of(&options, &Value::String(value.clone())))
                .collect();
            out.insert("correctAnswer".to_string(), Value::Array(correct));
        }
    }
    util::json(&Value::Object(out))
}

fn option_list(input: &Value) -> Vec<Value> {
    input
        .get("options")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// The labels of the selected values; a value with no option comes back unchanged.
fn labels(options: &[Value], selected: Option<&Value>) -> Vec<Value> {
    selected
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|value| util::label_of(options, value))
                .collect()
        })
        .unwrap_or_default()
}

/// Node's `asArray`: one answer or several, always a list.
fn as_strings(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => items.iter().map(|item| js::js_string(Some(item))).collect(),
        Some(Value::String(text)) => vec![text.clone()],
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::tools::fake::FakeHost;

    const DAG: &str = "graph TD\n  N1[\"Nodo 1: la prima cosa è vera\"] --> N2[\"Nodo 2: la seconda segue\"]";

    fn config() -> Value {
        json!({"kind": "teach", "course": "demo", "model": "haiku", "ankiOptIn": false})
    }

    fn quiz_in() -> Value {
        json!({
            "kind": "probe",
            "question": "Q?",
            "options": [{"label": "A"}, {"label": "B"}, {"label": "C", "value": "c"}],
            "explanation": "because",
            "correctAnswer": "B",
        })
    }

    /// `{...base, ...patch}`, keeping each key where the base put it.
    fn with(mut base: Value, patch: Value) -> Value {
        let object = base.as_object_mut().expect("a quiz object");
        for (key, value) in patch.as_object().expect("a patch object") {
            object.insert(key.clone(), value.clone());
        }
        base
    }

    #[test]
    fn grade_quiz_marks_only_the_exact_set() {
        let quiz = json!({
            "kind": "check",
            "question": "",
            "options": [],
            "explanation": "",
            "correctAnswer": ["a", "b"],
            "multiSelect": true,
        });
        assert_eq!(
            util::grade_quiz(&quiz, &json!({"selected": ["b", "a"], "dontKnow": false}))["correct"],
            json!(true)
        );
        assert_eq!(
            util::grade_quiz(&quiz, &json!({"selected": ["a"], "dontKnow": false}))["correct"],
            json!(false)
        );
        assert_eq!(
            util::grade_quiz(&quiz, &json!({"selected": ["a", "b", "c"], "dontKnow": false}))["correct"],
            json!(false)
        );
        assert_eq!(
            util::grade_quiz(&quiz, &json!({"selected": [], "dontKnow": true}))["correct"],
            json!(false)
        );
    }

    #[tokio::test]
    async fn grades_logs_progress_and_returns_labels() {
        let host = FakeHost::new(config());
        host.queue_answer(json!({"selected": ["c"], "dontKnow": false, "confidence": 80, "note": "boh"}));
        let out = host.call(&TOOL, quiz_in()).await;
        assert!(!out.is_error, "{}", out.text);
        assert_eq!(
            out.text,
            r#"{"correct":false,"dontKnow":false,"selected":["C"],"confidence":80,"note":"boh","correctAnswer":["B"]}"#
        );

        let requests = host.requests();
        assert!(
            serde_json::to_string(&requests[0]).unwrap().starts_with(
                r#"{"kind":"quiz","input":{"kind":"probe","question":"Q?","options":[{"label":"A"},{"label":"B"},{"label":"C","value":"c"}],"explanation":"because","correctAnswer":"B"},"displayOrder":["#
            ),
            "{}",
            serde_json::to_string(&requests[0]).unwrap()
        );
        let mut order: Vec<i64> = requests[0]["displayOrder"]
            .as_array()
            .expect("a display order")
            .iter()
            .map(|value| value.as_i64().expect("an index"))
            .collect();
        order.sort();
        assert_eq!(order, vec![0, 1, 2]);

        let progress = host.progress();
        assert_eq!(
            serde_json::to_string(&progress[0]).unwrap(),
            r#"{"nodeRefs":[],"kind":"probe","question":"Q?","correct":false,"dontKnow":false,"confidence":80}"#
        );
    }

    #[tokio::test]
    async fn a_failed_progress_append_fails_the_call() {
        let host = FakeHost::new(config());
        // Node's `appendFileSync` creates the file but not the folder: with the course gone the
        // awaited `logProgress` rejects, so the quiz call is an error, not a silent success.
        std::fs::remove_dir_all(host.data_root().join("courses").join("demo"))
            .expect("remove the course folder");
        host.queue_answer(json!({"selected": ["B"], "dontKnow": false}));

        let out = host.call(&TOOL, quiz_in()).await;

        assert!(out.is_error, "{}", out.text);
        assert!(out.text.contains("os error"), "{}", out.text);
    }

    #[tokio::test]
    async fn a_correct_answer_omits_correct_answer() {
        let host = FakeHost::new(config());
        host.queue_answer(json!({"selected": ["B"], "dontKnow": false, "confidence": 90}));
        let out = host.call(&TOOL, quiz_in()).await;
        let value: Value = serde_json::from_str(&out.text).expect("JSON");
        assert_eq!(value["correct"], json!(true));
        assert!(!value.as_object().expect("an object").contains_key("correctAnswer"));
        assert_eq!(value["confidence"], json!(90));
    }

    #[tokio::test]
    async fn passes_thinking_while_reading_through() {
        let host = FakeHost::new(config());
        host.queue_answer(json!({
            "selected": ["B"],
            "dontKnow": false,
            "thinkingWhileReading": "Pensavo fosse A ma poi B",
        }));
        let out = host.call(&TOOL, quiz_in()).await;
        let value: Value = serde_json::from_str(&out.text).expect("JSON");
        assert_eq!(value["thinkingWhileReading"], json!("Pensavo fosse A ma poi B"));
    }

    #[tokio::test]
    async fn dont_know_is_reported_and_not_correct() {
        let host = FakeHost::new(config());
        host.queue_answer(json!({"selected": [], "dontKnow": true}));
        let out = host.call(&TOOL, quiz_in()).await;
        let value: Value = serde_json::from_str(&out.text).expect("JSON");
        assert_eq!(
            [&value["correct"], &value["dontKnow"], &value["selected"]],
            [&json!(false), &json!(true), &json!([])]
        );
    }

    #[tokio::test]
    async fn rejects_bad_quizzes_before_asking_the_learner() {
        let host = FakeHost::new(config());
        for bad in [
            with(quiz_in(), json!({"correctAnswer": "zzz"})),
            with(quiz_in(), json!({"options": [{"label": "A"}, {"label": "A"}]})),
            with(quiz_in(), json!({"correctAnswer": ["A", "B"]})),
            with(quiz_in(), json!({"kind": "check"})),
            with(quiz_in(), json!({"options": [{"label": "A"}]})),
            with(quiz_in(), json!({"misconceptions": [{"value": "zz", "misconception": "m"}]})),
        ] {
            let out = host.call(&TOOL, bad.clone()).await;
            assert!(out.is_error, "{}", serde_json::to_string(&bad).unwrap());
        }
        assert!(host.requests().is_empty());
    }

    #[tokio::test]
    async fn node_id_must_be_in_the_approved_plan() {
        let host = FakeHost::with_lesson(config(), DAG);
        assert_eq!(host.plan()["nodeStatus"]["N1"], json!("current"));

        let bad = host
            .call(&TOOL, with(quiz_in(), json!({"kind": "check", "nodeId": "N7"})))
            .await;
        assert!(bad.is_error, "{}", bad.text);
        assert!(bad.text.contains("not in the approved plan"), "{}", bad.text);

        host.queue_answer(json!({"selected": ["A"], "dontKnow": false}));
        let ok = host
            .call(&TOOL, with(quiz_in(), json!({"kind": "check", "nodeId": "N1"})))
            .await;
        assert!(!ok.is_error, "{}", ok.text);
        assert_eq!(host.progress()[0]["nodeRefs"], json!(["N1"]));
        assert_eq!(host.plan()["nodeStatus"]["N1"], json!("missed"));
    }

    #[tokio::test]
    async fn a_cancelled_card_is_an_error_result() {
        let host = FakeHost::new(config());
        host.queue_cancel();
        let out = host.call(&TOOL, quiz_in()).await;
        assert_eq!(out, ToolOutcome::error(util::CANCELLED));
    }

    #[test]
    fn shuffled_is_a_permutation() {
        for n in 2..=6 {
            let mut order = shuffled(n);
            assert_eq!(order.len(), n);
            order.sort();
            assert_eq!(order, (0..n).collect::<Vec<usize>>());
        }
        assert!(shuffled(0).is_empty());
        assert_eq!(shuffled(1), vec![0]);
    }

    #[test]
    fn invalid_input_uses_zods_text() {
        assert_eq!(
            (TOOL.validate)(&json!({})),
            Err(vec![
                r#"kind: Invalid option: expected one of "probe"|"predict"|"check""#.to_string(),
                "question: Invalid input: expected string, received undefined".to_string(),
                "options: Invalid input: expected array, received undefined".to_string(),
                "explanation: Invalid input: expected string, received undefined".to_string(),
                "correctAnswer: Invalid input".to_string(),
            ])
        );
        assert_eq!(
            (TOOL.validate)(&with(quiz_in(), json!({"nodeId": "n1"}))),
            Err(vec![
                r#"nodeId: Invalid string: must match pattern /^N\d+$/"#.to_string(),
            ])
        );
        assert_eq!(
            (TOOL.validate)(&with(quiz_in(), json!({"options": [{"label": "A"}]}))),
            Err(vec![
                "options: Too small: expected array to have >=2 items".to_string(),
            ])
        );
        assert_eq!(
            (TOOL.validate)(&with(quiz_in(), json!({"alsoTests": "n_x"}))),
            Err(vec![
                "alsoTests: Invalid input: expected array, received string".to_string(),
            ])
        );
        assert_eq!(
            (TOOL.validate)(&with(quiz_in(), json!({"alsoTests": [5]}))),
            Err(vec![
                "alsoTests.0: Invalid input: expected string, received number".to_string(),
            ])
        );
    }

    #[test]
    fn the_validator_drops_unknown_keys_and_keeps_schema_order() {
        let data = (TOOL.validate)(&json!({
            "alsoTests": ["n_a"],
            "correctAnswer": "B",
            "extra": 1,
            "explanation": "e",
            "options": [{"value": "a", "label": "A"}, {"label": "B"}],
            "question": "Q?",
            "kind": "probe",
        }))
        .expect("valid");
        assert_eq!(
            serde_json::to_string(&data).unwrap(),
            r#"{"kind":"probe","question":"Q?","options":[{"label":"A","value":"a"},{"label":"B"}],"explanation":"e","correctAnswer":"B","alsoTests":["n_a"]}"#
        );

        let explain = (TOOL.validate)(&json!({
            "question": "Q?",
            "type": "explain",
            "kind": "probe",
            "explanation": "e",
        }))
        .expect("valid");
        assert_eq!(
            serde_json::to_string(&explain).unwrap(),
            r#"{"kind":"probe","type":"explain","question":"Q?","explanation":"e"}"#
        );

        let ordering = (TOOL.validate)(&json!({
            "steps": ["a", "b"],
            "extra": 1,
            "explanation": "e",
            "question": "Q?",
            "type": "ordering",
            "kind": "probe",
        }))
        .expect("valid");
        assert_eq!(
            serde_json::to_string(&ordering).unwrap(),
            r#"{"kind":"probe","type":"ordering","question":"Q?","explanation":"e","steps":["a","b"]}"#
        );
    }

    #[test]
    fn the_schema_file_is_the_tool_schema() {
        let file: Value = serde_json::from_str(include_str!("schemas/quiz.json")).expect("parses");
        assert_eq!(
            serde_json::to_string(&(TOOL.schema)()).unwrap(),
            serde_json::to_string(&file).unwrap()
        );
        assert_eq!(
            file["required"],
            json!(["kind", "question", "explanation"])
        );
        assert_eq!(file["properties"]["steps"]["maxItems"], json!(8));
        assert_eq!(file["properties"]["cases"]["maxItems"], json!(8));
        assert_eq!(file["properties"]["blanks"]["maxItems"], json!(8));
        assert_eq!(file["properties"]["categories"]["maxItems"], json!(4));
    }

    #[tokio::test]
    async fn an_explain_answer_returns_the_text_and_waits_for_a_grade() {
        let host = FakeHost::new(config());
        host.queue_answer(json!({
            "selected": [],
            "dontKnow": false,
            "confidence": 70,
            "text": "Perché sì",
        }));
        let out = host
            .call(
                &TOOL,
                json!({
                    "kind": "probe",
                    "type": "explain",
                    "question": "Q?",
                    "explanation": "because",
                }),
            )
            .await;
        assert!(!out.is_error, "{}", out.text);
        assert_eq!(
            out.text,
            r#"{"type":"explain","text":"Perché sì","confidence":70,"awaitingGrade":true,"next":"Grade it now: call grade_answer with outcome (correct | partial | wrong) and a one-paragraph Italian diagnosis."}"#
        );
        assert!(host.progress().is_empty());
        assert!(host.ungraded_quiz().is_some());
        assert_eq!(host.requests()[0]["displayOrder"], json!([]));
    }

    #[tokio::test]
    async fn a_second_quiz_is_refused_while_a_free_answer_is_ungraded() {
        let host = FakeHost::new(config());
        host.queue_answer(json!({
            "selected": [],
            "dontKnow": false,
            "confidence": 70,
            "text": "Perché sì",
        }));
        let first = host
            .call(
                &TOOL,
                json!({
                    "kind": "probe",
                    "type": "explain",
                    "question": "Q?",
                    "explanation": "because",
                }),
            )
            .await;
        assert!(!first.is_error, "{}", first.text);
        let reqs_before = host.requests().len();

        let second = host.call(&TOOL, quiz_in()).await;
        assert_eq!(second, ToolOutcome::error(util::UNGRADED));
        assert!(second.text.contains("grade_answer"), "{}", second.text);
        assert_eq!(host.requests().len(), reqs_before);

        assert!(host.settle_ungraded("correct", "ok").is_some());
        host.queue_answer(json!({"selected": ["B"], "dontKnow": false}));
        let third = host.call(&TOOL, quiz_in()).await;
        assert!(!third.is_error, "{}", third.text);
    }

    #[tokio::test]
    async fn dont_know_on_a_free_type_is_recorded_wrong() {
        let host = FakeHost::new(config());
        host.queue_answer(json!({"selected": [], "dontKnow": true, "confidence": 20}));
        let out = host
            .call(
                &TOOL,
                json!({
                    "kind": "probe",
                    "type": "explain",
                    "question": "Q?",
                    "explanation": "because",
                }),
            )
            .await;
        assert!(!out.is_error, "{}", out.text);
        let value: Value = serde_json::from_str(&out.text).expect("JSON");
        assert_eq!(value["outcome"], json!("wrong"));
        assert_eq!(value["correct"], json!(false));
        assert_eq!(value["dontKnow"], json!(true));
        assert!(host.ungraded_quiz().is_none());
        let progress = host.progress();
        assert_eq!(progress.len(), 1);
        assert_eq!(progress[0]["outcome"], json!("wrong"));
        assert_eq!(progress[0]["correct"], json!(false));
        assert_eq!(progress[0]["type"], json!("explain"));
    }

    #[tokio::test]
    async fn a_revealed_right_short_answer_is_partial_without_grade() {
        let host = FakeHost::new(config());
        host.queue_answer(json!({
            "selected": ["B"],
            "dontKnow": false,
            "revealedOptions": true,
        }));
        let out = host
            .call(
                &TOOL,
                json!({
                    "kind": "probe",
                    "type": "short-answer",
                    "question": "Q?",
                    "options": [{"label": "A"}, {"label": "B"}, {"label": "C"}],
                    "explanation": "because",
                    "correctAnswer": "B",
                }),
            )
            .await;
        assert!(!out.is_error, "{}", out.text);
        let value: Value = serde_json::from_str(&out.text).expect("JSON");
        assert_eq!(value["outcome"], json!("partial"));
        assert_eq!(value["correct"], json!(false));
        assert_eq!(value["revealedOptions"], json!(true));
        assert_eq!(value["selected"], json!(["B"]));
        assert_eq!(value["correctAnswer"], json!(["B"]));
        assert!(host.ungraded_quiz().is_none());
        let progress = host.progress();
        assert_eq!(progress.len(), 1);
        assert_eq!(progress[0]["outcome"], json!("partial"));
        assert_eq!(progress[0]["type"], json!("short-answer"));
    }

    #[tokio::test]
    async fn free_types_validate_their_fields() {
        let host = FakeHost::new(config());
        let explain_with_opts = host
            .call(
                &TOOL,
                json!({
                    "kind": "probe",
                    "type": "explain",
                    "question": "Q?",
                    "options": [{"label": "A"}, {"label": "B"}],
                    "explanation": "because",
                    "correctAnswer": "B",
                }),
            )
            .await;
        assert!(explain_with_opts.is_error, "{}", explain_with_opts.text);

        let short_without_correct = host
            .call(
                &TOOL,
                json!({
                    "kind": "probe",
                    "type": "short-answer",
                    "question": "Q?",
                    "options": [{"label": "A"}, {"label": "B"}],
                    "explanation": "because",
                }),
            )
            .await;
        assert!(short_without_correct.is_error, "{}", short_without_correct.text);
        assert!(host.requests().is_empty());

        assert!(
            (TOOL.validate)(&json!({
                "kind": "probe",
                "type": "explain",
                "question": "Q?",
                "explanation": "because",
            }))
            .is_ok()
        );
        assert_eq!(
            (TOOL.validate)(&with(quiz_in(), json!({"type": "essay"}))),
            Err(vec![format!("type: {BAD_TYPE}")])
        );
        assert_eq!(
            (TOOL.validate)(&json!({
                "kind": "probe",
                "question": "Q?",
                "explanation": "because",
                "correctAnswer": "B",
            })),
            Err(vec!["options: Invalid input: expected array, received undefined".to_string()])
        );
    }

    #[tokio::test]
    async fn an_ordering_answer_is_graded_with_partial_credit() {
        let host = FakeHost::new(config());
        host.queue_answer(json!({
            "selected": [],
            "dontKnow": false,
            "confidence": 60,
            "order": [0, 1, 2, 4, 3],
        }));
        let out = host
            .call(
                &TOOL,
                json!({
                    "kind": "probe",
                    "type": "ordering",
                    "question": "Q?",
                    "explanation": "e",
                    "steps": ["uno", "due", "tre", "quattro", "cinque"],
                }),
            )
            .await;
        assert!(!out.is_error, "{}", out.text);
        assert_eq!(
            out.text,
            r#"{"type":"ordering","outcome":"partial","correct":false,"dontKnow":false,"right":3,"total":5,"order":["uno","due","tre","cinque","quattro"],"confidence":60,"solution":["uno","due","tre","quattro","cinque"]}"#
        );
        assert_eq!(
            serde_json::to_string(&host.progress()[0]).unwrap(),
            r#"{"nodeRefs":[],"kind":"probe","type":"ordering","question":"Q?","correct":false,"outcome":"partial","dontKnow":false,"confidence":60}"#
        );
        let raw_order: Vec<i64> = host.requests()[0]["displayOrder"]
            .as_array()
            .expect("displayOrder")
            .iter()
            .map(|v| v.as_i64().expect("index"))
            .collect();
        assert_ne!(raw_order, vec![0, 1, 2, 3, 4]);
        let mut sorted = raw_order;
        sorted.sort();
        assert_eq!(sorted, vec![0, 1, 2, 3, 4]);
    }

    #[tokio::test]
    async fn ordering_outcomes_follow_the_half_rule() {
        let host = FakeHost::new(config());
        let input = json!({
            "kind": "probe",
            "type": "ordering",
            "question": "Q?",
            "explanation": "e",
            "steps": ["uno", "due", "tre", "quattro", "cinque"],
        });
        host.queue_answer(json!({"selected": [], "dontKnow": false, "order": [0, 1, 2, 3, 4]}));
        host.queue_answer(json!({"selected": [], "dontKnow": false, "order": [0, 1, 2, 4, 3]}));
        host.queue_answer(json!({"selected": [], "dontKnow": false, "order": [0, 1, 3, 4, 2]}));

        let r1 = host.call(&TOOL, input.clone()).await;
        let r2 = host.call(&TOOL, input.clone()).await;
        let r3 = host.call(&TOOL, input).await;

        assert!(!r1.is_error && !r2.is_error && !r3.is_error);
        let v1: Value = serde_json::from_str(&r1.text).expect("JSON");
        assert!(v1.get("solution").is_none());

        let outcomes: Vec<String> = host
            .progress()
            .iter()
            .map(|p| p["outcome"].as_str().expect("outcome").to_string())
            .collect();
        assert_eq!(outcomes, vec!["correct", "partial", "wrong"]);
    }

    #[tokio::test]
    async fn classification_outcomes_follow_the_half_rule() {
        let host = FakeHost::new(config());
        let input = json!({
            "kind": "probe",
            "type": "classification",
            "question": "Pari o dispari?",
            "explanation": "e",
            "categories": ["Pari", "Dispari"],
            "cases": [
                {"text": "2", "category": "Pari"},
                {"text": "4", "category": "Pari"},
                {"text": "6", "category": "Pari"},
                {"text": "1", "category": "Dispari"},
                {"text": "3", "category": "Dispari"},
                {"text": "5", "category": "Dispari"},
            ],
        });
        host.queue_answer(json!({"selected": [], "dontKnow": false, "assignments": ["Pari", "Pari", "Pari", "Dispari", "Dispari", "Dispari"]}));
        host.queue_answer(json!({"selected": [], "dontKnow": false, "assignments": ["Pari", "Pari", "Pari", "Pari", "Pari", "Pari"]}));
        host.queue_answer(json!({"selected": [], "dontKnow": false, "assignments": ["Pari", "Pari", "Dispari", "Pari", "Pari", "Pari"]}));

        let r1 = host.call(&TOOL, input.clone()).await;
        let r2 = host.call(&TOOL, input.clone()).await;
        let r3 = host.call(&TOOL, input).await;

        assert!(!r1.is_error && !r2.is_error && !r3.is_error);
        let v2: Value = serde_json::from_str(&r2.text).expect("JSON");
        assert_eq!(v2["right"], json!(3));
        assert_eq!(v2["total"], json!(6));
        assert_eq!(v2["solution"].as_array().expect("solution").len(), 6);

        let outcomes: Vec<String> = host
            .progress()
            .iter()
            .map(|p| p["outcome"].as_str().expect("outcome").to_string())
            .collect();
        assert_eq!(outcomes, vec!["correct", "partial", "wrong"]);
    }

    #[tokio::test]
    async fn a_fill_in_answer_returns_the_blanks_and_waits_for_a_grade() {
        let host = FakeHost::new(config());
        host.queue_answer(json!({
            "selected": [],
            "dontKnow": false,
            "confidence": 70,
            "blanks": ["sparge", "frequenza"],
        }));
        let out = host
            .call(
                &TOOL,
                json!({
                    "kind": "probe",
                    "type": "fill-in",
                    "question": "Completa",
                    "text": "La luce si ___ per la ___.",
                    "blanks": ["diffonde", "lunghezza d'onda"],
                    "explanation": "e",
                }),
            )
            .await;
        assert!(!out.is_error, "{}", out.text);
        assert_eq!(
            out.text,
            r#"{"type":"fill-in","blanks":["sparge","frequenza"],"confidence":70,"awaitingGrade":true,"next":"Grade it now: call grade_answer with outcome (correct | partial | wrong) and a one-paragraph Italian diagnosis."}"#
        );
        assert!(host.progress().is_empty());
        assert!(host.ungraded_quiz().is_some());
        assert_eq!(host.requests()[0]["displayOrder"], json!([]));
    }

    #[tokio::test]
    async fn more_than_eight_items_are_rejected() {
        let steps_9: Vec<String> = (1..=9).map(|i| format!("s{i}")).collect();
        let steps_8: Vec<String> = (1..=8).map(|i| format!("s{i}")).collect();
        assert_eq!(
            (TOOL.validate)(&json!({
                "kind": "probe",
                "type": "ordering",
                "question": "Q?",
                "explanation": "e",
                "steps": steps_9,
            })),
            Err(vec!["steps: Too big: expected array to have <=8 items".to_string()])
        );
        assert!(
            (TOOL.validate)(&json!({
                "kind": "probe",
                "type": "ordering",
                "question": "Q?",
                "explanation": "e",
                "steps": steps_8,
            }))
            .is_ok()
        );
        let cases_9: Vec<Value> = (1..=9).map(|i| json!({"text": format!("c{i}"), "category": "A"})).collect();
        assert_eq!(
            (TOOL.validate)(&json!({
                "kind": "probe",
                "type": "classification",
                "question": "Q?",
                "explanation": "e",
                "categories": ["A", "B"],
                "cases": cases_9,
            })),
            Err(vec!["cases: Too big: expected array to have <=8 items".to_string()])
        );
        let blanks_9: Vec<String> = (1..=9).map(|i| format!("b{i}")).collect();
        let text_9 = vec!["___"; 9].join(" ");
        assert_eq!(
            (TOOL.validate)(&json!({
                "kind": "probe",
                "type": "fill-in",
                "question": "Q?",
                "explanation": "e",
                "text": text_9,
                "blanks": blanks_9,
            })),
            Err(vec!["blanks: Too big: expected array to have <=8 items".to_string()])
        );

        let host = FakeHost::new(config());
        let out = host
            .call(
                &TOOL,
                json!({
                    "kind": "probe",
                    "type": "ordering",
                    "question": "Q?",
                    "explanation": "e",
                    "steps": steps_9,
                }),
            )
            .await;
        assert!(out.is_error);
        assert!(out.text.starts_with("Invalid input: steps: Too big"), "{}", out.text);
        assert!(host.requests().is_empty());
    }

    #[tokio::test]
    async fn structured_types_validate_their_fields() {
        let host = FakeHost::new(config());
        for bad in [
            json!({
                "kind": "probe",
                "type": "ordering",
                "question": "Q?",
                "explanation": "e",
                "steps": ["a", "b"],
                "options": [{"label": "A"}, {"label": "B"}],
                "correctAnswer": "A",
            }),
            json!({
                "kind": "probe",
                "type": "ordering",
                "question": "Q?",
                "explanation": "e",
            }),
            json!({
                "kind": "probe",
                "type": "ordering",
                "question": "Q?",
                "explanation": "e",
                "steps": ["a", "a"],
            }),
            with(quiz_in(), json!({"steps": ["a", "b"]})),
            json!({
                "kind": "probe",
                "type": "fill-in",
                "question": "Q?",
                "explanation": "e",
                "text": "one ___ here",
                "blanks": ["a", "b"],
            }),
            json!({
                "kind": "probe",
                "type": "classification",
                "question": "Q?",
                "explanation": "e",
                "categories": ["A", "B"],
                "cases": [
                    {"text": "x", "category": "A"},
                    {"text": "y", "category": "C"},
                ],
            }),
        ] {
            let out = host.call(&TOOL, bad.clone()).await;
            assert!(out.is_error, "{}", serde_json::to_string(&bad).unwrap());
        }
        assert!(host.requests().is_empty());

        assert_eq!(
            (TOOL.validate)(&json!({
                "kind": "probe",
                "type": "classification",
                "question": "Q?",
                "explanation": "e",
                "categories": ["A", "B", "C", "D", "E"],
                "cases": [
                    {"text": "x", "category": "A"},
                    {"text": "y", "category": "B"},
                ],
            })),
            Err(vec!["categories: Too big: expected array to have <=4 items".to_string()])
        );
        let file: Value = serde_json::from_str(include_str!("schemas/quiz.json")).expect("parses");
        let properties = file["properties"].as_object().expect("properties object");
        assert!(properties.contains_key("alsoTests"));
        assert!(properties.contains_key("cases"));
    }

    #[tokio::test]
    async fn also_tests_logs_the_earlier_key_and_a_wrong_answer_misses_it() {
        let host = FakeHost::with_lesson(config(), DAG);
        host.write_lesson_doc("demo", "0009-base.html", "base", &["alpha"]);
        host.write_concepts(&[("n_base", "demo/0009-base", "alpha")]);
        host.queue_answer(json!({"selected": ["A"], "dontKnow": false}));

        let out = host
            .call(
                &TOOL,
                with(
                    quiz_in(),
                    json!({"kind": "check", "nodeId": "N1", "alsoTests": ["n_base"]}),
                ),
            )
            .await;
        assert!(!out.is_error, "{}", out.text);
        assert_eq!(
            host.progress()[0]["nodeRefs"],
            json!(["N1", "demo/base#alpha"])
        );

        let map = crate::knowledge::build_knowledge_map(host.data_root()).expect("map");
        let node = map
            .nodes
            .iter()
            .find(|n| n.json.get("key").and_then(Value::as_str) == Some("demo/base#alpha"))
            .expect("demo/base#alpha node");
        assert_eq!(node.status, crate::knowledge::Status::Missed);
    }

    #[tokio::test]
    async fn also_tests_reaches_a_concept_of_another_course() {
        let host = FakeHost::with_lesson(config(), DAG);
        host.write_lesson_doc("other", "0001-fuori.html", "fuori", &["beta"]);
        host.write_concepts(&[("n_fuori", "other/0001-fuori", "beta")]);
        host.queue_answer(json!({"selected": ["A"], "dontKnow": false}));

        let first = host
            .call(
                &TOOL,
                with(
                    quiz_in(),
                    json!({"kind": "check", "nodeId": "N1", "alsoTests": ["n_fuori"]}),
                ),
            )
            .await;
        assert!(!first.is_error, "{}", first.text);
        assert_eq!(
            host.progress()[0]["nodeRefs"],
            json!(["N1", "other/fuori#beta"])
        );
        assert!(host.data_root().join("courses/demo/progress.jsonl").exists());
        assert!(!host.data_root().join("courses/other/progress.jsonl").exists());

        let map = crate::knowledge::build_knowledge_map(host.data_root()).expect("map");
        let node = map
            .nodes
            .iter()
            .find(|n| n.json.get("key").and_then(Value::as_str) == Some("other/fuori#beta"))
            .expect("other/fuori#beta node");
        assert_eq!(node.status, crate::knowledge::Status::Missed);

        host.queue_answer(json!({"selected": ["B"], "dontKnow": false, "confidence": 90}));
        let second = host
            .call(
                &TOOL,
                with(
                    quiz_in(),
                    json!({"kind": "check", "nodeId": "N1", "alsoTests": ["n_fuori"]}),
                ),
            )
            .await;
        assert!(!second.is_error, "{}", second.text);

        let map = crate::knowledge::build_knowledge_map(host.data_root()).expect("map");
        let node = map
            .nodes
            .iter()
            .find(|n| n.json.get("key").and_then(Value::as_str) == Some("other/fuori#beta"))
            .expect("other/fuori#beta node");
        assert_eq!(node.status, crate::knowledge::Status::Solid);
        assert_eq!(node.json["attempts"], json!(2));
    }

    #[tokio::test]
    async fn an_unknown_also_tests_id_is_rejected_before_the_card() {
        let host = FakeHost::with_lesson(config(), DAG);
        let out = host
            .call(
                &TOOL,
                with(
                    quiz_in(),
                    json!({"kind": "check", "nodeId": "N1", "alsoTests": ["n_zzz"]}),
                ),
            )
            .await;
        assert!(out.is_error, "{}", out.text);
        assert!(
            out.text
                .starts_with("Invalid quiz: alsoTests: unknown concept id \"n_zzz\""),
            "{}",
            out.text
        );
        assert!(out.text.contains("search_concepts"), "{}", out.text);
        assert!(host.requests().is_empty());
        assert!(host.progress().is_empty());
    }

    #[tokio::test]
    async fn a_concept_born_in_this_lesson_is_rejected() {
        let host = FakeHost::with_lesson(config(), DAG);
        let abs = host.data_root().join(host.lesson_path().expect("a lesson"));
        crate::lesson::doc::append_node(crate::lesson::doc::AppendOptions {
            lesson_path: Some(abs.to_string_lossy().into_owned()),
            slug: None,
            node: json!({
                "nodeId": "prima-cosa",
                "title": "La prima cosa",
                "tier": "unconditional-truth",
                "content": "<p>vero</p>",
            }),
            base_dir: Some(host.data_root().to_string_lossy().into_owned()),
        })
        .expect("append node");
        host.write_concepts(&[("n_here", "demo/0001-il-primo-passo", "prima-cosa")]);

        let out = host
            .call(
                &TOOL,
                with(
                    quiz_in(),
                    json!({"kind": "check", "nodeId": "N1", "alsoTests": ["n_here"]}),
                ),
            )
            .await;
        assert!(out.is_error, "{}", out.text);
        assert!(
            out.text.contains("has no node in an earlier lesson"),
            "{}",
            out.text
        );
        assert!(host.requests().is_empty());
    }
}
