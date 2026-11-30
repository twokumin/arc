# ARC

Mobile-first app for recording a day, calculating ARC, and sharing selected timelines with invited groups.

## GitHub Pages

The frontend is published at <https://twokumin.github.io/arc/> from this public repository.

## Cross-user sync API

The frontend uses `api-config.js` for its API origin. It stays empty until the Cloudflare Worker has been deployed, so the app does not send records anywhere before the backend is ready.

The API is a Cloudflare Worker backed by D1:

1. Create a D1 database named `arc-data` in the Cloudflare dashboard.
2. Open its SQL Console and execute [`api/schema.sql`](api/schema.sql).
3. Create a Worker named `arc-api` and publish [`api/src/index.js`](api/src/index.js).
4. Add a D1 binding named `DB` pointing to `arc-data`, and set `ALLOWED_ORIGIN` to `https://twokumin.github.io`.
5. Copy the Worker `workers.dev` URL into `window.ARC_API_URL` in `api-config.js`, then commit the change to `main`.

### Push notifications

The app sends scheduled Web Push notifications through the same Worker. Existing D1 databases need both migrations once:

Run the migration commands from `outputs/arc/api`:

```sh
npx wrangler d1 execute arc-data --remote --file=migrations/0002_push_notifications.sql
npx wrangler d1 execute arc-data --remote --file=migrations/0003_group_activity_notifications.sql
```

Generate a VAPID key pair from `outputs/arc` with `node api/scripts/generate-vapid-keys.mjs`. Add `VAPID_PUBLIC_KEY` as a Worker variable and `VAPID_PRIVATE_KEY` as a Worker secret in Cloudflare. Keep the private key out of GitHub. `VAPID_SUBJECT` is already set to the ARC site in `api/wrangler.toml`. In the `api` directory, run `npx wrangler deploy` so the every-minute Cron Trigger is installed, or configure the same trigger in the Cloudflare dashboard. Then deploy the updated GitHub Pages files.

On iPhone with iOS 16.4 or later, open ARC in Safari, choose Share → Add to Home Screen, launch ARC from its new icon, then enable notifications in Settings. The chosen local time is sent by the Worker once per day. Group members can opt into activity-start, every-10-ARC, and timeline-like alerts; activity alerts are sent only in groups where the activity owner enabled timeline sharing. The Worker checks once a minute; Cloudflare currently lists 100,000 requests per day and 10 ms CPU per Cron invocation on the Free plan, so larger subscription lists may need batching or a paid plan. See [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/).

Keep the API URL and database ID as configuration, and never add account passwords or API tokens to this public repository.

## Shared behavior

- Email-free account creation and recovery code rotation.
- Host-only invite creation; each invite is hashed in D1, valid for one hour, and redeemable once.
- Hosts can rename their groups and remove members; members can leave groups themselves.
- Users can join multiple groups. Members choose whether their own past ARC and timeline are shared in each group. Goals are visible to group members.
- Group reads and writes check the authenticated user and membership in the Worker.
- Records and goals sync to the authenticated user's account; activities remain user-configurable.

The group API source is prepared, but cross-device sync only becomes active after the Worker and D1 database are provisioned and `api-config.js` is set to the deployed Worker URL.

## Free-tier notes

Cloudflare documents D1 on the Workers Free plan and currently lists up to 100,000 Worker requests per day. Limits can change; see the [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 FAQ](https://developers.cloudflare.com/d1/reference/faq/).
