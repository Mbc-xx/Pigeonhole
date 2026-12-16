//! How an event repeats: one rule (iCalendar's RRULE, without its name) for both
//! services. Google keeps it as it is; Microsoft has a form of its own.

use super::time::{format_date, parse_date, weekday};
use serde::Deserialize;
use serde_json::{json, Value};

/// A rule as the editor writes it. Its UNTIL is a day ("UNTIL=20261231", included);
/// `until` is the end of that day as a moment in UTC, which Google wants for events with a time.
#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct Repeat {
    /// Empty: the event does not repeat.
    pub rule: String,
    #[serde(default)]
    pub until: String,
}

const DAYS: [(&str, &str); 7] = [
    ("MO", "monday"),
    ("TU", "tuesday"),
    ("WE", "wednesday"),
    ("TH", "thursday"),
    ("FR", "friday"),
    ("SA", "saturday"),
    ("SU", "sunday"),
];
const INDEXES: [(i32, &str); 5] = [(1, "first"), (2, "second"), (3, "third"), (4, "fourth"), (-1, "last")];

fn part<'a>(rule: &'a str, name: &str) -> Option<&'a str> {
    rule.split(';')
        .filter_map(|p| p.split_once('='))
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v)
}

impl Repeat {
    /// Google's lines for an event; `kept` are the other lines of the series (its
    /// left out days, say), which stay.
    pub fn google(&self, all_day: bool, kept: &Value) -> Value {
        let mut lines = Vec::new();
        if !self.rule.is_empty() {
            let rule: Vec<String> = self
                .rule
                .split(';')
                .map(|p| match p.split_once('=') {
                    Some(("UNTIL", _)) if !all_day && !self.until.is_empty() => format!("UNTIL={}", self.until),
                    _ => p.to_string(),
                })
                .collect();
            lines.push(json!(format!("RRULE:{}", rule.join(";"))));
            lines.extend(
                kept.as_array()
                    .into_iter()
                    .flatten()
                    .filter(|l| l.as_str().is_some_and(|l| !l.starts_with("RRULE")))
                    .cloned(),
            );
        }
        Value::Array(lines)
    }

    /// Microsoft's form, for a series whose first day is `start` ("2026-12-16…").
    /// None for a rule it cannot say.
    pub fn graph(&self, start: &str) -> Option<Value> {
        let date = start.get(..10)?;
        let first = parse_date(date)?;
        let rule = self.rule.as_str();
        let days: Vec<(i32, &str)> = part(rule, "BYDAY")
            .unwrap_or("")
            .split(',')
            .filter(|d| !d.is_empty())
            .map(|d| {
                let (n, code) = d.split_at_checked(d.len().checked_sub(2)?)?;
                let name = DAYS.iter().find(|(c, _)| *c == code)?.1;
                Some((if n.is_empty() { 0 } else { n.parse().ok()? }, name))
            })
            .collect::<Option<_>>()?;
        let names: Vec<&str> = days.iter().map(|d| d.1).collect();
        let number = |name: &str| part(rule, name).map(str::parse::<i32>).transpose().ok();
        let interval = number("INTERVAL")?.unwrap_or(1);
        // "The third Wednesday", written on the day or beside it.
        let nth = number("BYSETPOS")?.or(days.first().map(|d| d.0).filter(|n| *n != 0));
        let month_day = number("BYMONTHDAY")?.or(date[8..10].parse().ok())?;
        let month = number("BYMONTH")?.or(date[5..7].parse().ok())?;
        let (mut pattern, yearly) = match part(rule, "FREQ")? {
            "DAILY" if days.is_empty() => (json!({ "type": "daily" }), false),
            "WEEKLY" => {
                let own = DAYS[weekday(first) as usize - 1].1;
                let names = if names.is_empty() { vec![own] } else { names };
                let week = part(rule, "WKST").unwrap_or("MO");
                let week = DAYS.iter().find(|(c, _)| *c == week)?.1;
                (
                    json!({ "type": "weekly", "daysOfWeek": names, "firstDayOfWeek": week }),
                    false,
                )
            }
            kind @ ("MONTHLY" | "YEARLY") => {
                let yearly = kind == "YEARLY";
                let p = if days.is_empty() {
                    json!({ "type": if yearly { "absoluteYearly" } else { "absoluteMonthly" }, "dayOfMonth": month_day })
                } else {
                    let index = INDEXES.iter().find(|(n, _)| Some(*n) == nth)?.1;
                    json!({ "type": if yearly { "relativeYearly" } else { "relativeMonthly" }, "daysOfWeek": names, "index": index })
                };
                (p, yearly)
            }
            _ => return None,
        };
        pattern["interval"] = json!(interval);
        if yearly {
            pattern["month"] = json!(month);
        }
        let range = if let Some(n) = number("COUNT")? {
            json!({ "type": "numbered", "startDate": date, "numberOfOccurrences": n })
        } else if let Some(u) = part(rule, "UNTIL") {
            let end = format!("{}-{}-{}", u.get(..4)?, u.get(4..6)?, u.get(6..8)?);
            json!({ "type": "endDate", "startDate": date, "endDate": format_date(parse_date(&end)?) })
        } else {
            json!({ "type": "noEnd", "startDate": date })
        };
        Some(json!({ "pattern": pattern, "range": range }))
    }
}

