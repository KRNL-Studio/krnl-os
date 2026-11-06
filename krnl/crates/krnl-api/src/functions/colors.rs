//! Colours and keys made from a name (lib/colors.ts).

const COLORS: [&str; 8] = ["#4f46e5", "#0e7490", "#15803d", "#b45309", "#be123c", "#7e22ce", "#1d4ed8", "#9f1239"];

/// The colour a name gets (pickColor): a 32-bit string hash, as JavaScript computes it.
pub fn pick_color(seed: &str) -> &'static str {
    let mut h: i32 = 0;
    for unit in seed.encode_utf16() {
        h = h.wrapping_mul(31).wrapping_add(unit as i32);
    }
    COLORS[(h.unsigned_abs() as usize) % COLORS.len()]
}

/// "Vale by ResumeGuru" -> "VBR" (projectKey).
pub fn project_key(name: &str) -> String {
    let upper: String = name
        .to_uppercase()
        .chars()
        .map(|c| if c.is_ascii_uppercase() || c.is_ascii_digit() { c } else { ' ' })
        .collect();
    let words: Vec<&str> = upper.split_whitespace().collect();
    match words.len() {
        0 => "PRJ".into(),
        1 => {
            let mut k: String = words[0].chars().take(3).collect();
            while k.len() < 2 {
                k.push('X');
            }
            k
        }
        _ => words.iter().take(3).filter_map(|w| w.chars().next()).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_and_keys_match_todays_backend() {
        // pickColor('Verify') and pickColor('Launch') as the TypeScript backend gave them (captured).
        assert_eq!(pick_color("Verify"), "#9f1239");
        assert_eq!(pick_color("Launch"), "#7e22ce");
        assert_eq!(project_key("Vale by ResumeGuru"), "VBR");
        assert_eq!(project_key("Launch"), "LAU");
        assert_eq!(project_key("x"), "XX");
        assert_eq!(project_key("!!"), "PRJ");
    }
}
