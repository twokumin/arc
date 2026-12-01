# ARC

Mobile-first app for recording a day, calculating ARC, and sharing selected timelines with invited groups.

## GitHub Pages

The frontend is published at <https://twokumin.github.io/arc/> from this public repository. The Worker origin is configured in `api-config.js`.

## Shared behavior

- Email-free account creation and recovery code rotation.
- Host-only invite creation; each invite is hashed in D1, valid for one hour, and redeemable once.
- Hosts can rename their groups and remove members; members can leave groups themselves.
- Users can join multiple groups. Members choose whether their own past ARC and timeline are shared in each group. Goals are visible to group members.
- Hosts can create group study sessions, training, and work sessions. Members can join or cancel before the event starts.
- A joined event adds a 1.2x multiplier only to ARC-eligible activity recorded during the member's attendance window.
- ARC is 1 point per five eligible minutes. Likes add one point each, up to five per day. A missing daily goal reduces personal ARC by 10%; each group host can turn that penalty off for the group's score.
- Group reads and writes check the authenticated user and membership in the Worker.
- Records, daily goals, event attendance, and scoring context sync through the authenticated account; activities remain user-configurable.

## Cloudflare Worker and D1

The API is a Cloudflare Worker backed by D1. The Worker configuration lives in [`api/wrangler.toml`](api/wrangler.toml), and the schema baseline is [`api/schema.sql`](api/schema.sql).

For an existing production database, apply the new additive migration [`api/migrations/0007_group_events.sql`](api/migrations/0007_group_events.sql) before deploying the Worker update. It creates group events, attendance windows, host-controlled goal-penalty settings, and an index for daily likes. It preserves existing records and sharing data.

## Push notifications

The app sends scheduled Web Push notifications through the same Worker. On iPhone with iOS 16.4 or later, open ARC in Safari, choose Share → Add to Home Screen, launch ARC from its new icon, then enable notifications in Settings. The chosen local time is sent by the Worker once per day. Group members can opt into activity-start, every-10-ARC, and timeline-like alerts; activity alerts are sent only in groups where the activity owner enabled timeline sharing.

Keep the VAPID private key out of GitHub. Cloudflare service and D1 limits can change; see the [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 FAQ](https://developers.cloudflare.com/d1/reference/faq/).
