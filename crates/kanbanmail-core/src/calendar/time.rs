//! Dates and times as the calendar services write them, without a date library:
//! RFC 3339 moments ("2026-12-10T09:00:00+01:00"), Graph's moments without an
//! offset (UTC when asked so), and wall-clock times to be shifted by whole seconds.

/// Days since 1970-01-01 of a date of the proleptic Gregorian calendar.
pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = m as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// The date of a number of days since 1970-01-01.
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn num(s: &str) -> Option<i64> {
    (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .then(|| s.parse().ok())
        .flatten()
}

/// "2026-12-10" → days since 1970.
pub fn parse_date(s: &str) -> Option<i64> {
    let s = s.get(..10)?;
    let (y, m, d) = (num(&s[0..4])?, num(&s[5..7])?, num(&s[8..10])?);
    (s.as_bytes()[4] == b'-' && s.as_bytes()[7] == b'-' && (1..=12).contains(&m) && (1..=31).contains(&d))
        .then(|| days_from_civil(y, m as u32, d as u32))
}

/// "2026-12-10T09:00:00(.fraction)(Z|±hh:mm)" → seconds since 1970. Without an
/// offset the time is read as UTC (Graph, asked for UTC, writes it so).
pub fn parse_moment(s: &str) -> Option<i64> {
    let s = s.trim();
    let days = parse_date(s)?;
    let rest = s.get(10..)?;
    let rest = rest.strip_prefix('T').or(rest.strip_prefix(' '))?;
    let (h, mi) = (num(rest.get(0..2)?)?, num(rest.get(3..5)?)?);
    let mut i = 5;
    let mut sec = 0;
    if rest.as_bytes().get(5) == Some(&b':') {
        sec = num(rest.get(6..8)?)?;
        i = 8;
    }
    let mut tail = &rest[i..];
    if let Some(t) = tail.strip_prefix('.') {
        tail = t.trim_start_matches(|c: char| c.is_ascii_digit());
    }
    let offset = match tail {
        "" | "Z" | "z" => 0,
        t if (t.starts_with('+') || t.starts_with('-')) && t.len() >= 6 => {
            let sign = if t.starts_with('-') { -1 } else { 1 };
            sign * (num(&t[1..3])? * 3600 + num(&t[4..6])? * 60)
        }
        _ => return None,
    };
    Some(days * 86400 + h * 3600 + mi * 60 + sec - offset)
}

/// The wall-clock part of a moment, ignoring any offset: "2026-12-10T09:00:00".
pub fn wall_clock(s: &str) -> Option<String> {
    let s = s.trim();
    let base = s.get(..19)?;
    parse_moment(base).map(|_| base.to_string())
}

/// Seconds since 1970 as "2026-12-10T09:00:00" (UTC, no offset written).
pub fn format_naive(t: i64) -> String {
    let days = t.div_euclid(86400);
    let secs = t.rem_euclid(86400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}",
        secs / 3600,
        secs % 3600 / 60,
        secs % 60
    )
}

pub fn format_utc(t: i64) -> String {
    format!("{}Z", format_naive(t))
}

pub fn format_date(days: i64) -> String {
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

/// A wall-clock time moved by some seconds: "2026-12-10T09:00:00" + 3600 → "…T10:00:00".
pub fn shift_wall_clock(s: &str, by: i64) -> Option<String> {
    let t = parse_moment(s.get(..19)?)?;
    Some(format_naive(t + by))
}

/// 1 = Monday … 7 = Sunday.
pub fn weekday(days: i64) -> u8 {
    // 1970-01-01 was a Thursday.
    ((days + 3).rem_euclid(7) + 1) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_go_both_ways() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(days_from_civil(2026, 12, 10), 20797);
        for z in [-1000, 0, 59, 20797, 30000] {
            let (y, m, d) = civil_from_days(z);
            assert_eq!(days_from_civil(y, m, d), z);
        }
        assert_eq!(format_date(20797), "2026-12-10");
        assert_eq!(parse_date("2026-02-29x"), Some(days_from_civil(2026, 2, 29)));
        assert_eq!(parse_date("2026/12/10"), None);
    }

    #[test]
    fn moments_of_both_services_are_read() {
        let base = days_from_civil(2026, 12, 10) * 86400 + 9 * 3600;
        assert_eq!(parse_moment("2026-12-10T09:00:00Z"), Some(base));
        assert_eq!(parse_moment("2026-12-10T10:00:00+01:00"), Some(base));
        assert_eq!(parse_moment("2026-12-10T04:00:00-05:00"), Some(base));
        // Graph, asked for UTC: seven decimals and no offset.
        assert_eq!(parse_moment("2026-12-10T09:00:00.0000000"), Some(base));
        assert_eq!(parse_moment("2026-12-10T09:00"), Some(base));
        assert_eq!(parse_moment("2026-12-10"), None);
        assert_eq!(parse_moment("2026-12-10T09:00:00 Rome"), None);
        assert_eq!(format_utc(base), "2026-12-10T09:00:00Z");
    }

    #[test]
    fn wall_clocks_shift_across_days_and_months() {
        assert_eq!(
            shift_wall_clock("2026-12-31T23:30:00", 3600).unwrap(),
            "2027-01-01T00:30:00"
        );
        assert_eq!(
            shift_wall_clock("2026-03-01T00:15:00.0000000", -1800).unwrap(),
            "2026-02-28T23:45:00"
        );
        assert_eq!(wall_clock("2026-12-10T10:00:00+01:00").unwrap(), "2026-12-10T10:00:00");
    }

    #[test]
    fn weekdays_start_on_monday() {
        assert_eq!(weekday(days_from_civil(2026, 12, 7)), 1);
        assert_eq!(weekday(days_from_civil(2026, 12, 13)), 7);
        assert_eq!(weekday(0), 4);
    }
}
