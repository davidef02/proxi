//! Helpers shared by the tools (port of `app/server/tools/util.ts`).

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::course_data::valid_course;
use crate::js;
use crate::knowledge;
use crate::lesson::artifact::{self, Lesson};
use crate::planstate;
use crate::sessions::{invalid_type, issue, trunc, utf16_len};
use crate::tools::{ToolHost, ToolOutcome};

/// Node's message for an interrupted card; the tool answers it as an error result.
pub const CANCELLED: &str = "The learner dismissed the question (session interrupted).";

/// Refusal message when `quiz` or `finish_lesson` is called before grading the last free answer.
pub const UNGRADED: &str = "A free answer is still ungraded: call grade_answer (outcome, diagnosis) first, then ask the next quiz or finish the lesson.";

/// Node's `json(o)`: the result is a JSON string for the engine to read.
pub fn json(v: &Value) -> ToolOutcome {
    ToolOutcome::ok(serde_json::to_string(v).expect("a JSON value serialises"))
}

pub fn fail(text: impl Into<String>) -> ToolOutcome {
    ToolOutcome::error(text)
}

/// `courses/<course>` under the data root; the course name comes from config, so it is validated.
pub fn course_dir(host: &dyn ToolHost) -> Result<PathBuf, String> {
    let config = host.config();
    let course = js::js_string(config.get("course"));
    if !valid_course(&course) {
        return Err(format!("Invalid course directory name \"{course}\"."));
    }
    Ok(host.data_root().join("courses").join(course))
}

/// Node's `path.relative(root, abs)` with `/` separators.
pub fn to_rel(data_root: &Path, abs: &Path) -> String {
    let base = segments(data_root);
    let target = segments(abs);
    let common = base
        .iter()
        .zip(&target)
        .take_while(|(left, right)| left == right)
        .count();
    if common == 0 {
        // Another root: Node's path.relative gives up and returns the absolute path.
        return target.join("/");
    }
    let mut parts = vec!["..".to_string(); base.len() - common];
    parts.extend(target[common..].iter().cloned());
    parts.join("/")
}

/// Path segments over `/` and `\` alike, so a Windows path keeps the same shape on any host.
fn segments(path: &Path) -> Vec<String> {
    path.to_string_lossy()
        .split(['/', '\\'])
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect()
}

/// The session's lesson, read through the artifact module; `None` without a path, a file or a
/// data island.
pub fn current_lesson(host: &dyn ToolHost) -> Option<Lesson> {
    let rel = host.lesson_path()?;
    artifact::read_lesson(host.data_root(), &rel).ok().flatten()
}

/// `<course>/<lessonSlug>#`: the prefix of every map key of the session's lesson (its metadata
/// slug, as the map keys use it); None without a lesson artifact or slug.
pub fn lesson_key_prefix(host: &dyn ToolHost) -> Option<String> {
    let lesson = current_lesson(host)?;
    let slug = lesson
        .summary
        .slug
        .as_ref()
        .map(|slug| js::js_string(Some(slug)))
        .filter(|slug| !slug.is_empty())?;
    let config = host.config();
    let course = js::js_string(config.get("course"));
    Some(format!("{course}/{slug}#"))
}

/// The progress lines of the session's lesson (its slug), or `[]` without a lesson path.
pub fn lesson_progress(host: &dyn ToolHost) -> Vec<Value> {
    let Some(path) = host.lesson_path() else {
        return Vec::new();
    };
    let slug = artifact::slug_of_lesson(&path);
    let config = host.config();
    let course = js::js_string(config.get("course"));
    knowledge::read_progress(host.data_root(), &course)
        .into_iter()
        .filter(|record| record.get("lessonSlug").and_then(Value::as_str) == Some(slug.as_str()))
        .collect()
}

/// Re-derive the plan from the artifact node count and the progress log; no-op without a plan.
pub fn recompute_plan(host: &dyn ToolHost) {
    let plan = host.plan();
    if plan.is_null() {
        return;
    }
    let topic = js::js_string(plan.get("topic"));
    let goal = js::js_string(plan.get("goal"));
    let dag = js::js_string(plan.get("dag"));
    let approved = plan.get("approved") == Some(&Value::Bool(true));
    let node_count = current_lesson(host)
        .and_then(|lesson| lesson.doc.get("nodes").and_then(Value::as_array).map(Vec::len))
        .unwrap_or(0);
    host.set_plan(planstate::derive_plan_state(
        &topic,
        &goal,
        &dag,
        approved,
        node_count,
        &lesson_progress(host),
    ));
}

