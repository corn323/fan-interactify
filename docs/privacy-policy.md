# Fan-Interactify Privacy Policy

Last updated: December 26, 2026

This policy describes how Fan-Interactify processes information when you use the
desktop application, the audience web page, or the relay services. It is based
on the behavior of the released software (version 2.0.0) and the services it
connects to. It also describes, as a draft for the in-development version
2.1.0 live-interaction features (quiz, voting, prediction, word cloud, Q&A,
raffle, reactions, and community goal), the data flows implemented in the
current code; those features have not been released yet, and the Microsoft
Store version remains 2.0.0 at the time of this draft. Where a third party
processes information under its own terms, this policy says so instead of
attributing that processing to Fan-Interactify.

## Overview

Fan-Interactify is a live-stream audience interaction tool. A streamer (the
"host") runs a desktop application on their own computer. Audience members
join from a phone browser, usually by scanning a QR code, and tilt their
device so that animated light sticks move in the streamer's OBS overlay.

Fan-Interactify is designed so that the core interaction stays between the
audience device and the host's computer:

- The desktop application contains no advertising, no analytics or tracking
  software, no crash-reporting service, and no automatic update check found in
  the released code. Nothing is uploaded to a Fan-Interactify account system,
  because there are no user accounts.
- Information leaves the host's computer only for the connections described
  below: after the host starts the service and chooses a connection mode,
  after the host presses the button that creates a short URL, when the host
  clicks an external link, and (at install time only) if the installer
  downloads the WebView2 runtime.
- Depending on the mode the host chooses, audience data travels either
  through Cloudflare's network (Quick Tunnel mode), through relay servers
  (VPS Relay and VPS P2P modes), or directly between the audience device and
  the host's computer (P2P data channel, after signaling through a relay).
- The OBS overlay page runs entirely against the host computer's local
  services (`localhost`) and does not contact external services.

This policy does not claim that Fan-Interactify "collects no data at all".
The data flows involved in each connection mode are described below,
including the cases where IP addresses are processed by relay servers,
Cloudflare, or a public STUN service.

## Information We Process

### On the host's computer (local processing)

