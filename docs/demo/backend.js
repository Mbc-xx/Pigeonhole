// Pigeonhole demo: a fake backend with fictional people and companies, so the
// real interface (app/ui) runs in a browser for screenshots and the video tour.
// Loaded before the app's scripts; it stands in for Tauri's `invoke` and `listen`.
(() => {
  const NOW = Math.floor(Date.now() / 1000);
  const H = 3600, D = 86400;
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const at = (daysAgo, hh, mm = 0) => Math.floor(+midnight / 1000) - daysAgo * D + hh * H + mm * 60;
  const ME = "jane@example.com";
  let uid = 100;
  const card = (from, from_address, subject, date, preview, more = {}) => ({
    uid: ++uid, from, from_address, subject, date, preview, flagged: false, seen: true, has_attachments: false,
    message_id: `<demo${uid}@mail.example>`, automated: false, thread_refs: [], to: ME, to_only: ME, size: 40000, ...more,
  });

  // ---------- the emails ----------
  const kickoff = card("Tom Becker", "tom@becker.example", "Website redesign kickoff", at(11, 9, 40), "Let's meet on Thursday at 10 to go through the brief and agree on the first milestones.");
  const thursday = card("Jane Doe", ME, "Re: Website redesign kickoff", at(11, 11, 5), "Thursday works for me. I'll bring the brief and the budget, can you bring the moodboard?", { to: "tom@becker.example", thread_refs: [kickoff.message_id] });
  const quote = card("Jane Doe", ME, "Signed quote for the kitchen works", at(4, 16, 5), "Hello Daniel, could you send back the signed quote? We would like to book the first week of January.", { to: "daniel@park-interiors.example" });
  const proposal = card("Jane Doe", ME, "Proposal for the Acme website", at(14, 11, 20), "Hi Rachel, as promised here is our proposal for the new website, with the timeline and the costs of each phase.", { has_attachments: true, to: "rachel@acme.example" });
  const designLink = card("Tom Becker", "tom@becker.example", "Design review on Monday: the Meet link", at(3, 17, 12), "Here is the link for the design review: https://meet.google.com/kfr-zbqt-wnd — we'll go through the new home page and the mobile menu.", { thread_refs: [kickoff.message_id] });
  const data = {
    INBOX: [
      card("Emma Clarke", "emma@northwind.example", "Q4 budget review: slides for Tuesday", at(0, 16, 59), "Hi Jane, here are the slides for Tuesday. Could you check the numbers on page 4 before I send them to the board?", { seen: false, flagged: true, has_attachments: true }),
      card("Tom Becker", "tom@becker.example", "Re: Website redesign kickoff", at(0, 16, 31), "Perfect. I've booked the meeting room and shared the moodboard, have a look when you can.", { seen: false, has_attachments: true, thread_refs: [kickoff.message_id, thursday.message_id] }),
      card("Rachel Green", "rachel@acme.example", "Re: Proposal for the Acme website", at(0, 14, 11), "Thanks Jane, the team loved it. Two small questions on phase 2 before we sign: can the launch move to March?", { seen: false, thread_refs: [proposal.message_id] }),
      card("Liam O'Connor", "liam@oconnor-legal.example", "Contract draft v3", at(0, 12, 11), "Attached the third draft with your comments addressed. The only open point is the notice period in clause 7.", { seen: false, has_attachments: true }),
      card("Sofia Russo", "sofia@russo.example", "Dinner on Friday?", at(0, 8, 11), "We're thinking of the new place near the river, 8 pm. Let me know if you and Mark can make it!"),
      card("Northwind Travel", "bookings@northwind-travel.example", "Your trip to Lisbon is confirmed", at(1, 10, 2), "Booking reference NWT-48213. Your boarding passes and hotel voucher are attached.", { has_attachments: true, automated: true }),
      card("Priya Nair", "priya@example.com", "Re: Hiring plan for 2027", at(1, 9, 30), "I've added the two junior roles to the sheet. Can we review the budget impact together next week?"),
      card("The Weekly Design", "hello@weeklydesign.example", "Ten small details that make an interface feel fast", at(2, 7, 0), "This week: skeleton screens, optimistic updates and why 100 ms matters.", { automated: true }),
      card("Hannah Wright", "hannah@example.com", "Photos from the offsite", at(3, 18, 40), "Finally sorted them! The group photo by the lake is my favourite.", { has_attachments: true }),
    ],
    "INBOX.Todo": [
      card("Mark Lewis", "mark@orion.example", "Please sign the NDA by Friday", at(1, 11, 0), "The NDA for the Orion project is attached. Legal needs it back signed by Friday noon.", { flagged: true, has_attachments: true }),
      card("Daniel Park", "daniel@park-interiors.example", "Quote for the new office chairs", at(0, 15, 11), "As promised, the quote for 14 chairs. Prices hold until the end of the month.", { seen: false }),
      card("Finance Team", "finance@example.com", "October expense report", at(2, 9, 0), "Friendly reminder: expense reports for October are due on the 5th. Receipts can be uploaded in the portal."),
      card("Alex Kim", "alex@example.com", "Review: new onboarding screens", at(1, 18, 20), "I've uploaded the new onboarding flow. Most changes are on screens 2 and 3, the rest is copy."),
    ],
    "INBOX.Waiting": [kickoff, quote, proposal],
    "INBOX.Done": [
      card("Olivia Brown", "olivia@brown.example", "Thanks, all set!", at(11, 10, 0), "Got everything, the documents are perfect. Thanks again for the quick turnaround."),
      card("Ben Carter", "ben@example.com", "Meeting notes, 21 October", at(15, 17, 0), "Decisions: launch moved to Q1, Emma owns the budget, next review on 4 November."),
    ],
    "INBOX.Archive": [designLink,
      card("Emma Clarke", "emma@northwind.example", "Budget planning 2027: first numbers", at(20, 9, 15), "A first pass at next year's budget, by team. Nothing final yet."),
      card("Priya Nair", "priya@example.com", "Interview schedule", at(25, 13, 0), "The candidates for the design role, with the times that work for them."),
    ],
    "INBOX.Sent": [thursday,
      card("Jane Doe", ME, "Re: Contract draft v2", at(6, 10, 0), "Thanks Liam, a few comments in the attached copy, mostly on clause 7.", { to: "liam@oconnor-legal.example" }),
    ],
    "INBOX.Drafts": [],
    "INBOX.Trash": [],
    "INBOX.Junk": [],
  };
  const bodies = {
    [data.INBOX[0].uid]: "Hi Jane, here are the slides for Tuesday. Could you check the numbers on page 4 before I send them to the board?\n\nWe meet on Google Meet: https://meet.google.com/pqa-mhxn-tre\n\nThanks,\nEmma",
    [data.INBOX[2].uid]: "Thanks Jane, the team loved it. Two small questions on phase 2 before we sign: can the launch move to March?\n\nThanks,\nRachel",
  };
  const notes = { next: { [data["INBOX.Todo"][3].message_id.slice(1, -1)]: "Check screens 2 and 3 before Monday" }, todo_order: [0, 2, 3].map((i) => data["INBOX.Todo"][i].message_id.slice(1, -1)) };

  const all = () => Object.entries(data).flatMap(([folder, list]) => list.map((c) => ({ folder, card: { ...c } })));
  const find = (folder, u) => (data[folder] || []).find((c) => c.uid === u) || Object.values(data).flat().find((c) => c.uid === u);
  const take = (folder, uids) => {
    const moved = (data[folder] || []).filter((c) => uids.includes(c.uid));
    data[folder] = (data[folder] || []).filter((c) => !uids.includes(c.uid));
    return moved;
  };
  const threadOf = (ids) => {
    const want = new Set(ids.filter(Boolean));
    let grown = true;
    let found = [];
    while (grown) {
      found = all().filter((e) => want.has(e.card.message_id) || e.card.thread_refs.some((r) => want.has(r)));
      grown = false;
      for (const e of found) for (const id of [e.card.message_id, ...e.card.thread_refs]) if (!want.has(id)) (want.add(id), (grown = true));
    }
    return found.sort((a, b) => a.card.date - b.card.date);
  };
  const message = (c) => {
    const text = bodies[c.uid] || c.preview;
    const html = text.split("\n\n").map((p) => `<p>${p.replace(/\n/g, "<br>").replace(/(https:\/\/\S+)/g, '<a href="$1">$1</a>')}</p>`).join("");
    return {
      from: c.from, reply_address: c.from_address, to: c.to, all_recipients: [c.to], cc: "", bcc: "",
      message_id: c.message_id, in_reply_to: c.thread_refs.at(-1) || null, references: c.thread_refs, subject: c.subject, date: c.date,
      text, text_main: text, html, html_main: html, has_remote_content: false, invite: null, removed: [],
      attachments: c.has_attachments ? [{ index: 0, name: c.subject.includes("NDA") ? "Orion NDA.pdf" : "document.pdf", size: 284000, mime: "application/pdf" }] : [],
    };
  };
  const day0 = (k) => (k ? Math.floor(+new Date(k + "T00:00:00") / 1000) : null);
  const has = (text, list) => list.every((w) => text.toLowerCase().includes(w.toLowerCase()));
  const search = (q, inBody) => {
    if (!(q.words || []).length && !(q.subject || []).length && !(q.from || []).length && !(q.to || []).length) return [];
    const since = day0(q.since), before = day0(q.before);
    return all().filter(({ card: c }) =>
      has(`${c.from} ${c.from_address} ${c.to} ${c.subject} ${inBody !== false ? c.preview + " " + (bodies[c.uid] || "") : ""}`, q.words || []) &&
      has(c.subject, q.subject || []) && has(`${c.from} ${c.from_address}`, q.from || []) && has(c.to, q.to || []) &&
      (!since || c.date >= since) && (!before || c.date < before));
  };

  // ---------- the calendars ----------
  const G = "calendar:google:jane@example.com";
  const M = "calendar:microsoft:jane@acme-studio.example";
  const monday = new Date(midnight); monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const day = (n) => { const d = new Date(monday); d.setDate(d.getDate() + n); return d; };
  const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  let evId = 0;
  const ev = (conn, calendar, n, from, to, title, more = {}) => ({
    conn, calendar, id: "e" + ++evId, title, location: "", notes: "", start: Math.floor(+day(n) / 1000) + from * H, end: Math.floor(+day(n) / 1000) + to * H,
    all_day: false, start_date: "", end_date: "", status: "confirmed", free: false, meet_url: "", meet_kind: "", attendees: [], organizer: ME, organizer_name: "Jane Doe",
    i_organize: true, my_response: "", series: null, ical_uid: "demo-" + evId, web_link: "", ...more,
  });
  const allDay = (conn, calendar, n, days, title, more = {}) => ({ ...ev(conn, calendar, n, 0, 0, title, more), all_day: true, start_date: key(day(n)), end_date: key(day(n + days)) });
  const guests = (...names) => names.map(([name, email, response = "accepted"]) => ({ name, email, response, organizer: false, me: false }));
  const meet = (code) => ({ meet_url: `https://meet.google.com/${code}`, meet_kind: "meet" });
  const teams = (id) => ({ meet_url: `https://teams.microsoft.com/l/meetup-join/19%3ameeting_${id}%40thread.v2/0`, meet_kind: "teams" });
  const events = [];
  for (let n = -14; n < 28; n++) {
    const wd = (day(n).getDay() + 6) % 7;
    if (wd < 5) events.push(ev(M, "work", n, 9.5, 9.75, "Team stand-up", { series: "standup", ...teams("ZjM4N2Q1YTgtMmE0Ny00ZTk"), notes: "Fifteen minutes: yesterday, today, anything blocking." }));
  }
  events.push(
    ev(M, "work", 3, 10, 11, "Website redesign kickoff", { ...teams("NmE2OGQ4ZTUtYjg3MS00MjA"), location: "Room Atlas", attendees: guests(["Tom Becker", "tom@becker.example"], ["Alex Kim", "alex@example.com", "tentative"]), notes: "Brief, milestones and who does what. Tom brings the moodboard." }),
    ev(G, "primary", 8, 14, 15, "Q4 budget review", { ...meet("pqa-mhxn-tre"), attendees: guests(["Emma Clarke", "emma@northwind.example"], ["Ben Carter", "ben@example.com"]), notes: "Slides from Emma. Check the numbers on page 4 before the board sees them." }),
    ev(G, "primary", 7, 11, 12, "Design review", { ...meet("kfr-zbqt-wnd"), organizer: "tom@becker.example", organizer_name: "Tom Becker", i_organize: false, my_response: "accepted", attendees: [...guests(["Tom Becker", "tom@becker.example"]), { name: "Jane Doe", email: ME, response: "accepted", organizer: false, me: true }], notes: "The new home page and the mobile menu." }),
    ev(G, "primary", 1, 12.5, 13.5, "Lunch with Sofia", { location: "Riverside Café" }),
    ev(M, "work", 1, 15, 16, "Hiring plan sync", { ...teams("Yjc2MzE0ZDAtNDQ1Ni00ODk"), attendees: guests(["Priya Nair", "priya@example.com"]), notes: "Two junior roles for 2027 and what they do to the budget." }),
    ev(M, "work", 2, 11, 12, "Contract review with Liam", { ...teams("MGQ3ZTg5YTEtZmI0Mi00YzE"), attendees: guests(["Liam O'Connor", "liam@oconnor-legal.example"]), notes: "Clause 7: the notice period." }),
    ev(G, "primary", 2, 16, 16.5, "Call with Daniel: office chairs", { location: "Phone" }),
    ev(M, "work", 4, 10.5, 11, "Quick check: NDA for Orion", { attendees: guests(["Mark Lewis", "mark@orion.example"]) }),
    ev(G, "primary", 4, 13, 14, "Onboarding screens walkthrough", { ...meet("dvh-qwke-ups"), attendees: guests(["Alex Kim", "alex@example.com"]) }),
    ev(G, "primary", 4, 19, 21.5, "Dinner by the river", { location: "Osteria del Fiume", notes: "Sofia, Mark and the others." }),
    ev(M, "work", 0, 14, 15.5, "Acme website: phase 2", { ...teams("ODk0YjFjMjMtNzY1Zi00NjE"), attendees: guests(["Rachel Green", "rachel@acme.example"]) }),
    ev(G, "primary", -4, 10, 11, "Budget planning 2027", { ...meet("wmc-ytrq-hza"), notes: "First numbers by team. Emma owns the budget." }),
    ev(M, "work", 15, 10, 12, "Board meeting: budget 2027", { location: "Main office, 4th floor", notes: "Final budget and the hiring plan." }),
    ev(G, "primary", 9, 9, 10, "Dentist", { location: "Via Roma 12", free: false }),
    ev(M, "work", 8, 14, 15, "Acme: launch plan for March", { ...teams("Y2E1NmYzZjItOTk4Yi00OGQ"), attendees: guests(["Rachel Green", "rachel@acme.example"]) }),
    ev(G, "primary", -11, 16, 16.5, "Budget check-in with Emma", { ...meet("hbn-rkwe-pzu") }),
    ev(G, "primary", 3, 15.5, 16, "Budget check-in with Emma", { ...meet("hbn-rkwe-pzu") }),
    ev(G, "primary", 17, 16, 16.5, "Budget check-in with Emma", { ...meet("hbn-rkwe-pzu") }),
    allDay(G, "holidays", 13, 1, "Christmas Day"),
    allDay(G, "primary", 18, 4, "Lisbon", { notes: "Booking NWT-48213" }),
  );
  const calendars = [
    { conn: G, id: "primary", name: "Jane", color: "#4f8fd6", read_only: false, primary: true, meet: "meet", meet_provider: "hangoutsMeet" },
    { conn: G, id: "holidays", name: "Holidays", color: "#2fa37a", read_only: true, primary: false, meet: "", meet_provider: "" },
    { conn: M, id: "work", name: "Acme Studio", color: "#d4558a", read_only: false, primary: true, meet: "teams", meet_provider: "teamsForBusiness" },
  ];
  const calSettings = {
    connections: [{ provider: "gmail", email: "jane@example.com" }, { provider: "microsoft", email: "jane@acme-studio.example" }],
    calendars: {}, default_calendar: `${G}|primary`, work_from: "09:00", work_to: "18:00", work_days: [1, 2, 3, 4, 5],
    reminder_minutes: 0, count_maybe: true, slot_minutes: 60,
  };
  const snap = () => ({ calendars, events: events.map((e) => ({ ...e })), errors: [], synced: NOW });

  const SETTINGS = {
    email: ME, display_name: "Jane Doe", smtp_server: "smtp.example.com", smtp_port: 465, mark_read_after_seconds: 2, signature: "Jane", signature_html: "",
    use_system_contacts: false, load_remote_images: false, important_allow: [], important_block: [], important_same_domain: true, default_bcc: "",
    group_threads: true, folders: [], rules: [], notify: "important", theme: "dark", zoom: 100, undo_seconds: 8, undo_send_seconds: 5, senders: [],
  };
  const settings = structuredClone(SETTINGS);
  const COLUMNS = [["Inbox", "INBOX"], ["Todo", "INBOX.Todo"], ["Waiting", "INBOX.Waiting"], ["Done", "INBOX.Done"]];
  const handlers = {
    oauth_providers: () => ["gmail", "microsoft"],
    get_status: () => ({ configured: true, id: ME, email: ME, server: "imap.example.com", provider: "other", oauth: false }),
    list_accounts: () => [
      { id: ME, email: ME, server: "imap.example.com", label: "Work", color: "#4f8fd6" },
      { id: "home@example.org", email: "home@example.org", server: "imap.example.org", label: "Home", color: "#2fa37a" },
    ],
    account_unread: ({ id }) => (id === ME ? 4 : 12),
    get_settings: () => structuredClone(settings),
    save_settings: ({ settings: s }) => void Object.assign(settings, s),
    open_board: () => ({ columns: COLUMNS.map(([name, folder]) => ({ name, folder })), config_path: "~/board.toml", can_idle: true, limit: 200 }),
    list_folders: () => [["INBOX", "Inbox", "inbox"], ["INBOX.Archive", "Archive", "archive"], ["INBOX.Trash", "Trash", "trash"], ["INBOX.Drafts", "Drafts", "drafts"], ["INBOX.Sent", "Sent", "sent"], ["INBOX.Junk", "Junk", "junk"], ["INBOX.Todo", "Todo", ""], ["INBOX.Waiting", "Waiting", ""], ["INBOX.Done", "Done", ""]]
      .map(([name, label, kind]) => ({ name, label, kind, depth: 0, selectable: true, unseen: (data[name] || []).filter((c) => !c.seen).length })),
    folder_unseen: ({ folders }) => Object.fromEntries(folders.map((f) => [f, (data[f] || []).filter((c) => !c.seen).length])),
    load_column: ({ folder, limit }) => (data[folder] || []).slice(0, limit || 200).map((c) => ({ ...c })),
    cached_column: ({ folder }) => (data[folder] || []).map((c) => ({ ...c })),
    load_all_mail: () => all().sort((a, b) => b.card.date - a.card.date),
    cached_all_mail: () => all().sort((a, b) => b.card.date - a.card.date),
    read_message: ({ folder, uid: u }) => message(find(folder, u)),
    load_thread: ({ message_id, references }) => threadOf([message_id, ...(references || [])]),
    local_thread: ({ message_id, references }) => threadOf([message_id, ...(references || [])]),
    set_seen: ({ folder, uid: u, seen }) => { const c = find(folder, u); if (c) c.seen = seen; return true; },
    set_seen_many: ({ folder, uids, seen }) => { for (const c of data[folder] || []) if (uids.includes(c.uid)) c.seen = seen; return true; },
    set_pin: ({ folder, uid: u, pinned }) => { const c = find(folder, u); if (c) c.flagged = pinned; return true; },
    move_cards: ({ from, to, uids }) => { (data[to] ||= []).unshift(...take(from, uids)); return true; },
    file_cards: ({ folder, uids, kind }) => { const to = kind === "trash" ? "INBOX.Trash" : kind === "junk" ? "INBOX.Junk" : "INBOX.Archive"; (data[to] ||= []).unshift(...take(folder, uids)); return to; },
    undo_move: ({ message_id, now_in, back_to }) => { const c = (data[now_in] || []).find((x) => x.message_id === message_id); if (c) (data[back_to] ||= []).unshift(...take(now_in, [c.uid])); return null; },
    ensure_folder: ({ name }) => name || "INBOX.Archive",
    list_tasks: () => [], list_snoozed: () => [],
    known_senders: () => ["rachel@acme.example", "tom@becker.example", "emma@northwind.example", "liam@oconnor-legal.example", "daniel@park-interiors.example", "mark@orion.example", "priya@example.com", "alex@example.com", "olivia@brown.example", "ben@example.com", "sofia@russo.example"],
    list_notes: () => structuredClone(notes),
    set_next_step: ({ id, text }) => ((notes.next[id] = text), structuredClone(notes)),
    set_todo_order: ({ ids }) => ((notes.todo_order = ids), structuredClone(notes)),
    search_local: ({ query }) => search(query, true),
    search_emails: ({ query, inBody, scope }) => (scope === "rest" ? [] : search(query, inBody)),
    take_opened_files: () => [], queue_count: () => 0, flush_queue: () => 0,
    cache_stats: () => ({ emails: 1840, bodies: 1210, bytes: 182000000, queued: 0 }),
    new_message_id: () => "<new@mail.example>",
    render_markdown: ({ text }) => text,
    system_contacts: () => [],
    server_space: () => null,
    security_status: () => ({ checked_at: NOW, app_version: "3.1.0", components: 412, advisories: [], seen: [], auto: true, error: null, unseen: 0, new: [], running: "3.1.0" }),
    calendar_providers: () => ["gmail", "microsoft"],
    calendar_settings: () => structuredClone(calSettings),
    save_calendar_settings: ({ settings: s }) => void Object.assign(calSettings, s),
    calendar_cached: snap,
    calendar_sync: snap,
    calendar_by_uid: () => [],
    prepare_notifications: () => true,
    save_draft: () => "<draft@mail.example>",
    send_mail: () => ({ saved_to: "INBOX.Sent", warning: null }),
    discard_draft: () => null,
  };
  window.__demo = { data, events, handlers, notes };
  const listeners = {};
  window.__TAURI__ = {
    core: {
      invoke: async (cmd, args = {}) => {
        const fn = handlers[cmd];
        return fn ? structuredClone(fn(args) ?? null) : null;
      },
    },
    event: { listen: async (name, fn) => { listeners[name] = fn; return () => {}; } },
    window: { getCurrentWindow: () => ({ setTheme: async () => {} }) },
  };
})();
