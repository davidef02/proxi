//! Fill-in quiz text: one blank per run of three or more underscores.

/// Split `text` on maximal runs of three or more `_`, returning the segments between blanks.
pub fn split_blanks(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'_' {
            let run_start = i;
            while i < bytes.len() && bytes[i] == b'_' {
                i += 1;
            }
            if i - run_start >= 3 {
                out.push(&text[start..run_start]);
                start = i;
            }
        } else {
            i += 1;
        }
    }
    out.push(&text[start..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_blanks_splits_on_runs_of_three_or_more_underscores() {
        assert_eq!(split_blanks("a ___ b ____ c"), vec!["a ", " b ", " c"]);
        assert_eq!(split_blanks("a__b"), vec!["a__b"]);
        assert_eq!(split_blanks("___"), vec!["", ""]);
        assert_eq!(split_blanks(""), vec![""]);
        assert_eq!(split_blanks("x______y"), vec!["x", "y"]);
        assert_eq!(split_blanks("è ___"), vec!["è ", ""]);
    }
}