The desktop application stores the following on the host's own computer, in
the application's user-data folder (on Windows, by default
`%APPDATA%\fan-interactify\`; the folder can be relocated with the
`FI_USER_DATA_DIR` environment variable):

- Settings in a local SQLite database (`fan-interactify.db`): theme
  preference, the selected connection mode, and the light-stick customization
  (preset, color, size, swing amplitude, and the identifier of a custom
  image).
- Custom light-stick images the host imports (PNG or WebP, up to 3 MB each),
  stored as files with random names in a `waving-items` subfolder.
- When upgrading from older versions, records imported from a previous
  version's local database: device identifiers, a rotation value, timestamps,
  and the path of the source file, together with a backup copy of that old
  database file. These imported records can be deleted from the settings
  page ("clear legacy data").
- The theme preference is also kept in the WebView's local browser storage.

During a live session, the host application additionally keeps audience
state **in memory only**: a random per-connection device identifier, the
current rotation and intensity derived from the audience device's tilt, and
join/last-seen timestamps used to remove disconnected audience members after
about 15–20 seconds without a heartbeat. This live state is not written to
the database and is discarded when the service stops. The same in-memory-only
treatment applies to live-interaction state (submissions, pending text
content, likes/reports, raffle entrants, blocks, scores): it is not written
to the database and is discarded when the service stops or the session is
reset (see the live-interaction section below).

The QR code is generated locally on the host's computer from the session
join URL. No QR-code web service is used.

Diagnostics on the host computer are limited: the application keeps only a
small, bounded in-memory buffer of recent tunnel diagnostic lines for
troubleshooting, and the desktop build does not write a persistent log file
or transmit logs anywhere. Browser console messages in the audience page are
shown only on the audience device.

### Audience interaction data

When an audience member joins, their browser sends the host application:

- tilt (device-orientation gamma) values, converted on the audience device
  to `motion` events with a sequence number and timestamp;
- heartbeat messages (about every 4 seconds) and a goodbye message when
  leaving;
- a random client identifier and a short-lived relay credential (in VPS
  modes) so the connection can be authenticated and reconnected.

No account, name, email address, or precise geolocation is requested. The
audience page does not use `DeviceMotionEvent` acceleration data or the
Geolocation API; it only reads device orientation, after asking for the
browser's orientation permission where the platform requires it.

In the browser, the audience page stores in `sessionStorage` the session
token taken from the join URL, the client identifier, and the relay
credential. It also keeps small negotiation counters in IndexedDB and
`localStorage` for the VPS P2P mode. These are per-browser, per-session
values; clearing the browser's site data removes them. `sessionStorage`
entries are discarded when the tab or browser is closed; `localStorage` and
IndexedDB entries remain in the browser profile until cleared or evicted by
the browser.

### Live interaction features (2.1.0, in development)

The desktop application also has a separate live-interaction feature set
(quiz/song guessing, voting, prediction, reactions, community goal, word
cloud, audience Q&A, and raffle), served from the audience page at
`/interactive/` and the OBS interaction layer at `/interactivePage/`. For
these features, an audience member's browser may additionally send:

- an optional nickname (at most 24 characters), stored only in the browser's
  `sessionStorage` on that device and sent with the join request so the host
  and other audience members can show it next to scores or approved
  contributions;
- a temporary, server-minted participant identifier for the session. In
  Quick Tunnel mode the identifier is minted by the host application and the
  audience page offers it back from `sessionStorage` on reconnect within the
  same browser session, so scores, submissions, and pending own items are
  restored; in relay modes the credential-bound client identifier serves the
  same purpose. There is still no account, and clearing the browser's site
  data or using another device starts over with a new identifier;
- quiz, vote, and prediction choices, and short free-text answers for
  short-answer/song questions (judged only on the host's computer; the raw
  text of these answers is not broadcast to other audience members);
- word-cloud submissions (short text, up to 40 characters) and Q&A questions
  (up to 120 characters). Both start as pending and are shown to other
  audience members and to the OBS layer only after the host approves them;
  the host can also hide or remove them. The audience page shows a short
  content notice before submission (do not submit personal sensitive data or
  advertising, hateful, harassing, or illegal content; the host may hide or
  remove content and may block a violating participant for the session);
- Q&A likes and reports. Like/report actions are deduplicated per
  participant and question on the host; reports are visible only in the
  host's moderation view, never in audience or OBS snapshots;
- raffle entry (a single registration per participant per raffle). The
  entrant roster and the host's exclusion list are visible only in the host's
  desktop view; other audience members and OBS see only the entrant count
  and, after a draw, winners' public display names (nickname, or a short
  `觀眾-` label derived from the participant identifier), never winners'
  internal participant identifiers;
- reaction and community-goal taps (counts only).

Data-handling properties of these features, as implemented:

- **Host moderation view is local.** Pending/hidden word-cloud submissions,
  pending/hidden Q&A questions (including their author identifiers and
  nicknames), reports, the raffle entrant roster and exclusion list, and the
  session block list are processed and displayed only on the host's computer.
  They are held in memory only: interaction state is not written to the
  local database, and stopping the service or resetting the session discards
  it. No audience text content is permanently stored by the application.
- **Audience and OBS receive filtered snapshots.** Before any snapshot
  leaves the host, the host application strips host-only and
  not-yet-revealed data (unapproved text, author identifiers on approved
  Q&A, reports, entrants/exclusions, winner participant identifiers, blocked
  identifiers, unrevealed answers and hidden tallies). Each audience member
  additionally receives only their own per-participant state (their own
  submission, pending own items, liked/reported markers, raffle entry/win
  status, and their own blocked flag) in snapshots addressed to them.
- **Quick Tunnel path.** In Quick mode the interaction WebSocket travels
  audience browser → Cloudflare edge → tunnel → host application, exactly
  like the light-stick audience traffic described below; Cloudflare
  therefore processes the same connection metadata for interaction traffic.
- **VPS Relay path.** In relay modes the interaction messages and the
  audience-filtered snapshots travel through the relay node(s) described
  below. Relays keep the latest audience snapshot in memory (with
  per-participant snapshots addressed only to the named client), and the two
  relay nodes copy the audience-filtered snapshot between themselves over a
  signed internal channel so audience members on either node stay in sync.
  The relay re-applies the same filtering before caching or forwarding, so
  host-only moderation fields do not reach other audience members, the other
  relay node, OBS, or a reconnecting audience member's cached snapshot.
  Interaction content is not written to disk by the relay application.
- **OBS layer.** The local OBS interaction page (`127.0.0.1:3002`) receives
  only the filtered public snapshots above: approved aggregated words,
  approved Q&A (without authors or reports), vote/prediction results when
  public, and raffle winner display names. It receives no pending content,
  no entrant roster, and no blocked list. It accepts no input.

### Session tokens

Each live session uses high-entropy random tokens:

- a join token embedded in the QR code and join URL, which audience members
  present to join;
- a host token used only between the host application and the relay;
- short-lived audience credentials (valid for about 2 hours) issued by the
  relay for the signaling connection.

In relay session records, tokens are stored only as SHA-256 hashes (see the
VPS Relay section for a short-lived idempotency exception). Anyone who
holds a join URL or QR code can join that session while it is running, so
QR codes and full join URLs should be treated like passwords for the
session.

## Peer-to-Peer Connections

VPS P2P mode first uses a relay for signaling, then tries to carry the
audience data directly between the audience device and the host's computer
over a WebRTC DataChannel. If the direct connection cannot be established,
exceeds the peer limit, or fails later, that audience member automatically
falls back to the relay path described in the next section.

Peer-to-peer connections have privacy properties that relayed connections do
not:

- **Both sides can learn network addresses.** During connection setup
  (ICE), each side exchanges candidate network addresses with the other side
  through the relay's signaling messages. This includes the public
  (server-reflexive) IP address of each side. In practice, audience members
  can learn the host's public IP address, and the host can learn audience
  members' public IP addresses. This exposure is inherent to direct
  peer-to-peer connections and cannot be removed by the application.
- **Public STUN servers are contacted.** To discover its public address
  behind NAT, each side contacts Google's public STUN servers
  (`stun.l.google.com:19302` and `stun1.l.google.com:19302`). A STUN request
  reveals the requester's public IP address and port to Google at the time
  of the request. No TURN relay server is used. Google's handling and
  retention of such requests is governed by Google's own policies; we do
  not control it.
- **Signaling passes through the relay.** Session descriptions (SDP) and ICE
  candidates are forwarded by the relay during negotiation. The relay does
  not store P2P media content, because after the DataChannel is established
  the audience data travels directly between the two devices and does not
  pass through the relay or Cloudflare.
- **The host's computer becomes directly reachable.** A successful direct
  connection means the host's network address is exposed to connected
  audience members. Hosts who do not want this exposure should use VPS
  Relay mode instead.

In Quick Tunnel mode and VPS Relay mode, no peer-to-peer connection is made
and no STUN server is contacted.

## VPS Relay

In VPS Relay mode (and for signaling in VPS P2P mode), the host's application
connects to relay servers operated for this project — by default
`relay.corn323.com` and `relay2.corn323.com`. The host may instead configure
other relay endpoints (for example, a privately operated relay) through
environment variables; if you use a relay operated by someone else, that
operator's processing is governed by their own configuration and terms, and
this section describes the project's default relay behavior.

The relay processes the following information in memory while a session is
live:

- the session identifier, mode, creation and expiry times, and display
  settings sent by the host;
- SHA-256 hashes of the host and join tokens (the relays do not store the
  tokens themselves in session records, although a short-lived idempotency
  record used to make session creation safely repeatable may hold the issued
  tokens in memory for up to about 2 minutes);
- the host's source IP address, recorded as the session creator for
  per-IP session limits;
- connecting clients' identifiers, source IP addresses, join times, and
  message sequence numbers, used for connection accounting and per-IP rate
  limiting;
- audience `motion` events only transiently: each relay keeps the latest
  motion value per client on its own node and forwards aggregated batches to
  the host about every 50 ms. Motion data is not written to disk by the relay
  application and is dropped if a slow consumer cannot keep up;
- WebRTC signaling messages (offers, answers, ICE candidates, fallback
  notices) forwarded between audience members and the host during P2P
  negotiation;
- live-interaction audience messages forwarded to the host and the latest
  audience-filtered interaction snapshot (in memory only; see the
  live-interaction section). Pending word-cloud/Q&A content is never cached
  or broadcast by the relay, and per-participant snapshots are delivered
  only to the addressed client;
- the host's custom light-stick image (up to 3 MB) while the session is
  live, so audience members can download it.

Relay sessions are held in memory only. By default a session expires 12
hours after creation, idle sessions are cleaned up after about 2 hours, and
sessions that were never claimed by a host are removed after about 5
minutes; operators can change these limits. Restarting a relay server
discards all sessions and tokens. Depending on the relay deployment, the
session record — including token hashes, display settings, and the creator
IP address — may be copied between the project's two relay nodes so that
audience members can fail over between them; audience motion data itself is
handled on the node each audience member connects to and is not copied
between nodes.

The relays expose a public `/health` endpoint that returns only aggregate
operational information (such as counts of active sessions and clients, and
the deployed build identifier). It does not return IP addresses or tokens.

Relay application logs are limited, at their default settings, to
startup/shutdown notices and error messages. The relay applications do not
log session tokens, credentials, or
signaling content. Separately, the servers that host the relays are general
purpose servers: their operating-system logs and any reverse-proxy (for
example Caddy) access logs are created by the server software and their
retention depends on the server operator's configuration. They are not part
of the Fan-Interactify application code, and we cannot promise a specific
retention period for logs we do not control; see the retention section
below.

The default relay domains are served through Cloudflare's proxy network, so
traffic to them (including signaling connections and anything else described
in the Cloudflare section below) also passes through Cloudflare. A relay
operated privately may not use Cloudflare.

## Quick Tunnel and Cloudflare

Quick Tunnel mode is the default connection mode. When the host starts the
service in this mode, the application runs a bundled, hash-verified copy of
Cloudflare's `cloudflared` program with automatic updates disabled
(`--no-autoupdate`). `cloudflared` opens an outbound connection to
Cloudflare and obtains a temporary random `*.trycloudflare.com` URL. Anyone
with that URL (and the session token embedded in the join link) can reach the
audience service on the host's computer while the tunnel is running. The URL
stops working when the tunnel stops.

In this mode, audience HTTP and WebSocket traffic terminates at Cloudflare's
edge network and is forwarded through the tunnel to the host application.
Cloudflare therefore processes, for its own operation of the service, such
information as the IP addresses of the host's tunnel connection and of
audience visitors, the URLs and headers of requests (which include the
join token in the URL), and traffic timing and volume. This processing is
performed by Cloudflare under Cloudflare's own privacy policy
(<https://www.cloudflare.com/privacypolicy/>), not by Fan-Interactify, and
its retention periods are set by Cloudflare. The Fan-Interactify
application receives forwarded requests locally; it does not receive
Cloudflare's internal logs.

The application keeps only a bounded in-memory ring of the most recent
`cloudflared` diagnostic lines (at most 64 short lines) for local
troubleshooting; it does not write them to a file or upload them.

As noted above, the project's default relay domains are also proxied
through Cloudflare when that proxying is enabled for those domains, so
relay traffic in VPS modes is likewise processed by Cloudflare as a
transit/proxy network in addition to the relay servers themselves. P2P
DataChannel traffic, once established, does not pass through Cloudflare.

## Short URL Service

Creating a short URL is optional and happens only when the host presses the
"generate short URL" button. In that case the desktop application sends an
HTTPS POST request to `https://shorten.corn323.com/api/create` containing
the full session join URL — including the session token in its query string
— so that the service can store it and return a short link that redirects
to it.