/// The rule of a Google series: its first RRULE.
pub fn from_google(lines: &Value) -> String {
    lines
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|l| l.as_str()?.strip_prefix("RRULE:"))
        .next()
        .unwrap_or_default()
        .to_string()
}

/// Microsoft's form as a rule; empty when there is none.
pub fn from_graph(r: &Value) -> String {
    let p = &r["pattern"];
    let names = || {
        p["daysOfWeek"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|d| DAYS.iter().find(|(_, n)| d.as_str() == Some(n)).map(|(c, _)| *c))
            .collect::<Vec<_>>()
    };
    // One weekday carries its number ("3WE"); several share it.
    let nth = || {
        let n = INDEXES
            .iter()
            .find(|(_, i)| p["index"].as_str().unwrap_or("first") == *i)
            .map_or(1, |(n, _)| *n);
        match names()[..] {
            [one] => format!("BYDAY={n}{one}"),
            ref more => format!("BYDAY={};BYSETPOS={n}", more.join(",")),
        }
    };
    let (day, month) = (p["dayOfMonth"].as_i64().unwrap_or(1), p["month"].as_i64().unwrap_or(1));
    let mut rule = match p["type"].as_str().unwrap_or("") {
        "daily" => "FREQ=DAILY".to_string(),
        "weekly" => format!("FREQ=WEEKLY;BYDAY={}", names().join(",")),
        "absoluteMonthly" => format!("FREQ=MONTHLY;BYMONTHDAY={day}"),
        "relativeMonthly" => format!("FREQ=MONTHLY;{}", nth()),
        "absoluteYearly" => format!("FREQ=YEARLY;BYMONTH={month};BYMONTHDAY={day}"),
        "relativeYearly" => format!("FREQ=YEARLY;BYMONTH={month};{}", nth()),
        _ => return String::new(),
    };
    let interval = p["interval"].as_i64().unwrap_or(1);
    if interval > 1 {
        rule += &format!(";INTERVAL={interval}");
        // Where a week starts only tells when some weeks are skipped.
        let week = p["firstDayOfWeek"].as_str().unwrap_or("sunday");
        if let Some((c, _)) = DAYS[1..].iter().find(|(_, n)| p["type"] == "weekly" && *n == week) {
            rule += &format!(";WKST={c}");
        }
    }
    match r["range"]["type"].as_str() {
        Some("endDate") => {
            let end = r["range"]["endDate"].as_str().unwrap_or_default().replace('-', "");
            rule += &format!(";UNTIL={end}");
        }
        Some("numbered") => rule += &format!(";COUNT={}", r["range"]["numberOfOccurrences"].as_i64().unwrap_or(1)),
        _ => {}
    }
    rule
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_go_to_microsoft_and_back() {
        for rule in [
            "FREQ=DAILY",
            "FREQ=DAILY;INTERVAL=3;COUNT=10",
            "FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20270131",
            "FREQ=WEEKLY;BYDAY=WE;INTERVAL=2;WKST=SU",
            "FREQ=MONTHLY;BYMONTHDAY=16",
            "FREQ=MONTHLY;BYDAY=3WE",
            "FREQ=MONTHLY;BYDAY=-1FR;INTERVAL=2",
            "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1",
            "FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=16",
            "FREQ=YEARLY;BYMONTH=12;BYDAY=3WE",
        ] {
            let r = Repeat {
                rule: rule.into(),
                until: String::new(),
            };
            let g = r.graph("2026-12-16T09:00:00").unwrap_or_else(|| panic!("{rule}"));
            assert_eq!(from_graph(&g), rule, "{g}");
        }
    }

    #[test]
    fn what_a_rule_leaves_out_comes_from_its_first_day() {
        let r = |rule: &str| {
            Repeat {
                rule: rule.into(),
                until: String::new(),
            }
            .graph("2026-12-16")
        };
        let weekly = r("FREQ=WEEKLY").unwrap();
        assert_eq!(weekly["pattern"]["daysOfWeek"], json!(["wednesday"]));
        assert_eq!(weekly["pattern"]["firstDayOfWeek"], "monday");
        let yearly = r("FREQ=YEARLY").unwrap();
        assert_eq!(
            (&yearly["pattern"]["month"], &yearly["pattern"]["dayOfMonth"]),
            (&json!(12), &json!(16))
        );
        assert!(
            r("FREQ=HOURLY").is_none() && r("FREQ=MONTHLY;BYDAY=5WE").is_none() && r("FREQ=WEEKLY;BYDAY=è").is_none()
        );
    }

    #[test]
    fn google_gets_the_end_as_a_moment_and_keeps_the_other_lines() {
        let r = Repeat {
            rule: "FREQ=WEEKLY;BYDAY=WE;UNTIL=20261231".into(),
            until: "20261231T225959Z".into(),
        };
        let old = json!(["EXDATE;TZID=Europe/Rome:20261223T090000", "RRULE:FREQ=DAILY"]);
        assert_eq!(
            r.google(false, &old),
            json!([
                "RRULE:FREQ=WEEKLY;BYDAY=WE;UNTIL=20261231T225959Z",
                "EXDATE;TZID=Europe/Rome:20261223T090000"
            ])
        );
        assert_eq!(
            r.google(true, &Value::Null),
            json!(["RRULE:FREQ=WEEKLY;BYDAY=WE;UNTIL=20261231"])
        );
        assert_eq!(Repeat::default().google(false, &old), json!([]));
        assert_eq!(from_google(&old), "FREQ=DAILY");
    }
}
