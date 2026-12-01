//! Whether an email is important: the same rule as `importance()` in the
//! interface (board.js), for the accounts that are not open, whose unread
//! important emails are counted here.

use crate::message::Card;
use crate::settings::Settings;
use std::collections::BTreeSet;

pub struct Importance {
    /// The account's address and its aliases, lowercased.
    me: String,
    my_addresses: Vec<String>,
    /// Addresses and `@domain`s, lowercased (the settings keep them so).
    allow: Vec<String>,
    block: Vec<String>,
    only_to_me: bool,
    same_domain: bool,
    /// People you have written to.
    known: BTreeSet<String>,
    /// The address book.
    contacts: BTreeSet<String>,
}

fn domain_of(address: &str) -> &str {
    address.rfind('@').map(|at| &address[at..]).unwrap_or("")
}

impl Importance {
    pub fn new(settings: &Settings, me: &str, known: BTreeSet<String>, contacts: BTreeSet<String>) -> Importance {
        let lower = |v: &[String]| {
            v.iter()
                .map(|x| x.trim().to_lowercase())
                .filter(|x| !x.is_empty())
                .collect()
        };
        Importance {
            me: me.trim().to_lowercase(),
            my_addresses: lower(&settings.my_addresses),
            allow: lower(&settings.important_allow),
            block: lower(&settings.important_block),
            only_to_me: settings.only_to_me,
            same_domain: settings.important_same_domain,
            known,
            contacts,
        }
    }

    /// Your own rule for an address (Some(true) = always, Some(false) = never);
    /// an address rule wins over a domain rule.
    fn rule(&self, address: &str) -> Option<bool> {
        let domain = domain_of(address);
        let has = |list: &[String], x: &str| !x.is_empty() && list.iter().any(|p| p == x);
        if has(&self.block, address) {
            Some(false)
        } else if has(&self.allow, address) {
            Some(true)
        } else if has(&self.block, domain) {
            Some(false)
        } else if has(&self.allow, domain) {
            Some(true)
        } else {
            None
        }
    }

    fn sent_to_me(&self, card: &Card) -> bool {
        let to = if card.to_only.is_empty() {
            &card.to
        } else {
            &card.to_only
        };
        let to: Vec<String> = to.split(',').map(|a| a.trim().to_lowercase()).collect();
        std::iter::once(&self.me)
            .chain(&self.my_addresses)
            .any(|a| to.contains(a))
    }

    pub fn is_important(&self, card: &Card) -> bool {
        let from = card.from_address.trim().to_lowercase();
        if let Some(rule) = self.rule(&from) {
            return rule;
        }
        if card.automated {
            return false;
        }
        if !from.is_empty() && from == self.me {
            return true;
        }
        if self.only_to_me && !self.sent_to_me(card) {
            return false;
        }
        self.known.contains(&from)
            || self.contacts.contains(&from)
            || (self.same_domain && !from.is_empty() && domain_of(&from) == domain_of(&self.me))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(from: &str, to: &str, automated: bool) -> Card {
        Card {
            from_address: from.into(),
            to: to.into(),
            to_only: to.into(),
            automated,
            ..Card::default()
        }
    }

    fn rule(settings: Settings) -> Importance {
        Importance::new(
            &settings,
            "me@work.example",
            ["anna@client.example".to_string()].into(),
            ["bob@friends.example".to_string()].into(),
        )
    }

    #[test]
    fn newsletters_and_strangers_are_not_important_people_you_know_are() {
        let r = rule(Settings::default());
        assert!(
            !r.is_important(&card("news@shop.example", "me@work.example", true)),
            "a newsletter"
        );
        assert!(
            !r.is_important(&card("someone@else.example", "me@work.example", false)),
            "a stranger"
        );
        assert!(
            r.is_important(&card("Anna@Client.example", "me@work.example", false)),
            "written to"
        );
        assert!(
            r.is_important(&card("bob@friends.example", "me@work.example", false)),
            "a contact"
        );
        assert!(
            r.is_important(&card("carl@work.example", "me@work.example", false)),
            "a colleague"
        );
        let no_colleagues = rule(Settings {
            important_same_domain: false,
            ..Settings::default()
        });
        assert!(!no_colleagues.is_important(&card("carl@work.example", "me@work.example", false)));
    }

    #[test]
    fn your_rules_come_first_an_address_before_its_domain() {
        let r = rule(Settings {
            important_allow: vec!["@shop.example".into(), "boss@big.example".into()],
            important_block: vec!["anna@client.example".into(), "@big.example".into()],
            ..Settings::default()
        });
        assert!(
            r.is_important(&card("news@shop.example", "x@y.example", true)),
            "always, even automated"
        );
        assert!(
            !r.is_important(&card("anna@client.example", "me@work.example", false)),
            "never, even if known"
        );
        assert!(
            r.is_important(&card("boss@big.example", "me@work.example", false)),
            "the address wins"
        );
        assert!(!r.is_important(&card("other@big.example", "me@work.example", false)));
    }

    #[test]
    fn only_to_me_leaves_out_copies() {
        let r = rule(Settings {
            only_to_me: true,
            my_addresses: vec!["Alias@Work.example".into()],
            ..Settings::default()
        });
        assert!(
            !r.is_important(&card("anna@client.example", "team@work.example", false)),
            "only in Cc"
        );
        assert!(
            r.is_important(&card("anna@client.example", "alias@work.example", false)),
            "an alias in To"
        );
    }
}