Please consider the following before using this feature:

- The shortener service receives, and must store at least temporarily, the
  complete join URL including its token, for as long as the short link is
  meant to keep working. Anyone who obtains the short URL can reach the
  same session join page while the session is running.
- The shortener's server implementation is operated separately from this
  application and is not part of the desktop program. How long submitted
  URLs and any server request logs (which may include IP addresses) are
  retained, and whether entries expire automatically, are determined by
  that service's operator and configuration. Fan-Interactify does not
  control that retention and cannot promise a specific period for it.
- The desktop application keeps the returned short URL only in memory; it
  is discarded when the session URL changes or the service stops. Rotating
  or stopping the session invalidates the target join URL, but the
  application does not send any deletion request to the shortener.

If you do not press the button, no short-URL request is made and the
original (long) join URL can be shared instead.

## Third-Party Services

Fan-Interactify necessarily uses several third-party networks and services.
Each processes information under its own policies, and this policy does not
replace theirs:

- **Cloudflare** — Quick Tunnel hosting (`trycloudflare.com`), and proxying
  for the default relay and shortener domains. Cloudflare processes IP
  addresses, request URLs and headers, and traffic data as described above.
  See Cloudflare's privacy policy and the Cloudflare section above.
- **Google STUN** — `stun.l.google.com` and `stun1.l.google.com`, contacted
  only in VPS P2P mode to discover public IP addresses for WebRTC. See
  Google's privacy policy (<https://policies.google.com/privacy>).
