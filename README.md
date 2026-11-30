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

Keep the API URL and database ID as configuration, and never add account passwords or API tokens to this public repository.

## Shared behavior

- Email-free account creation and recovery code rotation.
- Host-only invite creation; each invite is hashed in D1, valid for one hour, and redeemable once.
- Users can join multiple groups. Members choose whether their own past ARC and timeline are shared in each group. Goals are visible to group members.
- Group reads and writes check the authenticated user and membership in the Worker.
- Records and goals sync to the authenticated user's account; activities remain user-configurable.

The group API source is prepared, but cross-device sync only becomes active after the Worker and D1 database are provisioned and `api-config.js` is set to the deployed Worker URL.

## Free-tier notes

Cloudflare documents D1 on the Workers Free plan and currently lists up to 100,000 Worker requests per day. Limits can change; see the [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 FAQ](https://developers.cloudflare.com/d1/reference/faq/).