/// Short single-line label for a job title, cut at `n` UTF-16 units like `String.slice`.
pub fn label(s: &str, n: usize) -> String {
    let collapsed = js::collapse_ws(s);
    let one = js::js_trim(&collapsed);
    if utf16_len(one) > n {
        trunc(one, n.saturating_sub(1))
    } else {
        one.to_string()
    }
}

/// The ack of the dispatch tools: the result arrives later as a chat message.
pub fn ack(job_id: &str) -> ToolOutcome {
    ToolOutcome::ok(format!(
        "Avviato in background (job {job_id}): il risultato arriverà come messaggio. Continua la lezione."
    ))
}

/// One field of a zod object of plain strings: `.min()` counts UTF-16 units, like JS `.length`.
pub(crate) struct Field {
    pub(crate) key: &'static str,
    pub(crate) min: usize,
    pub(crate) required: bool,
}

/// A zod object of plain string fields: issues in schema key order, the cleaned data rebuilt in the
/// same order with unknown keys dropped (that is what Node stores and what the tool receives).
pub(crate) fn string_object(input: &Value, fields: &[Field]) -> Result<Value, Vec<String>> {
    let Some(object) = input.as_object() else {
        return Err(vec![issue("(input)", &invalid_type("object", Some(input)))]);
    };
    let mut issues = Vec::new();
    let mut out = Map::new();
    for field in fields {
        match string_value(object.get(field.key), field) {
            Ok(Some(text)) => {
                out.insert(field.key.to_string(), Value::String(text));
            }
            Ok(None) => {}
            Err(issue) => issues.push(issue),
        }
    }
    if issues.is_empty() {
        Ok(Value::Object(out))
    } else {
        Err(issues)
    }
}

pub(crate) fn string_value(
    value: Option<&Value>,
    field: &Field,
) -> Result<Option<String>, String> {
    let text = match value {
        Some(Value::String(text)) => text,
        Some(other) => {
            return Err(issue(field.key, &invalid_type("string", Some(other))));
        }
        None if field.required => {
            return Err(issue(field.key, &invalid_type("string", None)));
        }
        None => return Ok(None),
    };
    let length = text.encode_utf16().count();
    if length < field.min {
        return Err(format!(
            "{}: Too small: expected string to have >={} characters",
            field.key, field.min
        ));
    }
    Ok(Some(text.clone()))
}

/// Node's `gradeQuiz`: the answer with `correct` appended (same keys, same order).
pub fn grade_quiz(input: &Value, answer: &Value) -> Value {
    let mut out = match answer.as_object() {
        Some(object) => object.clone(),
        None => Map::new(),
    };
    let correct_set = unique(values(input.get("correctAnswer")));
    let selected = unique(values(answer.get("selected")));
    let correct = !js::truthy(answer.get("dontKnow"))
        && selected.len() == correct_set.len()
        && selected.iter().all(|value| correct_set.contains(value));
    out.insert("correct".to_string(), Value::Bool(correct));
    Value::Object(out)
}

/// The quiz card type (`"mcq"` when absent or not a string).
pub fn quiz_type(input: &Value) -> &str {
    input.get("type").and_then(Value::as_str).unwrap_or("mcq")
}

/// Whether the quiz is one of the tutor-graded free-answer types (tutor-graded through `grade_answer`).
pub fn is_free_quiz(input: &Value) -> bool {
    matches!(
        quiz_type(input),
        "short-answer" | "explain" | "find-error" | "fill-in"
    )
}

/// Whether the quiz is a structured type graded by the app with partial credit.
pub fn is_structured_quiz(input: &Value) -> bool {
    matches!(quiz_type(input), "ordering" | "classification")
}

/// `(right, total)` score for a structured quiz (`ordering` or `classification`).
pub fn structured_score(input: &Value, answer: &Value) -> (usize, usize) {
    match quiz_type(input) {
        "ordering" => {
            let total = input
                .get("steps")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let order = answer.get("order").and_then(Value::as_array);
            let right = (0..total)
                .filter(|k| order.and_then(|o| o.get(*k)).and_then(Value::as_u64) == Some(*k as u64))
                .count();
            (right, total)
        }
        "classification" => {
            let cases = input.get("cases").and_then(Value::as_array);
            let total = cases.map_or(0, Vec::len);
            let assignments = answer.get("assignments").and_then(Value::as_array);
            let right = match (cases, assignments) {
                (Some(cases), Some(assignments)) => cases
                    .iter()
                    .enumerate()
                    .filter(|(i, case)| {
                        let expected = case.get("category").and_then(Value::as_str);
                        let chosen = assignments.get(*i).and_then(Value::as_str);
                        expected.is_some() && chosen == expected
                    })
                    .count(),
                _ => 0,
            };
            (right, total)
        }
        _ => (0, 0),
    }
}