- **Short URL service** (`shorten.corn323.com`) — operated separately for
  this project; see the Short URL Service section above.
- **The VPS hosting provider** for the default relays receives the relay
  servers' network traffic as any hosting provider does. Server-level logs
  depend on the operator's configuration, as described above.
- **Microsoft WebView2 (Windows installer)** — if the WebView2 runtime is
  missing, the NSIS installer's bootstrapper downloads it from Microsoft
  during installation. This happens only at install time.
- **GitHub** — installers are distributed through GitHub Releases, and the
  `cloudflared` binary bundled with the application is an upstream
  Cloudflare build verified by SHA-256 at build time. Downloading from
  GitHub is governed by GitHub's policies. No release or update check is
  performed by the application itself at runtime.
- **External links** — the application can open the project's website
  (`web.corn323.com`) and source repository (`github.com`) in your browser
  when you click those links. Whatever those sites process is governed by
  their operators' policies.
- **Browser and OBS platforms** — the audience page and the OBS browser
  source run inside your browser/OBS. Standard browser behavior (such as
  the User-Agent header sent with ordinary page requests) is determined by
  the browser, not by Fan-Interactify code.

No other third-party analytics, advertising, or tracking services are used
by the application or the web pages it serves.

## Data Storage and Retention

- **Host computer:** settings, imported legacy records, backup copies of
  legacy databases, and custom images remain in the user-data folder until
  the host deletes them, resets settings, or clears legacy data in the
  application, or uninstalls and removes the folder (see Data Deletion).
