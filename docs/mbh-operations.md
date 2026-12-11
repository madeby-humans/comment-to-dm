# Made by Humans: comment-to-DM runbook

Our fork of [OpenReply](https://github.com/diwenne/openreply) for Instagram
comment-to-DM automation, on Meta's official Instagram API only. Linear epic:
[MBH-335](https://linear.app/madebyhumans/issue/MBH-335/epic-instagram-comment-to-dm-automation).

What this fork adds on top of upstream:

| Issue | What | Where |
| --- | --- | --- |
| MBH-342 | Rotating DM text: up to 10 versions per campaign, one picked at random per send, logged as `DmLog.dmVariant` | `lib/automation/dm-variants.ts`, `lib/queue/dm-worker.ts`, `components/campaign-builder.tsx` |
| MBH-343 | Push alerts via ntfy.sh and/or email, max one per kind per hour | `lib/ops/alerts.ts`, `lib/ops/watchdog.ts`, `app/api/cron/watchdog`, `.github/workflows/watchdog.yml` |
| MBH-344 | Signed data-deletion callback with status page | `lib/meta/data-deletion.ts`, `app/api/meta/data-deletion`, `app/data-deletion/status` |
| MBH-345 | Default send pacing of 90 DMs/hour | `COMMENT_DM_MAX_PER_HOUR` in `.env.example` |

Everything else is upstream. Read [setup.md](setup.md) and [stack.md](stack.md)
for the full deployment guide; this page lists only our steps and choices.

## Phase 1: accounts and Meta app (manual)

**1.1 Instagram account (MBH-336)**

- [ ] Switch to Business or Creator, make it public
- [ ] Settings → Messages → turn on **Allow access to messages** (without it
      Meta delivers nothing and shows no error)
- [ ] Disconnect any other DM tool (ManyChat, LinkDM…)

**1.2 Meta app (MBH-337)**

- [ ] developers.facebook.com → create app → use case "Manage messaging and
      content on Instagram"
- [ ] **Instagram Login** (API setup with Instagram business login), not
      Unified login: Unified tokens cannot be refreshed. Leave
      `META_LOGIN_CONFIG_ID` unset. If the dashboard only offers Unified login
      (apps created from October 2026), follow the Unified section of
      setup.md instead and expect to reconnect every 60 days.
- [ ] Scopes: `instagram_business_basic`, `instagram_business_manage_comments`,
      `instagram_business_manage_messages`
- [ ] Add our Instagram account as an Instagram tester and accept the invite
      in the Instagram app
- [ ] Copy the Instagram app ID and secret into `INSTAGRAM_APP_ID` /
      `INSTAGRAM_APP_SECRET`

## Phase 2: deploy and run the gate test

**2.1 Infrastructure (MBH-338)**, all free tiers:

| Piece | Service | Notes |
| --- | --- | --- |
| Web app + daily crons | Vercel | Import `madeby-humans/comment-to-dm`; `vercel-build` runs migrations |
| Postgres | Neon | Pooled URL in `DATABASE_URL` |
| Redis | Redis Cloud | `REDIS_URL` |
| Worker | Always-on free VM (Oracle Cloud free tier, Fly.io…) | `npm ci && npm run worker`, same `.env`. Without it no DM goes out |
| Magic-link email | Resend | Verified domain, `EMAIL_FROM` on it |

Env to set beyond upstream's list: `ALLOWED_EMAILS` (our addresses only),
`COMMENT_DM_MAX_PER_HOUR=90`, `NTFY_TOPIC`, optionally `ALERT_EMAIL`.
Skip all `ZERNIO_*` settings.

Done when the dashboard loads on HTTPS and Settings shows the worker healthy.

**2.2 Webhooks, policy pages, Live (MBH-339)**

- [ ] Webhook callback `https://<host>/api/webhook`, verify token =
      `WEBHOOK_VERIFY_TOKEN`; subscribe to `comments` and `messages`
- [ ] Privacy policy URL `https://<host>/privacy`
- [ ] Data deletion: choose **Data deletion callback URL** and enter
      `https://<host>/api/meta/data-deletion` (MBH-344). Fill the same URL in
      the Instagram product's "Data deletion request URL"
- [ ] Switch the app to **Live** (no webhooks are sent in Development mode)
- [ ] Connect the Instagram account in the dashboard

**2.3 GATE: stranger-comment test (MBH-341)**

- [ ] A friend with no role on the Meta app comments the keyword
- [ ] Webhook shows in Logs / Diagnostics
- [ ] DM arrives (check Message Requests too)
- [ ] Repeat with a non-follower

Pass → Phase 3 is already built; go to Phase 4. Fail → stop and reassess
(Business Verification + App Review, or LinkDM's free plan).

## Phase 3: our additions (built, needs configuration)

**Rotating DMs.** In the campaign builder, under "a DM with a link", use
"+ Add another DM version". `{username}` works in every version. The DM log
API returns `dmVariant` (0 = first version) so you can confirm rotation.

Starting drafts for the first campaign (edit to fit the post):

1. `Hey {username}! Here's the link you asked for 👇`
2. `{username}, thanks for commenting! This is the link:`
3. `Here you go {username}, enjoy it!`
4. `Hi {username}! As promised, the link is below.`
5. `Thanks {username} 🙌 Here's what you asked for:`
6. `{username}, saw your comment! Link's right here:`

**Alerts.** Install the ntfy app, subscribe to your `NTFY_TOPIC`, then:

- GitHub → repo Settings → Secrets → Actions: `WATCHDOG_BASE_URL`
  (`https://<host>`) and `CRON_SECRET`. Forks start with Actions disabled:
  enable them under the Actions tab. The Watchdog workflow then runs every
  5 minutes. If the web app itself is down, the workflow run fails and GitHub
  emails you.
- Test: Actions → Watchdog → Run workflow with "test" ticked, or
  `curl -H "Authorization: Bearer $CRON_SECRET" https://<host>/api/cron/watchdog?test=1`
- Self-hosted with Docker: `scripts/cron.sh` already calls the watchdog every
  5 minutes.

| Alert | Fires when | Priority | Repeats at most |
| --- | --- | --- | --- |
| DM worker is down | Worker heartbeat older than 2 minutes, or Redis unreachable | urgent | hourly |
| Instagram token refresh failed | Daily refresh cron fails for an account | urgent | hourly |
| DMs are failing | ≥ `ALERT_SEND_FAILURE_THRESHOLD` (5) comments whose DM failed in an hour | high | hourly |
| No comment events | An account with a campaign older than 24h got no webhook and no keyword comment in 24h | default | daily |

A quiet post looks the same as broken webhooks to the last check; pause the
campaign on a post that has gone quiet to silence it.

**Data deletion.** Meta POSTs a `signed_request`; we verify the HMAC with the
app secret, delete that user's DM logs and link clicks (and, if the user is a
connected account owner, the account and its campaigns), and return a
confirmation code with a status URL `/data-deletion/status?code=…`.
Meta only sends these for people who authorised the app (account owners).
Commenters are stored under a different Instagram-scoped id that cannot be
matched, so a commenter's deletion request is handled by hand.

## Phase 4: harden and monitor

**4.1 Sending hygiene (MBH-345)**

- [ ] `COMMENT_DM_MAX_PER_HOUR=90`. The epic suggested ~200, but upstream saw
      an account blocked at ~134/hour, so raise slowly, if at all
- [ ] Keep DMs short and relevant; no emoji-only replies
- [ ] 3+ public-reply variants and 5+ DM variants per campaign
- [ ] Caption: "check Message Requests if you don't see it"
- [ ] Turn off Hidden Words if it hides keyword comments

**4.2 Two weeks of monitoring (MBH-346)**

- [ ] Weekly: DM log (sent / skipped / failed and why)
- [ ] Weekly: Account Quality in Meta Business Suite
- [ ] One automatic token refresh succeeds (runs 10 days before the 60-day expiry)
- [ ] Alerts fire at least once in a deliberate test (stop the worker for 5 min)

## Keeping up with upstream

```bash
git fetch upstream
git merge upstream/main
```

Our changes touch few upstream files (`dm-worker.ts`, `campaign-builder.tsx`,
`app/api/automations/route.ts`, the refresh cron, `schema.prisma`), so merges
should stay small.
