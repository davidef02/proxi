//! The `grade_answer` tool: settles a tutor-graded free-answer quiz item.

use serde_json::{Map, Value};

use crate::sessions::{invalid_type, issue};
use crate::tools::util;
use crate::tools::{ToolDef, ToolFuture, ToolHost, ToolOutcome};

/// Grades the learner's free answer to the last `short-answer`, `explain`, `find-error`, or `fill-in` quiz.
pub const TOOL: ToolDef = ToolDef {
    name: "grade_answer",
    description: "Grade the learner's free answer to the last short-answer, explain, find-error or fill-in quiz: outcome correct, partial or wrong, plus a one-paragraph Italian diagnosis shown on his card. Call it right after such a quiz returns awaitingGrade; quiz and finish_lesson are refused until then.",
    schema,
    validate,
    run,
    writes: false,
};

fn schema() -> Value {
    serde_json::from_str(include_str!("schemas/grade_answer.json"))
        .expect("the grade_answer schema parses")
}

const BAD_OUTCOME: &str = "Invalid option: expected one of \"correct\"|\"partial\"|\"wrong\"";
const MISSING_STRING: &str = "Invalid input: expected string, received undefined";
const TOO_SMALL_ONE: &str = "Too small: expected string to have >=1 characters";
const NO_UNGRADED: &str = "No free answer is waiting for a grade: grade_answer only follows a short-answer, explain, find-error or fill-in quiz he answered in his own words.";

fn validate(input: &Value) -> Result<Value, Vec<String>> {
    let Some(object) = input.as_object() else {
        return Err(vec![issue("(input)", &invalid_type("object", Some(input)))]);
    };
    let mut issues = Vec::new();
    let mut data = Map::new();

    match object.get("outcome") {
        Some(Value::String(outcome))
            if matches!(outcome.as_str(), "correct" | "partial" | "wrong") =>
        {
            data.insert("outcome".to_string(), Value::String(outcome.clone()));
        }
        _ => issues.push(issue("outcome", BAD_OUTCOME)),
    }

    match object.get("diagnosis") {
        Some(Value::String(diagnosis)) if diagnosis.is_empty() => {
            issues.push(issue("diagnosis", TOO_SMALL_ONE));
        }
        Some(Value::String(diagnosis)) => {
            data.insert("diagnosis".to_string(), Value::String(diagnosis.clone()));
        }
        Some(other) => issues.push(issue("diagnosis", &invalid_type("string", Some(other)))),
        None => issues.push(issue("diagnosis", MISSING_STRING)),
    }

    if issues.is_empty() {
        Ok(Value::Object(data))
    } else {
        Err(issues)
    }
}