- **Audience devices:** session tokens and credentials in `sessionStorage`
  are discarded when the tab/browser closes. Negotiation counters and
  markers in `localStorage` and IndexedDB remain in the browser profile
  until the site data is cleared or the browser evicts it. Audience
  presence on the host is removed automatically within roughly 15–20
  seconds after heartbeats stop.
- **Host live state:** held only in memory and discarded when the service
  stops or devices expire.
- **Live-interaction state (2.1.0, in development):** submissions, pending
  word-cloud/Q&A text, likes/reports, raffle entrants, blocks, and scores are
  held in memory on the host (and, for the latest filtered snapshot, on relay
  nodes while a session is live) and discarded when the service stops or the
  session is reset. The application does not permanently store audience text
  content; the only copies are the audience member's own browser
  `sessionStorage` entries (nickname, identifiers, tokens) on their device,
  discarded when the tab/browser closes.
- **Relay servers:** sessions are in memory only, with default expiry of 12
  hours, idle cleanup after about 2 hours, and unclaimed-session cleanup
  after about 5 minutes; restarting a relay discards everything. Operator
  server logs (operating system, reverse proxy, cloud network) may be kept
  for periods set by server configuration, which we do not control and
  therefore do not promise here.
- **Cloudflare:** retention of traffic and log data is set by Cloudflare
  under its own policies. Quick Tunnel URLs stop working when the tunnel
  stops, but that does not by itself define how long Cloudflare retains
  any of its own service records.