/// Partial-credit outcome from `(right, total)`: all right = `correct`, at least half = `partial`.
pub fn outcome_for(right: usize, total: usize) -> &'static str {
    if total > 0 && right == total {
        "correct"
    } else if total > 0 && right.saturating_mul(2) >= total {
        "partial"
    } else {
        "wrong"
    }
}

/// Grades a structured quiz answer, appending `outcome` then `correct` to the answer object.
pub fn grade_structured(input: &Value, answer: &Value) -> Value {
    let mut out = match answer.as_object() {
        Some(object) => object.clone(),
        None => Map::new(),
    };
    let outcome = if js::truthy(answer.get("dontKnow")) {
        "wrong"
    } else {
        let (right, total) = structured_score(input, answer);
        outcome_for(right, total)
    };
    out.insert("outcome".to_string(), Value::String(outcome.to_string()));
    out.insert("correct".to_string(), Value::Bool(outcome == "correct"));
    Value::Object(out)
}

/// Validates the type-specific shape of a structured or fill-in answer before settling.
pub fn check_structured_answer(input: &Value, answer: &Value) -> Result<(), String> {
    if js::truthy(answer.get("dontKnow")) {
        return Ok(());
    }
    match quiz_type(input) {
        "ordering" => {
            let n = input
                .get("steps")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let valid = answer
                .get("order")
                .and_then(Value::as_array)
                .is_some_and(|order| {
                    if order.len() != n {
                        return false;
                    }
                    let mut seen = vec![false; n];
                    for v in order {
                        let Some(idx) = v.as_u64().and_then(|u| usize::try_from(u).ok()) else {
                            return false;
                        };
                        if idx >= n || seen[idx] {
                            return false;
                        }
                        seen[idx] = true;
                    }
                    true
                });
            if !valid {
                return Err(format!(
                    "answer.order must list each step index from 0 to {} exactly once",
                    n.saturating_sub(1)
                ));
            }
            Ok(())
        }
        "classification" => {
            let n = input
                .get("cases")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let cats: Vec<&str> = input
                .get("categories")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let valid = answer
                .get("assignments")
                .and_then(Value::as_array)
                .is_some_and(|a| {
                    a.len() == n && a.iter().all(|v| v.as_str().is_some_and(|s| cats.contains(&s)))
                });
            if !valid {
                return Err(format!(
                    "answer.assignments must give one of the categories for each of the {n} cases"
                ));
            }
            Ok(())
        }
        "fill-in" => {
            let n = input
                .get("blanks")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let valid = answer
                .get("blanks")
                .and_then(Value::as_array)
                .is_some_and(|b| b.len() == n && b.iter().all(|v| v.is_string()));
            if !valid {
                return Err(format!("answer.blanks must have {n} entries"));
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Grades an answer at submission time: structured quizzes with partial credit, `mcq` as before;
/// free types grade `dontKnow` and revealed `short-answer` choices immediately, and leave typed
/// answers awaiting `grade_answer`.
pub fn settle_answer(input: &Value, answer: &Value) -> Value {
    if is_structured_quiz(input) {
        return grade_structured(input, answer);
    }
    if !is_free_quiz(input) {
        return grade_quiz(input, answer);
    }
    let mut out = match answer.as_object() {
        Some(object) => object.clone(),
        None => Map::new(),
    };
    if js::truthy(answer.get("dontKnow")) {
        out.insert("outcome".to_string(), Value::String("wrong".to_string()));
        out.insert("correct".to_string(), Value::Bool(false));
    } else if quiz_type(input) == "short-answer" && js::truthy(answer.get("revealedOptions")) {
        let outcome = if grade_quiz(input, answer).get("correct") == Some(&Value::Bool(true)) {
            "partial"
        } else {
            "wrong"
        };
        out.insert("outcome".to_string(), Value::String(outcome.to_string()));
        out.insert("correct".to_string(), Value::Bool(false));
    }
    Value::Object(out)
}

/// Whether an answered quiz item is a free answer still waiting for `grade_answer`.
pub fn awaiting_grade(input: &Value, result: &Value) -> bool {
    is_free_quiz(input) && result.is_object() && result.get("outcome").is_none()
}

/// Merges a tutor grade (`outcome`, `correct`, `diagnosis`) into a quiz result object.
pub fn apply_grade(result: &Value, outcome: &str, diagnosis: &str) -> Value {
    let mut out = match result.as_object() {
        Some(object) => object.clone(),
        None => Map::new(),
    };
    out.insert("outcome".to_string(), Value::String(outcome.to_string()));
    out.insert("correct".to_string(), Value::Bool(outcome == "correct"));
    out.insert("diagnosis".to_string(), Value::String(diagnosis.to_string()));
    Value::Object(out)
}

/// The progress record written after a quiz grade; absent values are omitted.
pub fn log_quiz_progress(input: &Value, result: &Value, host: &dyn ToolHost) -> Result<(), String> {
    let mut record = Map::new();
    if let Some(path) = host.lesson_path() {
        record.insert(
            "lessonSlug".to_string(),
            serde_json::json!(artifact::slug_of_lesson(&path)),
        );
    }
    let mut node_refs = match input.get("nodeId") {
        Some(node) => vec![node.clone()],
        None => Vec::new(),
    };
    if let Some(items) = input.get("alsoTests").and_then(Value::as_array) {
        node_refs.extend(items.iter().filter(|item| item.is_string()).cloned());
    }
    record.insert("nodeRefs".to_string(), Value::Array(node_refs));
    record.insert("kind".to_string(), input["kind"].clone());
    if let Some(kind_type) = input.get("type").filter(|v| v.is_string()) {
        record.insert("type".to_string(), kind_type.clone());
    }
    record.insert("question".to_string(), input["question"].clone());
    record.insert("correct".to_string(), result["correct"].clone());
    if let Some(outcome) = result.get("outcome") {
        record.insert("outcome".to_string(), outcome.clone());
    }
    if let Some(diagnosis) = result.get("diagnosis") {
        record.insert("diagnosis".to_string(), diagnosis.clone());
    }
    if let Some(dont_know) = result.get("dontKnow") {
        record.insert("dontKnow".to_string(), dont_know.clone());
    }
    if let Some(confidence) = result.get("confidence") {
        record.insert("confidence".to_string(), confidence.clone());
    }
    host.log_progress(record)
}

/// Node's `asArray`: one value or a list of them, each as a set member.
fn values(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => items.iter().map(|item| js::js_string(Some(item))).collect(),
        Some(value) => vec![js::js_string(Some(value))],
        None => Vec::new(),
    }
}

/// A JS `Set` of the strings, in first-appearance order.
fn unique(values: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for value in values {
        if !out.contains(&value) {
            out.push(value);
        }
    }
    out
}

/// `option.value ?? option.label`: the value a card answers with (Node's `valueOf`).
pub fn option_value(option: &Value) -> String {
    match option.get("value") {
        Some(Value::String(value)) => value.clone(),
        _ => js::js_string(option.get("label")),
    }
}

/// The label of the matching option, or the value itself when no option has it.
pub fn label_of(options: &[Value], value: &Value) -> Value {
    let Some(selected) = value.as_str() else {
        return value.clone();
    };
    options
        .iter()
        .find(|option| option_value(option) == selected)
        .and_then(|option| option.get("label").cloned())
        .unwrap_or_else(|| serde_json::json!(selected))
}

/// A JS `Set` size.
pub fn unique_count(values: &[String]) -> usize {
    let mut seen: Vec<&String> = Vec::new();
    for value in values {
        if !seen.contains(&value) {
            seen.push(value);
        }
    }
    seen.len()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::tools::fake::FakeHost;

    fn host() -> FakeHost {
        FakeHost::new(json!({"kind": "teach", "course": "demo", "model": "haiku", "ankiOptIn": false}))
    }

    #[test]
    fn label_collapses_whitespace_and_cuts_at_the_limit() {
        assert_eq!(label("  la\n\tprima   cosa ", 60), "la prima cosa");
        // `slice(0, n - 1)` plus the ellipsis: only past the limit.
        assert_eq!(label("abcde", 5), "abcde");
        assert_eq!(label("abcdef", 5), "abcd…");
        assert_eq!(label("", 60), "");
    }

    #[test]
    fn label_counts_utf16_units_not_chars() {
        // Two emoji are 2 chars but 4 UTF-16 units: exactly at the limit, so nothing is cut.
        assert_eq!(label("😀😀", 4), "😀😀");
        // Cutting at 3 units cannot split the second emoji: it is dropped whole.
        assert_eq!(label("😀😀", 3), "😀…");
    }

    #[test]
    fn grade_quiz_needs_the_exact_set() {
        let input = json!({"correctAnswer": ["a", "b"], "multiSelect": true});
        let answer = json!({"selected": ["b", "a", "b"], "dontKnow": false});
        assert_eq!(grade_quiz(&input, &answer)["correct"], json!(true));

        let subset = json!({"selected": ["a"], "dontKnow": false});
        assert_eq!(grade_quiz(&input, &subset)["correct"], json!(false));

        let extra = json!({"selected": ["a", "b", "c"], "dontKnow": false});
        assert_eq!(grade_quiz(&input, &extra)["correct"], json!(false));

        let single = json!({"correctAnswer": "B"});
        assert_eq!(grade_quiz(&single, &json!({"selected": ["B"]}))["correct"], json!(true));
    }

    #[test]
    fn grade_quiz_never_marks_dont_know_correct() {
        let input = json!({"correctAnswer": "B"});
        let answer = json!({"selected": ["B"], "dontKnow": true});
        assert_eq!(grade_quiz(&input, &answer)["correct"], json!(false));
    }

    #[test]
    fn grade_quiz_keeps_the_answer_keys_then_appends_correct() {
        let input = json!({"correctAnswer": "B"});
        let answer = json!({"selected": ["B"], "dontKnow": false, "confidence": 80, "note": "sicuro"});
        assert_eq!(
            serde_json::to_string(&grade_quiz(&input, &answer)).unwrap(),
            r#"{"selected":["B"],"dontKnow":false,"confidence":80,"note":"sicuro","correct":true}"#
        );
    }

    #[test]
    fn to_rel_uses_forward_slashes_on_windows_paths() {
        assert_eq!(
            to_rel(
                Path::new(r"C:\repo\data"),
                Path::new(r"C:\repo\data\courses\demo\lessons\0001-prima.html")
            ),
            "courses/demo/lessons/0001-prima.html"
        );
        assert_eq!(
            to_rel(Path::new("C:/repo/data"), Path::new("C:/repo/data/courses")),
            "courses"
        );
        assert_eq!(
            to_rel(Path::new(r"C:\repo\data"), Path::new(r"C:\repo\records\x.md")),
            "../records/x.md"
        );
        assert_eq!(to_rel(Path::new("C:/repo/data"), Path::new("C:/repo/data")), "");
    }

    #[test]
    fn recompute_plan_is_a_no_op_without_a_plan() {
        let host = host();
        recompute_plan(&host);
        assert!(host.plan().is_null());
        assert!(host.events().is_empty());
    }

    #[test]
    fn recompute_plan_reads_the_artifact_node_count() {
        let host = FakeHost::with_lesson(
            json!({"kind": "teach", "course": "demo", "model": "haiku", "ankiOptIn": false}),
            "graph TD\n  N1[\"Nodo 1: la prima cosa\"] --> N2[\"Nodo 2: la seconda\"]",
        );
        let abs = host.data_root().join(host.lesson_path().expect("a lesson"));
        crate::lesson::doc::append_node(crate::lesson::doc::AppendOptions {
            lesson_path: Some(abs.to_string_lossy().into_owned()),
            slug: None,
            node: json!({"nodeId": "prima", "title": "La prima", "tier": "axiom", "content": "<p>vera</p>"}),
            base_dir: Some(host.data_root().to_string_lossy().into_owned()),
        })
        .expect("append one node");

        recompute_plan(&host);

        assert_eq!(host.plan()["nodeStatus"]["N1"], json!("done"));
        assert_eq!(host.plan()["nodeStatus"]["N2"], json!("current"));
        assert_eq!(host.plan()["topic"], json!("Demo topic"));
    }

    #[test]
    fn lesson_key_prefix_names_the_session_lesson() {
        let with_lesson = FakeHost::with_lesson(
            json!({"kind": "teach", "course": "demo", "model": "haiku", "ankiOptIn": false}),
            "graph TD\n  N1[\"Nodo 1: la prima cosa\"] --> N2[\"Nodo 2: la seconda\"]",
        );
        assert_eq!(
            lesson_key_prefix(&with_lesson).as_deref(),
            Some("demo/il-primo-passo#")
        );

        let without_lesson = host();
        assert_eq!(lesson_key_prefix(&without_lesson), None);
    }

    #[test]
    fn fake_fixtures_feed_the_catalog() {
        let host = FakeHost::with_lesson(
            json!({"kind": "teach", "course": "demo", "model": "haiku", "ankiOptIn": false}),
            "graph TD\n  N1[\"Nodo 1: la prima cosa\"] --> N2[\"Nodo 2: la seconda\"]",
        );
        host.write_lesson_doc("other", "0001-fuori.html", "fuori", &["beta"]);
        host.write_concepts(&[("n_fuori", "other/0001-fuori", "beta")]);
        assert_eq!(
            crate::concepts::resolve_earlier_concepts(
                &crate::concepts::load_catalog(host.data_root()),
                &["n_fuori".into()],
                lesson_key_prefix(&host).as_deref(),
            ),
            Ok(vec!["other/fuori#beta".into()])
        );
    }

    #[test]
    fn settle_answer_keeps_mcq_grading() {
        let input = json!({"correctAnswer": "B"});
        let answer = json!({"selected": ["B"], "dontKnow": false, "confidence": 80, "note": "sicuro"});
        assert_eq!(
            serde_json::to_string(&settle_answer(&input, &answer)).unwrap(),
            r#"{"selected":["B"],"dontKnow":false,"confidence":80,"note":"sicuro","correct":true}"#
        );
    }

    #[test]
    fn settle_answer_leaves_a_typed_free_answer_ungraded() {
        let input = json!({"kind": "probe", "type": "explain", "question": "Q", "explanation": "E"});
        let answer = json!({"selected": [], "dontKnow": false, "confidence": 70, "text": "mia risposta"});
        let result = settle_answer(&input, &answer);
        assert!(result.get("outcome").is_none());
        assert!(result.get("correct").is_none());
        assert_eq!(result["text"], json!("mia risposta"));
        assert!(awaiting_grade(&input, &result));
    }

    #[test]
    fn settle_answer_grades_dont_know_wrong() {
        let input = json!({"kind": "probe", "type": "explain", "question": "Q", "explanation": "E"});
        let answer = json!({"selected": [], "dontKnow": true, "confidence": 0});
        let result = settle_answer(&input, &answer);
        assert_eq!(result["outcome"], json!("wrong"));
        assert_eq!(result["correct"], json!(false));
        assert!(!awaiting_grade(&input, &result));
    }

    #[test]
    fn settle_answer_counts_a_revealed_right_choice_as_partial() {
        let input = json!({
            "kind": "probe",
            "type": "short-answer",
            "question": "Q",
            "options": [{"label": "A"}, {"label": "B"}],
            "correctAnswer": "B",
            "explanation": "E",
        });
        let right = settle_answer(&input, &json!({"selected": ["B"], "dontKnow": false, "revealedOptions": true}));
        assert_eq!(right["outcome"], json!("partial"));
        assert_eq!(right["correct"], json!(false));
        assert!(!awaiting_grade(&input, &right));

        let wrong = settle_answer(&input, &json!({"selected": ["A"], "dontKnow": false, "revealedOptions": true}));
        assert_eq!(wrong["outcome"], json!("wrong"));
        assert_eq!(wrong["correct"], json!(false));

        let mcq = json!({"type": "mcq", "correctAnswer": "B"});
        let mcq_ans = json!({"selected": ["B"], "dontKnow": false});
        assert_eq!(settle_answer(&mcq, &mcq_ans), grade_quiz(&mcq, &mcq_ans));
    }

    #[test]
    fn apply_grade_appends_outcome_correct_diagnosis() {
        let result = json!({"selected": [], "dontKnow": false, "confidence": 80, "text": "T"});
        assert_eq!(
            serde_json::to_string(&apply_grade(&result, "partial", "D")).unwrap(),
            r#"{"selected":[],"dontKnow":false,"confidence":80,"text":"T","outcome":"partial","correct":false,"diagnosis":"D"}"#
        );
    }

    #[test]
    fn log_quiz_progress_shapes_the_record() {
        let h = host();
        let mcq_in = json!({"kind": "probe", "question": "Q?"});
        let mcq_res = json!({"correct": false, "dontKnow": false, "confidence": 80});
        log_quiz_progress(&mcq_in, &mcq_res, &h).unwrap();
        assert_eq!(
            serde_json::to_string(&h.progress()[0]).unwrap(),
            r#"{"nodeRefs":[],"kind":"probe","question":"Q?","correct":false,"dontKnow":false,"confidence":80}"#
        );

        let free_in = json!({"kind": "probe", "type": "explain", "question": "Q?"});
        let free_res = apply_grade(
            &json!({"selected": [], "dontKnow": false, "confidence": 70, "text": "T"}),
            "partial",
            "D",
        );
        log_quiz_progress(&free_in, &free_res, &h).unwrap();
        assert_eq!(
            serde_json::to_string(&h.progress()[1]).unwrap(),
            r#"{"nodeRefs":[],"kind":"probe","type":"explain","question":"Q?","correct":false,"outcome":"partial","diagnosis":"D","dontKnow":false,"confidence":70}"#
        );
    }

    #[tokio::test]
    async fn fake_host_holds_and_settles_an_ungraded_quiz() {
        let h = host();
        h.queue_answer(json!({"selected": [], "dontKnow": false, "text": "T"}));
        let _rx = h
            .request(json!({
                "kind": "quiz",
                "input": {"kind": "probe", "type": "explain", "question": "Q", "explanation": "E"}
            }))
            .unwrap();
        assert!(h.ungraded_quiz().is_some());
        let settled = h.settle_ungraded("correct", "ok").unwrap();
        assert_eq!(settled["result"]["outcome"], json!("correct"));
        assert!(h.ungraded_quiz().is_none());
    }

    #[test]
    fn structured_types_and_free_types_are_disjoint() {
        for t in ["short-answer", "explain", "find-error", "fill-in"] {
            let q = json!({"type": t});
            assert!(is_free_quiz(&q), "{t} should be free");
            assert!(!is_structured_quiz(&q), "{t} should not be structured");
        }
        for t in ["ordering", "classification"] {
            let q = json!({"type": t});
            assert!(!is_free_quiz(&q), "{t} should not be free");
            assert!(is_structured_quiz(&q), "{t} should be structured");
        }
        assert!(!is_free_quiz(&json!({"type": "mcq"})));
        assert!(!is_structured_quiz(&json!({"type": "mcq"})));
        assert!(!is_free_quiz(&json!({})));
        assert!(!is_structured_quiz(&json!({})));
    }

    #[test]
    fn ordering_outcome_follows_the_half_rule() {
        let input = json!({"type": "ordering", "steps": ["a", "b", "c", "d", "e"]});
        let full = settle_answer(&input, &json!({"selected": [], "dontKnow": false, "order": [0, 1, 2, 3, 4]}));
        assert_eq!(full["outcome"], json!("correct"));
        assert_eq!(full["correct"], json!(true));

        let partial = settle_answer(&input, &json!({"selected": [], "dontKnow": false, "order": [0, 1, 2, 4, 3]}));
        assert_eq!(partial["outcome"], json!("partial"));
        assert_eq!(partial["correct"], json!(false));

        let wrong = settle_answer(&input, &json!({"selected": [], "dontKnow": false, "order": [0, 1, 3, 4, 2]}));
        assert_eq!(wrong["outcome"], json!("wrong"));
        assert_eq!(wrong["correct"], json!(false));
    }

    #[test]
    fn classification_outcome_follows_the_half_rule() {
        let input = json!({
            "type": "classification",
            "categories": ["Pari", "Dispari"],
            "cases": [
                {"text": "2", "category": "Pari"},
                {"text": "4", "category": "Pari"},
                {"text": "6", "category": "Pari"},
                {"text": "1", "category": "Dispari"},
                {"text": "3", "category": "Dispari"},
                {"text": "5", "category": "Dispari"}
            ]
        });
        let full = settle_answer(
            &input,
            &json!({"selected": [], "dontKnow": false, "assignments": ["Pari", "Pari", "Pari", "Dispari", "Dispari", "Dispari"]}),
        );
        assert_eq!(full["outcome"], json!("correct"));
        assert_eq!(full["correct"], json!(true));

        let partial = settle_answer(
            &input,
            &json!({"selected": [], "dontKnow": false, "assignments": ["Pari", "Pari", "Pari", "Pari", "Pari", "Pari"]}),
        );
        assert_eq!(partial["outcome"], json!("partial"));
        assert_eq!(partial["correct"], json!(false));

        let wrong = settle_answer(
            &input,
            &json!({"selected": [], "dontKnow": false, "assignments": ["Pari", "Pari", "Dispari", "Pari", "Pari", "Pari"]}),
        );
        assert_eq!(wrong["outcome"], json!("wrong"));
        assert_eq!(wrong["correct"], json!(false));
    }

    #[test]
    fn structured_dont_know_is_wrong() {
        let input = json!({"type": "ordering", "steps": ["a", "b"]});
        let res = settle_answer(&input, &json!({"selected": [], "dontKnow": true}));
        assert_eq!(res["outcome"], json!("wrong"));
        assert_eq!(res["correct"], json!(false));
    }

    #[test]
    fn grade_structured_keeps_the_answer_keys_then_appends_outcome_and_correct() {
        let input = json!({"type": "ordering", "steps": ["a", "b"]});
        let answer = json!({"selected": [], "dontKnow": false, "confidence": 60, "order": [0, 1]});
        assert_eq!(
            serde_json::to_string(&grade_structured(&input, &answer)).unwrap(),
            r#"{"selected":[],"dontKnow":false,"confidence":60,"order":[0,1],"outcome":"correct","correct":true}"#
        );
    }

    #[test]
    fn a_typed_fill_in_awaits_a_grade() {
        let input = json!({"type": "fill-in", "blanks": ["x", "y"]});
        let typed = settle_answer(
            &input,
            &json!({"selected": [], "dontKnow": false, "blanks": ["x", "z"]}),
        );
        assert!(typed.get("outcome").is_none());
        assert!(awaiting_grade(&input, &typed));

        let dk = settle_answer(&input, &json!({"selected": [], "dontKnow": true}));
        assert_eq!(dk["outcome"], json!("wrong"));
        assert!(!awaiting_grade(&input, &dk));

        let ord = json!({"type": "ordering", "steps": ["a", "b"]});
        let ord_res = settle_answer(&ord, &json!({"selected": [], "dontKnow": false, "order": [0, 1]}));
        assert!(!awaiting_grade(&ord, &ord_res));
    }

    #[test]
    fn check_structured_answer_checks_the_shape() {
        let ord = json!({"type": "ordering", "steps": ["a", "b", "c"]});
        assert!(check_structured_answer(&ord, &json!({"selected": [], "dontKnow": false, "order": [2, 0, 1]})).is_ok());
        assert!(check_structured_answer(&ord, &json!({"selected": [], "dontKnow": false, "order": [0, 0, 1]})).is_err());
        assert!(check_structured_answer(&ord, &json!({"selected": [], "dontKnow": false, "order": [0, 1]})).is_err());
        assert!(check_structured_answer(&ord, &json!({"selected": [], "dontKnow": false, "order": [0, 1, 3]})).is_err());
        assert!(check_structured_answer(&ord, &json!({"selected": [], "dontKnow": false, "order": [0, 1, "2"]})).is_err());
        assert!(check_structured_answer(&ord, &json!({"selected": [], "dontKnow": false})).is_err());
        assert!(check_structured_answer(&ord, &json!({"selected": [], "dontKnow": true})).is_ok());

        let cls = json!({
            "type": "classification",
            "categories": ["A", "B"],
            "cases": [{"text": "1", "category": "A"}, {"text": "2", "category": "B"}]
        });
        assert!(check_structured_answer(&cls, &json!({"selected": [], "dontKnow": false, "assignments": ["A", "C"]})).is_err());
        assert!(check_structured_answer(&cls, &json!({"selected": [], "dontKnow": false, "assignments": ["A"]})).is_err());
        assert!(check_structured_answer(&cls, &json!({"selected": [], "dontKnow": false, "assignments": ["A", "B"]})).is_ok());

        let fill = json!({"type": "fill-in", "blanks": ["x", "y"]});
        assert!(check_structured_answer(&fill, &json!({"selected": [], "dontKnow": false, "blanks": ["x"]})).is_err());
        assert!(check_structured_answer(&fill, &json!({"selected": [], "dontKnow": false, "blanks": ["x", "y"]})).is_ok());

        let mcq = json!({"type": "mcq", "correctAnswer": "A"});
        assert!(check_structured_answer(&mcq, &json!({"selected": ["A"]})).is_ok());
    }
}
