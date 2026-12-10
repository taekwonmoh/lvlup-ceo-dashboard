# Retired: one-time production import

Retired. This was a one-time load of the GymDesk mirror into the CRM database.

It added `POST /admin/import/batch` and `GET /admin/import/counts`, gated by `CRM_IMPORT_ENABLED` and a bearer secret. The Worker allowed those paths while parked. A pusher script sent batches from a local mirror and checked counts.

It was used once on Dec 10, 2026. The routes, the flag, the secret handling, the pusher, and its tests are removed. The data loaded that day stays in the database.