- **Google STUN:** requests reveal source IP addresses to Google; retention
  is governed by Google, not by Fan-Interactify.
- **Short URL service:** as described above, retention of submitted URLs
  and logs is determined by that service's operator; the application
  cannot delete server-side records on your behalf.

## Security

Fan-Interactify includes technical safeguards, including: high-entropy
random session/host/join tokens; relay session records storing only
SHA-256 hashes of tokens; HMAC-based short-lived audience credentials;
constant-time token
comparison; message-size limits and per-IP and per-session rate limits on
the relays; local control services bound to loopback only; a checksum-pinned
bundled `cloudflared` binary verified at build time; and headers that
restrict framing and referrer leakage on the local services.

These measures reduce, but do not eliminate, risk. In particular:

- A join URL or QR code grants access to that session to whoever holds it.
  Do not publish full join URLs, QR screenshots, host tokens, private relay
  keys, or complete WebRTC signaling data.
- Peer-to-peer mode exposes network addresses as described above and makes
  the host's computer a direct connection target for audience members.
- The audience motion stream is protected by the transport security of each
  connection it traverses (TLS for relay and tunnel connections, DTLS for
  WebRTC data channels), but it is not end-to-end encrypted between the
  audience browser and the host's screen: each relay or tunnel intermediary
  necessarily sees the traffic it carries.
- Relay and tunnel operators necessarily see the traffic they carry
  (connection metadata and, for relays, motion and signaling content as
  described above). Choose a connection mode you trust accordingly.

## Data Deletion

You can delete or limit Fan-Interactify data as follows:

- **Host settings and legacy records:** use the settings page's reset and
  "clear legacy data" actions, or delete the user-data folder
  (`%APPDATA%\fan-interactify\` on Windows by default) manually. Uninstalling
  the NSIS build removes the installed program files; the installer
  configuration includes no step that deletes the user-data folder, so
  remove that folder yourself if you want all local data gone. The MSIX
  package's data is removed by Windows together with the package when it
  is uninstalled.
- **Live session data:** stop the service. Tokens are invalidated, the
  tunnel is closed, relay sessions end, and in-memory audience state is
  discarded.
- **Audience browser data:** close the tab or browser to discard
  `sessionStorage` data, and clear the site's data in the browser to remove
  `localStorage` and IndexedDB negotiation records.
- **Relay session data:** sessions exist only in memory and are removed on
  expiry, idle cleanup, host disconnect, or relay restart. If you are a
  host and want to ask about data associated with your sessions, contact us
  using the address below; be aware that in-memory session data cannot be
  retrieved or edited after it has expired.
- **Short URLs:** the application cannot delete records held by the
  shortener service. Stopping or rotating the session makes the target join
  URL invalid, but the shortener's own records are managed by its operator.
- **Third-party data (Cloudflare, Google, GitHub, hosting providers):**
  deletion is governed by those providers' policies and controls. We do
  not receive or control their internal logs.

To make a privacy request about data we operate (for example, the default
relays or the shortener domain), contact us at the address below. Please do
not include session tokens, QR codes, private relay keys, or complete
signaling data (`SDP`/ICE) in your message.

## Children's Privacy

Fan-Interactify is not directed at children under 13 years of age (or the
minimum age required by applicable law in your region), and it does not
knowingly collect personal information from children. The application has
no accounts and does not ask for names or contact details. If you believe a
child has provided personal information through a service we operate, please
contact us and we will address the request as described above.

## Changes to This Policy

We may update this policy when connection modes, services, or data handling
change. The "Last updated" date above will be revised, and material changes
will be described in the updated policy published in the project repository
at <https://github.com/corn323/fan-interactify/blob/main/docs/privacy-policy.md>.
Continued use of the software or services after an update means the updated
policy applies to that use.

## Contact

Questions or requests regarding this policy or the data handling described
above can be sent to the project maintainer:

玉米 (corn323) — [contact@corn323.com](mailto:contact@corn323.com)
— <https://github.com/corn323/fan-interactify>

Please do not send session tokens, host tokens, private relay keys, or
complete join URLs in privacy correspondence.
