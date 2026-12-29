# Pigeonhole

A desktop mail app that works like a kanban board. Your folders become columns
(Inbox, Todo, Waiting, Done…), and moving an email from one column to another
really moves it on the mail server, so every other client sees the same thing.
It keeps track of what you wait on and what you still have to do, works with
several accounts and without a connection, and is quick to drive from the
keyboard. Your Google and Microsoft 365 calendars are one click away, in a
Calendar section beside Mail, with their meeting links.

It works with any mailbox that speaks IMAP, and signs in to iCloud, Gmail and
Microsoft 365 / Outlook.com without typing servers. Written in Rust with
[Tauri](https://tauri.app); open source under the MIT license.

[![Watch a two-minute tour of Pigeonhole: the board, reading, search, writing and the calendar](docs/video-tour.jpg)](docs/pigeonhole-tour.mp4)

<sub>The tour: moving emails between columns, undo, Waiting and Todo, filters,
reading and quick reply, search, writing (and a look at the calendar while you
write), the calendar with its search and the email behind a meeting, and themes.</sub>

![The board: Inbox, Todo, Waiting and Done columns, with replies counted in the top bar](docs/screenshot-board.png)

![A conversation open, with the quick reply under the email](docs/screenshot-reader.png)

![A folder as a list, with a conversation unfolded and the reading pane](docs/screenshot-folder.png)

![Writing an email, with recipients as chips](docs/screenshot-compose.png)

![Search across every folder, each result tagged with its folder](docs/screenshot-search.png)

![The calendar: a week of Google and Microsoft 365 events side by side](docs/screenshot-calendar.png)

![Searching the calendar, with the right-click menu that opens the email holding the meeting link](docs/screenshot-calendar-search.png)

<sub>Video and screenshots made with fictional demo data, by `docs/demo/media.mjs`.</sub>

## Download

- **macOS** (Apple silicon): the `.dmg` of the
  [latest release](https://github.com/Mbc-xx/Pigeonhole/releases/latest). Open
  it and drag Pigeonhole to Applications; updates replace the app and keep your
  accounts and settings.
- **Windows** (x64): the `…-setup.exe` of the newest *Windows test*
  pre-release on the [releases page](https://github.com/Mbc-xx/Pigeonhole/releases).
  It is not signed, so SmartScreen may warn: "More info" → "Run anyway".
- **Linux** (x64 and ARM64): from the
  [latest release](https://github.com/Mbc-xx/Pigeonhole/releases/latest), the
  `.deb` for Debian and Ubuntu (`sudo apt install ./Pigeonhole_…_amd64.deb`, or
  `_arm64.deb`), the `.rpm` for Fedora, or the `.AppImage` for anything else
  (make it executable and run it).

Passwords and sign-in tokens are kept in the system's own safe store (the
macOS keychain, the Windows Credential Manager, the Secret Service of GNOME
Keyring or KWallet on Linux), never in a file.

Pigeonhole grew out of [KanbanMail](https://github.com/Mbc-xx/KanbanMail), the
single-account app, and carries on its full history. KanbanMail stays available
on its own; the two can run side by side with separate accounts and data.
Internal names such as the `kanbanmail-core` crate and the `KANBANMAIL_*` build
variables come from there.

## What it does

### A board for your work

- **Columns are folders.** Add, rename, reorder or remove them in Settings →
  Board; a new name creates the folder. Drag cards between columns, or onto a
  folder in the sidebar. Columns resize by dragging their edge and fill the
  window.
- **Waiting.** In the column of emails you wait on, a card shows "↩" and the name of who
  answered as soon as an answer arrives in the conversation (click it to open the answer),
  and the days waited ("4d") once it has waited longer than you chose (3 days by
  default), from the date of the email. A reminder you send restarts the
  count. A notification tells you when an answer arrives.
- **To do.** In the Todo column a card shows the days waited ("6d") after the time you
  chose (5 days by default), in red after twice as long, and the column title
  counts the late ones. The days come from the date of the email, so they are
  the same on every computer; a conversation counts from its newest email
  written by someone else.
- **Your order.** Drag cards up and down in the Todo column and they stay
  there (pinned ones stay on top). An email that arrives later waits on top as
  "New here" until you place it; the right-click menu moves a card to the top or
  the bottom, or goes back to newest first.
- **Next step.** One line of your own on an email ("call Anna first"), shown on
  its card and in the reader, for the whole conversation. Right-click → Next
  step…, or the button in the reader.
- **Done.** Optionally, finished emails leave the Done column after some days, to
  Archive or to a folder of yours such as "Done archive". Pinned and unread
  emails stay; Undo is offered.
- **Today**, in the top bar: late to-dos, answers arrived in Waiting and unsent
  drafts; a click takes you there.
- **Snooze** an email until later today, tomorrow, Monday morning or next week.
  It waits in a "Snoozed" folder and comes back where it was.
- **Tasks.** Link an email or a whole conversation to a task kept elsewhere
  (Jira and the like) by pasting its web link. The task shows as a tag on the
  email and on the replies that follow, and the Tasks tab beside Folders lists
  every task with its emails. The links stay on your computer.
- **Pin** emails (the IMAP `\Flagged` flag) to keep them on top.
- **Rules**: "when From / To / Subject contains … move to …", applied to new
  Inbox emails while the app runs, or to the whole Inbox on demand.

### Reading

- **Conversations.** Optionally one card per conversation, on the board and in
  folder lists. An open email shows the rest of its thread above and below it,
  also from Sent, Archive and the board columns, each row with its own quick
  actions. A bar acts on the whole conversation when you want it to.
- **Important only.** An email is important when its sender is someone you have
  written to, is in your contacts or (optionally) shares your domain;
  newsletters, mailing lists and no-reply senders are left out. "Always" and
  "Never important" fix it for an address or a domain, and the reader says why.
- **Unread** emails stand out, with counts per column and folder, an "Unread
  only" filter and a badge on the app icon.
- **Safe by default.** Remote images (and tracking pixels) are blocked until you
  allow them; links that pretend to lead somewhere else ask before opening. See
  [Reading safely](#reading-safely).
- **Attachments**: preview them without saving (Quick Look on macOS), save them
  to the folder you choose and show them in Finder, or drag them straight to a
  folder, the desktop or another app.
- **Remove attachments** to free space on the server: choose which ones, save
  them on this computer first (on by default), and the email keeps a note with
  their names in their place. A server cannot change an email, so the lighter
  copy is saved first and only then the original, attachments included, goes to
  the Trash, where it waits until you empty it. Signed or encrypted emails are
  left alone.
- **Calendar invitations** show date, time, place and organizer, with Accept /
  Maybe / Decline or "Add to Calendar".
- **Unsubscribe** from newsletters that allow it, with one click when the list
  supports it.
- **People**: click or right-click a sender or recipient to write to them, see
  their emails, copy the address, or add them to (or open them in) macOS
  Contacts.
- An opened email is marked as read after the seconds you choose, and can be
  minimized to a bar while you read others.

### Writing

- **Plain text, Markdown** (with a preview) **or Rich**, a visual editor that
  keeps pasted formatting and images; "- " or "1. " at the start of a line
  begins a list. Drafts reopen in the editor they were
  written in.
- **Recipients as chips**: drag them between To, Cc and Bcc, copy them with ⌘C,
  edit one as "Name <address>", or paste a whole list from a spreadsheet or
  Outlook. Suggestions come from your emails and the macOS address book. Cc and Bcc
  can show only when they hold someone (Settings → Writing).
- **Signatures**, one rich signature for each mailbox, and **extra senders**:
  mailboxes you only send from, each with its own SMTP server, chosen with From.
- **Quick reply**: the Quick reply button (or ⌘↓) opens a field under the open
  email; ⌘↵ sends it with signature and quote, Esc puts it away. **Saved
  replies** are written once and inserted in any email.
- **Undo send** for a few seconds (10 by default), with the email kept in Drafts
  meanwhile. Drafts are saved every 15 seconds; a reply left in Drafts is
  marked "✎ Draft reply · not sent" so it is hard to forget (among search
  results only the draft itself is marked).
- Attachments by button or drag and drop, forwarding with attachments, Cc,
  Bcc and an optional "Always Bcc".
- The composer can be minimized to a bar while you read or copy from other
  emails. ⌘↵ sends.

### Finding

- **Search** filters the loaded cards as you type, then searches the server:
  first the main folders, then all the others, and on request the whole server
  including the text. It understands `from:`, `to:`, `subject:`, `after:`,
  `before:`, `date:`, `larger:` (`larger:5mb`, `larger:500kb`) and quotes:
  `from:"Rachel Green" after:2026-10-01 invoice`.
- **All Mail** lists the 200 most recent emails of every folder, each tagged
  with its folder, and those you loaded in a folder with *Show older*. The same
  button at the end of the list goes further back.
- **Largest** (in All Mail) lists the emails of every folder bigger than 1, 5,
  10 or 25 MB, biggest first and each with its size: what to clean up when the
  mailbox is nearly full. Settings → Storage shows how much of the space on the
  server is used, when the server says (IMAP QUOTA).
- **Sidebar**: choose which folders it shows, their order and color; the Move
  to… list has its own choice of folders and a field to find one by name. It
  folds into a rail of icons (⌘B).

### Calendar

- **Mail and Calendar, two sections.** The switch in the top bar (⌘1, ⌘2) goes
  from one to the other. An email you are writing waits as a tab at the bottom
  while you check the calendar, and opens again when you come back to Mail.
- **Google and Microsoft 365 side by side.** Connect one or more calendar
  accounts (Settings → Calendar) and see their calendars together, each in its
  own color. The View menu picks day, week, two weeks, month or agenda (D, W, X,
  M, A) and shows or hides the weekend (E); in month and two weeks every event
  is a one-line bar, and a day with more says how many. In day and week,
  events that meet lie over each other like cards, yours from the left and
  others' from the right, the later on top; the same menu can keep others'
  events in a lane at the right instead. The + beside Today makes a new event (N).
- **Events with their meeting.** Create, move and stretch events by dragging;
  the editor adds a Teams or Google Meet link, or one of your own (Zoom, Webex…),
  and invites guests. Join with one button, answer invitations (Yes / Maybe /
  No) and see who is coming.
- **Repeating events as in Google Calendar**, for both services: every day,
  week, month or year, every weekday, or your own (every 2 weeks on Monday and
  Wednesday, until a date or a number of times). Change or delete this event,
  this and the following, or all.
- **Search** (/) finds events by the words in their title or description,
  accents aside, coming ones first and then the past; a double click shows the
  event on its day.
- **Right-click an event** to join, copy its link or **open the email with the
  link**: Pigeonhole looks for the meeting's code in your emails, on this
  computer and then on the server, and opens that conversation.
- **Which events are mine.** On a shared calendar, a letter in the title
  ("[M] Offer review") marks the events that involve you; the others can be
  faded or hidden, and never count as busy.
- **Who created it.** On Google calendars, an event's details say who wrote it,
  useful on a shared calendar.
- **Small tasks.** Choose one calendar in Settings → Calendar → Tasks, and its
  all-day events become tasks to tick, written as in a Jira checklist: `- to do`,
  `+ done`, `~ in progress`, `x skipped`, `-! mandatory`, `- [waiting] own status`,
  `_italic_` and `**bold**`. A column lists them all, whatever the days shown. Those not done move to the next day, in the calendar
  too, until you tick them.
- **Your own colors.** A calendar's settings (the gear beside it) pick its
  color, only in Pigeonhole: Google and Outlook keep theirs.
- **Free times while you write.** The Free times button opens, beside the
  composer, the days ahead and when you are free; pick times and they go in the
  email, or hold them in your calendar. "Put the link in the email" writes an event's meeting link, named
  after the event.
- **Invitations** in your email say whether they are already in your calendar,
  and a reminder pops up before each of your events.

### Several accounts

- A row of badges in the top bar shows every account with its unread Inbox
  emails; each has its own label, icon and color.
- Each account has its own board, signatures, rules, important senders and
  tasks. Appearance and behavior are shared, the theme too unless "Each account
  has its own theme" is on.
- The same address can be connected twice on different servers (a domain that
  signs in at Microsoft but keeps its mail elsewhere).
- Switching is quick: the connection of the account just left, and of the ones
  counted in the top bar, is kept for ten minutes, so moving to them needs no
  new login.

### Fast, also offline

- **Instant start**: the board and the folders appear at once from the copy on
  this computer, while the connection is made in the background.
- Recent emails are downloaded in the background, and pointing at an email
  starts downloading it, so the click opens it at once.
- **Without a connection** the board and downloaded emails stay readable and
  searchable; moves, archiving, read state and sending wait in a queue and are
  done in order when the server is back.
- **Live updates**: the Inbox is followed live (IDLE), the other columns are
  checked every minute. A light in the top bar shows the connection.
- **Undo** after archiving, deleting, moving or marking as spam, also with ⌘Z
  (Ctrl+Z) for a minute. Optionally,
  acting on the open email opens the next one instead of the list.

### Keyboard

↑ ↓ (or J K) move between emails and ← → between columns, Enter opens; E
archives, ⌫ deletes, R / A / F reply, reply all and forward, U read or unread,
P pins, M moves (type to find the folder), Z snoozes, N writes a new email,
⌘↓ opens the quick reply, ⌘F searches. With an email open, ↑ ↓ read the
previous or next one. **?** lists them all.

### Looks

Light, dark or system theme, six colored themes and a theme of your own from
any color (every tone is worked out from it, text stays readable). Emails can be
read on a light or dark background whatever the theme. Four interface sizes,
0–2 lines of preview, compact icon-only actions. Scrollbars are thin and in
the theme's colors, and on Windows the title bar follows a dark theme.

### Opening .eml files

Pigeonhole can open `.eml` files from Finder or Explorer (Open With, or as the
default app: in Finder, Get Info → Open with → Change All). The email opens in
the reader to read, reply, forward and save its attachments; it is in no
folder, so it cannot be archived or moved.

### Notifications

New Inbox emails (all, important only, or off) and answers to emails you wait
on. On macOS, clicking a notification opens that email, and a Focus mode can
hold notifications back: add Pigeonhole to the Focus's allowed apps. Settings →
Notifications can send a test notification.

The Inbox unread count can show all unread emails or only the important ones,
chosen for each account: only important for a mailbox full of newsletters, all
of them for another. It is the number in the sidebar, the account's badge in the
top bar (also while you are in another account) and the Dock. "Important" is the
same everywhere: the Important filter, notifications and counts. It means people you wrote to,
your contacts and optionally your colleagues, and optionally only emails with
you in To, not just in Cc (aliases of an account can be added).

### Updates

Once a day the bell in the top bar asks GitHub whether a newer Pigeonhole is
out, and shows what it brings. **Install update** downloads the installer from
this repository's releases and uses it only if it matches the SHA-256 that
GitHub lists for it. On macOS the new app takes the place of the old one and
Pigeonhole restarts (if it cannot, the disk image opens so you can drag it to
Applications). On Windows the installer opens and Pigeonhole closes. On Linux
it takes the package you installed from: a `.deb` or `.rpm` is installed after
the system asks for your password, an `.AppImage` is replaced by the new one,
and Pigeonhole restarts. The same
daily check looks for known vulnerabilities in the app's components on osv.dev;
nothing about you or your mail is sent, and it can be turned off in the bell.

## Mail services

The login screen knows these services, so there are no servers to type:

| Service | How it logs in | Notes |
| --- | --- | --- |
| iCloud | App-specific password, from account.apple.com | With a custom domain, also type your iCloud address |
| Gmail | App password | It needs 2-Step Verification, and work accounts may not have it |
| Microsoft 365, Outlook.com | Sign in with Microsoft | The only way: Microsoft refuses passwords for IMAP |
| Any other | Server, email and password | IMAP over SSL/TLS, SMTP on 465 or 587 |

Signing in with Microsoft, and with Google for the calendar, happens in your
browser: the app never sees that password, and keeps only a token in the keychain. If the service cancels
it, the app asks you to sign in again.

On Gmail a label is a folder. All Mail and search show each email under its
labels, and under All Mail only when it has none; Starred and Important are
skipped when searching, because they hold the same emails again. Gmail saves sent
emails by itself; on iCloud and Microsoft the app saves a copy only if it is
missing.

A work mailbox can still be closed by its administrator: IMAP or Authenticated
SMTP may be off, or the app may need approval.

## Settings

From the settings button, grouped in tabs:

- **Account**: label, icon and color, sender name, SMTP server, extra send-only
  mailboxes, disconnecting the account.
- **Board**: the board columns, the Waiting, Todo and Done columns with their
  days, grouping by conversation.
- **Reading**: marking as read, undo time, what happens after an action, "only
  this email or the whole conversation", remote images.
- **Writing**: one rich signature for each mailbox, "Always Bcc", undo send
  delay, saved replies, address book suggestions.
- **Notifications**: which new emails notify and what the unread counts show,
  and what is important (colleagues of your domain, only emails with you in To,
  with the account's aliases, "always" and "never important" lists).
- **Folders**: which folders the sidebar and the Move to… list show, their order
  and colors, and the automatic rules for new Inbox emails.
- **Appearance**: theme (shared or per account), interface size, preview lines
  and compact actions, previewed while you choose.
- **Storage**: where attachments are saved, the copy on this computer, the
  encrypted backup, export and import of one account's settings.

They are stored as TOML files in the configuration folder
(`~/Library/Application Support/Pigeonhole` on macOS), one folder per account.
Nothing is synced to the cloud, and removing the app leaves these files in place.

**Backup.** Settings → Storage → Backup saves everything in one encrypted file:
every account and calendar, columns, rules, links to emails, notes, next steps,
snoozed emails, colors. Passwords and sign-ins are never in it; they stay in the
system keychain. The file is locked with AES-256 and a passphrase of your own
(kept in the keychain, and nobody can recover it if you forget it). Backing up
automatically writes a new file a few minutes after every change, in a folder
you choose: pick one synced by iCloud Drive, OneDrive or Dropbox and a broken
computer loses nothing. The newest 14 are kept. "Restore from backup…", also on
the sign-in screen of a new computer, shows what the file holds before
replacing anything; then you sign in to each account again.

"Export settings…" saves columns, signatures, rules, folders, tasks, next steps,
the Todo order, snoozed emails and settings (never a password) to a JSON file;
"Import settings…" applies it on another computer, Mac or Windows (tasks, next
steps and snoozed emails only for the same email address).

## Copy on this computer

The local copy is a SQLite database in the cache folder
(`~/Library/Caches/Pigeonhole` on macOS), one file per account. It holds the cards
of the folders you opened, the emails you read or that were downloaded in the
background (those over 3 MB only when opened), a full-text index for search and
the changes waiting for the connection. The server always stays the reference:
the copy can be cleared from Settings → Storage and is rebuilt as you use the
app, and it is deleted when you disconnect the account. Emails are stored
unencrypted, like in other mail apps (FileVault or BitLocker encrypt the whole
disk); passwords are never stored there.

## Connections

Mail servers limit how many connections a user may open, shared with every other
client and device, so Pigeonhole uses few: one for the account in use, one that
watches the Inbox live (IDLE), one while emails are downloaded in the background,
and a short one while searching. The connections of other accounts, kept for a
quick switch, are closed after ten minutes without use.

## Reading safely

Email HTML is sanitized (no scripts, forms or links to external resources) and
shown in an isolated frame that runs no scripts and cannot load anything from
the network: remote images stay blocked until you allow them for one email or
in the settings.

Before a link of an email opens, Pigeonhole checks where it really leads. It
asks first when the text of the link names another site than its address
("www.yourbank.com" leading somewhere else), when the address hides its site
behind a name and an "@", or when the site name uses look-alike letters from
other alphabets. Hovering a link shows its full address.

Every connection (IMAP, SMTP, sign-in with Microsoft or Google) is encrypted
and checks the server's certificate against the well-known authorities: an
invalid or self-signed certificate is refused, never accepted to make things
work.

## Not supported yet

Printing. On Windows and Linux, the macOS-only parts (Contacts, Quick Look) are
missing.

## Building from source

Requirements: [Rust](https://rustup.rs) (stable), Node.js (for the Tauri CLI),
on macOS the Xcode Command Line Tools (`xcode-select --install`), and on Linux
the libraries Tauri needs (on Debian or Ubuntu: `sudo apt install build-essential
pkg-config libssl-dev libdbus-1-dev libwebkit2gtk-4.1-dev libxdo-dev
libayatana-appindicator3-dev librsvg2-dev libgtk-3-dev`).

```bash
cd app
npm install
npx tauri dev      # run while developing
npx tauri build    # the installable app (.app / .dmg on macOS)
npx tauri build --bundles deb,rpm,appimage   # on Linux
```

The disk image of a release can also be made on a Mac with
`scripts/release-macos.sh`: it builds GitHub's `main`, checks the app and adds
it to the draft release.

Layout:

```
crates/kanbanmail-core   shared logic: accounts, board, keychain, IMAP, SMTP, MIME, local copy
crates/kanbanmail-cli    command-line test tool
app/src-tauri            desktop app (Tauri backend)
app/ui                   user interface (HTML/CSS/JS, no external libraries): app.js,
                         board.js, organize.js, reader.js, compose.js, security.js,
                         settings.js, loaded in this order and sharing one scope
app/tests                tests of the interface
```

### Tests

```bash
cargo test --workspace   # Rust, including IMAP against a fake server on 127.0.0.1
cd app && npm test       # the interface, run in jsdom against a fake backend
```

The IMAP tests start a small server in memory (`crates/kanbanmail-core/src/imap/fake_server.rs`)
and check what moving, marking and loading leave on it; the interface tests load
the real `app/ui` with fake emails (`app/tests/harness.mjs`). Neither needs a
network or a real mailbox. GitHub Actions runs both, `cargo fmt --check`, clippy
and `cargo audit` on every push (`.github/workflows/ci.yml`). Format with
`cargo fmt --all` before committing.

### Browser sign-in

Sign in with Microsoft, and the Google calendar, need an application id, which
each build brings its own. Without one, they are off. Set these when building, and do not commit them:

```bash
KANBANMAIL_MICROSOFT_CLIENT_ID=... KANBANMAIL_GOOGLE_CLIENT_ID=... KANBANMAIL_GOOGLE_CLIENT_SECRET=... npx tauri build
```

- **Microsoft:** register an application in Microsoft Entra for accounts in any
  organization and personal accounts, with a *Mobile and desktop* redirect URI
  `http://localhost`, public client flows on, and the delegated permissions
  `IMAP.AccessAsUser.All` and `SMTP.Send`.
- **Google:** for the calendar only. Create a *Desktop app* OAuth client and add
  the scopes `https://www.googleapis.com/auth/calendar.events` and
  `https://www.googleapis.com/auth/calendar.calendarlist.readonly`. While the app is in
  testing mode sign-ins last 7 days: publish it (*In production*) to avoid that.
  Until Google verifies it, it allows 100 users and shows them a warning.

### Command-line tool

A small tool to test a server without the app. The first run asks for email,
server and password and saves them like the app does.

```bash
cargo run -p kanbanmail-cli              # log in and check the account
cargo run -p kanbanmail-cli -- board     # the board columns and their first emails
cargo run -p kanbanmail-cli -- folders   # every folder with its kind and unread count
cargo run -p kanbanmail-cli -- smtp      # test the SMTP login (sends nothing)
cargo run -p kanbanmail-cli -- drafts    # save a test draft twice, then delete it
cargo run -p kanbanmail-cli -- search some words
cargo run -p kanbanmail-cli -- known     # classify the newest Inbox emails (read-only)
cargo run -p kanbanmail-cli -- thread    # the conversation of the newest reply (read-only)
cargo run -p kanbanmail-cli -- reset     # forget the saved account and password
```

### Icons

The interface uses a small set of original line icons drawn as inline SVG
(`app/ui/index.html`), so no icon font or external file is loaded. The app icon
is drawn in `app/src-tauri/icons/icon-source.svg`; `npx tauri icon` (in `app/`)
makes every size from a 1024 px rendering of it.

## License

[MIT](LICENSE)