fn run(input: Value, host: &dyn ToolHost) -> ToolFuture<'_> {
    Box::pin(async move {
        let outcome = input["outcome"].as_str().unwrap_or_default();
        let diagnosis = input["diagnosis"].as_str().unwrap_or_default();
        let Some(item) = host.settle_ungraded(outcome, diagnosis) else {
            return util::fail(NO_UNGRADED);
        };
        if let Err(message) = util::log_quiz_progress(&item["input"], &item["result"], host) {
            return util::fail(message);
        }
        util::recompute_plan(host);
        ToolOutcome::ok(format!(
            "Recorded {outcome}. He sees the verdict and your diagnosis on the card. After partial or wrong, remediate and ask again; only a correct check passes the node."
        ))
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::lesson::artifact::slug_of_lesson;
    use crate::tools::fake::FakeHost;

    const DAG: &str = "graph TD\n  N1[\"Nodo 1: la prima cosa è vera\"] --> N2[\"Nodo 2: la seconda segue\"]";

    fn teach_config() -> Value {
        json!({"kind": "teach", "course": "demo", "model": "haiku", "ankiOptIn": false})
    }

    fn ungraded_item() -> Value {
        json!({
            "id": "q1",
            "kind": "quiz",
            "input": {
                "kind": "check",
                "type": "explain",
                "nodeId": "N1",
                "question": "Q",
                "explanation": "E",
            },
            "result": {
                "selected": [],
                "dontKnow": false,
                "confidence": 80,
                "text": "T",
            },
        })
    }

    #[tokio::test]
    async fn without_an_ungraded_quiz_it_is_an_error() {
        let host = FakeHost::new(teach_config());
        assert_eq!(
            host.call(&TOOL, json!({"outcome": "correct", "diagnosis": "D"}))
                .await,
            ToolOutcome::error(NO_UNGRADED)
        );
        assert!(host.progress().is_empty());
    }

    #[tokio::test]
    async fn grades_records_and_updates_the_plan() {
        let host = FakeHost::with_lesson(teach_config(), DAG);
        host.set_ungraded(Some(ungraded_item()));

        let out = host
            .call(&TOOL, json!({"outcome": "partial", "diagnosis": "D"}))
            .await;
        assert_eq!(
            out,
            ToolOutcome::ok(
                "Recorded partial. He sees the verdict and your diagnosis on the card. After partial or wrong, remediate and ask again; only a correct check passes the node."
            )
        );

        let slug = slug_of_lesson(&host.lesson_path().expect("a lesson"));
        assert_eq!(
            serde_json::to_string(&host.progress()[0]).unwrap(),
            format!(
                r#"{{"lessonSlug":"{slug}","nodeRefs":["N1"],"kind":"check","type":"explain","question":"Q","correct":false,"outcome":"partial","diagnosis":"D","dontKnow":false,"confidence":80}}"#
            )
        );
        assert_eq!(host.plan()["nodeStatus"]["N1"], json!("missed"));
        let items = host.items();
        let last = items.last().expect("an emitted item");
        assert_eq!(last["result"]["outcome"], json!("partial"));
        assert_eq!(last["result"]["diagnosis"], json!("D"));
        assert!(host.ungraded_quiz().is_none());

        assert_eq!(
            host.call(&TOOL, json!({"outcome": "correct", "diagnosis": "D2"}))
                .await,
            ToolOutcome::error(NO_UNGRADED)
        );
    }

    #[tokio::test]
    async fn a_correct_grade_passes() {
        let host = FakeHost::with_lesson(teach_config(), DAG);
        host.set_ungraded(Some(ungraded_item()));

        let out = host
            .call(&TOOL, json!({"outcome": "correct", "diagnosis": "Ottimo."}))
            .await;
        assert!(!out.is_error);
        assert_eq!(host.progress()[0]["correct"], json!(true));
        assert_eq!(host.progress()[0]["outcome"], json!("correct"));
    }

    #[test]
    fn invalid_input_uses_zods_text() {
        assert_eq!(
            (TOOL.validate)(&json!("nope")),
            Err(vec![
                "(input): Invalid input: expected object, received string".to_string()
            ])
        );
        assert_eq!(
            (TOOL.validate)(&json!({"outcome": "maybe", "diagnosis": ""})),
            Err(vec![
                "outcome: Invalid option: expected one of \"correct\"|\"partial\"|\"wrong\""
                    .to_string(),
                "diagnosis: Too small: expected string to have >=1 characters".to_string(),
            ])
        );
        assert_eq!(
            (TOOL.validate)(&json!({"outcome": "wrong"})),
            Err(vec![
                "diagnosis: Invalid input: expected string, received undefined".to_string(),
            ])
        );
        assert_eq!(
            (TOOL.validate)(&json!({"outcome": "wrong", "diagnosis": 42})),
            Err(vec![
                "diagnosis: Invalid input: expected string, received number".to_string(),
            ])
        );

        let cleaned = (TOOL.validate)(&json!({
            "diagnosis": "Perché manca un passaggio.",
            "outcome": "partial",
            "extra": true,
        }))
        .expect("valid");
        assert_eq!(
            serde_json::to_string(&cleaned).unwrap(),
            r#"{"outcome":"partial","diagnosis":"Perché manca un passaggio."}"#
        );
    }

    #[test]
    fn the_schema_file_is_the_tool_schema() {
        let file: Value = serde_json::from_str(include_str!("schemas/grade_answer.json"))
            .expect("the schema file parses");
        assert_eq!(
            serde_json::to_string(&(TOOL.schema)()).unwrap(),
            serde_json::to_string(&file).unwrap()
        );
        assert_eq!(
            (TOOL.schema)()["required"],
            json!(["outcome", "diagnosis"])
        );
    }
}
